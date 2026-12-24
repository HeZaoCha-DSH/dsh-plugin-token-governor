import { createHash, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, ModelSelection, PreStepDecision } from '@deepseek-ai/dsh-agent'
import type { CommandDefinition, CommandInvocation, CommandResult } from '@deepseek-ai/dsh-commands'
import type { MessageId, ReasoningEffortId, UserMessage } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import type { PostToolDecision, ToolExecution, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import { buildBiReport, renderBiCsv, renderBiHtml, type PricingConfig } from './bi.js'
import { type Config, assertValidConfig, type EffortOverride } from './config.js'
import {
  effectiveBudgets,
  governPreStepCompaction,
  isSubagentSession,
  type MinimalCompactionEngine,
  type MinimalTokenMeter,
  type MinimalToolResultPruner,
} from './compactor.js'
import {
  PersistentLedgerStore,
  resolveConfiguredLedgerPath,
  resolveDefaultReportDir,
  writeFileSafeAtomic,
} from './ledger-store.js'
import { sliceToolResultContent, type MinimalSpillStore } from './slicer.js'
import { TelemetryLedger, formatStatusReport, type UsageLike } from './telemetry.js'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'context-governor': {
      readonly kind: 'context-governor'
      readonly form: 'notice'
      readonly summary: string
    }
  }
}

interface MinimalCommandRuntime {
  register(definition: CommandDefinition): () => void
}

interface MinimalWebRoute {
  readonly kind: 'exact' | 'prefix'
  readonly path: string
  readonly handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>
}

interface MinimalWebServer {
  register(route: MinimalWebRoute): () => void
}

interface MinimalConnectionFetchRoute {
  readonly path: string
  readonly methods: readonly string[]
  readonly requestBody?: 'none' | 'buffered' | 'stream' | undefined
  readonly fetch: (request: Request) => Response | Promise<Response>
}

interface MinimalConnectionHandle {
  readonly fetch?: {
    register(route: MinimalConnectionFetchRoute): () => void
  } | undefined
  requestRejection?(request: {
    readonly headers: IncomingMessage['headers']
    readonly method?: string | undefined
    readonly url?: string | undefined
  }): { readonly status: number; readonly message?: string | undefined } | number | undefined
}

interface MinimalLlmModelInfo {
  readonly reasoning?: {
    readonly efforts: readonly { readonly id: ReasoningEffortId }[]
    readonly defaultEffort?: ReasoningEffortId | undefined
  } | undefined
}

interface MinimalLlmRuntime {
  resolveModelInfo?(provider: string, model: string, signal?: AbortSignal): Promise<MinimalLlmModelInfo>
}

interface FullCompactionEngine extends MinimalCompactionEngine {
  compactNow?(agent: Agent, signal: AbortSignal, sourceCommandId?: unknown): Promise<{ shadowedTokenCount: number } | null>
}

interface StepDownRestoreState {
  readonly provider: string
  readonly model: string
  readonly previousEffort: ReasoningEffortId | undefined
  readonly appliedEffort: ReasoningEffortId
}

export const name = 'context-governor'

const PLUGIN_VERSION: string = (() => {
  try {
    const raw = readFileSync(new URL('../package.json', import.meta.url), 'utf8')
    const parsed = JSON.parse(raw) as { version?: unknown }
    return typeof parsed.version === 'string' && parsed.version.length > 0 ? parsed.version : 'unknown'
  } catch {
    return 'unknown'
  }
})()

const MIN_DEDUP_READ_CHARS = 4_000
const MAX_READ_CACHE_PER_SESSION = 128
const STRIDE_SAFETY_NET_CHARS = 40_000
const CONSECUTIVE_FAIL_NUDGE_THRESHOLD = 2
const CONSECUTIVE_READ_DELEGATION_THRESHOLD = 8
const SOLO_ROOT_STEP_DELEGATION_THRESHOLD = 12
const SOLO_ROOT_CALLS_DELEGATION_THRESHOLD = 15
const STALE_PLAN_STEP_GAP = 15
const WRITE_MUTATION_TOOLS = new Set(['edit', 'write', 'apply_patch', 'multi_edit', 'replace_file_content'])
const DELEGATION_TOOLS = new Set([
  'subagent',
  'subagent_fork',
  'team_task_create',
  'team_task_update',
  'workflow',
])
const READ_EXPLORATION_TOOLS = new Set([
  'read',
  'grep',
  'glob',
  'stride_outline',
  'stride_read_symbol',
  'stride_context_pack',
  'stride_batch_read',
])

function createDelegationNudge(detail: {
  reads: number
  totalCalls: number
  step: number
  teamMode: boolean
}): UserMessage {
  const triggerDesc =
    detail.reads >= CONSECUTIVE_READ_DELEGATION_THRESHOLD
      ? `${detail.reads} consecutive read-only exploration steps`
      : `${detail.step} steps (${detail.totalCalls} tool calls) solo in the root session`
  const teamHint = detail.teamMode
    ? ' Team collaboration is enabled: decompose independent tracks on the task board (team_task_create) and spawn parallel subagents (subagent) with appropriate model/reasoning depth.'
    : ' For independent recon, module checks, or reviews, spawn small, bounded parallel subagent tasks (target 5-15 steps each with explicit deliverables and right-sized reasoning depth).'
  const summary = `Parallel delegation suggestion after ${triggerDesc}`
  const msg: UserMessage = {
    id: `gov-deleg-${randomUUID()}` as MessageId,
    role: 'user',
    content: [
      {
        type: 'text',
        text: `[Context Governor Notice] You have executed ${triggerDesc} without delegating.${teamHint} Keep the root session focused on high-level synthesis to save tokens.`,
      },
    ],
    source: {
      kind: 'context-governor',
      form: 'notice',
      summary,
    },
  }
  return Object.freeze(msg)
}

function createToolFailureNudge(toolName: string, failCount: number): UserMessage {
  const summary = `Tool retry guidance: "${toolName}" failed ${failCount} times`
  const msg: UserMessage = {
    id: `gov-retry-${randomUUID()}` as MessageId,
    role: 'user',
    content: [
      {
        type: 'text',
        text: `[Context Governor Notice] Tool "${toolName}" failed ${failCount} times in a row. Refresh the current file or task state before retrying instead of repeating the same arguments.`,
      },
    ],
    source: {
      kind: 'context-governor',
      form: 'notice',
      summary,
    },
  }
  return Object.freeze(msg)
}

