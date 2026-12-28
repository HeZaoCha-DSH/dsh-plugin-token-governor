export type CacheDropCause = 'none' | 'system-prompt-mutated' | 'compaction' | 'prefix-miss'

export interface ContentGuardStats {
  blockedInputs: number
  redactedResults: number
  blockedResults: number
  blockedRequests: number
  upstreamRefusals: number
  retriesStopped: number
  sanitizedNodes: number
  incompleteScans: number
}

export function createEmptyContentGuardStats(): ContentGuardStats {
  return {
    blockedInputs: 0,
    redactedResults: 0,
    blockedResults: 0,
    blockedRequests: 0,
    upstreamRefusals: 0,
    retriesStopped: 0,
    sanitizedNodes: 0,
    incompleteScans: 0,
  }
}

export function hasAnyContentGuardCount(cg: ContentGuardStats | undefined): boolean {
  if (cg === undefined) return false
  return (
    cg.blockedInputs > 0 ||
    cg.redactedResults > 0 ||
    cg.blockedResults > 0 ||
    cg.blockedRequests > 0 ||
    cg.upstreamRefusals > 0 ||
    cg.retriesStopped > 0 ||
    cg.sanitizedNodes > 0 ||
    cg.incompleteScans > 0
  )
}

/** Conservative average chars-per-token divisor for mixed code/JSON/CJK tool outputs. */
export const CHARS_PER_TOKEN_ESTIMATE = 3.2

export interface SessionStats {
  sessionId: string
  isSubagent: boolean
  startedAt: number
  updatedAt: number
  steps: number
  currentTurn: number
  currentTurnSteps: number
  inputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  outputTokens: number
  totalTokens: number
  promptTokensTotal: number
  peakPromptTokens: number
  lastPromptTokens: number
  lastSurfaceTokens: number
  lastCacheReadTokens: number
  cacheDrops: number
  cacheDropTokensLost: number
  lastCacheDropCause: CacheDropCause
  sysPromptCount: number
  pendingSysPromptMutation: boolean
  pendingCompaction: boolean
  slicedResults: number
  spilledResults: number
  charsSavedInline: number
  proactivePrunes: number
  charsSavedPrune: number
  proactiveCompactions: number
  tokensCompacted: number
  /** Active per-step savings carried forward across subsequent turns/steps in this session. */
  activeInlineCharsSaved: number
  activePrunedCharsSaved: number
  activeCompactedTokens: number
  /** Cumulative compounded prompt tokens saved across subsequent steps of the session. */
  compoundedTokensSaved: number
  effortAdjustments: number
  runawayHalts: number
  spillReReads: number
  adaptiveRelaxations: number
  imagesOffloaded: number
  llmRetries: number
  contentGuard?: ContentGuardStats | undefined
}

export interface UsageLike {
  readonly inputTokens?: number | undefined
  readonly promptTokens?: number | undefined
  readonly cacheReadTokens?: number | undefined
  readonly cachedInputTokens?: number | undefined
  readonly cacheWriteTokens?: number | undefined
  readonly outputTokens?: number | undefined
  readonly completionTokens?: number | undefined
  readonly totalTokens?: number | undefined
}

function safeNonNegativeNumber(value: number | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
}

function sanitizeDisplayId(id: string): string {
  let out = ''
  for (let i = 0; i < id.length && out.length < 128; i += 1) {
    const code = id.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < id.length) {
      const low = id.charCodeAt(i + 1)
      if (low >= 0xdc00 && low <= 0xdfff) {
        if (out.length + 2 > 128) break
        out += id[i]! + id[i + 1]!
        i += 1
        continue
      }
    }
    if (code > 0x1f && code !== 0x7f) out += id[i]!
  }
  return out || 'unknown'
}

