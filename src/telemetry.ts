export type CacheDropCause = 'none' | 'system-prompt-mutated' | 'compaction' | 'prefix-miss'

export interface SessionStats {
  sessionId: string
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
  effortAdjustments: number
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
    if (code > 0x1f && code !== 0x7f) out += id[i]!
  }
  return out || 'unknown'
}

function createEmptyStats(sessionId: string): SessionStats {
  return {
    sessionId,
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
    effortAdjustments: 0,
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

  reset(sessionId: string): SessionStats {
    this.entries.delete(sessionId)
    return this.getOrCreate(sessionId)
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
  }

  recordSystemPrompt(sessionId: string, explicitRewrite = false): void {
    const s = this.getOrCreate(sessionId)
    s.sysPromptCount += 1
    if (explicitRewrite || s.sysPromptCount > 1) {
      s.pendingSysPromptMutation = true
    }
  }

  recordCompactionEnd(sessionId: string): void {
    const s = this.getOrCreate(sessionId)
    s.pendingCompaction = true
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
  return [
    `[dsh-context-governor] Session ${sanitizeDisplayId(stats.sessionId)}`,
    `- Pressure       : ${surface.toLocaleString('en-US')} tok / ceiling ${ceilingLabel} (peak prompt ${stats.peakPromptTokens.toLocaleString('en-US')} tok)`,
    `- Calls          : ${stats.steps} steps (current turn #${stats.currentTurn}: ${stats.currentTurnSteps} steps)`,
    `- Cumulative     : ${stats.totalTokens.toLocaleString('en-US')} total | ${stats.inputTokens.toLocaleString('en-US')} uncached in | ${stats.cacheReadTokens.toLocaleString('en-US')} cache read (${cacheRate}%) | ${stats.cacheWriteTokens.toLocaleString('en-US')} cache write | ${stats.outputTokens.toLocaleString('en-US')} out`,
    `- KV Cache Health: ${stats.cacheDrops} drop(s) (${stats.cacheDropTokensLost.toLocaleString('en-US')} cached tok lost, last cause: ${stats.lastCacheDropCause}), system prompt writes: ${stats.sysPromptCount}`,
    `- Savings        : ${stats.slicedResults} oversized result(s) sliced (${stats.spilledResults} spilled, ${stats.charsSavedInline.toLocaleString('en-US')} inline chars saved) | ${stats.proactivePrunes} prune pass(es) (${stats.charsSavedPrune.toLocaleString('en-US')} chars) | ${stats.proactiveCompactions} proactive compaction(s) (${stats.tokensCompacted.toLocaleString('en-US')} tok compacted) | ${stats.effortAdjustments} reasoning cap(s)`,
  ].join('\n')
}
