import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, ModelSelection, PreStepDecision } from '@deepseek-ai/dsh-agent'
import type { CommandDefinition, CommandInvocation, CommandResult } from '@deepseek-ai/dsh-commands'
import type { MessageId, ReasoningEffortId, UserMessage } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import type { PostToolDecision, ToolExecution, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import { type Config, assertValidConfig, type EffortOverride } from './config.js'
import {
  effectiveBudgets,
  governPreStepCompaction,
  isSubagentSession,
  type MinimalCompactionEngine,
  type MinimalTokenMeter,
  type MinimalToolResultPruner,
} from './compactor.js'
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

function createConvergenceNotice(step: number, maxSteps: number): UserMessage {
  const capHint = maxSteps > 0 ? ` (hard limit: ${maxSteps})` : ''
  const summary = `Step budget notice: ${step} steps reached in this turn`
  const msg: UserMessage = {
    id: `gov-${randomUUID()}` as MessageId,
    role: 'user',
    content: [
      {
        type: 'text',
        text: `[Context Governor Notice] This turn has executed ${step} consecutive steps${capHint}. Converge toward a concrete deliverable or concise checkpoint instead of repeating exploratory loops.`,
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
  const inFlightCompactions = new Set<string>()
  const exemptSet = new Set(config.exemptTools)

  // Session-keyed WeakMaps/WeakSets survive LRU telemetry churn and /token-guard reset with zero memory leaks.
  const warnedTurns = new WeakMap<Session, number>()
  const pendingManualPrunes = new WeakSet<Session>()
  const checkedCompactionGenerations = new WeakMap<Session, string>()
  const stepDownRestores = new WeakMap<Session, StepDownRestoreState>()
  const sessionAgents = new WeakMap<Session, Agent>()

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
    if (!config.enabled || !isSubagentSession(agent.session)) return undefined
    await applyAgentEffortCap(ctx, agent, config.subagentReasoningEffort, ledger, signal)
    return undefined
  })

  // 2. Real-time oversized tool-result slicing & spill (tools/post-execute)
  ctx.on(
    'tools/post-execute',
    async (exec: ToolExecution, result: Readonly<ToolExecutionResult>, next: () => Promise<PostToolDecision>) => {
      const decision = await next()
      if (
        !config.enabled ||
        config.maxToolResultChars <= 0 ||
        exec.parent !== undefined ||
        exemptSet.has(exec.name)
      ) {
        return decision
      }
      if (decision.kind !== 'accept' || Object.hasOwn(decision, 'value') || decision.value !== undefined) {
        return decision
      }

      const sourceBlocks = decision.content ?? result.content
      const sessionId = exec.agent?.session.id
      try {
        const outcome = await sliceToolResultContent(sourceBlocks, {
          maxChars: config.maxToolResultChars,
          headChars: config.toolResultHeadChars,
          tailChars: config.toolResultTailChars,
          toolName: exec.name,
          callId: String(exec.callId),
          sessionId,
          spillStore: getSpillStore(),
          signal: exec.signal,
        })

        if (!outcome.changed) return decision

        if (sessionId !== undefined) {
          const stats = ledger.getOrCreate(sessionId)
          stats.slicedResults += 1
          if (outcome.spilled) stats.spilledResults += 1
          stats.charsSavedInline += outcome.charsSaved
        }

        return {
          kind: 'accept',
          content: outcome.content,
          ...(decision.additionalContexts === undefined ? {} : { additionalContexts: decision.additionalContexts }),
        }
      } catch (err) {
        logWarn(
          ctx,
          `dsh-context-governor: sliceToolResultContent failed for ${exec.name}: ${err instanceof Error ? err.message : String(err)}`,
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

      // Hard per-turn runaway circuit breaker (preserves queued next-turn inbox).
      if (config.maxTurnSteps > 0 && step > config.maxTurnSteps) {
        const reason = `dsh-context-governor: halted runaway turn #${turn} at step ${step} (maxTurnSteps=${config.maxTurnSteps})`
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

      // Cache-safe tail convergence nudge (at most once per turn, immune to LRU eviction / reset).
      if (config.warnTurnSteps > 0 && step >= config.warnTurnSteps && warnedTurns.get(agent.session) !== turn) {
        warnedTurns.set(agent.session, turn)
        return {
          ...decision,
          messages: [...decision.messages, createConvergenceNotice(step, config.maxTurnSteps)],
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
          `dsh-context-governor: KV cache drop (-${drop.lostTokens} tokens) in ${session.id} after mid-session system prompt rewrite`,
        )
      }
    }
  })

  // 5. Immediate scope-respecting cleanup on agent and session disposal
  const cleanupSession = (sessionId: string): void => {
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
      'Inspect session token pressure, KV cache health, or trigger prune/compact (status | prune | compact | reset)',
    input: {
      hint: '[status | prune | compact | reset]',
    },
    recordInput: false,
    handler: async (inv: CommandInvocation): Promise<CommandResult> => {
      const sub = inv.rawInput.trim().toLowerCase() || 'status'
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

      if (sub === 'reset') {
        const fresh = ledger.reset(session.id)
        const measured = getTokenMeter()?.measure(session)?.totalTokens
        return {
          kind: 'success',
          text: `[dsh-context-governor] Telemetry counters reset.\n${formatStatusReport(fresh, ceiling, measured)}`,
        }
      }

      if (sub === 'prune') {
        if (!config.enabled) {
          return {
            kind: 'error',
            text: '[dsh-context-governor] Governor is disabled (enabled: false).',
          }
        }
        if (getPruner() === undefined) {
          return {
            kind: 'error',
            text: '[dsh-context-governor] toolResultPruner service is not mounted in this profile.',
          }
        }
        // DSH V4 session logs forbid appending tool/result replacements outside an open turn;
        // arming pendingManualPrunes runs pruneSession safely on the very next open-turn pre-step.
        pendingManualPrunes.add(session)
        return {
          kind: 'success',
          text: '[dsh-context-governor] Armed deterministic tool-result prune for the next turn step.',
        }
      }

      if (sub === 'compact') {
        if (inv.agent.status === 'running' || inFlightCompactions.has(session.id)) {
          return {
            kind: 'error',
            text: '[dsh-context-governor] Session is currently running a turn or compaction; retry /token-guard compact when idle.',
          }
        }
        const compaction = getCompaction()
        if (compaction?.compactNow === undefined) {
          return {
            kind: 'error',
            text: '[dsh-context-governor] compaction.compactNow service is not mounted in this profile.',
          }
        }
        inFlightCompactions.add(session.id)
        try {
          const res = await compaction.compactNow(inv.agent, inv.signal, inv.commandId)
          if (res === null) {
            return { kind: 'success', text: '[dsh-context-governor] No compactable history span available.' }
          }
          const postStats = ledger.getOrCreate(session.id)
          postStats.proactiveCompactions += 1
          postStats.tokensCompacted += res.shadowedTokenCount
          return {
            kind: 'success',
            text: `[dsh-context-governor] Compacted ${res.shadowedTokenCount.toLocaleString('en-US')} surface tokens.`,
          }
        } catch (err) {
          return {
            kind: 'error',
            text: `[dsh-context-governor] Compaction failed: ${err instanceof Error ? err.message : String(err)}`,
          }
        } finally {
          inFlightCompactions.delete(session.id)
        }
      }

      return {
        kind: 'error',
        text: '[dsh-context-governor] Unknown subcommand. Usage: /token-guard [status | prune | compact | reset]',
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

  ctx.effect(() => () => {
    ledger.clear()
    inFlightCompactions.clear()
  })
}