function createEmptyStats(sessionId: string, now = Date.now()): SessionStats {
  return {
    sessionId,
    isSubagent: false,
    startedAt: now,
    updatedAt: now,
    steps: 0,
    currentTurn: 0,
    currentTurnSteps: 0,
    inputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    promptTokensTotal: 0,
    peakPromptTokens: 0,
    lastPromptTokens: 0,
    lastSurfaceTokens: 0,
    lastCacheReadTokens: 0,
    cacheDrops: 0,
    cacheDropTokensLost: 0,
    lastCacheDropCause: 'none',
    sysPromptCount: 0,
    pendingSysPromptMutation: false,
    pendingCompaction: false,
    slicedResults: 0,
    spilledResults: 0,
    charsSavedInline: 0,
    proactivePrunes: 0,
    charsSavedPrune: 0,
    proactiveCompactions: 0,
    tokensCompacted: 0,
    activeInlineCharsSaved: 0,
    activePrunedCharsSaved: 0,
    activeCompactedTokens: 0,
    compoundedTokensSaved: 0,
    effortAdjustments: 0,
    runawayHalts: 0,
    spillReReads: 0,
    adaptiveRelaxations: 0,
    imagesOffloaded: 0,
    llmRetries: 0,
  }
}

/** Bounded O(1) LRU ledger preventing unbounded Map growth across long-lived daemon hosts. */
export class TelemetryLedger {
  private readonly entries = new Map<string, SessionStats>()
  private readonly maxEntries: number

  constructor(maxEntries = 256) {
    this.maxEntries = Math.max(1, maxEntries)
  }

  get size(): number {
    return this.entries.size
  }

  getOrCreate(sessionId: string): SessionStats {
    const existing = this.entries.get(sessionId)
    if (existing !== undefined) {
      this.entries.delete(sessionId)
      this.entries.set(sessionId, existing)
      return existing
    }
    if (this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value
      if (oldestKey !== undefined) this.entries.delete(oldestKey)
    }
    const created = createEmptyStats(sessionId)
    this.entries.set(sessionId, created)
    return created
  }

  peek(sessionId: string): SessionStats | undefined {
    return this.entries.get(sessionId)
  }

  snapshotAll(): SessionStats[] {
    return Array.from(this.entries.values(), (s) => ({
      ...s,
      ...(s.contentGuard === undefined ? {} : { contentGuard: { ...s.contentGuard } }),
    }))
  }

  reset(sessionId: string): SessionStats {
    const prevSub = this.entries.get(sessionId)?.isSubagent ?? false
    this.entries.delete(sessionId)
    const fresh = this.getOrCreate(sessionId)
    fresh.isSubagent = prevSub
    return fresh
  }

  delete(sessionId: string): boolean {
    return this.entries.delete(sessionId)
  }

  clear(): void {
    this.entries.clear()
  }

  recordTurnStart(sessionId: string, turn: number): void {
    const s = this.getOrCreate(sessionId)
    s.currentTurn = turn
    s.currentTurnSteps = 0
    s.updatedAt = Date.now()
  }

  recordSystemPrompt(sessionId: string, explicitRewrite = false): void {
    const s = this.getOrCreate(sessionId)
    s.sysPromptCount += 1
    s.updatedAt = Date.now()
    if (explicitRewrite || s.sysPromptCount > 1) {
      s.pendingSysPromptMutation = true
    }
  }

  recordCompactionEnd(sessionId: string): void {
    const s = this.getOrCreate(sessionId)
    s.pendingCompaction = true
    s.updatedAt = Date.now()
  }

  recordInlineSlice(sessionId: string, charsSaved: number, spilled: boolean): void {
    const s = this.getOrCreate(sessionId)
    const safeChars = safeNonNegativeNumber(charsSaved)
    s.slicedResults += 1
    if (spilled) s.spilledResults += 1
    s.charsSavedInline += safeChars
    s.activeInlineCharsSaved += safeChars
    s.updatedAt = Date.now()
  }

