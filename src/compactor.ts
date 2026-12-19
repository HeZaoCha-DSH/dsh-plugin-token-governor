import type { Session, SessionEvent, SessionSeq } from '@deepseek-ai/dsh-session'
import type { Config } from './config.js'
import type { SessionStats } from './telemetry.js'

/** Minimum token span required before spending an LLM summarization request. */
export const MIN_COMPACT_SPAN_TOKENS = 4_096

export interface MinimalTokenNode {
  readonly seq: SessionSeq
  readonly tokens: number
}

export interface MinimalTokenMeasurement {
  readonly totalTokens: number
  readonly nodes: readonly MinimalTokenNode[]
}

export interface MinimalTokenMeter {
  measure(session: Session): MinimalTokenMeasurement
}

export interface MinimalPruneResult {
  readonly charsRemoved: number
}

export interface MinimalToolResultPruner {
  pruneSession(session: Session): MinimalPruneResult
}

export interface MinimalCompactionResult {
  readonly shadowedTokenCount: number
}

export interface MinimalCompactionAgent {
  readonly session: Session
  readonly options: {
    provider?: string | undefined
    model?: string | undefined
  }
}

export interface MinimalCompactionEngine {
  compactRegion(
    start: SessionSeq,
    end: SessionSeq,
    agent: MinimalCompactionAgent,
    signal?: AbortSignal,
  ): Promise<MinimalCompactionResult>
}

export interface CompactorDeps {
  tokenMeter?: MinimalTokenMeter | undefined
  toolResultPruner?: MinimalToolResultPruner | undefined
  compaction?: MinimalCompactionEngine | undefined
  warn?: ((msg: string) => void) | undefined
}

export interface GovernCompactionOptions {
  forcePrune?: boolean | undefined
  checkedGenerations?: WeakMap<Session, string> | undefined
}

export interface CompactionOutcome {
  measuredTokens: number
  prunedChars: number
  compactedTokens: number
}

export function isSubagentSession(session: Session): boolean {
  const hdr = session.header as { origin?: string; delegationDepth?: number } | undefined
  return hdr?.origin === 'subagent' || (typeof hdr?.delegationDepth === 'number' && hdr.delegationDepth > 0)
}

export function effectiveBudgets(session: Session, config: Config): { ceiling: number; retain: number } {
  if (isSubagentSession(session)) {
    return {
      ceiling: config.subagentMaxContextTokens,
      retain: config.subagentRetainRecentTokens,
    }
  }
  return {
    ceiling: config.maxContextTokens,
    retain: config.retainRecentTokens,
  }
}

function toolDelta(event: SessionEvent): number {
  if (event.type === 'assistant/message') {
    const content = (event.data as { message?: { content?: readonly { type?: string }[] } })?.message?.content
    if (!Array.isArray(content)) return 0
    let calls = 0
    for (const block of content) {
      if (block?.type === 'tool-call') calls += 1
    }
    return calls
  }
  if (event.type === 'tool/result') {
    return -1
  }
  return 0
}

function lookupEventBySeq(events: readonly SessionEvent[], seq: SessionSeq): SessionEvent | undefined {
  const direct = events[seq]
  if (direct !== undefined && direct.seq === seq) return direct
  let lo = 0
  let hi = events.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1
    const ev = events[mid]!
    if (ev.seq === seq) return ev
    if (ev.seq < seq) lo = mid + 1
    else hi = mid - 1
  }
  return undefined
}

function isReplacementEvent(event: SessionEvent): boolean {
  const op = (event as { surfaceOp?: unknown }).surfaceOp
  return typeof op === 'object' && op !== null && (op as { op?: unknown }).op === 'replace'
}

/**
 * Select a tool-pairing-balanced inclusive span `[startSeq, endSeq]` that
 * protects leading system node 0, spans across mid-surface system deltas,
 * preserves at least `retainTokens` at the tail, and avoids <4K thrash loops.
 */
export async function selectBalancedPrefixSpan(
  session: Session,
  nodes: readonly MinimalTokenNode[],
  retainTokens: number,
): Promise<{ startSeq: SessionSeq; endSeq: SessionSeq } | null> {
  if (nodes.length < 2) return null

  const events = await session.readEvents()

  // Verify surface node alignment after awaiting readEvents().
  const liveNodes = session.surface.nodes
  if (liveNodes.length !== nodes.length) return null
  for (let i = 0; i < nodes.length; i += 1) {
    if (liveNodes[i] !== nodes[i]!.seq) return null
  }

  // cutBalanced[i] is true iff no open tool-call crosses the boundary immediately before nodes[i].
  const cutBalanced: boolean[] = [true]
  const resolvedEvents: SessionEvent[] = []
  let openCalls = 0
  for (let i = 0; i < nodes.length; i += 1) {
    const node = nodes[i]!
    const ev = lookupEventBySeq(events, node.seq)
    if (ev === undefined) return null
    resolvedEvents.push(ev)
    openCalls += toolDelta(ev)
    if (openCalls < 0) return null
    cutBalanced.push(openCalls === 0)
  }

  // Protect only the leading system node at surface index 0; mid-surface system deltas are compactable.
  const leadingSystemSeq = session.surface.systemNodes[0]?.seq
  let startIdx = leadingSystemSeq !== undefined && nodes[0]!.seq === leadingSystemSeq ? 1 : 0
  while (startIdx < nodes.length && cutBalanced[startIdx] !== true) {
    startIdx += 1
  }
  if (startIdx >= nodes.length - 1) return null

  // Walk backward from the tail to retain at least `retainTokens` (and at least the last node).
  let tailTokens = 0
  let maxEndIdx = nodes.length - 1
  while (maxEndIdx >= startIdx) {
    tailTokens += nodes[maxEndIdx]!.tokens
    maxEndIdx -= 1
    if (tailTokens >= retainTokens) break
  }

  // Snap endIdx backward to a balanced trailing cut (`cutBalanced[endIdx + 1] === true`).
  let endIdx = maxEndIdx
  while (endIdx >= startIdx && cutBalanced[endIdx + 1] !== true) {
    endIdx -= 1
  }
  if (endIdx < startIdx) return null

  // Never re-summarize a single already-compacted summary checkpoint node.
  if (startIdx === endIdx && isReplacementEvent(resolvedEvents[startIdx]!)) {
    return null
  }

  let spanTokens = 0
  for (let i = startIdx; i <= endIdx; i += 1) {
    spanTokens += nodes[i]!.tokens
  }
  if (spanTokens < MIN_COMPACT_SPAN_TOKENS) return null

  return {
    startSeq: nodes[startIdx]!.seq,
    endSeq: nodes[endIdx]!.seq,
  }
}