function isToolFailureResult(
  result: Readonly<ToolExecutionResult>,
  decision: PostToolDecision,
): boolean {
  try {
    if (decision.kind === 'block') return true
    if ((result as { isError?: unknown; error?: unknown }).isError === true) return true
    if ((result as { error?: unknown }).error !== undefined) return true
    const blocks = decision.content ?? result.content
    if (Array.isArray(blocks) && blocks.length > 0 && blocks[0]?.type === 'text' && typeof blocks[0].text === 'string') {
      const head = blocks[0].text.slice(0, 120)
      if (/^(?:Error:|stale team task|old_string was not found)/u.test(head)) return true
    }
  } catch {
    // Ignore malformed/throwing content blocks; let slicer error boundary handle them cleanly.
  }
  return false
}

const EFFORT_RANK: Readonly<Record<string, number>> = {
  off: 0,
  none: 0,
  low: 1,
  medium: 2,
  high: 3,
  xhigh: 4,
  max: 5,
  deep: 5,
}

function effortRank(effort: string | undefined): number | undefined {
  if (effort === undefined) return undefined
  const key = effort.toLowerCase()
  return Object.hasOwn(EFFORT_RANK, key) ? EFFORT_RANK[key] : undefined
}

export function resolveCappedEffort(
  current: string | undefined,
  target: EffortOverride,
  supportedEfforts?: readonly { readonly id: ReasoningEffortId }[],
): ReasoningEffortId | undefined {
  if (target === 'inherit') return undefined
  const curRank = effortRank(current)
  const tgtRank = effortRank(target)
  if (curRank === undefined || tgtRank === undefined || curRank <= tgtRank) return undefined

  if (supportedEfforts !== undefined) {
    if (supportedEfforts.length === 0) return undefined
    let best: ReasoningEffortId | undefined
    let bestRank = -1
    for (const item of supportedEfforts) {
      const r = effortRank(String(item.id))
      if (r !== undefined && r <= tgtRank && r >= bestRank) {
        best = item.id
        bestRank = r
      }
    }
    if (best === undefined || bestRank >= curRank) return undefined
    return best
  }

  return target as ReasoningEffortId
}

async function applyAgentEffortCap(
  ctx: Context,
  agent: Agent,
  target: EffortOverride,
  ledger: TelemetryLedger,
  signal?: AbortSignal,
): Promise<{ provider: string; model: string; previousEffort: ReasoningEffortId | undefined; appliedEffort: ReasoningEffortId } | undefined> {
  if (target === 'inherit') return undefined
  const modelApi = (agent as { model?: { current?(): Readonly<ModelSelection> | undefined; select?(sel: Readonly<ModelSelection>): void } }).model
  if (modelApi?.current === undefined || modelApi.select === undefined) return undefined

  const current = modelApi.current()
  if (current === undefined || !current.provider || !current.model) return undefined

  let info: MinimalLlmModelInfo | undefined
  const llm = ctx.get?.('llm') as MinimalLlmRuntime | undefined
  if (llm?.resolveModelInfo !== undefined) {
    try {
      info = await llm.resolveModelInfo(current.provider, current.model, signal)
    } catch {
      info = undefined
    }
  }

  // When exact model capabilities are resolved and declare no reasoning support, never force a reasoningEffort field.
  if (info !== undefined && info.reasoning === undefined) return undefined

  const effectiveCurrent = current.reasoningEffort ?? info?.reasoning?.defaultEffort
  const chosen = resolveCappedEffort(
    effectiveCurrent !== undefined ? String(effectiveCurrent) : undefined,
    target,
    info?.reasoning?.efforts,
  )
  if (chosen === undefined || signal?.aborted === true) return undefined

  modelApi.select({
    provider: current.provider,
    model: current.model,
    reasoningEffort: chosen,
  })
  ledger.getOrCreate(agent.session.id).effortAdjustments += 1
  return {
    provider: current.provider,
    model: current.model,
    previousEffort: current.reasoningEffort,
    appliedEffort: chosen,
  }
}

function createConvergenceNotice(step: number, maxSteps: number, stalePlan = false): UserMessage {
  const capHint = maxSteps > 0 ? ` (hard limit: ${maxSteps})` : ''
  const planHint = stalePlan
    ? ' Also update your plan/todo progress (todo_write / update_goal) so milestones remain traceable.'
    : ''
  const summary = `Step budget notice: ${step} steps reached in this turn`
  const msg: UserMessage = {
    id: `gov-${randomUUID()}` as MessageId,
    role: 'user',
    content: [
      {
        type: 'text',
        text: `[Context Governor Notice] This turn has executed ${step} consecutive steps${capHint}. Converge toward a concrete deliverable or concise checkpoint instead of repeating exploratory loops.${planHint}`,
      },
    ],
    source: {
      kind: 'context-governor',
      form: 'notice',
      summary,
    },
  }
  return Object.freeze(msg)
}

function logWarn(ctx: Context, message: string): void {
  try {
    const logger = (ctx as { logger?: (n: string) => { warn(m: string): void } }).logger?.(name)
    if (logger !== undefined) {
      logger.warn(message)
      return
    }
  } catch {
    // Fall through to console.warn when host logger service is absent.
  }
  console.warn(message)
}

function isExplicitSystemRewrite(event: SessionEvent): boolean {
  const op = (event as { surfaceOp?: unknown }).surfaceOp
  if (op !== undefined && op !== 'append') return true
  const reset = (event.data as { message?: { source?: { reset?: boolean } } } | undefined)?.message?.source?.reset
  return reset === true
}

