import type { Session, SessionEvent, SessionEventInput, SessionSeq } from '@deepseek-ai/dsh-session'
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
  imagesOffloaded: number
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
const IMAGE_OFFLOAD_MARKER = '[dsh-token-governor: offloaded'
const CHARS_PER_TOKEN_APPROX = 4
/** Conservative visual token estimate per image block when tokenMeter is absent or under-counts images. */
export const IMAGE_BLOCK_EST_TOKENS = 6_000

export interface BuiltInPruneResult {
  readonly charsRemoved: number
  readonly imagesOffloaded: number
  readonly imageTokensSaved: number
}

function inspectToolResultContent(event: SessionEvent): {
  textChars: number
  imageCount: number
  pathHint: string
  textAlreadyPruned: boolean
  imageAlreadyOffloaded: boolean
} {
  const content = (
    event.data as { message?: { content?: readonly { type?: string; text?: string }[] } }
  )?.message?.content
  if (!Array.isArray(content)) {
    return { textChars: 0, imageCount: 0, pathHint: '', textAlreadyPruned: false, imageAlreadyOffloaded: false }
  }
  let textChars = 0
  let imageCount = 0
  let pathHint = ''
  let textAlreadyPruned = false
  let imageStubSeen = false
  for (const b of content) {
    if (b?.type === 'image') {
      imageCount += 1
      continue
    }
    if (b?.type !== 'text' || typeof b.text !== 'string') continue
    if (b.text.startsWith(PRUNE_MARKER)) {
      textAlreadyPruned = true
      continue
    }
    if (b.text.startsWith(IMAGE_OFFLOAD_MARKER)) {
      imageStubSeen = true
      continue
    }
    textChars += b.text.length
    if (pathHint.length === 0) {
      const m = /<path>([^<\r\n]{1,256})<\/path>/u.exec(b.text.slice(0, 600))
      if (m?.[1]) pathHint = m[1].trim()
    }
  }
  return {
    textChars,
    imageCount,
    pathHint,
    textAlreadyPruned,
    imageAlreadyOffloaded: imageStubSeen && imageCount === 0,
  }
}

function estimateEventTokensFallback(event: SessionEvent): number {
  const msg = (event.data as { message?: { content?: readonly { type?: string; text?: string }[] } })?.message
  const content = msg?.content
  if (!Array.isArray(content)) return 64
  let tok = 16
  for (const b of content) {
    if (b?.type === 'image') tok += IMAGE_BLOCK_EST_TOKENS
    else if (b?.type === 'text' && typeof b.text === 'string') tok += Math.ceil(b.text.length / CHARS_PER_TOKEN_APPROX)
    else tok += 64
  }
  return tok
}

function synthesizeSurfaceNodes(
  session: Session,
  events: readonly SessionEvent[],
): MinimalTokenNode[] {
  const out: MinimalTokenNode[] = []
  for (const s of session.surface.nodes) {
    const ev = lookupEventBySeq(events, s)
    out.push({ seq: s, tokens: ev !== undefined ? estimateEventTokensFallback(ev) : 64 })
  }
  return out
}

/**
 * Built-in deterministic zero-LLM old-tool-result pruner & multimodal image offloader
 * using DSH 0.3's official `compaction/prune` shadow-price + `tool/result` surface replace protocol.
 * Runs even when the host does not register `toolResultPruner` or `tokenMeter`.
 */
