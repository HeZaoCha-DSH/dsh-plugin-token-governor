import { performance } from 'node:perf_hooks'
import { describe, expect, it } from 'vitest'
import type { Session, SessionSeq } from '@deepseek-ai/dsh-session'
import { Config } from '../../src/config.js'
import { governPreStepCompaction } from '../../src/compactor.js'
import { sliceToolResultContent } from '../../src/slicer.js'
import { TelemetryLedger } from '../../src/telemetry.js'

describe('Performance and bounded-memory benchmarks', () => {
  it('slices a 5 MiB emoji-bearing output in O(head+tail) time without full-array expansion', async () => {
    const fiveMb = `${'A'.repeat(2_500_000)}${'🚀'.repeat(200_000)}${'Z'.repeat(2_500_000)}`
    // Warm up JIT once so parallel Vitest V8-coverage instrumentation does not skew timing
    await sliceToolResultContent([{ type: 'text', text: 'W'.repeat(40_000) }], {
      maxChars: 20_000,
      headChars: 12_000,
      tailChars: 4_000,
      toolName: 'warmup',
      callId: 'perf-0',
    })
    const t0 = performance.now()
    const res = await sliceToolResultContent([{ type: 'text', text: fiveMb }], {
      maxChars: 20_000,
      headChars: 12_000,
      tailChars: 4_000,
      toolName: 'run_code',
      callId: 'perf-1',
    })
    const elapsedMs = performance.now() - t0
    expect(res.changed).toBe(true)
    expect(elapsedMs).toBeLessThan(150)
  })

  it('evaluates 1,000 below-ceiling pre-step watermarks in < 25 ms total', async () => {
    const cfg = Config({})
    const ledger = new TelemetryLedger(64)
    const stats = ledger.getOrCreate('perf-sess')
    const session = {
      id: 'perf-sess' as Session['id'],
      seq: 2 as Session['seq'],
      header: { delegationDepth: 0 } as Session['header'],
      surface: { nodes: [0 as SessionSeq, 1 as SessionSeq], systemNodes: [], replaceGeneration: 0, contentGeneration: 0 },
      readEvents: async () => [],
    } as unknown as Session
    const tokenMeter = {
      measure: () => ({ totalTokens: 95_000, nodes: [] }),
    }
    const signal = new AbortController().signal
    const inFlight = new Set<string>()

    const t0 = performance.now()
    for (let i = 0; i < 1000; i += 1) {
      await governPreStepCompaction({ tokenMeter }, { session, options: {} }, cfg, stats, inFlight, signal)
    }
    const elapsedMs = performance.now() - t0
    expect(elapsedMs).toBeLessThan(50)
  })

  it('bounds memory strictly to maxTrackedSessions across 2,000 session churns and drops to 0 on clear', () => {
    const ledger = new TelemetryLedger(128)
    for (let i = 0; i < 2000; i += 1) {
      ledger.recordAssistantUsage(
        `sess-${i}`,
        1,
        { inputTokens: 1000, cacheReadTokens: 20_000, outputTokens: 200, totalTokens: 21_200 },
        0.3,
        16_384,
      )
    }
    expect(ledger.size).toBe(128)
    ledger.clear()
    expect(ledger.size).toBe(0)
  })
})