export function apply(ctx: Context, config: Config): void {
  assertValidConfig(config)

  const ledger = new TelemetryLedger(config.maxTrackedSessions)
  const resolvedLedgerPath = resolveConfiguredLedgerPath(config.ledgerPath)
  const ledgerStore =
    resolvedLedgerPath !== null
      ? new PersistentLedgerStore(resolvedLedgerPath, (msg) => logWarn(ctx, msg))
      : undefined
  const pricing: PricingConfig = {
    uncachedInputPerM: config.pricingUncachedInputPerM,
    cacheReadPerM: config.pricingCacheReadPerM,
    outputPerM: config.pricingOutputPerM,
    usdToCnyRate: config.usdToCnyRate,
  }
  const inFlightCompactions = new Set<string>()
  const exemptSet = new Set(config.exemptTools)

  // Session-keyed WeakMaps/WeakSets survive LRU telemetry churn and /token-guard reset with zero memory leaks.
  const warnedTurns = new WeakMap<Session, number>()
  const pendingManualPrunes = new WeakSet<Session>()
  const checkedCompactionGenerations = new WeakMap<Session, string>()
  const stepDownRestores = new WeakMap<Session, StepDownRestoreState>()
  const sessionAgents = new WeakMap<Session, Agent>()
  const pendingSpills = new WeakMap<Session, Map<string, string>>()
  const toolSpillHealth = new Map<string, { spills: number; reReads: number; scale: number }>()
  const sessionReadCache = new WeakMap<Session, Map<string, { hash: string; chars: number }>>()
  const consecutiveToolFailures = new WeakMap<Session, { tool: string; count: number; nudged: boolean }>()
  const explorationState = new WeakMap<Session, { reads: number; totalCalls: number; usedSubagent: boolean; nudged: boolean }>()
  const teamModeEnabled = new WeakMap<Session, boolean>()
  const lastPlanUpdateStep = new WeakMap<Session, number>()
  let compactionErrors = 0

  const detectCompanionPlugins = (): { tokenStride: boolean; anchoredPreset: boolean } => {
    let tokenStride = false
    let anchoredPreset = false
    try {
      const toolsSvc = ctx.get?.('tools') as { getAll?: () => readonly { name?: string }[] } | undefined
      const allTools = toolsSvc?.getAll?.()
      if (Array.isArray(allTools)) {
        for (const t of allTools) {
          if (t?.name === 'stride_read_ref' || t?.name === 'stride_telemetry') {
            tokenStride = true
            break
          }
        }
      }
      if (ctx.get?.('anchoredBootstrap') !== undefined || ctx.get?.('agentPresets') !== undefined) {
        anchoredPreset = true
      }
    } catch {
      // Optional introspection only; never disrupt runtime execution.
    }
    return { tokenStride, anchoredPreset }
  }

  const extractReadKeyAndPath = (
    exec: ToolExecution,
    blocks: readonly { readonly type?: string; readonly text?: string }[],
  ): { key: string; normPath: string } | null => {
    const raw =
      (exec as { arguments?: unknown; args?: unknown; input?: unknown }).arguments ??
      (exec as { args?: unknown; input?: unknown }).args ??
      (exec as { input?: unknown }).input
    let filePath = ''
    let range = ''
    if (raw !== null && raw !== undefined && typeof raw === 'object') {
      const obj = raw as Record<string, unknown>
      const p = obj.file_path ?? obj.filePath ?? obj.path ?? obj.target_file ?? obj.AbsolutePath
      if (typeof p === 'string' && p.trim().length > 0) filePath = p.trim()
      const off = obj.offset ?? obj.start_line ?? obj.StartLine ?? ''
      const lim = obj.limit ?? obj.end_line ?? obj.EndLine ?? ''
      if (off !== '' || lim !== '') range = `:${String(off)}:${String(lim)}`
    }
    if (filePath.length === 0) {
      for (const b of blocks) {
        if (b?.type === 'text' && typeof b.text === 'string') {
          const m = /^\s*<path>([^<\r\n]{1,512})<\/path>/u.exec(b.text.slice(0, 600))
          if (m?.[1]) {
            filePath = m[1].trim()
            break
          }
        }
      }
    }
    if (filePath.length === 0) return null
    const normPath = filePath.replace(/\\/gu, '/').toLowerCase()
    return { key: `${normPath}${range}`, normPath }
  }

  const invalidateReadCacheForWrite = (exec: ToolExecution): void => {
    const session = exec.agent?.session
    if (session === undefined) return
    const cache = sessionReadCache.get(session)
    if (cache === undefined || cache.size === 0) return
    const argText = extractToolArgText(exec).toLowerCase()
    if (exec.name === 'apply_patch' || argText.length === 0) {
      cache.clear()
      return
    }
    for (const key of Array.from(cache.keys())) {
      const normPath = key.split(':')[0] ?? key
      const base = normPath.split('/').pop() ?? ''
      if (argText.includes(normPath) || (base.length >= 4 && argText.includes(base))) {
        cache.delete(key)
      }
    }
  }

  const extractToolArgText = (exec: ToolExecution): string => {
    const raw =
      (exec as { arguments?: unknown; args?: unknown; input?: unknown }).arguments ??
      (exec as { args?: unknown; input?: unknown }).args ??
      (exec as { input?: unknown }).input
    if (typeof raw === 'string') return raw.slice(0, 2048).replace(/\\/gu, '/')
    if (raw === null || raw === undefined || typeof raw !== 'object') return ''
    // Shallow-walk string properties up to 2 KiB without JSON.stringify'ing multi-MB file contents.
    const parts: string[] = []
    let used = 0
    for (const val of Object.values(raw as Record<string, unknown>)) {
      if (typeof val === 'string' && val.length > 0) {
        const piece = val.slice(0, Math.min(512, 2048 - used))
        parts.push(piece)
        used += piece.length + 1
        if (used >= 2048) break
      }
    }
    return parts.join(' ').replace(/\\/gu, '/')
  }

  const recordToolSpill = (session: Session, toolName: string, locator: string): void => {
    let map = pendingSpills.get(session)
    if (map === undefined) {
      map = new Map<string, string>()
      pendingSpills.set(session, map)
    }
    if (map.size >= 64) map.delete(map.keys().next().value!)
    map.set(locator.replace(/\\/gu, '/'), toolName)
    let health = toolSpillHealth.get(toolName)
    if (health === undefined) {
      if (toolSpillHealth.size >= 64) toolSpillHealth.delete(toolSpillHealth.keys().next().value!)
      health = { spills: 0, reReads: 0, scale: 1 }
      toolSpillHealth.set(toolName, health)
    }
    health.spills += 1
  }

  const detectSpillReRead = (exec: ToolExecution): void => {
    const session = exec.agent?.session
    const map = session !== undefined ? pendingSpills.get(session) : undefined
    if (session === undefined || map === undefined || map.size === 0) return
    const argText = extractToolArgText(exec)
    if (argText.length === 0) return

    for (const [locator, origTool] of map.entries()) {
      const base = locator.split('/').pop()!
      if (argText.includes(locator) || (base.length >= 8 && argText.includes(base))) {
        map.delete(locator)
        ledger.recordSpillReRead(session.id)
        const health = toolSpillHealth.get(origTool)
        if (health === undefined) break
        health.reReads += 1
        const rate = health.reReads / Math.max(1, health.spills)
        if (
          config.adaptiveSpillReReadRate > 0 &&
          health.spills >= 3 &&
          rate > config.adaptiveSpillReReadRate &&
          health.scale < 2
        ) {
          health.scale = Math.min(2, Number((health.scale + 0.5).toFixed(2)))
          ledger.recordAdaptiveRelaxation(session.id)
          logWarn(
            ctx,
            `dsh-token-governor: spill re-read rate for "${origTool}" reached ${(rate * 100).toFixed(0)}% (${health.reReads}/${health.spills}); auto-relaxed inline cap to ${Math.round(config.maxToolResultChars * health.scale)} chars`,
          )
          // Reset window after relaxing so the next step requires fresh evidence under the new cap.
          health.spills = 0
          health.reReads = 0
        }
        break
      }
    }
  }

  const getTokenMeter = (): MinimalTokenMeter | undefined =>
    ctx.get?.('tokenMeter') as MinimalTokenMeter | undefined
  const getPruner = (): MinimalToolResultPruner | undefined =>
    ctx.get?.('toolResultPruner') as MinimalToolResultPruner | undefined
  const getCompaction = (): FullCompactionEngine | undefined =>
    ctx.get?.('compaction') as FullCompactionEngine | undefined
  const getSpillStore = (): MinimalSpillStore | undefined =>
    ctx.get?.('spillStore') as MinimalSpillStore | undefined

  // 1. Subagent reasoningEffort capping on agent/created via official DSH 0.3 AgentModel.select()
  ctx.on('agent/created', async ({ agent, signal }: { agent: Agent; signal?: AbortSignal }): Promise<undefined> => {
    sessionAgents.set(agent.session, agent)
    const subagent = isSubagentSession(agent.session)
    if (subagent) ledger.getOrCreate(agent.session.id).isSubagent = true
    if (!config.enabled || !subagent) return undefined
    await applyAgentEffortCap(ctx, agent, config.subagentReasoningEffort, ledger, signal)
    return undefined
  })

  // 2. Real-time oversized tool-result slicing, read dedup & spill (tools/post-execute)
  ctx.on(
    'tools/post-execute',
    async (exec: ToolExecution, result: Readonly<ToolExecutionResult>, next: () => Promise<PostToolDecision>) => {
      const decision = await next()
      if (!config.enabled) return decision
      detectSpillReRead(exec)
      if (WRITE_MUTATION_TOOLS.has(exec.name)) {
        invalidateReadCacheForWrite(exec)
      }
      const session = exec.agent?.session
      if (session !== undefined) {
        let exp = explorationState.get(session)
        if (exp === undefined) {
          exp = { reads: 0, totalCalls: 0, usedSubagent: false, nudged: false }
          explorationState.set(session, exp)
        }
        exp.totalCalls += 1
        if (DELEGATION_TOOLS.has(exec.name)) {
          exp.usedSubagent = true
          exp.reads = 0
        } else if (READ_EXPLORATION_TOOLS.has(exec.name)) {
          exp.reads += 1
        } else {
          exp.reads = 0
        }
        if (isToolFailureResult(result, decision)) {
          const prevFail = consecutiveToolFailures.get(session)
          if (prevFail !== undefined && prevFail.tool === exec.name) {
            prevFail.count += 1
          } else {
            consecutiveToolFailures.set(session, { tool: exec.name, count: 1, nudged: false })
          }
        } else {
          consecutiveToolFailures.delete(session)
        }
      }
      if (exec.parent !== undefined || exemptSet.has(exec.name)) {
        return decision
      }
      if (decision.kind !== 'accept' || Object.hasOwn(decision, 'value') || decision.value !== undefined) {
        return decision
      }

      const sourceBlocks = decision.content ?? result.content
      const sessionId = session?.id
      const coopStride = config.cooperateWithTokenStride && detectCompanionPlugins().tokenStride

      // 2a. Same-session identical `read` deduplication (deferred automatically when dsh-token-stride is active).
      if (exec.name === 'read' && config.deduplicateReads && !coopStride && session !== undefined) {
        let joinedText = ''
        let textOnly = true
        for (const b of sourceBlocks) {
          if (b.type === 'text') joinedText += b.text
          else textOnly = false
        }
        if (textOnly && joinedText.length >= MIN_DEDUP_READ_CHARS) {
          const target = extractReadKeyAndPath(exec, sourceBlocks)
          if (target !== null) {
            const hash = createHash('sha256').update(joinedText).digest('hex')
            let cache = sessionReadCache.get(session)
            if (cache === undefined) {
              cache = new Map()
              sessionReadCache.set(session, cache)
            }
            const prev = cache.get(target.key)
            if (prev !== undefined && prev.hash === hash) {
              const notice = `[dsh-token-governor: duplicate read collapsed - identical ${joinedText.length.toLocaleString('en-US')} chars of "${target.normPath}" already in current session context; no file changes detected]`
              const saved = Math.max(0, joinedText.length - notice.length)
              if (saved >= 1_000 && sessionId !== undefined) {
                ledger.recordInlineSlice(sessionId, saved, false)
                return {
                  kind: 'accept',
                  content: [{ type: 'text', text: notice }],
                  ...(decision.additionalContexts === undefined ? {} : { additionalContexts: decision.additionalContexts }),
                }
              }
            }
            if (cache.size >= MAX_READ_CACHE_PER_SESSION) {
              cache.delete(cache.keys().next().value!)
            }
            cache.set(target.key, { hash, chars: joinedText.length })
          }
        }
      }

      // 2b. Tiered inline cap: dedicated cap for `read` (default 24K) vs general tools (default 20K);
      // when cooperating with dsh-token-stride, elevate to a 40K safety-net ceiling to avoid double-slicing.
      const isRead = exec.name === 'read'
      const rawBaseMax = isRead ? config.maxReadToolResultChars : config.maxToolResultChars
      if (rawBaseMax <= 0) return decision
      const baseMax = coopStride ? Math.max(rawBaseMax, STRIDE_SAFETY_NET_CHARS) : rawBaseMax

      const scale = toolSpillHealth.get(exec.name)?.scale ?? 1
      const effMax = Math.round(baseMax * scale)
      const effHead = isRead
        ? Math.min(Math.round(effMax * 0.58), Math.max(1024, effMax - 2048))
        : Math.round(config.toolResultHeadChars * scale)
      const effTail = isRead
        ? Math.min(Math.round(effMax * 0.25), Math.max(512, effMax - effHead - 512))
        : Math.round(config.toolResultTailChars * scale)

      try {
        const outcome = await sliceToolResultContent(sourceBlocks, {
          maxChars: effMax,
          headChars: effHead,
          tailChars: effTail,
          toolName: exec.name,
          callId: String(exec.callId),
          sessionId,
          spillStore: getSpillStore(),
          signal: exec.signal,
        })

        if (!outcome.changed) return decision

        if (sessionId !== undefined) {
          ledger.recordInlineSlice(sessionId, outcome.charsSaved, outcome.spilled)
        }
        if (outcome.spilled && outcome.spillLocator !== undefined && session !== undefined) {
          recordToolSpill(session, exec.name, outcome.spillLocator)
        }

        return {
          kind: 'accept',
          content: outcome.content,
          ...(decision.additionalContexts === undefined ? {} : { additionalContexts: decision.additionalContexts }),
        }
      } catch (err) {
        logWarn(
          ctx,
          `dsh-token-governor: sliceToolResultContent failed for ${exec.name}: ${err instanceof Error ? err.message : String(err)}`,
        )
        return decision
      }
    },
  )

  // 3. Discrete watermark compaction, root step-down & runaway loop guardrails (agent/pre-step)
  ctx.on(
    'agent/pre-step',
    async (
      payload: { agent: Agent; messages: UserMessage[]; turn: number; step: number; signal: AbortSignal },
      next: () => Promise<PreStepDecision>,
    ): Promise<PreStepDecision> => {
      const decision = await next()
      if (!config.enabled || decision.kind === 'reject' || payload.signal.aborted) return decision

      const { agent, turn, step, signal } = payload
      sessionAgents.set(agent.session, agent)

      // Match DSH AgentLoop: skip empty initial wakes and emptied continuation rounds so finished turns never resurrect.
      if (decision.messages.length === 0 && (step === 1 || payload.messages.length > 0)) {
        return decision
      }

      const stats = ledger.getOrCreate(agent.session.id)
      const isSub = isSubagentSession(agent.session)
      if (isSub) stats.isSubagent = true

      const effectiveMaxSteps = isSub ? config.subagentMaxTurnSteps : config.maxTurnSteps
      const effectiveWarnSteps = isSub ? config.subagentWarnTurnSteps : config.warnTurnSteps

      // Hard per-turn runaway circuit breaker (preserves queued next-turn inbox).
      if (effectiveMaxSteps > 0 && step > effectiveMaxSteps) {
        stats.runawayHalts += 1
        ledgerStore?.enqueue(stats)
        const reason = `dsh-token-governor: halted runaway turn #${turn} at step ${step} (maxTurnSteps=${effectiveMaxSteps})`
        logWarn(ctx, reason)
        try {
          agent.cancel({ kind: 'hook', reason }, { keepInbox: true })
        } catch {
          // Rejecting the proposed step still halts entry if cancel throws.
        }
        return { kind: 'reject' }
      }

      const forcePrune = pendingManualPrunes.has(agent.session)
      if (forcePrune) pendingManualPrunes.delete(agent.session)

      // Discrete watermark prune + balanced compaction inside the open turn.
      await governPreStepCompaction(
        {
          tokenMeter: getTokenMeter(),
          toolResultPruner: getPruner(),
          compaction: getCompaction(),
          warn: (msg) => logWarn(ctx, msg),
          onSurfaceMutated: () => {
            sessionReadCache.delete(agent.session)
          },
          onCompactionError: () => {
            compactionErrors += 1
          },
        },
        agent,
        config,
        stats,
        inFlightCompactions,
        signal,
        {
          forcePrune,
          checkedGenerations: checkedCompactionGenerations,
        },
      )

      // Opt-in root turn reasoning step-down for subsequent steps (step > stepDownAfterSteps) via AgentModel.select().
      if (
        !isSubagentSession(agent.session) &&
        config.stepDownAfterSteps > 0 &&
        step >= config.stepDownAfterSteps &&
        !stepDownRestores.has(agent.session)
      ) {
        const applied = await applyAgentEffortCap(ctx, agent, config.stepDownReasoningEffort, ledger, signal)
        if (applied !== undefined) {
          stepDownRestores.set(agent.session, {
            provider: applied.provider,
            model: applied.model,
            previousEffort: applied.previousEffort,
            appliedEffort: applied.appliedEffort,
          })
        }
      }

      // Cache-safe tail notices: convergence + stale-plan nudge, parallel delegation nudge, and anti-thrash tool-error nudge.
      const extraNotices: UserMessage[] = []
      if (effectiveWarnSteps > 0 && step >= effectiveWarnSteps && warnedTurns.get(agent.session) !== turn) {
        warnedTurns.set(agent.session, turn)
        const stalePlan = !isSub && step - (lastPlanUpdateStep.get(agent.session) ?? 0) >= STALE_PLAN_STEP_GAP
        extraNotices.push(createConvergenceNotice(step, effectiveMaxSteps, stalePlan))
      }
      const expState = !isSub ? explorationState.get(agent.session) : undefined
      if (
        expState !== undefined &&
        !expState.usedSubagent &&
        !expState.nudged &&
        (expState.reads >= CONSECUTIVE_READ_DELEGATION_THRESHOLD ||
          (step >= SOLO_ROOT_STEP_DELEGATION_THRESHOLD && expState.totalCalls >= SOLO_ROOT_CALLS_DELEGATION_THRESHOLD))
      ) {
        expState.nudged = true
        extraNotices.push(
          createDelegationNudge({
            reads: expState.reads,
            totalCalls: expState.totalCalls,
            step,
            teamMode: teamModeEnabled.get(agent.session) === true,
          }),
        )
      }
      const failState = consecutiveToolFailures.get(agent.session)
      if (failState !== undefined && failState.count >= CONSECUTIVE_FAIL_NUDGE_THRESHOLD && !failState.nudged) {
        failState.nudged = true
        extraNotices.push(createToolFailureNudge(failState.tool, failState.count))
      }
      if (extraNotices.length > 0) {
        return {
          ...decision,
          messages: [...decision.messages, ...extraNotices],
        }
      }

      return decision
    },
  )

  const restoreStepDown = (session: Session): void => {
    const restore = stepDownRestores.get(session)
    if (restore === undefined) return
    stepDownRestores.delete(session)
    const liveAgent = sessionAgents.get(session)
    const cur = liveAgent?.model.current()
    if (
      cur !== undefined &&
      cur.provider === restore.provider &&
      cur.model === restore.model &&
      cur.reasoningEffort === restore.appliedEffort
    ) {
      liveAgent!.model.select(
        restore.previousEffort === undefined
          ? { provider: restore.provider, model: restore.model }
          : { provider: restore.provider, model: restore.model, reasoningEffort: restore.previousEffort },
      )
    }
  }

  // Restore stepped-down root effort before turn/end while SessionStore.appending is false.
  ctx.on('agent/turn-stopping', ({ agent }: { agent: Agent }) => {
    if (!config.enabled) return
    restoreStepDown(agent.session)
  })

  // 4. Scope-respecting session event telemetry, KV cache-drop detection & aborted-turn effort restoration
  ctx.on('session/event', (session: Session, event: SessionEvent) => {
    if (!config.enabled) return
    const evType = event.type as string
    if (evType === 'turn/start') {
      const turn = (event.data as { turn?: number })?.turn ?? 0
      ledger.recordTurnStart(session.id, turn)
    } else if (evType === 'turn/end') {
      const snap = ledger.peek(session.id)
      if (snap !== undefined) ledgerStore?.enqueue(snap)
      // Fallback for aborted/errored turns that skip agent/turn-stopping; defer out of SessionStore's synchronous append lock.
      if (stepDownRestores.has(session)) {
        queueMicrotask(() => {
          try {
            restoreStepDown(session)
          } catch {
            // Session may have been disposed between turn/end and microtask turn.
          }
        })
      }
    } else if (evType === 'system/message') {
      ledger.recordSystemPrompt(session.id, isExplicitSystemRewrite(event) || session.surface.systemNodes.length > 1)
    } else if (evType === 'compaction/prune') {
      ledger.recordCompactionEnd(session.id)
    } else if (evType === 'compaction/end') {
      const hasError = (event.data as { error?: unknown } | undefined)?.error !== undefined
      if (!hasError) ledger.recordCompactionEnd(session.id)
    } else if (evType === 'team/mode') {
      teamModeEnabled.set(session, Boolean((event.data as { enabled?: boolean } | undefined)?.enabled))
    } else if (evType === 'todo/write' || evType === 'goal/change') {
      lastPlanUpdateStep.set(session, ledger.peek(session.id)?.steps ?? 0)
    } else if (evType === 'llm/retry') {
      ledger.recordLlmRetry(session.id)
    } else if (evType === 'assistant/message') {
      const data = event.data as { turn?: number; usage?: UsageLike }
      const drop = ledger.recordAssistantUsage(
        session.id,
        data?.turn,
        data?.usage,
        config.cacheDropRatioThreshold,
        config.cacheDropMinBaselineTokens,
      )
      if (drop.dropped && drop.cause === 'system-prompt-mutated') {
        logWarn(
          ctx,
          `dsh-token-governor: KV cache drop (-${drop.lostTokens} tokens) in ${session.id} after mid-session system prompt rewrite`,
        )
      }
    }
  })

  // 5. Immediate scope-respecting flush + cleanup on agent and session disposal
  const cleanupSession = (sessionId: string): void => {
    const snap = ledger.peek(sessionId)
    if (snap !== undefined) ledgerStore?.enqueue(snap)
    ledger.delete(sessionId)
    inFlightCompactions.delete(sessionId)
  }
  ctx.on('agent/disposed', ({ agent }: { agent: Agent }) => {
    cleanupSession(agent.session.id)
  })
  ctx.on('session/disposed', (session: Session) => {
    cleanupSession(session.id)
  })

  // 6. Zero-prompt-bloat human slash command (/token-guard), load-order & HMR safe via ctx.inject
  const buildCommandDefinition = (): CommandDefinition => ({
    name: 'token-guard',
    description:
      'Inspect session token pressure, generate BI savings reports, or trigger prune/compact (status | report [html|json|csv] | prune | compact | reset)',
    input: {
      hint: '[status | report [html|json|csv] | prune | compact | reset]',
    },
    recordInput: false,
    handler: async (inv: CommandInvocation): Promise<CommandResult> => {
      const tokens = inv.rawInput.trim().toLowerCase().split(/\s+/u).filter(Boolean)
      const sub = tokens[0] || 'status'
      const session = inv.agent.session
      const stats = ledger.getOrCreate(session.id)
      const { ceiling } = effectiveBudgets(session, config)

      if (sub === 'status') {
        const measured = getTokenMeter()?.measure(session)?.totalTokens
        return {
          kind: 'success',
          text: formatStatusReport(stats, ceiling, measured),
        }
      }

      if (sub === 'report') {
        const fmtArg = tokens[1] ?? 'html'
        if (fmtArg !== 'html' && fmtArg !== 'json' && fmtArg !== 'csv') {
          return {
            kind: 'error',
            text: '[dsh-token-governor] Unknown report format. Usage: /token-guard report [html | json | csv]',
          }
        }
        try {
          if (ledgerStore !== undefined) {
            ledgerStore.enqueue(stats)
            await ledgerStore.flush()
          }
          const report = await buildBiReport({
            ledgerPath: resolvedLedgerPath,
            liveSnapshots: ledger.snapshotAll(),
            pricing,
          })
          const outPath = join(resolveDefaultReportDir(), `bi-report.${fmtArg}`)
          const body =
            fmtArg === 'html'
              ? renderBiHtml(report, {
                  defaultLocale: config.dashboardDefaultLocale,
                  pageSize: config.dashboardPageSize,
                  pluginVersion: PLUGIN_VERSION,
                })
              : fmtArg === 'csv'
                ? renderBiCsv(report)
                : `${JSON.stringify(report, null, 2)}\n`
          await writeFileSafeAtomic(outPath, body)
          const deltaLabel =
            report.comparison.avgTokensPerCallDeltaPct !== null
              ? `${report.comparison.avgTokensPerCallDeltaPct > 0 ? '+' : ''}${report.comparison.avgTokensPerCallDeltaPct}%`
              : 'baseline collecting'
          return {
            kind: 'success',
            text: [
              `[dsh-token-governor] BI report generated (${fmtArg.toUpperCase()}) -> ${outPath}`,
              `- Sessions     : ${report.overall.sessions} (${report.before.sessions} baseline / ${report.after.sessions} governed) | ${report.overall.calls.toLocaleString('en-US')} calls`,
              `- Avg Tok/Call : ${report.before.avgTokensPerCall.toLocaleString('en-US')} -> ${report.after.avgTokensPerCall.toLocaleString('en-US')} (${deltaLabel})`,
              `- KV Cache Hit : ${report.before.cacheHitRate}% -> ${report.after.cacheHitRate}%`,
              `- Saved Tokens : ~${report.savingsBreakdown.totalCompoundedTokens.toLocaleString('en-US')} compounded tok (est. CNY ${report.after.estSavedCny.toFixed(2)} / $${report.after.estSavedUsd.toFixed(4)})`,
            ].join('\n'),
          }
        } catch (err) {
          return {
            kind: 'error',
            text: `[dsh-token-governor] Report generation failed: ${err instanceof Error ? err.message : String(err)}`,
          }
        }
      }

      if (sub === 'reset') {
        const fresh = ledger.reset(session.id)
        const measured = getTokenMeter()?.measure(session)?.totalTokens
        return {
          kind: 'success',
          text: `[dsh-token-governor] Telemetry counters reset.\n${formatStatusReport(fresh, ceiling, measured)}`,
        }
      }

      if (sub === 'prune') {
        if (!config.enabled) {
          return {
            kind: 'error',
            text: '[dsh-token-governor] Governor is disabled (enabled: false).',
          }
        }
        if (getPruner() === undefined && typeof (session as { append?: unknown }).append !== 'function') {
          return {
            kind: 'error',
            text: '[dsh-token-governor] Neither toolResultPruner nor session.append is available in this profile.',
          }
        }
        // DSH V4 session logs forbid appending tool/result replacements outside an open turn;
        // arming pendingManualPrunes runs pruneSession safely on the very next open-turn pre-step.
        pendingManualPrunes.add(session)
        return {
          kind: 'success',
          text: '[dsh-token-governor] Armed deterministic tool-result prune for the next turn step.',
        }
      }

      if (sub === 'compact') {
        if (inv.agent.status === 'running' || inFlightCompactions.has(session.id)) {
          return {
            kind: 'error',
            text: '[dsh-token-governor] Session is currently running a turn or compaction; retry /token-guard compact when idle.',
          }
        }
        const compaction = getCompaction()
        if (compaction?.compactNow === undefined) {
          return {
            kind: 'error',
            text: '[dsh-token-governor] compaction.compactNow service is not mounted in this profile.',
          }
        }
        inFlightCompactions.add(session.id)
        try {
          const res = await compaction.compactNow(inv.agent, inv.signal, inv.commandId)
          if (res === null) {
            return { kind: 'success', text: '[dsh-token-governor] No compactable history span available.' }
          }
          ledger.recordProactiveCompaction(session.id, res.shadowedTokenCount)
          ledgerStore?.enqueue(ledger.getOrCreate(session.id))
          return {
            kind: 'success',
            text: `[dsh-token-governor] Compacted ${res.shadowedTokenCount.toLocaleString('en-US')} surface tokens.`,
          }
        } catch (err) {
          return {
            kind: 'error',
            text: `[dsh-token-governor] Compaction failed: ${err instanceof Error ? err.message : String(err)}`,
          }
        } finally {
          inFlightCompactions.delete(session.id)
        }
      }

      return {
        kind: 'error',
        text: '[dsh-token-governor] Unknown subcommand. Usage: /token-guard [status | report [html|json|csv] | prune | compact | reset]',
      }
    },
  })

  ctx.inject(['commands'], (innerCtx) => {
    const cmdRuntime = (innerCtx as { commands?: MinimalCommandRuntime }).commands
    if (cmdRuntime?.register !== undefined) {
      const dispose = cmdRuntime.register(buildCommandDefinition())
      innerCtx.effect(() => () => dispose())
    }
  })

  // 7. Live BI Panel API: shared single-flight cache serving both Electron IPC (ctx.connection.fetch) and Web HTTP (ctx.webServer)
  const REPORT_CACHE_TTL_MS = 15_000
  let cachedReport: { report: Awaited<ReturnType<typeof buildBiReport>>; expiresAt: number } | undefined
  let inFlightReport: Promise<Awaited<ReturnType<typeof buildBiReport>>> | undefined

  const loadLiveReport = (): Promise<Awaited<ReturnType<typeof buildBiReport>>> => {
    const now = Date.now()
    if (cachedReport !== undefined && cachedReport.expiresAt > now) {
      return Promise.resolve(cachedReport.report)
    }
    if (inFlightReport !== undefined) return inFlightReport
    inFlightReport = (async () => {
      await ledgerStore?.flush()
      const report = await buildBiReport({
        ledgerPath: resolvedLedgerPath,
        liveSnapshots: ledger.snapshotAll(),
        pricing,
      })
      cachedReport = { report, expiresAt: Date.now() + REPORT_CACHE_TTL_MS }
      return report
    })().finally(() => {
      inFlightReport = undefined
    })
    return inFlightReport
  }

  const buildSummaryPayload = async () => {
    const companions = detectCompanionPlugins()
    return {
      ...(await loadLiveReport()),
      pluginVersion: PLUGIN_VERSION,
      runtimeDiagnostics: {
        services: {
          tokenMeter: Boolean(getTokenMeter()),
          compaction: Boolean(getCompaction()),
          toolResultPruner: Boolean(getPruner()),
          spillStore: Boolean(getSpillStore()),
        },
        coopMode: {
          tokenStride: companions.tokenStride,
          anchoredPreset: companions.anchoredPreset,
          readDedupDeferred: Boolean(config.cooperateWithTokenStride && companions.tokenStride),
        },
        compactionErrors,
      },
      uiConfig: {
        defaultLocale: config.dashboardDefaultLocale,
        pageSize: config.dashboardPageSize,
      },
    }
  }

  // 7a. Official DSH 0.3 authenticated Fetch route (/api/dsh-token-governor) — works over Electron Desktop IPC AND dsh web HTTP.
  ctx.inject(['connection'], (connCtx) => {
    const conn = (connCtx as { connection?: MinimalConnectionHandle }).connection
    if (typeof conn?.fetch?.register !== 'function') return
    connCtx.effect(
      () =>
        conn.fetch!.register({
          path: '/api/dsh-token-governor',
          methods: ['GET'],
          requestBody: 'none',
          fetch: async (request: Request): Promise<Response> => {
            try {
              const url = new URL(request.url, 'http://localhost')
              const fmt = url.searchParams.get('format')
              if (fmt === 'csv') {
                return new Response(renderBiCsv(await loadLiveReport()), {
                  status: 200,
                  headers: {
                    'content-type': 'text/csv; charset=utf-8',
                    'content-disposition': 'attachment; filename="dsh-token-governor-bi.csv"',
                    'cache-control': 'no-store',
                    'x-content-type-options': 'nosniff',
                  },
                })
              }
              if (fmt === 'html') {
                const nonce = randomUUID().replace(/-/gu, '')
                return new Response(
                  renderBiHtml(await loadLiveReport(), {
                    scriptNonce: nonce,
                    defaultLocale: config.dashboardDefaultLocale,
                    pageSize: config.dashboardPageSize,
                    pluginVersion: PLUGIN_VERSION,
                  }),
                  {
                    status: 200,
                    headers: {
                      'content-type': 'text/html; charset=utf-8',
                      'cache-control': 'no-store',
                      'x-content-type-options': 'nosniff',
                      'content-security-policy': `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; img-src data:; connect-src 'self'; frame-ancestors 'none'`,
                    },
                  },
                )
              }
              return new Response(JSON.stringify(await buildSummaryPayload()), {
                status: 200,
                headers: {
                  'content-type': 'application/json; charset=utf-8',
                  'cache-control': 'no-store',
                  'x-content-type-options': 'nosniff',
                },
              })
            } catch (err) {
              logWarn(
                ctx,
                `dsh-token-governor: /api/dsh-token-governor failed: ${err instanceof Error ? err.message : String(err)}`,
              )
              return new Response(JSON.stringify({ error: 'Internal Server Error' }), {
                status: 500,
                headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
              })
            }
          },
        }),
      'dsh-token-governor: connection fetch route',
    )
  })

  // 7b. Direct browser HTTP routes (/token-governor) when ctx.webServer is mounted.
  ctx.inject(['webServer'], (webCtx) => {
    const webServer = (webCtx as { webServer?: MinimalWebServer }).webServer
    if (webServer?.register === undefined) return

    const LOOPBACK_RE = /^(?:127\.\d+\.\d+\.\d+|::1|::ffff:127\.\d+\.\d+\.\d+)$/u

    const authorize = (req: IncomingMessage, res: ServerResponse): boolean => {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.statusCode = 405
        res.end('Method Not Allowed')
        return false
      }
      const conn = webCtx.get?.('connection') as MinimalConnectionHandle | undefined
      if (typeof conn?.requestRejection === 'function') {
        const rej = conn.requestRejection({ headers: req.headers, method: req.method, url: req.url })
        if (rej !== undefined && rej !== null) {
          res.statusCode = typeof rej === 'number' ? rej : rej.status
          res.end(typeof rej === 'number' ? 'Unauthorized' : (rej.message ?? 'Unauthorized'))
          return false
        }
        return true
      }
      // Local loopback fallback when connection.requestRejection is absent:
      // strictly require loopback peer, loopback Host header (blocks DNS rebinding & reverse proxies),
      // absence of proxy forwarding headers, and non-cross-site origin.
      const peer = req.socket?.remoteAddress
      if (typeof peer !== 'string' || !LOOPBACK_RE.test(peer)) {
        res.statusCode = 403
        res.end('Forbidden: loopback access only')
        return false
      }
      if (req.headers['x-forwarded-for'] !== undefined || req.headers.forwarded !== undefined) {
        res.statusCode = 403
        res.end('Forbidden: proxied requests require connection authentication')
        return false
      }
      const hostHeader = typeof req.headers.host === 'string' ? req.headers.host.trim() : ''
      if (!/^(?:127\.\d+\.\d+\.\d+|localhost|\[::1\])(?::\d+)?$/iu.test(hostHeader)) {
        res.statusCode = 403
        res.end('Forbidden: loopback host required')
        return false
      }
      if (req.headers['sec-fetch-site'] === 'cross-site') {
        res.statusCode = 403
        res.end('Forbidden: cross-site request')
        return false
      }
      const origin = req.headers.origin
      if (typeof origin === 'string' && origin.length > 0) {
        try {
          const parsed = new URL(origin)
          if (parsed.protocol !== 'dsh-app:' && parsed.host !== hostHeader) {
            res.statusCode = 403
            res.end('Forbidden: cross-origin request')
            return false
          }
        } catch {
          res.statusCode = 403
          res.end('Forbidden: invalid origin')
          return false
        }
      }
      return true
    }

    const wrapHandler = (
      fn: (req: IncomingMessage, res: ServerResponse) => Promise<void>,
    ): ((req: IncomingMessage, res: ServerResponse) => Promise<void>) => {
      return async (req, res) => {
        if (!authorize(req, res)) return
        try {
          await fn(req, res)
        } catch (err) {
          logWarn(ctx, `dsh-token-governor: web route ${req.url ?? ''} failed: ${err instanceof Error ? err.message : String(err)}`)
          if (!res.headersSent) {
            res.statusCode = 500
            res.end('Internal Server Error')
          }
        }
      }
    }

    const disposers = [
      webServer.register({
        kind: 'exact',
        path: '/token-governor',
        handler: wrapHandler(async (req, res) => {
          const nonce = randomUUID().replace(/-/gu, '')
          res.statusCode = 200
          res.setHeader('Content-Type', 'text/html; charset=utf-8')
          res.setHeader('Cache-Control', 'no-store')
          res.setHeader('X-Content-Type-Options', 'nosniff')
          res.setHeader(
            'Content-Security-Policy',
            `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; img-src data:; connect-src 'self'; frame-ancestors 'none'`,
          )
          if (req.method === 'HEAD') {
            res.end()
            return
          }
          res.end(
            renderBiHtml(await loadLiveReport(), {
              scriptNonce: nonce,
              defaultLocale: config.dashboardDefaultLocale,
              pageSize: config.dashboardPageSize,
              pluginVersion: PLUGIN_VERSION,
            }),
          )
        }),
      }),
      webServer.register({
        kind: 'exact',
        path: '/token-governor/api/summary',
        handler: wrapHandler(async (req, res) => {
          res.statusCode = 200
          res.setHeader('Content-Type', 'application/json; charset=utf-8')
          res.setHeader('Cache-Control', 'no-store')
          res.setHeader('X-Content-Type-Options', 'nosniff')
          if (req.method === 'HEAD') {
            res.end()
            return
          }
          res.end(JSON.stringify(await buildSummaryPayload()))
        }),
      }),
      webServer.register({
        kind: 'exact',
        path: '/token-governor/api/export.csv',
        handler: wrapHandler(async (req, res) => {
          res.statusCode = 200
          res.setHeader('Content-Type', 'text/csv; charset=utf-8')
          res.setHeader('Content-Disposition', 'attachment; filename="dsh-token-governor-bi.csv"')
          res.setHeader('Cache-Control', 'no-store')
          res.setHeader('X-Content-Type-Options', 'nosniff')
          if (req.method === 'HEAD') {
            res.end()
            return
          }
          res.end(renderBiCsv(await loadLiveReport()))
        }),
      }),
    ]

    webCtx.effect(() => () => {
      for (const dispose of disposers) dispose()
      cachedReport = undefined
    })
  })

  ctx.effect(() => () => {
    for (const s of ledger.snapshotAll()) {
      ledgerStore?.enqueue(s)
    }
    ledger.clear()
    inFlightCompactions.clear()
  })
}