export async function pruneOldToolResultsBuiltIn(
  session: Session,
  nodes: readonly MinimalTokenNode[],
  totalTokens: number,
  targetTokens: number,
  retainTokens: number,
  retainImageSteps = 4,
  warn?: (msg: string) => void,
): Promise<BuiltInPruneResult> {
  const empty: BuiltInPruneResult = { charsRemoved: 0, imagesOffloaded: 0, imageTokensSaved: 0 }
  if (typeof (session as { append?: unknown }).append !== 'function') return empty
  const events = await session.readEvents()
  const effectiveNodes = nodes.length > 0 ? nodes : synthesizeSurfaceNodes(session, events)
  if (effectiveNodes.length < 3) return empty
  const liveNodes = session.surface.nodes
  if (liveNodes.length !== effectiveNodes.length) return empty

  // Protect the recent token tail (`retainTokens`) for text pruning.
  let tailTokens = 0
  let textCutoffIdx = effectiveNodes.length - 1
  while (textCutoffIdx >= 0) {
    tailTokens += effectiveNodes[textCutoffIdx]!.tokens
    textCutoffIdx -= 1
    if (tailTokens >= retainTokens) break
  }

  // Protect the recent `retainImageSteps` assistant steps for multimodal image offloading.
  let imageCutoffIdx = -1
  if (retainImageSteps > 0) {
    let seenAssistant = 0
    for (let i = effectiveNodes.length - 1; i >= 0; i -= 1) {
      const ev = lookupEventBySeq(events, effectiveNodes[i]!.seq)
      if (ev?.type === 'assistant/message') {
        seenAssistant += 1
        if (seenAssistant >= retainImageSteps) {
          imageCutoffIdx = i - 1
          break
        }
      }
    }
  }

  const maxIdx = Math.max(textCutoffIdx, imageCutoffIdx)
  if (maxIdx < 0) return empty

  let estRemaining = totalTokens
  let charsRemoved = 0
  let imagesOffloaded = 0
  let imageTokensSaved = 0
  const appendFn = session.append.bind(session)

  for (let i = 0; i <= maxIdx; i += 1) {
    const canPruneText = i <= textCutoffIdx && (targetTokens <= 0 || estRemaining > targetTokens)
    const canOffloadImage = retainImageSteps > 0 && i <= imageCutoffIdx
    if (!canPruneText && !canOffloadImage) continue

    const node = effectiveNodes[i]!
    const ev = lookupEventBySeq(events, node.seq)
    if (ev === undefined || ev.type !== 'tool/result') continue
    const info = inspectToolResultContent(ev)

    const offloadImg = canOffloadImage && info.imageCount > 0
    const pruneText = canPruneText && !info.textAlreadyPruned && info.textChars >= PRUNE_MIN_TOOL_CHARS
    if (!offloadImg && !pruneText) continue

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

    const contentBlocks = Array.isArray(data.message.content) ? data.message.content : []
    let imageBlocks = 0
    for (const block of contentBlocks) {
      if ((block as { type?: string } | null)?.type === 'image') imageBlocks += 1
    }
    // Count only image blocks actually replaced in the rebuilt content (never images that stay protected).
    const offloadImages = offloadImg && imageBlocks > 0
    const imagesToOffload = offloadImages ? imageBlocks : 0
    const savedImgTok = imagesToOffload * IMAGE_BLOCK_EST_TOKENS

    let imageStubText = ''
    if (offloadImages) {
      const pathPart = info.pathHint.length > 0 ? ` (${info.pathHint})` : ''
      imageStubText = `${IMAGE_OFFLOAD_MARKER} ${imagesToOffload} stale image(s)${pathPart} (~${savedImgTok.toLocaleString('en-US')} visual tok freed; call read_image if visual re-inspection is needed)]`
    }

    let pruneStubText = ''
    if (pruneText) {
      const approxRemovedTok = Math.max(1, Math.round(info.textChars / CHARS_PER_TOKEN_APPROX))
      pruneStubText = `${PRUNE_MARKER} (${info.textChars.toLocaleString('en-US')} chars / ~${approxRemovedTok.toLocaleString('en-US')} tok removed at high context watermark; re-run tool if exact details are needed)]`
    }

    // Rebuild content block-by-block: protected images, short text blocks, and unknown extension blocks
    // must survive an unrelated prune/offload transform instead of being wiped by a whole-array replace.
    const nextContent: unknown[] = []
    let pruneStubEmitted = false
    let imageStubEmitted = false
    for (const block of contentBlocks) {
      const type = (block as { type?: string } | null)?.type
      const text = (block as { text?: unknown } | null)?.text
      if (type === 'image') {
        if (offloadImages) {
          if (!imageStubEmitted) {
            nextContent.push({ type: 'text', text: imageStubText })
            imageStubEmitted = true
          }
        } else {
          nextContent.push(block)
        }
        continue
      }
      if (type === 'text' && typeof text === 'string') {
        if (text.startsWith(PRUNE_MARKER)) {
          if (!pruneText) nextContent.push(block)
          continue
        }
        if (text.startsWith(IMAGE_OFFLOAD_MARKER)) {
          // Preserve an existing offload stub when only text is pruned (two-phase offload -> prune);
          // a fresh image offload replaces any stale stub with the current image count/path hint.
          if (!offloadImages) nextContent.push(block)
          continue
        }
        if (pruneText) {
          if (!pruneStubEmitted) {
            nextContent.push({ type: 'text', text: pruneStubText })
            pruneStubEmitted = true
          }
        } else {
          nextContent.push(block)
        }
        continue
      }
      nextContent.push(block)
    }
    if (pruneText && !pruneStubEmitted) nextContent.push({ type: 'text', text: pruneStubText })
    if (offloadImages && !imageStubEmitted) nextContent.push({ type: 'text', text: imageStubText })

    // Net text chars saved by the pure text replacement (original text -> prune stub). Image-stub
    // characters belong to the separate image offload accounting (imagesOffloaded/imageTokensSaved),
    // so charsRemoved stays identical whether offload happened in this pass or an earlier one.
    const savedChars = pruneText ? Math.max(0, info.textChars - pruneStubText.length) : 0
    // Net-gain guard for text-only pruning: never write an empty/harmful replacement.
    if (!offloadImages && savedChars < 500) continue

    try {
      // Official DSH 0.3 Session.append positional tuple contract (`SessionEventInput`):
      // `[type, data, { surfaceOp, sourceEventSeqs }]`.
      const replaceTuple: SessionEventInput = [
        'tool/result',
        {
          turn: data.turn ?? 0,
          step: data.step ?? 0,
          message: {
            ...data.message,
            content: nextContent,
          } as unknown as SessionEvent<'tool/result'>['data']['message'],
        },
        {
          surfaceOp: { op: 'replace', startSeq: node.seq, endSeq: node.seq },
          sourceEventSeqs: [node.seq],
        },
      ]
      appendFn([replaceTuple])
      if (savedChars > 0) charsRemoved += savedChars
      if (imagesToOffload > 0) {
        imagesOffloaded += imagesToOffload
        imageTokensSaved += savedImgTok
      }
      estRemaining = Math.max(0, estRemaining - Math.round(savedChars / CHARS_PER_TOKEN_APPROX) - savedImgTok)
    } catch (err) {
      // If host rejects surface replace on this session (e.g. read-only or concurrent write), log and stop safely.
      warn?.(`dsh-token-governor: built-in prune append rejected: ${err instanceof Error ? err.message : String(err)}`)
      break
    }
  }
  return { charsRemoved, imagesOffloaded, imageTokensSaved }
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

  const effectiveTokens = Math.max(measurement?.totalTokens ?? 0, stats.lastPromptTokens, stats.lastSurfaceTokens)
  const overCeiling = ceiling > 0 && effectiveTokens >= ceiling
  if ((!overCeiling && !forcePrune) || inFlightSessions.has(agent.session.id) || signal.aborted) {
    return { measuredTokens: effectiveTokens, prunedChars: 0, imagesOffloaded: 0, compactedTokens: 0 }
  }

  inFlightSessions.add(agent.session.id)
  let prunedChars = 0
  let imagesOffloaded = 0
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

    // Stage 1b: Built-in zero-LLM old-tool-result pruner & stale image offloader via DSH compaction/prune protocol.
    // Runs even when host has no external toolResultPruner or tokenMeter!
    if ((prunedChars === 0 || config.retainImageSteps > 0) && !signal.aborted) {
      const targetTokens = forcePrune ? 0 : Math.max(retain, Math.floor(ceiling * 0.7))
      const builtIn = await pruneOldToolResultsBuiltIn(
        agent.session,
        measurement?.nodes ?? [],
        effectiveTokens,
        targetTokens,
        retain,
        config.retainImageSteps,
        deps.warn,
      )
      if (builtIn.charsRemoved > 0 || builtIn.imagesOffloaded > 0) {
        if (builtIn.charsRemoved > 0) {
          prunedChars += builtIn.charsRemoved
          stats.proactivePrunes += 1
          stats.charsSavedPrune += builtIn.charsRemoved
          stats.activePrunedCharsSaved += builtIn.charsRemoved
        }
        if (builtIn.imagesOffloaded > 0) {
          imagesOffloaded = builtIn.imagesOffloaded
          stats.imagesOffloaded += builtIn.imagesOffloaded
          stats.activeCompactedTokens += builtIn.imageTokensSaved
          if (builtIn.charsRemoved === 0) stats.proactivePrunes += 1
        }
        deps.onSurfaceMutated?.()
        refreshMeasurement()
      }
    }

    // Stage 2: Balanced prefix summary compaction ONLY when initial pressure exceeded ceiling and post-prune pressure remains >= 85% of ceiling.
    const postPrunePressure = Math.max(
      measurement?.totalTokens ?? 0,
      Math.max(0, effectiveTokens - Math.round(prunedChars / CHARS_PER_TOKEN_APPROX) - imagesOffloaded * IMAGE_BLOCK_EST_TOKENS),
    )
    if (overCeiling && deps.compaction !== undefined && !signal.aborted) {
      const postPruneTarget = Math.max(retain + MIN_COMPACT_SPAN_TOKENS, Math.floor(ceiling * 0.85))
      const genKey = generationKey()
      const alreadyChecked = options?.checkedGenerations?.get(agent.session) === genKey

      if (postPrunePressure >= postPruneTarget && !alreadyChecked) {
        options?.checkedGenerations?.set(agent.session, genKey)
        const nodesForSpan =
          measurement?.nodes ?? synthesizeSurfaceNodes(agent.session, await agent.session.readEvents())
        const span = await selectBalancedPrefixSpan(agent.session, nodesForSpan, retain)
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
    measuredTokens: measurement?.totalTokens ?? stats.lastPromptTokens ?? stats.lastSurfaceTokens,
    prunedChars,
    imagesOffloaded,
    compactedTokens,
  }
}
