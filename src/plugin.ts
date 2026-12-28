import { createHash, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, ModelSelection, PreStepDecision } from '@deepseek-ai/dsh-agent'
import type { CommandDefinition, CommandInvocation, CommandResult } from '@deepseek-ai/dsh-commands'
import type { MessageId, ReasoningEffortId, UserMessage } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import type { PostToolDecision, PreToolDecision, ToolExecution, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import { buildBiReport, renderBiCsv, renderBiHtml, type PricingConfig } from './bi.js'
import { type Config, assertValidConfig, resolveContentGuardConfig, type EffortOverride } from './config.js'
import {
  buildSafeSummary,
  classifyModelFailure,
  createLocalRefusedFinishChunk,
  guardInputMessages,
  guardToolResult,
  GuardSummaryStore,
  isSafeProviderRequestId,
  LOCAL_INPUT_REJECT_MESSAGE,
  LOCAL_STREAM_BLOCK_MESSAGE,
  scanOutboundRequest,
  type MinimalFailureLike,
} from './content-guard.js'
import {
  compileContentGuardRules,
  createScanBudget,
  describeCompiledRules,
  scanText,
} from './content-guard-rules.js'
import {
  applySanitizeSelection,
  listSanitizeCandidates,
  MAX_SANITIZE_CANDIDATES,
  runLocalBisect,
  type SanitizePreview,
} from './session-sanitizer.js'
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

interface MinimalAgentTeamsService {
  isEnabled?(agent: Agent): boolean
  setEnabled?(agent: Agent, enabled: boolean, signal?: AbortSignal): Promise<void>
}

interface MinimalUserQuestionsService {
  ask?(request: {
    agent?: Agent
    signal?: AbortSignal
    timeoutMs?: number
    questions: readonly {
      id: string
      question: string
      header?: string
      multiSelect?: boolean
      options?: readonly { label: string; description?: string }[]
    }[]
  }): Promise<{ answers?: readonly { id: string; selected?: readonly string[]; custom?: string }[] }>
}

export interface FullPowerSessionEntry {
  enabled: boolean
  source: 'intent' | 'command' | 'config'
  updatedAt: number
}

const SHARED_FULL_POWER_SYMBOL = Symbol.for('dsh.harness.fullPowerSessions')
const MAX_SHARED_FULL_POWER_SESSIONS = 256
const TEAM_PROMPT_APPROVE_PREFIX = '开启团队模式'

export function getFullPowerStore(): Map<string, FullPowerSessionEntry> {
  const g = globalThis as Record<symbol, unknown>
  let store = g[SHARED_FULL_POWER_SYMBOL]
  if (!(store instanceof Map)) {
    store = new Map<string, FullPowerSessionEntry>()
    g[SHARED_FULL_POWER_SYMBOL] = store
  }
  return store as Map<string, FullPowerSessionEntry>
}

export function setSharedFullPower(
  sessionId: string,
  enabled: boolean,
  source: 'intent' | 'command' | 'config',
): void {
  const store = getFullPowerStore()
  const existing = store.get(sessionId)
  if (existing?.source === 'command' && source === 'intent') return
  if (store.has(sessionId)) store.delete(sessionId)
  while (store.size >= MAX_SHARED_FULL_POWER_SESSIONS) {
    const oldest = store.keys().next().value
    if (oldest === undefined) break
    store.delete(oldest)
  }
  store.set(sessionId, { enabled, source, updatedAt: Date.now() })
}

export function detectFullPowerIntent(text: string): boolean | undefined {
  const trimmed = text.trim().slice(0, 4096)
  if (trimmed.length === 0) return undefined
  const lower = trimmed.toLowerCase()
  const negations = [
    '不要满血',
    '不用满血',
    '无需满血',
    '别用满血',
    '别开满血',
    '非满血',
    'not full power',
    'not full-power',
    'without full power',
    'avoid full power',
  ]
  if (negations.some((p) => lower.includes(p))) return undefined

  const disables = [
    '退出满血',
    '关闭满血',
    '取消满血',
    '停止满血',
    '回到标准模式',
    '切换标准模式',
    '省流模式',
    '切回省流',
    '省流',
    'standard mode',
    '省token模式',
    '省 token 模式',
    'disable full power',
    'exit full power',
    'normal mode',
  ]
  if (disables.some((p) => lower.includes(p))) return false

  const enables = [
    '满血模式',
    '开启满血',
    '满血运行',
    '进入满血',
    '切到满血',
    '无限token',
    '无限 token',
    '不计token',
    '不计 token',
    '不计成本',
    '不省token',
    '不省 token',
    '许愿模式',
    '极致质量',
    'full power',
    'full-power',
    'fullpower',
    'unlimited token',
    'max quality mode',
    'turbo mode',
    '满血',
  ]
  if (enables.some((p) => lower.includes(p))) return true
  return undefined
}

/**
 * Pure full-power budget resolution. Root and subagent ceilings are relaxed independently:
 * `maxContextTokens === 0` disables root compaction without blocking subagent relaxation,
 * and `subagentMaxContextTokens === 0` likewise disables subagent relaxation only.
 * Non-full-power calls return the original config object unchanged.
 */
export function resolveEffectiveConfig(config: Config, fullPower: boolean): Config {
  if (!fullPower) return config
  const maxContextTokens =
    config.maxContextTokens > 0 ? Math.max(config.maxContextTokens, 220_000) : config.maxContextTokens
  const retainRecentTokens =
    config.maxContextTokens > 0
      ? Math.min(Math.max(config.retainRecentTokens, 80_000), maxContextTokens - 1)
      : config.retainRecentTokens
  const subagentMaxContextTokens =
    config.subagentMaxContextTokens > 0
      ? Math.max(config.subagentMaxContextTokens, 160_000)
      : config.subagentMaxContextTokens
  return { ...config, maxContextTokens, retainRecentTokens, subagentMaxContextTokens }
}

function extractUserMessagesText(messages: readonly UserMessage[]): string {
  const parts: string[] = []
  for (const msg of messages) {
    const srcKind = (msg as { source?: { kind?: string } }).source?.kind
    if (srcKind !== undefined && srcKind !== 'user') continue
    if (!Array.isArray(msg.content)) continue
    for (const block of msg.content) {
      if (block?.type === 'text' && typeof block.text === 'string') parts.push(block.text)
    }
  }
  return parts.join('\n').trim().slice(0, 4096)
}

export function shouldSuggestTeamMode(messages: readonly UserMessage[]): boolean {
  const text = extractUserMessagesText(messages)
  if (text.length === 0) return false
  const lower = text.toLowerCase()
  const declineCues = ['不要团队', '不用团队', '无需团队', '不用开团队', 'no team', 'without team', 'single agent']
  if (declineCues.some((c) => lower.includes(c))) return false
  const parallelCues = [
    '并行',
    '多模块',
    '各个插件',
    '所有插件',
    '全面重构',
    '智能体团队',
    '子智能体',
    '子代理',
    '协同',
    'parallel',
    'multi-module',
    'across plugins',
    'agent team',
    'subagent',
  ]
  if (!parallelCues.some((c) => lower.includes(c))) return false
  const bulletCount = (text.match(/(?:^|\n)\s*(?:\d+\.|[-*])\s+/gu) ?? []).length
  return Buffer.byteLength(text, 'utf8') >= 45 || bulletCount >= 2
}

export function validateSubagentToolArgs(
  exec: Pick<ToolExecution, 'name'> & { arguments?: unknown; args?: unknown; input?: unknown },
): string | undefined {
  if (exec.name !== 'subagent' && exec.name !== 'subagent_fork') return undefined
  const raw = exec.arguments ?? exec.args ?? exec.input
  if (raw === null || raw === undefined || typeof raw !== 'object') return undefined
  const rec = raw as Record<string, unknown>
  const hasEffort = typeof rec.reasoning_effort === 'string' && rec.reasoning_effort.trim().length > 0
  const hasModel = typeof rec.model === 'string' && rec.model.trim().length > 0
  const hasProvider = typeof rec.provider === 'string' && rec.provider.trim().length > 0
  if (hasEffort && (!hasProvider || !hasModel)) {
    return '[Context Governor] Invalid subagent arguments: `reasoning_effort` requires both explicit `provider` and `model` verified from `list_subagent_models`. Retry without `reasoning_effort` to inherit defaults, or supply all three.'
  }
  if (hasModel && !hasProvider) {
    return '[Context Governor] Invalid subagent arguments: `model` requires an explicit `provider` from `list_subagent_models`. Call `list_subagent_models` or omit both overrides.'
  }
  return undefined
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
  capUndefined = false,
): ReasoningEffortId | undefined {
  if (target === 'inherit') return undefined
  const tgtRank = effortRank(target)
  if (tgtRank === undefined) return undefined
  let curRank = effortRank(current)
  if (curRank === undefined) {
    if (!capUndefined) return undefined
    if (supportedEfforts !== undefined && supportedEfforts.length > 0) {
      let maxRank = -1
      for (const item of supportedEfforts) {
        const r = effortRank(String(item.id))
        if (r !== undefined && r > maxRank) maxRank = r
      }
      if (maxRank <= tgtRank) return undefined
      curRank = maxRank
    } else {
      return tgtRank < EFFORT_RANK.max! ? (target as ReasoningEffortId) : undefined
    }
  }
  if (curRank <= tgtRank) return undefined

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
  llm: MinimalLlmRuntime | undefined,
  agent: Agent,
  target: EffortOverride,
  ledger: TelemetryLedger,
  signal?: AbortSignal,
  capUndefined = false,
): Promise<{ provider: string; model: string; previousEffort: ReasoningEffortId | undefined; appliedEffort: ReasoningEffortId } | undefined> {
  if (target === 'inherit') return undefined
  const modelApi = (agent as { model?: { current?(): Readonly<ModelSelection> | undefined; select?(sel: Readonly<ModelSelection>): void } }).model
  if (modelApi?.current === undefined || modelApi.select === undefined) return undefined

  const current = modelApi.current()
  if (current === undefined || !current.provider || !current.model) return undefined

  let info: MinimalLlmModelInfo | undefined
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
    capUndefined,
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

export function resolveRequestId(rawHeader: unknown): string {
  return typeof rawHeader === 'string' && /^[A-Za-z0-9._-]{1,64}$/u.test(rawHeader) ? rawHeader : randomUUID()
}

type ReportResponseFormat = 'html' | 'csv' | 'json'

interface HttpResponseSpec {
  readonly status: number
  readonly headers: Readonly<Record<string, string>>
  readonly body?: string | undefined
}

const withNoStoreHeaders = (requestId: string, headers: Record<string, string>): Record<string, string> => ({
  ...headers,
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'x-request-id': requestId,
})

const jsonResponseHeaders = (requestId: string): Record<string, string> =>
  withNoStoreHeaders(requestId, { 'content-type': 'application/json; charset=utf-8' })

const csvResponseHeaders = (requestId: string): Record<string, string> =>
  withNoStoreHeaders(requestId, {
    'content-type': 'text/csv; charset=utf-8',
    'content-disposition': 'attachment; filename="dsh-token-governor-bi.csv"',
  })

const htmlResponseHeaders = (requestId: string, nonce: string): Record<string, string> =>
  withNoStoreHeaders(requestId, {
    'content-type': 'text/html; charset=utf-8',
    'content-security-policy': `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; img-src data:; connect-src 'self'; frame-ancestors 'none'`,
  })

const jsonResponseSpec = (requestId: string, payload: unknown, status = 200): HttpResponseSpec => ({
  status,
  headers: jsonResponseHeaders(requestId),
  body: JSON.stringify(payload),
})

const errorResponseSpec = (requestId: string): HttpResponseSpec =>
  jsonResponseSpec(requestId, { error: 'Internal Server Error', code: 'report_failed', requestId }, 500)

const textResponseSpec = (requestId: string, status: number, body: string): HttpResponseSpec => ({
  status,
  headers: withNoStoreHeaders(requestId, { 'content-type': 'text/plain; charset=utf-8' }),
  body,
})

const toFetchResponse = (spec: HttpResponseSpec): Response =>
  new Response(spec.body ?? null, { status: spec.status, headers: spec.headers })

function isExplicitSystemRewrite(event: SessionEvent): boolean {
  const op = (event as { surfaceOp?: unknown }).surfaceOp
  if (op !== undefined && op !== 'append') return true
  const reset = (event.data as { message?: { source?: { reset?: boolean } } } | undefined)?.message?.source?.reset
  return reset === true
}

export function apply(ctx: Context, config: Config): void {
  assertValidConfig(config)

  const ledger = new TelemetryLedger(config.maxTrackedSessions)
  const cgConfig = resolveContentGuardConfig(config)
  const guardActive = config.enabled && cgConfig.enabled
  const compiledGuard = guardActive ? compileContentGuardRules(cgConfig) : undefined
  const guardConfigGen = 1
  const guardSummaries = new GuardSummaryStore(config.maxTrackedSessions)
  const sanitizePreviews = new Map<string, SanitizePreview>()
  const handledRefusalAttempts = new Set<string>()
  const guardRuntimeState = {
    requestErrorObserved: false,
    retryOrderVerified: false,
    replaceVerified: false,
    lastErrorCode: null as string | null,
  }
  let reportEpoch = 0
  let cachedReport: { report: Awaited<ReturnType<typeof buildBiReport>>; expiresAt: number } | undefined
  let inFlightReport: Promise<Awaited<ReturnType<typeof buildBiReport>>> | undefined

  const invalidateReportCache = (): void => {
    reportEpoch += 1
    cachedReport = undefined
  }

  const formatSafeRouteErr = (err: unknown): string => {
    const raw = err instanceof Error ? err.message : String(err)
    if (compiledGuard === undefined) return raw
    const scan = scanText(compiledGuard, raw, createScanBudget())
    return scan.ok && scan.action === 'allow' ? raw : '[redacted-error]'
  }

  const recordGuardEvent = (
    sessionId: string,
    field: 'blockedInputs' | 'redactedResults' | 'blockedResults' | 'blockedRequests' | 'upstreamRefusals' | 'retriesStopped' | 'sanitizedNodes' | 'incompleteScans',
    delta = 1,
    summary?: ReturnType<typeof buildSafeSummary>,
  ): void => {
    ledger.recordContentGuard(sessionId, field, delta)
    if (summary !== undefined) guardSummaries.record(sessionId, summary)
    const snap = ledger.peek(sessionId)
    if (snap !== undefined) ledgerStore?.enqueue(snap)
    invalidateReportCache()
  }

  const saveSanitizePreview = (sessionId: string, preview: SanitizePreview): void => {
    sanitizePreviews.delete(sessionId)
    if (sanitizePreviews.size >= config.maxTrackedSessions) {
      const oldest = sanitizePreviews.keys().next().value
      if (oldest !== undefined) sanitizePreviews.delete(oldest)
    }
    sanitizePreviews.set(sessionId, preview)
  }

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
  const cappedSubagents = new WeakSet<Session>()
  const teamPromptedSessions = new WeakSet<Session>()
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

  const resolveService = <T>(key: string, agent?: Agent): T | undefined => {
    try {
      const scoped = (agent as { ctx?: { get?: (k: string) => unknown } } | undefined)?.ctx?.get?.(key)
      if (scoped !== undefined) return scoped as T
    } catch {
      // Fall back to host context when agent scope is unavailable.
    }
    return ctx.get?.(key) as T | undefined
  }
  const getTokenMeter = (agent?: Agent): MinimalTokenMeter | undefined =>
    resolveService<MinimalTokenMeter>('tokenMeter', agent)
  const getPruner = (agent?: Agent): MinimalToolResultPruner | undefined =>
    resolveService<MinimalToolResultPruner>('toolResultPruner', agent)
  const getCompaction = (agent?: Agent): FullCompactionEngine | undefined =>
    resolveService<FullCompactionEngine>('compaction', agent)
  const getSpillStore = (agent?: Agent): MinimalSpillStore | undefined =>
    resolveService<MinimalSpillStore>('spillStore', agent)
  const getLlm = (agent?: Agent): MinimalLlmRuntime | undefined =>
    resolveService<MinimalLlmRuntime>('llm', agent)
  const getAgentTeams = (agent?: Agent): MinimalAgentTeamsService | undefined =>
    resolveService<MinimalAgentTeamsService>('agentTeams', agent)
  const getUserQuestions = (agent?: Agent): MinimalUserQuestionsService | undefined =>
    resolveService<MinimalUserQuestionsService>('userQuestions', agent)

  // Sticky scoped-service observations: an isolated agent.ctx may have more services than root ctx,
  // and later agents without those services must not turn a previously observed true back into false.
  const observedScopedServices = { tokenMeter: false, compaction: false, toolResultPruner: false, spillStore: false }
  let lastScopedAgent: WeakRef<Agent> | undefined
  const observeScopedServices = (agent: Agent): void => {
    lastScopedAgent = new WeakRef(agent)
    if (getTokenMeter(agent) !== undefined) observedScopedServices.tokenMeter = true
    if (getCompaction(agent) !== undefined) observedScopedServices.compaction = true
    if (getPruner(agent) !== undefined) observedScopedServices.toolResultPruner = true
    if (getSpillStore(agent) !== undefined) observedScopedServices.spillStore = true
  }

  /**
   * Resolve the effective Full-Power state with precedence: command > policy on/off > intent >
   * parentSession inheritance > default false, and mirror derived state into the shared Map as
   * source 'config' so token-stride / anchored-preset stay aligned.
   *
   * Only 'command' and (under auto) 'intent' entries are authoritative and never overwritten here;
   * a 'config' entry is derived state and is corrected when stale. Policy on/off always yields a
   * 'config' entry unless a command override is present; parent inheritance always does, including
   * inherited false. Under auto with no intent/parent a missing entry stays absent (default false).
   */
  const syncFullPowerState = (session: Session): boolean => {
    const store = getFullPowerStore()
    const own = store.get(session.id)
    if (own?.source === 'command') return own.enabled

    const parentRaw = (session.header as { parentSession?: unknown } | undefined)?.parentSession
    const parentId = typeof parentRaw === 'string' && parentRaw.length > 0 ? parentRaw : undefined

    let active: boolean
    let derived = false
    if (config.fullPowerMode === 'on') {
      active = true
      derived = true
    } else if (config.fullPowerMode === 'off') {
      active = false
      derived = true
    } else if (own?.source === 'intent') {
      // 'auto' + explicit intent is authoritative; never replace it with a derived 'config' entry.
      return own.enabled
    } else if (parentId !== undefined) {
      active = Boolean(store.get(parentId)?.enabled)
      derived = true
    } else if (own !== undefined) {
      // 'auto' without intent/parent: a leftover 'config' entry is derived state, not an override.
      active = false
    } else {
      return false
    }

    const alreadySynced = own?.source === 'config' && own.enabled === active
    // Policy on/off and parent inheritance always mirror a 'config' entry (updatedAt may refresh);
    // under auto, only repair a stale derived 'config' entry without clobbering intent/command.
    if (derived || !alreadySynced) setSharedFullPower(session.id, active, 'config')
    return active
  }

  const isFullPowerActive = (session: Session): boolean => {
    const store = getFullPowerStore()
    const own = store.get(session.id)
    if (own?.source === 'command') return own.enabled
    if (config.fullPowerMode === 'on') return true
    if (config.fullPowerMode === 'off') return false
    if (own !== undefined) return own.enabled
    const parentId = (session.header as { parentSession?: string } | undefined)?.parentSession
    if (typeof parentId === 'string' && parentId.length > 0) {
      return Boolean(store.get(parentId)?.enabled)
    }
    return false
  }

  const effectiveSubagentEffort = (session: Session): EffortOverride => {
    if (config.subagentReasoningEffort === 'inherit') return 'inherit'
    return isFullPowerActive(session) ? 'high' : config.subagentReasoningEffort
  }

  // 1. Subagent reasoningEffort capping on agent/created + defensive pre-execute subagent validation
  ctx.on('agent/created', async ({ agent, signal }: { agent: Agent; signal?: AbortSignal }): Promise<undefined> => {
    observeScopedServices(agent)
    sessionAgents.set(agent.session, agent)
    if (config.enabled) syncFullPowerState(agent.session)
    const subagent = isSubagentSession(agent.session)
    if (subagent) ledger.getOrCreate(agent.session.id).isSubagent = true
    if (!config.enabled || !subagent) return undefined
    cappedSubagents.add(agent.session)
    await applyAgentEffortCap(getLlm(agent), agent, effectiveSubagentEffort(agent.session), ledger, signal, true)
    return undefined
  })

  ctx.on('tools/pre-execute', async (exec: ToolExecution, next: () => Promise<PreToolDecision>): Promise<PreToolDecision> => {
    if (config.enabled) {
      const denyReason = validateSubagentToolArgs(exec)
      if (denyReason !== undefined) {
        logWarn(ctx, `dsh-token-governor: blocked invalid ${exec.name} override arguments cleanly`)
        return { kind: 'deny', reason: denyReason }
      }
    }
    return next()
  })

  // 2. Real-time content safety redaction/blocking BEFORE dedup, slicing, or spillStore (tools/post-execute)
  ctx.on(
    'tools/post-execute',
    async (exec: ToolExecution, result: Readonly<ToolExecutionResult>, next: () => Promise<PostToolDecision>) => {
      let decision = await next()
      if (!config.enabled) return decision
      detectSpillReRead(exec)
      if (WRITE_MUTATION_TOOLS.has(exec.name)) {
        invalidateReadCacheForWrite(exec)
      }
      const session = exec.agent?.session
      const sessionId = session?.id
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

      // Guard tool outputs before exempt/child/dedup/slice/spillStore early exits so raw text never leaks to disk.
      let skipDedupForRedaction = false
      if (compiledGuard !== undefined) {
        const guarded = guardToolResult(compiledGuard, exec, result, decision)
        if (guarded.kind === 'incomplete') {
          if (sessionId !== undefined) {
            recordGuardEvent(
              sessionId,
              'incompleteScans',
              1,
              buildSafeSummary('tool', 'incomplete', guarded.matches, guarded.failureReason),
            )
            recordGuardEvent(sessionId, 'blockedResults', 1)
          }
          guardRuntimeState.lastErrorCode = guarded.failureReason ?? 'scan-incomplete'
          logWarn(ctx, `dsh-token-governor: blocked tool result due to incomplete safety scan (${guarded.failureReason ?? 'unknown'})`)
          return guarded.decision
        }
        if (guarded.kind === 'block') {
          if (sessionId !== undefined) {
            recordGuardEvent(
              sessionId,
              'blockedResults',
              1,
              buildSafeSummary('tool', 'block', guarded.matches),
            )
          }
          logWarn(ctx, `dsh-token-governor: blocked tool result matching content guard policy`)
          return guarded.decision
        }
        if (guarded.kind === 'redact') {
          skipDedupForRedaction = true
          decision = guarded.decision
          if (sessionId !== undefined) {
            recordGuardEvent(
              sessionId,
              'redactedResults',
              1,
              buildSafeSummary('tool', 'redact', guarded.matches),
            )
          }
        }
      }

      if (exec.parent !== undefined || exemptSet.has(exec.name)) {
        return decision
      }
      if (decision.kind !== 'accept' || Object.hasOwn(decision, 'value') || decision.value !== undefined) {
        return decision
      }

      const sourceBlocks = decision.content ?? result.content
      const coopStride = config.cooperateWithTokenStride && detectCompanionPlugins().tokenStride
      const fullPower = session !== undefined ? isFullPowerActive(session) : false

      // 2a. Same-session identical `read` deduplication (deferred automatically when redacted, dsh-token-stride, or Full-Power).
      if (exec.name === 'read' && config.deduplicateReads && !skipDedupForRedaction && !coopStride && !fullPower && session !== undefined) {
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
      // Full-Power relaxes thresholds 4x (min 80K chars); dsh-token-stride uses 40K safety-net ceiling.
      const isRead = exec.name === 'read'
      const rawBaseMax = isRead ? config.maxReadToolResultChars : config.maxToolResultChars
      if (rawBaseMax <= 0) return decision
      const tieredBase = coopStride ? Math.max(rawBaseMax, STRIDE_SAFETY_NET_CHARS) : rawBaseMax
      const baseMax = fullPower ? Math.max(tieredBase * 4, 80_000) : tieredBase

      const scale = toolSpillHealth.get(exec.name)?.scale ?? 1
      const effMax = Math.round(baseMax * scale)
      const effHead = isRead || fullPower
        ? Math.min(Math.round(effMax * 0.58), Math.max(1024, effMax - 2048))
        : Math.round(config.toolResultHeadChars * scale)
      const effTail = isRead || fullPower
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
          spillStore: getSpillStore(exec.agent),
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
          `dsh-token-governor: sliceToolResultContent failed for ${exec.name}: ${err instanceof Error ? err.name : 'error'}`,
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
      observeScopedServices(payload.agent)
      if (compiledGuard !== undefined && !payload.signal.aborted) {
        const preCheck = guardInputMessages(compiledGuard, payload.messages, payload.signal)
        if (!preCheck.ok || preCheck.action !== 'allow') {
          const sid = payload.agent.session.id
          if (!preCheck.ok) {
            recordGuardEvent(sid, 'incompleteScans', 1, buildSafeSummary('input', 'incomplete', preCheck.matches, preCheck.failureReason))
            guardRuntimeState.lastErrorCode = preCheck.failureReason ?? 'scan-incomplete'
          }
          recordGuardEvent(sid, 'blockedInputs', 1, preCheck.ok ? buildSafeSummary('input', 'block', preCheck.matches) : undefined)
          logWarn(ctx, LOCAL_INPUT_REJECT_MESSAGE)
          return { kind: 'reject' }
        }
      }
      const decision = await next()
      if (!config.enabled || decision.kind === 'reject' || payload.signal.aborted) return decision
      if (compiledGuard !== undefined) {
        const postCheck = guardInputMessages(compiledGuard, decision.messages, payload.signal)
        if (!postCheck.ok || postCheck.action !== 'allow') {
          const sid = payload.agent.session.id
          if (!postCheck.ok) {
            recordGuardEvent(sid, 'incompleteScans', 1, buildSafeSummary('input', 'incomplete', postCheck.matches, postCheck.failureReason))
            guardRuntimeState.lastErrorCode = postCheck.failureReason ?? 'scan-incomplete'
          }
          recordGuardEvent(sid, 'blockedInputs', 1, postCheck.ok ? buildSafeSummary('input', 'block', postCheck.matches) : undefined)
          logWarn(ctx, LOCAL_INPUT_REJECT_MESSAGE)
          return { kind: 'reject' }
        }
      }

      const { agent, turn, step, signal } = payload
      sessionAgents.set(agent.session, agent)
      syncFullPowerState(agent.session)

      // Match DSH AgentLoop: skip empty initial wakes and emptied continuation rounds so finished turns never resurrect.
      if (decision.messages.length === 0 && (step === 1 || payload.messages.length > 0)) {
        return decision
      }

      const stats = ledger.getOrCreate(agent.session.id)
      const isSub = isSubagentSession(agent.session)
      if (isSub) {
        stats.isSubagent = true
        if (!cappedSubagents.has(agent.session)) {
          cappedSubagents.add(agent.session)
          await applyAgentEffortCap(getLlm(agent), agent, effectiveSubagentEffort(agent.session), ledger, signal, true)
        }
      }

      const fullPower = isFullPowerActive(agent.session)

      // Request user permission via native DSH card before enabling Agent Team Mode on complex multi-module Step-1 tasks.
      if (
        !isSub &&
        step === 1 &&
        config.autoPromptTeamMode &&
        !teamPromptedSessions.has(agent.session)
      ) {
        const agentTeams = getAgentTeams(agent)
        const userQuestions = getUserQuestions(agent)
        if (
          agentTeams?.isEnabled?.(agent) === false &&
          typeof agentTeams.setEnabled === 'function' &&
          typeof userQuestions?.ask === 'function' &&
          shouldSuggestTeamMode(decision.messages)
        ) {
          teamPromptedSessions.add(agent.session)
          try {
            const ans = await userQuestions.ask({
              agent,
              signal,
              timeoutMs: 45_000,
              questions: [
                {
                  id: 'enable_team_mode',
                  header: '智能体团队协同 (高 Token 消耗提醒)',
                  question:
                    '检测到当前任务包含多模块/可并行子任务，而智能体团队模式（Agent Team）尚未开启。是否授权开启团队协同模式以提升并行效率？（注意：开启多智能体团队并行将显著增加 3x-5x Token 消耗）',
                  multiSelect: false,
                  options: [
                    {
                      label: '开启团队模式（知悉高 Token 消耗）',
                      description: '立即启用 team_task_* 协同任务板与并行子智能体编排',
                    },
                    {
                      label: '保持单主代理 + 按需委派（推荐省 Token）',
                      description: '暂不开启团队模式，维持低 Token 预算执行',
                    },
                  ],
                },
              ],
            })
            const chosen = ans?.answers?.[0]?.selected?.[0] ?? ''
            if (chosen.startsWith(TEAM_PROMPT_APPROVE_PREFIX)) {
              await agentTeams.setEnabled(agent, true, signal)
              teamModeEnabled.set(agent.session, true)
            }
          } catch {
            // Non-interactive environments (NO_PROVIDER, timeout, cancel) proceed quietly.
          }
        }
      }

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

      const stepConfig = resolveEffectiveConfig(config, fullPower)

      // Discrete watermark prune + balanced compaction inside the open turn (resolving scoped isolated services).
      await governPreStepCompaction(
        {
          tokenMeter: getTokenMeter(agent),
          toolResultPruner: getPruner(agent),
          compaction: getCompaction(agent),
          warn: (msg) => logWarn(ctx, msg),
          onSurfaceMutated: () => {
            sessionReadCache.delete(agent.session)
          },
          onCompactionError: () => {
            compactionErrors += 1
          },
        },
        agent,
        stepConfig,
        stats,
        inFlightCompactions,
        signal,
        {
          forcePrune,
          checkedGenerations: checkedCompactionGenerations,
        },
      )

      // Opt-in root turn reasoning step-down for subsequent steps (skipped completely in Full-Power mode).
      if (fullPower) {
        if (stepDownRestores.has(agent.session)) restoreStepDown(agent.session)
      } else if (
        !isSub &&
        config.stepDownAfterSteps > 0 &&
        step >= config.stepDownAfterSteps &&
        !stepDownRestores.has(agent.session)
      ) {
        const applied = await applyAgentEffortCap(getLlm(agent), agent, config.stepDownReasoningEffort, ledger, signal)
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
        const finalMessages = [...decision.messages, ...extraNotices]
        if (compiledGuard !== undefined) {
          const noticeCheck = guardInputMessages(compiledGuard, extraNotices, signal)
          if (!noticeCheck.ok || noticeCheck.action !== 'allow') {
            recordGuardEvent(agent.session.id, 'blockedInputs', 1, buildSafeSummary('input', noticeCheck.ok ? 'block' : 'incomplete', noticeCheck.matches, noticeCheck.failureReason))
            logWarn(ctx, LOCAL_INPUT_REJECT_MESSAGE)
            return { kind: 'reject' }
          }
        }
        return {
          ...decision,
          messages: finalMessages,
        }
      }

      return decision
    },
  )

  // 3b. Read-only outbound stream guard (never mutates deep-frozen GenerateOptions) & dual 0.3/0.4 stop-retry hooks
  if (compiledGuard !== undefined) {
    ctx.on(
      'llm/stream',
      async function* (genOptions: { sessionId?: string; signal?: AbortSignal }, next: () => AsyncIterable<unknown>) {
        const check = scanOutboundRequest(compiledGuard, genOptions, genOptions?.signal)
        if (!check.ok || check.action !== 'allow') {
          const sid = typeof genOptions?.sessionId === 'string' && genOptions.sessionId.length > 0 ? genOptions.sessionId : undefined
          if (sid !== undefined) {
            if (!check.ok) {
              recordGuardEvent(sid, 'incompleteScans', 1, buildSafeSummary('stream', 'incomplete', check.matches, check.failureReason))
              guardRuntimeState.lastErrorCode = check.failureReason ?? 'scan-incomplete'
            }
            recordGuardEvent(sid, 'blockedRequests', 1, check.ok ? buildSafeSummary('stream', 'block', check.matches) : undefined)
          }
          logWarn(ctx, `dsh-token-governor: outbound stream blocked locally (${check.ok ? 'policy-hit' : check.failureReason ?? 'incomplete'})`)
          yield createLocalRefusedFinishChunk()
          return
        }
        for await (const chunk of next()) {
          yield chunk
        }
      } as never,
      { global: true },
    )

    const handleFailureDecision = async <T>(
      agent: Agent | undefined,
      turn: number,
      step: number,
      attemptKey: string,
      failure: MinimalFailureLike | undefined,
      signal: AbortSignal | undefined,
      next: () => Promise<T>,
    ): Promise<T | undefined> => {
      guardRuntimeState.requestErrorObserved = true
      const classification = classifyModelFailure(failure, signal)
      if (classification.action !== 'stop') {
        return next()
      }
      const sid = agent?.session?.id
      const isLocalBlock = failure?.message === LOCAL_STREAM_BLOCK_MESSAGE
      if (handledRefusalAttempts.size >= 256) {
        const oldest = handledRefusalAttempts.keys().next().value
        if (oldest !== undefined) handledRefusalAttempts.delete(oldest)
      }
      const firstSeen = !handledRefusalAttempts.has(attemptKey)
      handledRefusalAttempts.add(attemptKey)
      if (firstSeen && sid !== undefined) {
        if (!isLocalBlock) {
          recordGuardEvent(sid, 'upstreamRefusals', 1, buildSafeSummary('upstream', 'stop-retry', [], classification.kind))
        }
        recordGuardEvent(sid, 'retriesStopped', 1)
      }
      const safeReqId = isSafeProviderRequestId(failure?.requestId) ?? 'unknown'
      logWarn(
        ctx,
        `dsh-token-governor: stopped retry after content refusal (kind=${classification.kind}, turn=${turn}, step=${step}, providerRequestId=${safeReqId})`,
      )
      return undefined
    }

    // DSH 0.3.x hook — prepend ahead of already-registered retry listeners.
    ctx.on(
      'agent/request-error',
      async (
        payload: { agent: Agent; turn: number; step: number; failure: MinimalFailureLike; signal: AbortSignal },
        next: () => Promise<{ kind: 'retry' } | undefined>,
      ) => {
        const key = `${payload.agent.session.id}:${payload.turn}:${payload.step}:${isSafeProviderRequestId(payload.failure?.requestId) ?? 'none'}`
        return handleFailureDecision(payload.agent, payload.turn, payload.step, key, payload.failure, payload.signal, next)
      },
      { global: true, prepend: true },
    )

    // DSH 0.4.x hook (replaces agent/request-error with agent/request-finish carrying FinishReason)
    ;(
      ctx.on as unknown as (
        event: string,
        listener: (
          payload: {
            agent: Agent
            turn: number
            step: number
            attemptId?: string
            reason?: { kind?: string; failure?: MinimalFailureLike }
            signal: AbortSignal
          },
          next: () => Promise<unknown>,
        ) => Promise<unknown>,
        opts?: { global?: boolean; prepend?: boolean },
      ) => () => void
    )(
      'agent/request-finish',
      async (payload, next) => {
        if (payload?.reason?.kind !== 'error' && payload?.reason?.kind !== 'aborted') {
          return next()
        }
        const key = `${payload.agent.session.id}:${payload.turn}:${payload.step}:${payload.attemptId ?? (isSafeProviderRequestId(payload.reason.failure?.requestId) ?? 'none')}`
        return handleFailureDecision(
          payload.agent,
          payload.turn,
          payload.step,
          key,
          payload.reason.failure,
          payload.signal,
          next,
        )
      },
      { global: true, prepend: true },
    )
  }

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
    } else if (evType === 'user/message') {
      const data = event.data as
        | {
            source?: { kind?: string }
            content?: unknown
            message?: { source?: { kind?: string }; content?: unknown }
          }
        | undefined
      const srcKind = data?.source?.kind ?? data?.message?.source?.kind
      if (srcKind === 'user' && config.fullPowerMode === 'auto') {
        const blocks = (data?.content ?? data?.message?.content) as readonly { type?: string; text?: string }[] | string | undefined
        const userText =
          typeof blocks === 'string'
            ? blocks
            : Array.isArray(blocks)
              ? blocks.map((b) => (b?.type === 'text' && typeof b.text === 'string' ? b.text : '')).join('\n')
              : ''
        const intent = detectFullPowerIntent(userText)
        if (intent !== undefined) setSharedFullPower(session.id, intent, 'intent')
      }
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
    guardSummaries.delete(sessionId)
    sanitizePreviews.delete(sessionId)
    getFullPowerStore().delete(sessionId)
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
      'Inspect token pressure, toggle Full-Power/Team modes, manage content guard/sanitize, generate BI reports, or prune/compact',
    input: {
      hint: '[status | turbo [on|off|auto|status] | team [on|off|status] | guard [status|rules|test] | sanitize [list|last [n]|apply <seq...>|bisect confirm] | report [html|json|csv] | prune | compact | reset]',
    },
    recordInput: false,
    handler: async (inv: CommandInvocation): Promise<CommandResult> => {
      observeScopedServices(inv.agent)
      const tokens = inv.rawInput.trim().toLowerCase().split(/\s+/u).filter(Boolean)
      const sub = tokens[0] || 'status'
      const session = inv.agent.session
      const stats = ledger.getOrCreate(session.id)
      const fullPower = syncFullPowerState(session)
      const { ceiling } = effectiveBudgets(session, resolveEffectiveConfig(config, fullPower))

      if (sub === 'status') {
        const measured = getTokenMeter(inv.agent)?.measure(session)?.totalTokens
        const fpActive = fullPower
        const teamState = getAgentTeams(inv.agent)?.isEnabled?.(inv.agent)
        const modeLine = `- Mode           : ${fpActive ? 'FULL-POWER (turbo)' : 'STANDARD GOVERNED'} (policy=${config.fullPowerMode}, team=${teamState === undefined ? 'unavailable' : teamState ? 'enabled' : 'disabled'})`
        return {
          kind: 'success',
          text: `${formatStatusReport(stats, ceiling, measured)}\n${modeLine}`,
        }
      }

      if (sub === 'turbo' || sub === 'full-power' || sub === 'wish') {
        const modeArg = tokens[1] ?? 'status'
        if (modeArg === 'on') {
          setSharedFullPower(session.id, true, 'command')
          restoreStepDown(session)
          return {
            kind: 'success',
            text: '[dsh-token-governor] Full-Power mode ENABLED for this session (command override): effort step-down & read dedup paused, tool/context ceilings relaxed.',
          }
        }
        if (modeArg === 'off') {
          setSharedFullPower(session.id, false, 'command')
          return {
            kind: 'success',
            text: '[dsh-token-governor] Full-Power mode DISABLED for this session (command override).',
          }
        }
        if (modeArg === 'auto') {
          getFullPowerStore().delete(session.id)
          const fallbackActive = syncFullPowerState(session)
          setSharedFullPower(session.id, fallbackActive, 'config')
          return {
            kind: 'success',
            text: `[dsh-token-governor] Full-Power override cleared (policy=${config.fullPowerMode}, effective=${fallbackActive ? 'ON' : 'OFF'}).`,
          }
        }
        if (modeArg === 'status') {
          const entry = getFullPowerStore().get(session.id)
          const active = isFullPowerActive(session)
          return {
            kind: 'success',
            text: `[dsh-token-governor] Full-Power: ${active ? 'ON' : 'OFF'} (policy=${config.fullPowerMode}, source=${entry?.source ?? 'default'}). Usage: /token-guard turbo [on | off | auto | status]`,
          }
        }
        return {
          kind: 'error',
          text: '[dsh-token-governor] Unknown turbo argument. Usage: /token-guard turbo [on | off | auto | status]',
        }
      }

      if (sub === 'team') {
        const teamArg = tokens[1] ?? 'status'
        const agentTeams = getAgentTeams(inv.agent)
        if (agentTeams === undefined || typeof agentTeams.isEnabled !== 'function') {
          return {
            kind: 'error',
            text: '[dsh-token-governor] agentTeams service is not mounted in this profile.',
          }
        }
        if (teamArg === 'status') {
          return {
            kind: 'success',
            text: `[dsh-token-governor] Agent Team Mode: ${agentTeams.isEnabled(inv.agent) ? 'ENABLED' : 'DISABLED'}.`,
          }
        }
        if (teamArg === 'on' || teamArg === 'off') {
          if (typeof agentTeams.setEnabled !== 'function') {
            return {
              kind: 'error',
              text: '[dsh-token-governor] agentTeams.setEnabled is unavailable in this scope.',
            }
          }
          const enable = teamArg === 'on'
          await agentTeams.setEnabled(inv.agent, enable, inv.signal)
          teamModeEnabled.set(session, enable)
          return {
            kind: 'success',
            text: enable
              ? '[dsh-token-governor] Agent Team Mode ENABLED (warning: parallel multi-agent execution increases token usage by ~3x-5x).'
              : '[dsh-token-governor] Agent Team Mode DISABLED.',
          }
        }
        return {
          kind: 'error',
          text: '[dsh-token-governor] Unknown team argument. Usage: /token-guard team [on | off | status]',
        }
      }

      if (sub === 'guard') {
        const gSub = tokens[1] ?? 'status'
        if (!guardActive || compiledGuard === undefined) {
          return {
            kind: 'error',
            text: '[dsh-token-governor] Content guard is disabled (set contentGuard.enabled: true to enable).',
          }
        }
        if (gSub === 'status' && tokens.length <= 2) {
          const g = stats.contentGuard
          const recent = guardSummaries.get(session.id)
          return {
            kind: 'success',
            text: [
              `[dsh-token-governor] Content Guard: ENABLED (rules=${compiledGuard.totalRules}, pii=${cgConfig.pii}, localBisect=${cgConfig.allowLocalBisect})`,
              `- Runtime   : requestErrorObserved=${guardRuntimeState.requestErrorObserved}, replaceVerified=${guardRuntimeState.replaceVerified}, lastErrorCode=${guardRuntimeState.lastErrorCode ?? 'none'}`,
              `- Session   : inBlock=${g?.blockedInputs ?? 0}, toolRedact=${g?.redactedResults ?? 0}, toolBlock=${g?.blockedResults ?? 0}, streamBlock=${g?.blockedRequests ?? 0}, upstreamRefusal=${g?.upstreamRefusals ?? 0}, stopRetry=${g?.retriesStopped ?? 0}, sanitized=${g?.sanitizedNodes ?? 0}, incomplete=${g?.incompleteScans ?? 0}`,
              `- Summaries : ${recent.length} event(s) retained (zero raw text)`,
            ].join('\n'),
          }
        }
        if (gSub === 'rules' && tokens.length <= 2) {
          return {
            kind: 'success',
            text: `[dsh-token-governor] Compiled rules (${compiledGuard.totalRules} total, maxWidth=${compiledGuard.maxRuleWidth}): ${describeCompiledRules(compiledGuard).join(', ')}`,
          }
        }
        if (gSub === 'test' && tokens.length <= 2) {
          const safeRes = scanText(compiledGuard, 'SYNTH_SAFE_01', createScanBudget())
          const fakeCredSample = ['sk', 'test', 'fake', '0'.repeat(16)].join('-')
          const credRes = scanText(compiledGuard, fakeCredSample, createScanBudget())
          return {
            kind: 'success',
            text: `[dsh-token-governor] Synthetic self-check: safe=${safeRes.ok ? safeRes.action : safeRes.reason}, fakeCred=${credRes.ok ? credRes.action : credRes.reason} (zero network, zero telemetry mutation)`,
          }
        }
        return {
          kind: 'error',
          text: '[dsh-token-governor] Invalid guard arguments. Usage: /token-guard guard [status | rules | test]',
        }
      }

      if (sub === 'sanitize') {
        if (!guardActive || compiledGuard === undefined) {
          return {
            kind: 'error',
            text: '[dsh-token-governor] Content guard is disabled (set contentGuard.enabled: true to enable /token-guard sanitize).',
          }
        }
        const sSub = tokens[1] ?? 'list'
        if (sSub === 'list' && tokens.length <= 2) {
          const preview = listSanitizeCandidates(session, compiledGuard, guardConfigGen, { signal: inv.signal })
          saveSanitizePreview(session.id, preview)
          const lines = preview.candidates.map(
            (c) => `  #${c.surfaceIndex} seq=${c.seq} role=${c.role} replaceable=${c.replaceable} hit=${c.hitAction} units=${c.textUnits} reason=${c.reason}`,
          )
          return {
            kind: 'success',
            text: [
              `[dsh-token-governor] Sanitize preview (visible=${preview.totalVisible}, scanned=${preview.scannedCount}, incomplete=${preview.incomplete}, ttl=60s, zero raw text):`,
              ...(lines.length > 0 ? lines : ['  (no candidate nodes)']),
            ].join('\n'),
          }
        }
        if (sSub === 'last' && tokens.length <= 3) {
          const rawN = tokens[2]
          const n = rawN === undefined ? 1 : /^\d+$/u.test(rawN) ? Number.parseInt(rawN, 10) : 0
          if (n < 1 || n > MAX_SANITIZE_CANDIDATES) {
            return {
              kind: 'error',
              text: `[dsh-token-governor] Invalid count for sanitize last (expected 1-${MAX_SANITIZE_CANDIDATES}).`,
            }
          }
          const preview = listSanitizeCandidates(session, compiledGuard, guardConfigGen, { lastN: n, signal: inv.signal })
          saveSanitizePreview(session.id, preview)
          const lines = preview.candidates.map(
            (c) => `  #${c.surfaceIndex} seq=${c.seq} role=${c.role} replaceable=${c.replaceable} hit=${c.hitAction} units=${c.textUnits} reason=${c.reason}`,
          )
          return {
            kind: 'success',
            text: [
              `[dsh-token-governor] Sanitize last ${n} preview (ttl=60s, zero raw text):`,
              ...(lines.length > 0 ? lines : ['  (no tool/result nodes)']),
            ].join('\n'),
          }
        }
        if (sSub === 'apply') {
          const argTokens = tokens.slice(2)
          const confirmWholeReplace = argTokens.includes('confirm')
          const seqTokens = argTokens.filter((t) => t !== 'confirm')
          if (seqTokens.length === 0 || seqTokens.some((t) => !/^\d+$/u.test(t))) {
            return {
              kind: 'error',
              text: '[dsh-token-governor] Usage: /token-guard sanitize apply <seq...> [confirm]',
            }
          }
          const seqs = seqTokens.map((t) => Number.parseInt(t, 10))
          const isBusy = inv.agent.status === 'running' || inFlightCompactions.has(session.id)
          const outcome = applySanitizeSelection(session, sanitizePreviews.get(session.id), seqs, compiledGuard, {
            isBusy,
            configGen: guardConfigGen,
            confirmWholeReplace,
            signal: inv.signal,
          })
          if (outcome.ok && outcome.status === 'applied') {
            guardRuntimeState.replaceVerified = true
            sessionReadCache.delete(session)
            sanitizePreviews.delete(session.id)
            recordGuardEvent(session.id, 'sanitizedNodes', outcome.sanitizedCount, buildSafeSummary('sanitize', 'sanitized', []))
          } else if (outcome.status === 'uncertain') {
            guardRuntimeState.lastErrorCode = 'sanitize-uncertain'
          }
          return { kind: outcome.ok ? 'success' : 'error', text: `[dsh-token-governor] ${outcome.message}` }
        }
        if (sSub === 'bisect') {
          const confirmed = tokens[2] === 'confirm' && tokens.length === 3
          const res = runLocalBisect(session, sanitizePreviews.get(session.id), compiledGuard, {
            allowLocalBisect: cgConfig.allowLocalBisect,
            confirmed,
            signal: inv.signal,
          })
          return { kind: res.ok ? 'success' : 'error', text: `[dsh-token-governor] ${res.message}` }
        }
        return {
          kind: 'error',
          text: '[dsh-token-governor] Invalid sanitize arguments. Usage: /token-guard sanitize [list | last [n] | apply <seq...> [confirm] | bisect confirm]',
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
            redactSessionTitles: guardActive,
            includeContentGuard: guardActive,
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
        sanitizePreviews.delete(session.id)
        guardSummaries.delete(session.id)
        const fresh = ledger.reset(session.id)
        const measured = getTokenMeter(inv.agent)?.measure(session)?.totalTokens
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
        if (getPruner(inv.agent) === undefined && typeof (session as { append?: unknown }).append !== 'function') {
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
        const compaction = getCompaction(inv.agent)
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
        text: '[dsh-token-governor] Unknown subcommand. Usage: /token-guard [status | turbo [on|off|auto|status] | team [on|off|status] | guard [status|rules|test] | sanitize [list|last [n]|apply <seq...>|bisect confirm] | report [html|json|csv] | prune | compact | reset]',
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

  const loadLiveReport = (): Promise<Awaited<ReturnType<typeof buildBiReport>>> => {
    const now = Date.now()
    if (cachedReport !== undefined && cachedReport.expiresAt > now) {
      return Promise.resolve(cachedReport.report)
    }
    if (inFlightReport !== undefined) return inFlightReport
    const myEpoch = reportEpoch
    inFlightReport = (async () => {
      await ledgerStore?.flush()
      const report = await buildBiReport({
        ledgerPath: resolvedLedgerPath,
        liveSnapshots: ledger.snapshotAll(),
        pricing,
        redactSessionTitles: guardActive,
        includeContentGuard: guardActive,
      })
      if (myEpoch === reportEpoch) {
        cachedReport = { report, expiresAt: Date.now() + REPORT_CACHE_TTL_MS }
      }
      return report
    })().finally(() => {
      inFlightReport = undefined
    })
    return inFlightReport
  }

  const buildSummaryPayload = async () => {
    const companions = detectCompanionPlugins()
    const scopedAgent = lastScopedAgent?.deref()
    // Flush and build first: storage health must reflect this request's ledger drain, not a pre-flush snapshot.
    const report = await loadLiveReport()
    const storage =
      ledgerStore !== undefined
        ? { mode: 'persistent' as const, ...ledgerStore.getHealth() }
        : {
            mode: 'disabled' as const,
            healthy: true,
            pendingSessions: 0,
            writeErrors: 0,
            lastErrorCode: null,
            lastErrorAt: null,
          }
    return {
      ...report,
      pluginVersion: PLUGIN_VERSION,
      runtimeDiagnostics: {
        services: {
          tokenMeter: Boolean(getTokenMeter(scopedAgent)) || observedScopedServices.tokenMeter,
          compaction: Boolean(getCompaction(scopedAgent)) || observedScopedServices.compaction,
          toolResultPruner: Boolean(getPruner(scopedAgent)) || observedScopedServices.toolResultPruner,
          spillStore: Boolean(getSpillStore(scopedAgent)) || observedScopedServices.spillStore,
        },
        storage,
        coopMode: {
          tokenStride: companions.tokenStride,
          anchoredPreset: companions.anchoredPreset,
          readDedupDeferred: Boolean(config.cooperateWithTokenStride && companions.tokenStride),
        },
        compactionErrors,
        contentGuard: {
          enabled: guardActive,
          healthy: !guardActive || (compiledGuard !== undefined && guardRuntimeState.lastErrorCode === null),
          rulesReady: compiledGuard !== undefined,
          ruleCount: compiledGuard?.totalRules ?? 0,
          requestErrorObserved: guardRuntimeState.requestErrorObserved,
          retryOrderVerified: guardRuntimeState.retryOrderVerified,
          replaceVerified: guardRuntimeState.replaceVerified,
          lastErrorCode: guardRuntimeState.lastErrorCode,
          counts: report.contentGuard ?? null,
          asOf: report.generatedAt,
        },
      },
      uiConfig: {
        defaultLocale: config.dashboardDefaultLocale,
        pageSize: config.dashboardPageSize,
      },
    }
  }

  const buildReportResponseSpec = async (
    format: ReportResponseFormat,
    requestId: string,
    includeBody: boolean,
  ): Promise<HttpResponseSpec> => {
    if (format === 'json') {
      return includeBody
        ? jsonResponseSpec(requestId, await buildSummaryPayload())
        : { status: 200, headers: jsonResponseHeaders(requestId) }
    }
    if (format === 'csv') {
      return includeBody
        ? { status: 200, headers: csvResponseHeaders(requestId), body: renderBiCsv(await loadLiveReport()) }
        : { status: 200, headers: csvResponseHeaders(requestId) }
    }
    const nonce = randomUUID().replace(/-/gu, '')
    if (!includeBody) return { status: 200, headers: htmlResponseHeaders(requestId, nonce) }
    return {
      status: 200,
      headers: htmlResponseHeaders(requestId, nonce),
      body: renderBiHtml(await loadLiveReport(), {
        scriptNonce: nonce,
        defaultLocale: config.dashboardDefaultLocale,
        pageSize: config.dashboardPageSize,
        pluginVersion: PLUGIN_VERSION,
      }),
    }
  }

  const sendWebResponse = (res: ServerResponse, spec: HttpResponseSpec): void => {
    res.statusCode = spec.status
    for (const [name, value] of Object.entries(spec.headers)) res.setHeader(name, value)
    res.end(spec.body ?? '')
  }

  const sendWebErrorResponse = (res: ServerResponse, requestId: string): void => {
    const spec = errorResponseSpec(requestId)
    res.statusCode = spec.status
    for (const [name, value] of Object.entries(spec.headers)) {
      try {
        res.setHeader(name, value)
      } catch {
        // Broken sockets may reject individual headers; keep trying so the JSON error body and status still go out.
      }
    }
    try {
      res.end(spec.body ?? '')
    } catch {
      // The response stream is already unusable; never rethrow from the error path.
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
            let requestId: string = randomUUID()
            try {
              requestId = resolveRequestId(request.headers.get('x-request-id'))
              const url = new URL(request.url, 'http://localhost')
              const rawFormat = url.searchParams.get('format')
              const format: ReportResponseFormat = rawFormat === 'csv' || rawFormat === 'html' ? rawFormat : 'json'
              return toFetchResponse(await buildReportResponseSpec(format, requestId, request.method !== 'HEAD'))
            } catch (err) {
              logWarn(
                ctx,
                `dsh-token-governor: /api/dsh-token-governor failed (requestId=${requestId}): ${formatSafeRouteErr(err)}`,
              )
              return toFetchResponse(errorResponseSpec(requestId))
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

    const authorize = (req: IncomingMessage, res: ServerResponse, requestId: string): boolean => {
      const reject = (status: number, message: string): false => {
        sendWebResponse(res, textResponseSpec(requestId, status, message))
        return false
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') return reject(405, 'Method Not Allowed')
      const conn = webCtx.get?.('connection') as MinimalConnectionHandle | undefined
      if (typeof conn?.requestRejection === 'function') {
        const rej = conn.requestRejection({ headers: req.headers, method: req.method, url: req.url })
        if (rej !== undefined && rej !== null) {
          return reject(
            typeof rej === 'number' ? rej : rej.status,
            typeof rej === 'number' ? 'Unauthorized' : (rej.message ?? 'Unauthorized'),
          )
        }
        return true
      }
      // Local loopback fallback when connection.requestRejection is absent:
      // strictly require loopback peer, loopback Host header (blocks DNS rebinding & reverse proxies),
      // absence of proxy forwarding headers, and non-cross-site origin.
      const peer = req.socket?.remoteAddress
      if (typeof peer !== 'string' || !LOOPBACK_RE.test(peer)) {
        return reject(403, 'Forbidden: loopback access only')
      }
      if (req.headers['x-forwarded-for'] !== undefined || req.headers.forwarded !== undefined) {
        return reject(403, 'Forbidden: proxied requests require connection authentication')
      }
      const hostHeader = typeof req.headers.host === 'string' ? req.headers.host.trim() : ''
      if (!/^(?:127\.\d+\.\d+\.\d+|localhost|\[::1\])(?::\d+)?$/iu.test(hostHeader)) {
        return reject(403, 'Forbidden: loopback host required')
      }
      if (req.headers['sec-fetch-site'] === 'cross-site') {
        return reject(403, 'Forbidden: cross-site request')
      }
      const origin = req.headers.origin
      if (typeof origin === 'string' && origin.length > 0) {
        try {
          const parsed = new URL(origin)
          if (parsed.protocol !== 'dsh-app:' && parsed.host !== hostHeader) {
            return reject(403, 'Forbidden: cross-origin request')
          }
        } catch {
          return reject(403, 'Forbidden: invalid origin')
        }
      }
      return true
    }

    const wrapHandler = (
      fn: (req: IncomingMessage, res: ServerResponse, requestId: string) => Promise<void>,
    ): ((req: IncomingMessage, res: ServerResponse) => Promise<void>) => {
      return async (req, res) => {
        const requestId = resolveRequestId(req.headers?.['x-request-id'])
        try {
          if (!authorize(req, res, requestId)) return
          await fn(req, res, requestId)
        } catch (err) {
          logWarn(
            ctx,
            `dsh-token-governor: web route ${req.url ?? ''} failed (requestId=${requestId}): ${formatSafeRouteErr(err)}`,
          )
          if (!res.headersSent) sendWebErrorResponse(res, requestId)
        }
      }
    }

    const disposers = [
      webServer.register({
        kind: 'exact',
        path: '/token-governor',
        handler: wrapHandler(async (req, res, requestId) => {
          sendWebResponse(res, await buildReportResponseSpec('html', requestId, req.method !== 'HEAD'))
        }),
      }),
      webServer.register({
        kind: 'exact',
        path: '/token-governor/api/summary',
        handler: wrapHandler(async (req, res, requestId) => {
          sendWebResponse(res, await buildReportResponseSpec('json', requestId, req.method !== 'HEAD'))
        }),
      }),
      webServer.register({
        kind: 'exact',
        path: '/token-governor/api/export.csv',
        handler: wrapHandler(async (req, res, requestId) => {
          sendWebResponse(res, await buildReportResponseSpec('csv', requestId, req.method !== 'HEAD'))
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
    guardSummaries.clear()
    sanitizePreviews.clear()
    handledRefusalAttempts.clear()
    toolSpillHealth.clear()
  })
}