/**
 * Discrete hysteresis watermark controller run on `agent/pre-step` inside an open turn.
 * Performs ZERO surface mutations below `ceiling` (unless `forcePrune` was armed by `/token-guard prune`),
 * preserving KV prefix cache reuse.
 */
export async function governPreStepCompaction(
  deps: CompactorDeps,
  agent: MinimalCompactionAgent,
  config: Config,
  stats: SessionStats,
  inFlightSessions: Set<string>,
  signal: AbortSignal,
  options?: GovernCompactionOptions,
): Promise<CompactionOutcome> {
  const { ceiling, retain } = effectiveBudgets(agent.session, config)
  const forcePrune = options?.forcePrune === true

  let measurement = deps.tokenMeter?.measure(agent.session)
  if (measurement !== undefined) {
    stats.lastSurfaceTokens = measurement.totalTokens
  }

  const overCeiling = ceiling > 0 && measurement !== undefined && measurement.totalTokens >= ceiling
  if ((!overCeiling && !forcePrune) || inFlightSessions.has(agent.session.id) || signal.aborted) {
    return { measuredTokens: measurement?.totalTokens ?? 0, prunedChars: 0, compactedTokens: 0 }
  }

  inFlightSessions.add(agent.session.id)
  let prunedChars = 0
  let compactedTokens = 0

  const refreshMeasurement = (): void => {
    if (deps.tokenMeter !== undefined) {
      measurement = deps.tokenMeter.measure(agent.session)
      stats.lastSurfaceTokens = measurement.totalTokens
    }
  }
  const generationKey = (): string => `${agent.session.seq}:${agent.session.surface.contentGeneration}`

  try {
    // Stage 1: Deterministic open-turn tool-result pruning (zero LLM summary call).
    if (deps.toolResultPruner !== undefined) {
      try {
        const pruneRes = deps.toolResultPruner.pruneSession(agent.session)
        if (pruneRes.charsRemoved > 0) {
          prunedChars = pruneRes.charsRemoved
          stats.proactivePrunes += 1
          stats.charsSavedPrune += prunedChars
          stats.activePrunedCharsSaved += prunedChars
          refreshMeasurement()
        }
      } catch (err) {
        deps.warn?.(`dsh-token-governor: toolResultPruner failed: ${err instanceof Error ? err.message : String(err)}`)
      }
    }

    // Stage 2: Balanced prefix summary compaction ONLY when initial pressure exceeded ceiling and post-prune pressure remains >= 85% of ceiling.
    if (overCeiling && measurement !== undefined && deps.compaction !== undefined && !signal.aborted) {
      const postPruneTarget = Math.max(retain + MIN_COMPACT_SPAN_TOKENS, Math.floor(ceiling * 0.85))
      const genKey = generationKey()
      const alreadyChecked = options?.checkedGenerations?.get(agent.session) === genKey

      if (measurement.totalTokens >= postPruneTarget && !alreadyChecked) {
        options?.checkedGenerations?.set(agent.session, genKey)
        const span = await selectBalancedPrefixSpan(agent.session, measurement.nodes, retain)
        if (span !== null && !signal.aborted) {
          try {
            const compactRes = await deps.compaction.compactRegion(span.startSeq, span.endSeq, agent, signal)
            compactedTokens = compactRes.shadowedTokenCount
            stats.proactiveCompactions += 1
            stats.tokensCompacted += compactedTokens
            stats.activeCompactedTokens += compactedTokens
            refreshMeasurement()
            options?.checkedGenerations?.set(agent.session, generationKey())
          } catch (err) {
            deps.warn?.(`dsh-token-governor: compactRegion failed: ${err instanceof Error ? err.message : String(err)}`)
          }
        }
      }
    }
  } finally {
    inFlightSessions.delete(agent.session.id)
  }

  return {
    measuredTokens: measurement?.totalTokens ?? 0,
    prunedChars,
    compactedTokens,
  }
}