  recordProactivePrune(sessionId: string, charsRemoved: number): void {
    const s = this.getOrCreate(sessionId)
    const safeChars = safeNonNegativeNumber(charsRemoved)
    s.proactivePrunes += 1
    s.charsSavedPrune += safeChars
    s.activePrunedCharsSaved += safeChars
    s.updatedAt = Date.now()
  }

  recordProactiveCompaction(sessionId: string, tokensCompacted: number): void {
    const s = this.getOrCreate(sessionId)
    const safeTokens = safeNonNegativeNumber(tokensCompacted)
    s.proactiveCompactions += 1
    s.tokensCompacted += safeTokens
    s.activeCompactedTokens += safeTokens
    s.updatedAt = Date.now()
  }

  recordSpillReRead(sessionId: string): void {
    const s = this.getOrCreate(sessionId)
    s.spillReReads += 1
    s.updatedAt = Date.now()
  }

  recordAdaptiveRelaxation(sessionId: string): void {
    const s = this.getOrCreate(sessionId)
    s.adaptiveRelaxations += 1
    s.updatedAt = Date.now()
  }

  recordLlmRetry(sessionId: string): void {
    const s = this.getOrCreate(sessionId)
    s.llmRetries += 1
    s.updatedAt = Date.now()
  }

  recordContentGuard(sessionId: string, field: keyof ContentGuardStats, delta = 1): void {
    const s = this.getOrCreate(sessionId)
    s.contentGuard ??= createEmptyContentGuardStats()
    const safeDelta = Number.isSafeInteger(delta) && delta > 0 ? delta : 0
    if (safeDelta > 0) s.contentGuard[field] += safeDelta
    s.updatedAt = Date.now()
  }

  recordAssistantUsage(
    sessionId: string,
    turn: number | undefined,
    usage: UsageLike | undefined,
    dropRatioThreshold: number,
    minBaselineTokens: number,
  ): { dropped: boolean; lostTokens: number; cause: CacheDropCause } {
    const s = this.getOrCreate(sessionId)
    if (turn !== undefined && turn !== s.currentTurn) {
      s.currentTurn = turn
      s.currentTurnSteps = 0
    }
    s.steps += 1
    s.currentTurnSteps += 1
    s.updatedAt = Date.now()

    // Accumulate compounded per-step savings avoided on this model call.
    const perStepSaved =
      Math.round((s.activeInlineCharsSaved + s.activePrunedCharsSaved) / CHARS_PER_TOKEN_ESTIMATE) +
      s.activeCompactedTokens
    if (perStepSaved > 0) {
      s.compoundedTokensSaved += perStepSaved
    }

    if (usage === undefined) {
      s.pendingSysPromptMutation = false
      s.pendingCompaction = false
      return { dropped: false, lostTokens: 0, cause: 'none' }
    }

    const cr = safeNonNegativeNumber(usage.cacheReadTokens ?? usage.cachedInputTokens)
    const cw = safeNonNegativeNumber(usage.cacheWriteTokens)
    const out = safeNonNegativeNumber(usage.outputTokens ?? usage.completionTokens)
    // DSH TokenUsage.inputTokens is strictly disjoint (uncached input only);
    // legacy OpenAI-style promptTokens folds cached tokens into promptTokens.
    const uncachedIn =
      usage.inputTokens !== undefined
        ? safeNonNegativeNumber(usage.inputTokens)
        : Math.max(0, safeNonNegativeNumber(usage.promptTokens) - cr - cw)
    const stepPrompt = uncachedIn + cr + cw
    const tot = usage.totalTokens !== undefined ? safeNonNegativeNumber(usage.totalTokens) : stepPrompt + out

    s.inputTokens += uncachedIn
    s.cacheReadTokens += cr
    s.cacheWriteTokens += cw
    s.outputTokens += out
    s.totalTokens += tot
    s.promptTokensTotal += stepPrompt
    s.lastPromptTokens = stepPrompt
    if (stepPrompt > s.peakPromptTokens) s.peakPromptTokens = stepPrompt

    let dropped = false
    let lostTokens = 0
    let cause: CacheDropCause = 'none'
    const prevCr = s.lastCacheReadTokens
    if (prevCr >= minBaselineTokens && cr < prevCr * (1 - dropRatioThreshold)) {
      dropped = true
      lostTokens = prevCr - cr
      // Check pendingCompaction BEFORE pendingSysPromptMutation because compaction re-baselines node 0 with a system/message.
      if (s.pendingCompaction) cause = 'compaction'
      else if (s.pendingSysPromptMutation) cause = 'system-prompt-mutated'
      else cause = 'prefix-miss'
      s.cacheDrops += 1
      s.cacheDropTokensLost += lostTokens
      s.lastCacheDropCause = cause
    }

    s.pendingSysPromptMutation = false
    s.pendingCompaction = false
    s.lastCacheReadTokens = cr
    return { dropped, lostTokens, cause }
  }
}

