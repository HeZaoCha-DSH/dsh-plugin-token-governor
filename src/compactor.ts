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
  compactIfNeeded?(
    agent: MinimalCompactionAgent,
    trigger: 'pressure' | 'context-overflow',
    signal: AbortSignal,
  ): Promise<MinimalCompactionResult | null>
}

export interface CompactorDeps {
  tokenMeter?: MinimalTokenMeter | undefined
  toolResultPruner?: MinimalToolResultPruner | undefined
  compaction?: MinimalCompactionEngine | undefined
  warn?: ((msg: string) => void) | undefined
  onSurfaceMutated?: (() => void) | undefined
  onCompactionError?: ((err: unknown) => void) | undefined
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

const PRUNE_MIN_TOOL_CHARS = 1_500
const PRUNE_MARKER = '[dsh-token-governor: pruned old tool output'
const CHARS_PER_TOKEN_APPROX = 4

function textLengthOfToolResult(event: SessionEvent): number {
  const content = (event.data as { message?: { content?: readonly { type?: string; text?: string }[] } })?.message?.content
  if (!Array.isArray(content)) return 0
  let total = 0
  for (const b of content) {
    if (b?.type === 'text' && typeof b.text === 'string') {
      if (b.text.startsWith(PRUNE_MARKER)) return 0
      total += b.text.length
    }
  }
  return total
}

/**
 * Built-in deterministic zero-LLM old-tool-result pruner using DSH 0.3's official
 * `compaction/prune` shadow-price + `tool/result` surface replace protocol.
 * Runs when the host does not register an external `toolResultPruner` service.
 */
export async function pruneOldToolResultsBuiltIn(
  session: Session,
  nodes: readonly MinimalTokenNode[],
  totalTokens: number,
  targetTokens: number,
  retainTokens: number,
): Promise<number> {
  if (nodes.length < 3 || typeof (session as { append?: unknown }).append !== 'function') return 0
  const events = await session.readEvents()
  const liveNodes = session.surface.nodes
  if (liveNodes.length !== nodes.length) return 0

  // Protect the recent tail (`retainTokens`) so active work and KV suffix stay intact.
  let tailTokens = 0
  let cutoffIdx = nodes.length - 1
  while (cutoffIdx >= 0) {
    tailTokens += nodes[cutoffIdx]!.tokens
    cutoffIdx -= 1
    if (tailTokens >= retainTokens) break
  }
  if (cutoffIdx < 0) return 0

  let estRemaining = totalTokens
  let charsRemoved = 0
  const appendFn = (session as unknown as { append(inputs: readonly Record<string, unknown>[]): unknown }).append.bind(session)

  for (let i = 0; i <= cutoffIdx; i += 1) {
    if (targetTokens > 0 && estRemaining <= targetTokens) break
    const node = nodes[i]!
    const ev = lookupEventBySeq(events, node.seq)
    if (ev === undefined || ev.type !== 'tool/result') continue
    const origChars = textLengthOfToolResult(ev)
    if (origChars < PRUNE_MIN_TOOL_CHARS) continue

    const data = ev.data as {
      turn?: number
      step?: number
      message?: {
        role?: string
        toolCallId?: string
        source?: unknown
        content?: readonly unknown[]
      }
    }
    if (data?.message === undefined) continue

    const approxRemovedTok = Math.max(1, Math.round(origChars / CHARS_PER_TOKEN_APPROX))
    const stubText = `${PRUNE_MARKER} (${origChars.toLocaleString('en-US')} chars / ~${approxRemovedTok.toLocaleString('en-US')} tok removed at high context watermark; re-run tool if exact details are needed)]`
    const saved = Math.max(0, origChars - stubText.length)
    if (saved < 500) continue

    const shadowedTokenCount = Math.max(1, node.tokens)
    try {
      appendFn([
        {
          type: 'compaction/prune',
          data: {
            shadowedRange: { start: node.seq, end: node.seq },
            shadowedSeqs: [node.seq],
            shadowedTokenCount,
          },
        },
        {
          type: 'tool/result',
          surfaceOp: { op: 'replace', startSeq: node.seq, endSeq: node.seq },
          sourceEventSeqs: [node.seq],
          data: {
            turn: data.turn ?? 0,
            step: data.step ?? 0,
            message: {
              ...data.message,
              content: [{ type: 'text', text: stubText }],
            },
          },
        },
      ])
      charsRemoved += saved
      estRemaining = Math.max(0, estRemaining - Math.round(saved / CHARS_PER_TOKEN_APPROX))
    } catch {
      // If host rejects surface replace on this session (e.g. read-only or concurrent write), stop pruning safely.
      break
    }
  }
  return charsRemoved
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

  const effectiveTokens = measurement?.totalTokens ?? stats.lastSurfaceTokens
  const overCeiling = ceiling > 0 && effectiveTokens >= ceiling
  if ((!overCeiling && !forcePrune) || inFlightSessions.has(agent.session.id) || signal.aborted) {
    return { measuredTokens: effectiveTokens, prunedChars: 0, compactedTokens: 0 }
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
    // Stage 1a: External host toolResultPruner when available (zero LLM summary call).
    if (deps.toolResultPruner !== undefined) {
      try {
        const pruneRes = deps.toolResultPruner.pruneSession(agent.session)
        if (pruneRes.charsRemoved > 0) {
          prunedChars = pruneRes.charsRemoved
          stats.proactivePrunes += 1
          stats.charsSavedPrune += prunedChars
          stats.activePrunedCharsSaved += prunedChars
          deps.onSurfaceMutated?.()
          refreshMeasurement()
        }
      } catch (err) {
        deps.warn?.(`dsh-token-governor: toolResultPruner failed: ${err instanceof Error ? err.message : String(err)}`)
      }
    }

    // Stage 1b: Built-in zero-LLM old-tool-result pruner via DSH compaction/prune protocol
    // when host has no external toolResultPruner or it yielded 0 chars.
    if (prunedChars === 0 && measurement !== undefined && !signal.aborted) {
      const targetTokens = forcePrune ? 0 : Math.max(retain, Math.floor(ceiling * 0.7))
      const builtInChars = await pruneOldToolResultsBuiltIn(
        agent.session,
        measurement.nodes,
        measurement.totalTokens,
        targetTokens,
        retain,
      )
      if (builtInChars > 0) {
        prunedChars = builtInChars
        stats.proactivePrunes += 1
        stats.charsSavedPrune += prunedChars
        stats.activePrunedCharsSaved += prunedChars
        deps.onSurfaceMutated?.()
        refreshMeasurement()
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
            deps.onSurfaceMutated?.()
            refreshMeasurement()
            options?.checkedGenerations?.set(agent.session, generationKey())
          } catch (err) {
            deps.onCompactionError?.(err)
            deps.warn?.(`dsh-token-governor: compactRegion failed: ${err instanceof Error ? err.message : String(err)}`)
            // Fallback to host pressure policy if compactRegion rejected the explicit span.
            if (typeof deps.compaction.compactIfNeeded === 'function' && !signal.aborted) {
              try {
                const fb = await deps.compaction.compactIfNeeded(agent, 'pressure', signal)
                if (fb !== null && fb.shadowedTokenCount > 0) {
                  compactedTokens = fb.shadowedTokenCount
                  stats.proactiveCompactions += 1
                  stats.tokensCompacted += compactedTokens
                  stats.activeCompactedTokens += compactedTokens
                  deps.onSurfaceMutated?.()
                  refreshMeasurement()
                  options?.checkedGenerations?.set(agent.session, generationKey())
                }
              } catch (fbErr) {
                deps.onCompactionError?.(fbErr)
                deps.warn?.(`dsh-token-governor: compactIfNeeded fallback failed: ${fbErr instanceof Error ? fbErr.message : String(fbErr)}`)
              }
            }
          }
        }
      }
    }
  } finally {
    inFlightSessions.delete(agent.session.id)
  }

  return {
    measuredTokens: measurement?.totalTokens ?? stats.lastSurfaceTokens,
    prunedChars,
    compactedTokens,
  }
}
