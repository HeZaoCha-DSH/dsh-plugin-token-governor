import { describe, expect, it } from 'vitest'
import { TelemetryLedger, formatStatusReport } from '../../src/telemetry.js'

describe('TelemetryLedger LRU, token accounting, and KV cache-drop attribution', () => {
  it('enforces O(1) LRU eviction bound across sessions', () => {
    const ledger = new TelemetryLedger(3)
    ledger.getOrCreate('s1')
    ledger.getOrCreate('s2')
    ledger.getOrCreate('s3')
    expect(ledger.size).toBe(3)

    ledger.getOrCreate('s1')
    ledger.getOrCreate('s4')
    expect(ledger.size).toBe(3)
    expect(ledger.peek('s2')).toBeUndefined()
    expect(ledger.peek('s1')).toBeDefined()
    expect(ledger.peek('s4')).toBeDefined()
  })

  it('prioritizes compaction over post-compaction node-0 system re-baseline and clears pending flags on missing usage', () => {
    const ledger = new TelemetryLedger(16)
    ledger.recordTurnStart('s1', 1)
    ledger.recordSystemPrompt('s1', false) // initial prompt (#1)

    // Step 1: warm cache to 40,000
    const u1 = ledger.recordAssistantUsage(
      's1',
      1,
      { inputTokens: 8000, cacheReadTokens: 40_000, cacheWriteTokens: 1000, outputTokens: 1000, totalTokens: 50_000 },
      0.3,
      16_384,
    )
    expect(u1.dropped).toBe(false)

    // Mid-session system prompt mutation (#2) followed by cache drop -> system-prompt-mutated
    ledger.recordSystemPrompt('s1', false)
    const u2 = ledger.recordAssistantUsage(
      's1',
      1,
      { inputTokens: 45_000, cacheReadTokens: 4000, outputTokens: 800, totalTokens: 49_800 },
      0.3,
      16_384,
    )
    expect(u2).toEqual({ dropped: true, lostTokens: 36_000, cause: 'system-prompt-mutated' })

    // Re-warm cache, then compaction/end + post-compaction node-0 system/message -> MUST attribute to compaction, NOT system-prompt-mutated!
    ledger.recordAssistantUsage('s1', 2, { promptTokens: 60_000, cachedInputTokens: 50_000, completionTokens: 500 }, 0.3, 16_384)
    ledger.recordCompactionEnd('s1')
    ledger.recordSystemPrompt('s1', true)
    const u3 = ledger.recordAssistantUsage('s1', 2, { promptTokens: 25_000, cachedInputTokens: 10_000, completionTokens: 500 }, 0.3, 16_384)
    expect(u3.dropped).toBe(true)
    expect(u3.cause).toBe('compaction')

    // Missing usage payload MUST clear pending flags so they do not bleed into future steps
    ledger.recordSystemPrompt('s1', true)
    ledger.recordAssistantUsage('s1', 2, undefined, 0.3, 16_384)
    ledger.recordAssistantUsage('s1', 2, { inputTokens: 5000, cacheReadTokens: 40_000, outputTokens: 500 }, 0.3, 16_384)
    const u4 = ledger.recordAssistantUsage('s1', 2, { inputTokens: 40_000, cacheReadTokens: 0, outputTokens: 500 }, 0.3, 16_384)
    expect(u4.cause).toBe('prefix-miss')
  })

  it('prevents OpenAI promptTokens double-counting, resists NaN poisoning, and sanitizes display IDs', () => {
    const ledger = new TelemetryLedger(8)
    // OpenAI-style promptTokens WITHOUT totalTokens: promptTokens (50K) already includes cachedInputTokens (40K)!
    ledger.recordAssistantUsage(
      'openai-sess',
      1,
      { promptTokens: 50_000, cachedInputTokens: 40_000, completionTokens: 2_000 },
      0.3,
      16_384,
    )
    const s1 = ledger.getOrCreate('openai-sess')
    expect(s1.inputTokens).toBe(10_000)
    expect(s1.cacheReadTokens).toBe(40_000)
    expect(s1.promptTokensTotal).toBe(50_000)
    expect(s1.totalTokens).toBe(52_000)

    // NaN / negative / Infinity must never poison totals
    ledger.recordAssistantUsage(
      'openai-sess',
      1,
      { inputTokens: Number.NaN, cacheReadTokens: -500, outputTokens: Number.POSITIVE_INFINITY },
      0.3,
      16_384,
    )
    expect(Number.isFinite(s1.totalTokens)).toBe(true)
    expect(s1.totalTokens).toBe(52_000)

    const dirty = ledger.getOrCreate('sess-\x1b[31minject\nline')
    const report = formatStatusReport(dirty, 180_000, 42_000)
    expect(report).not.toContain('\x1b')
    expect(report).toContain('cache write')
    expect(formatStatusReport(ledger.reset('openai-sess'), 0)).toContain('disabled')

    // Surrogate-pair-safe display ID truncation at 128 UTF-16 boundary
    const emojiId = ledger.getOrCreate(`🚀-${'a'.repeat(125)}🚀tail`)
    const emojiReport = formatStatusReport(emojiId, 180_000)
    expect(emojiReport).toContain('Session 🚀-')
    expect(emojiReport).not.toContain('\uD83D\n')
  })
})