export function formatStatusReport(stats: SessionStats, ceiling: number, currentSurfaceTokens?: number): string {
  const surface = currentSurfaceTokens ?? stats.lastSurfaceTokens
  const cacheRate =
    stats.promptTokensTotal > 0 ? ((stats.cacheReadTokens / stats.promptTokensTotal) * 100).toFixed(1) : '0.0'
  const ceilingLabel = ceiling > 0 ? `${ceiling.toLocaleString('en-US')} tok` : 'disabled'
  const reReadRate =
    stats.spilledResults > 0 ? `${((stats.spillReReads / stats.spilledResults) * 100).toFixed(1)}%` : '0.0%'
  const lines = [
    `[dsh-token-governor] Session ${sanitizeDisplayId(stats.sessionId)}`,
    `- Pressure       : ${surface.toLocaleString('en-US')} tok / ceiling ${ceilingLabel} (peak prompt ${stats.peakPromptTokens.toLocaleString('en-US')} tok)`,
    `- Calls          : ${stats.steps} steps (current turn #${stats.currentTurn}: ${stats.currentTurnSteps} steps)`,
    `- Cumulative     : ${stats.totalTokens.toLocaleString('en-US')} total | ${stats.inputTokens.toLocaleString('en-US')} uncached in | ${stats.cacheReadTokens.toLocaleString('en-US')} cache read (${cacheRate}%) | ${stats.cacheWriteTokens.toLocaleString('en-US')} cache write | ${stats.outputTokens.toLocaleString('en-US')} out`,
    `- KV Cache Health: ${stats.cacheDrops} drop(s) (${stats.cacheDropTokensLost.toLocaleString('en-US')} cached tok lost, last cause: ${stats.lastCacheDropCause}), system prompt writes: ${stats.sysPromptCount}`,
    `- Savings        : ~${stats.compoundedTokensSaved.toLocaleString('en-US')} compounded tok saved | ${stats.slicedResults} oversized result(s) sliced (${stats.spilledResults} spilled, ${stats.charsSavedInline.toLocaleString('en-US')} inline chars) | ${stats.proactivePrunes} prune pass(es) (${stats.charsSavedPrune.toLocaleString('en-US')} chars) | ${stats.proactiveCompactions} compaction(s) (${stats.tokensCompacted.toLocaleString('en-US')} tok) | ${stats.effortAdjustments} reasoning cap(s)`,
    `- Quality Health : ${stats.spillReReads}/${stats.spilledResults} spill re-read(s) (${reReadRate}) | ${stats.adaptiveRelaxations} adaptive threshold relaxation(s)`,
  ]
  if (stats.contentGuard !== undefined) {
    const g = stats.contentGuard
    lines.push(
      `- Content Guard  : inBlock=${g.blockedInputs} toolRedact=${g.redactedResults} toolBlock=${g.blockedResults} streamBlock=${g.blockedRequests} upstreamRefusal=${g.upstreamRefusals} stopRetry=${g.retriesStopped} sanitized=${g.sanitizedNodes} incomplete=${g.incompleteScans}`,
    )
  }
  return lines.join('\n')
}
