import { describe, expect, it, vi } from 'vitest'
import type { Session, SessionEvent, SessionSeq } from '@deepseek-ai/dsh-session'
import { Config } from '../../src/config.js'
import {
  effectiveBudgets,
  governPreStepCompaction,
  isSubagentSession,
  pruneOldToolResultsBuiltIn,
  selectBalancedPrefixSpan,
} from '../../src/compactor.js'
import { TelemetryLedger } from '../../src/telemetry.js'

function seq(n: number): SessionSeq {
  return n as SessionSeq
}

function makeFakeSession(
  events: SessionEvent[],
  systemSeqs: number[] = [0],
  header: { origin?: string; delegationDepth?: number } = {},
  surfaceNodes?: SessionSeq[],
): Session {
  const nodes = surfaceNodes ?? events.map((e) => e.seq)
  return {
    id: 'session-test' as Session['id'],
    seq: events.length as Session['seq'],
    header: header as Session['header'],
    surface: {
      nodes,
      systemNodes: systemSeqs.map((s) => ({ seq: seq(s), isEmpty: false })),
      replaceGeneration: 0,
      contentGeneration: 0,
    },
    readEvents: vi.fn().mockResolvedValue(events),
  } as unknown as Session
}

function ev(s: number, type: string, toolCalls = 0, isReplace = false): SessionEvent {
  const surfaceOp = isReplace ? { op: 'replace', start: seq(1), end: seq(1) } : 'append'
  if (type === 'assistant/message') {
    const content = Array.from({ length: toolCalls }, (_, idx) => ({ type: 'tool-call', id: `tc-${idx}` }))
    return { seq: seq(s), time: 1, type, surfaceOp, data: { message: { content } } } as unknown as SessionEvent
  }
  return { seq: seq(s), time: 1, type, surfaceOp, data: {} } as unknown as SessionEvent
}

type ReplaceTuple = [
  string,
  {
    turn?: number
    step?: number
    message?: { role?: string; toolCallId?: string; content?: Record<string, unknown>[] }
  },
  { surfaceOp?: { op?: string; startSeq?: number; endSeq?: number }; sourceEventSeqs?: number[] },
]

function toolResultEvent(s: number, toolCallId: string, content: readonly unknown[]): SessionEvent {
  return {
    seq: seq(s),
    time: s,
    type: 'tool/result',
    data: { turn: 1, step: 1, message: { role: 'tool', toolCallId, content } },
  } as unknown as SessionEvent
}

/**
 * Install an append mock that applies surface replacements back into `events`, so repeated passes
 * observe the stubs written by earlier passes (two-phase and idempotence tests).
 */
function installSurfaceReplaceAppend(session: Session, events: SessionEvent[], appended: unknown[]): void {
  ;(session as unknown as { append: (inputs: readonly unknown[]) => unknown[] }).append = vi.fn((inputs: readonly unknown[]) => {
    appended.push(inputs)
    for (const raw of inputs as ReplaceTuple[]) {
      const [type, data, meta] = raw
      const startSeq = meta?.surfaceOp?.startSeq
      if (typeof startSeq !== 'number') continue
      const idx = events.findIndex((event) => event.seq === seq(startSeq))
      if (idx < 0) continue
      events[idx] = {
        seq: seq(startSeq),
        time: events[idx]!.time,
        type,
        surfaceOp: meta.surfaceOp,
        data,
      } as unknown as SessionEvent
    }
    return []
  })
}

function appendedTuples(appended: unknown[], batchIndex = 0): ReplaceTuple[] {
  return appended[batchIndex] as ReplaceTuple[]
}

describe('Discrete watermark compactor & balanced span selection', () => {
  it('distinguishes root and subagent sessions', () => {
    const cfg = Config({})
    const root = makeFakeSession([], [0], { delegationDepth: 0 })
    const sub1 = makeFakeSession([], [0], { origin: 'subagent' })
    const sub2 = makeFakeSession([], [0], { delegationDepth: 2 })

    expect(isSubagentSession(root)).toBe(false)
    expect(isSubagentSession(sub1)).toBe(true)
    expect(isSubagentSession(sub2)).toBe(true)
    expect(effectiveBudgets(root, cfg).ceiling).toBe(180_000)
    expect(effectiveBudgets(sub1, cfg).ceiling).toBe(110_000)
  })

  it('protects leading system node 0, never cuts open tool-call pairs, and spans across mid-surface system deltas', async () => {
    const events = [
      ev(0, 'system/message'),
      ev(1, 'user/message'),
      ev(2, 'system/message'), // mid-surface system delta (e.g. Plan Mode toggle) MUST NOT wedge compaction!
      ev(3, 'assistant/message', 2), // opens 2 tool calls
      ev(4, 'tool/result'), // still 1 open
      ev(5, 'tool/result'), // balanced here!
      ev(6, 'assistant/message', 1),
      ev(7, 'tool/result'), // retained tail
    ]
    const session = makeFakeSession(events, [0, 2])
    const nodes = [
      { seq: seq(0), tokens: 20_000 },
      { seq: seq(1), tokens: 10_000 },
      { seq: seq(2), tokens: 2_000 },
      { seq: seq(3), tokens: 20_000 },
      { seq: seq(4), tokens: 40_000 },
      { seq: seq(5), tokens: 40_000 },
      { seq: seq(6), tokens: 15_000 },
      { seq: seq(7), tokens: 25_000 },
    ]

    // Retaining 45K keeps seq 7 + 6 + 5 (80K); cutting after seq 4 is unbalanced, so snaps back to seq 2 (spanning mid-surface system delta!)
    const span = await selectBalancedPrefixSpan(session, nodes, 45_000)
    expect(span).toEqual({ startSeq: seq(1), endSeq: seq(2) })

    // Retaining 35K keeps seq 7 + 6 (40K); spans cleanly across mid-surface system node 2 through seq 5!
    const span2 = await selectBalancedPrefixSpan(session, nodes, 35_000)
    expect(span2).toEqual({ startSeq: seq(1), endSeq: seq(5) })
  })

  it('prevents <4,096-token or single-checkpoint summarization thrash and detects stale surface nodes', async () => {
    // 1. Span < 4,096 tokens -> returns null instead of burning an LLM summary request
    const tinyEvents = [ev(0, 'system/message'), ev(1, 'user/message'), ev(2, 'user/message')]
    const tinySess = makeFakeSession(tinyEvents, [0])
    expect(
      await selectBalancedPrefixSpan(
        tinySess,
        [
          { seq: seq(0), tokens: 20_000 },
          { seq: seq(1), tokens: 2_500 },
          { seq: seq(2), tokens: 165_000 },
        ],
        48_000,
      ),
    ).toBeNull()

    // 2. Single already-compacted replacement checkpoint node (even >= 4,096 tokens) -> returns null!
    const checkpointEvents = [
      ev(0, 'system/message'),
      ev(10, 'user/message', 0, true), // replacement checkpoint at non-zero sparse seq (exercises binary search both directions!)
      ev(20, 'user/message'),
      ev(30, 'user/message'),
    ]
    const checkpointSess = makeFakeSession(checkpointEvents, [0], {}, [seq(0), seq(10), seq(30)])
    expect(
      await selectBalancedPrefixSpan(
        checkpointSess,
        [
          { seq: seq(0), tokens: 15_000 },
          { seq: seq(10), tokens: 8_000 },
          { seq: seq(30), tokens: 165_000 },
        ],
        48_000,
      ),
    ).toBeNull()

    // Missing event in log -> returns null
    const missingSess = makeFakeSession(checkpointEvents, [0], {}, [seq(0), seq(15), seq(30)])
    expect(
      await selectBalancedPrefixSpan(
        missingSess,
        [
          { seq: seq(0), tokens: 15_000 },
          { seq: seq(15), tokens: 15_000 },
          { seq: seq(30), tokens: 15_000 },
        ],
        5_000,
      ),
    ).toBeNull()

    // 3. Stale surface.nodes mismatch after readEvents() -> returns null safely
    const staleSess = makeFakeSession(tinyEvents, [0], {}, [seq(0), seq(2)])
    expect(
      await selectBalancedPrefixSpan(
        staleSess,
        [
          { seq: seq(0), tokens: 10_000 },
          { seq: seq(1), tokens: 10_000 },
          { seq: seq(2), tokens: 10_000 },
        ],
        5_000,
      ),
    ).toBeNull()

    // 4. Orphan tool/result -> returns null
    const orphanSess = makeFakeSession([ev(0, 'tool/result'), ev(1, 'user/message')], [])
    expect(
      await selectBalancedPrefixSpan(
        orphanSess,
        [
          { seq: seq(0), tokens: 8_000 },
          { seq: seq(1), tokens: 8_000 },
        ],
        1_000,
      ),
    ).toBeNull()
  })

  it('supports open-turn forcePrune below ceiling and deduplicates repeated checks on unchanged surface generation', async () => {
    const cfg = Config({ maxContextTokens: 100_000, retainRecentTokens: 20_000 })
    const ledger = new TelemetryLedger()
    const stats = ledger.getOrCreate('session-test')
    const events = [ev(0, 'system/message'), ev(1, 'user/message'), ev(2, 'user/message')]
    const session = makeFakeSession(events, [0])

    let currentTotal = 60_000 // below 100K ceiling
    const tokenMeter = {
      measure: vi.fn(() => ({
        totalTokens: currentTotal,
        nodes: [
          { seq: seq(0), tokens: 10_000 },
          { seq: seq(1), tokens: 2_000 }, // < 4096 so span returns null when above ceiling
          { seq: seq(2), tokens: currentTotal - 12_000 },
        ],
      })),
    }
    const toolResultPruner = {
      pruneSession: vi.fn(() => ({ charsRemoved: 14_000 })),
    }
    const compaction = { compactRegion: vi.fn() }
    const checkedGenerations = new WeakMap<Session, string>()

    // 1. forcePrune at 88% of ceiling (88K < 100K ceiling, >= 85K postPruneTarget) MUST ONLY prune and NEVER trigger Stage 2 LLM summary compaction!
    currentTotal = 88_000
    const r1 = await governPreStepCompaction(
      { tokenMeter, toolResultPruner, compaction },
      { session, options: {} },
      cfg,
      stats,
      new Set(),
      new AbortController().signal,
      { forcePrune: true, checkedGenerations },
    )
    expect(r1.prunedChars).toBe(14_000)
    expect(compaction.compactRegion).not.toHaveBeenCalled()

    // 2. Above ceiling with uncompactable giant tail: checks readEvents() ONCE, then skips on unchanged generation!
    currentTotal = 140_000
    await governPreStepCompaction(
      { tokenMeter, compaction },
      { session, options: {} },
      cfg,
      stats,
      new Set(),
      new AbortController().signal,
      { checkedGenerations },
    )
    expect(session.readEvents).toHaveBeenCalledTimes(1)

    await governPreStepCompaction(
      { tokenMeter, compaction },
      { session, options: {} },
      cfg,
      stats,
      new Set(),
      new AbortController().signal,
      { checkedGenerations },
    )
    // Unchanged seq + contentGeneration -> readEvents NOT called a second time!
    expect(session.readEvents).toHaveBeenCalledTimes(1)
  })

  it('falls through to compactRegion and contains pruner/compactor errors cleanly', async () => {
    const cfg = Config({ maxContextTokens: 100_000, retainRecentTokens: 20_000 })
    const ledger = new TelemetryLedger()
    const stats = ledger.getOrCreate('session-test')
    const events = [ev(0, 'system/message'), ev(1, 'user/message'), ev(2, 'assistant/message', 0), ev(3, 'user/message')]
    const session = makeFakeSession(events, [0])

    let currentTotal = 120_000
    const tokenMeter = {
      measure: vi.fn(() => ({
        totalTokens: currentTotal,
        nodes: [
          { seq: seq(0), tokens: 20_000 },
          { seq: seq(1), tokens: 40_000 },
          { seq: seq(2), tokens: 40_000 },
          { seq: seq(3), tokens: 20_000 },
        ],
      })),
    }
    const warn = vi.fn()
    const toolResultPruner = {
      pruneSession: vi.fn(() => {
        throw new Error('pruner glitch')
      }),
    }
    const compaction = {
      compactRegion: vi.fn(async () => {
        currentTotal = 45_000
        return { shadowedTokenCount: 80_000 }
      }),
    }

    const res = await governPreStepCompaction(
      { tokenMeter, toolResultPruner, compaction, warn },
      { session, options: {} },
      cfg,
      stats,
      new Set(),
      new AbortController().signal,
    )

    expect(warn).toHaveBeenCalledTimes(1)
    expect(compaction.compactRegion).toHaveBeenCalledWith(seq(1), seq(2), expect.anything(), expect.anything())
    expect(res.compactedTokens).toBe(80_000)
    expect(stats.proactiveCompactions).toBe(1)

    currentTotal = 130_000
    compaction.compactRegion.mockRejectedValueOnce(new Error('busy'))
    await governPreStepCompaction(
      { tokenMeter, compaction, warn },
      { session, options: {} },
      cfg,
      stats,
      new Set(),
      new AbortController().signal,
    )
    expect(warn).toHaveBeenCalledTimes(2)
  })

  it('prunes old oversized tool/result nodes via built-in compaction/prune protocol and falls back to compactIfNeeded when compactRegion fails', async () => {
    const cfg = Config({ maxContextTokens: 100_000, retainRecentTokens: 20_000 })
    const ledger = new TelemetryLedger()
    const stats = ledger.getOrCreate('session-builtin-prune')
    const bigText = 'X'.repeat(12_000)
    const prunedEv = {
      seq: seq(2),
      time: 2,
      type: 'tool/result',
      data: {
        turn: 1,
        step: 1,
        message: { role: 'tool', toolCallId: 'call_0', content: [{ type: 'text', text: '[dsh-token-governor: pruned old tool output (already)]' }] },
      },
    } as unknown as SessionEvent
    const smallToolEv = {
      seq: seq(3),
      time: 3,
      type: 'tool/result',
      data: {
        turn: 1,
        step: 1,
        message: { role: 'tool', toolCallId: 'call_s', content: [{ type: 'text', text: 'tiny' }] },
      },
    } as unknown as SessionEvent
    const oldToolEv = {
      seq: seq(4),
      time: 4,
      type: 'tool/result',
      data: {
        turn: 1,
        step: 1,
        message: { role: 'tool', toolCallId: 'call_1', content: [{ type: 'text', text: bigText }] },
      },
    } as unknown as SessionEvent
    const recentToolEv = {
      seq: seq(6),
      time: 6,
      type: 'tool/result',
      data: {
        turn: 1,
        step: 2,
        message: { role: 'tool', toolCallId: 'call_2', content: [{ type: 'text', text: bigText }] },
      },
    } as unknown as SessionEvent
    const events = [
      ev(0, 'system/message'),
      ev(1, 'assistant/message', 3),
      prunedEv,
      smallToolEv,
      oldToolEv,
      ev(5, 'assistant/message', 1),
      recentToolEv,
    ]
    const appendedBatches: unknown[] = []
    const session = makeFakeSession(events, [0])
    ;(session as unknown as { append: (inputs: readonly unknown[]) => unknown[] }).append = vi.fn((inputs: readonly unknown[]) => {
      appendedBatches.push(inputs)
      return []
    })

    let currentTotal = 120_000
    const tokenMeter = {
      measure: vi.fn(() => ({
        totalTokens: currentTotal,
        nodes: [
          { seq: seq(0), tokens: 5_000 },
          { seq: seq(1), tokens: 2_000 },
          { seq: seq(2), tokens: 1_000 },
          { seq: seq(3), tokens: 1_000 },
          { seq: seq(4), tokens: 60_000 },
          { seq: seq(5), tokens: 21_000 },
          { seq: seq(6), tokens: 30_000 },
        ],
      })),
    }
    const onSurfaceMutated = vi.fn()
    const onCompactionError = vi.fn()
    const compaction = {
      compactRegion: vi.fn(async () => {
        throw new Error('span rejected')
      }),
      compactIfNeeded: vi.fn(async () => {
        currentTotal = 40_000
        return { shadowedTokenCount: 55_000 }
      }),
    }

    // No external toolResultPruner -> Stage 1b built-in pruner skips prunedEv & smallToolEv, prunes oldToolEv (seq 4),
    // protects recentToolEv (seq 6), then Stage 2 falls back to compactIfNeeded when compactRegion throws!
    const res = await governPreStepCompaction(
      { tokenMeter, compaction, onSurfaceMutated, onCompactionError },
      { session, options: {} },
      cfg,
      stats,
      new Set(),
      new AbortController().signal,
    )

    expect(appendedBatches.length).toBe(1)
    const batch = appendedBatches[0] as [string, Record<string, unknown>, { surfaceOp?: { op: string; startSeq: number; endSeq: number }; sourceEventSeqs?: number[] }][]
    expect(Array.isArray(batch[0])).toBe(true)
    expect(batch[0]?.[0]).toBe('tool/result')
    expect(batch[0]?.[2]?.surfaceOp).toEqual({ op: 'replace', startSeq: 4, endSeq: 4 })
    expect(batch[0]?.[2]?.sourceEventSeqs).toEqual([4])
    expect(res.prunedChars).toBeGreaterThan(10_000)
    expect(res.compactedTokens).toBe(55_000)
    expect(onSurfaceMutated).toHaveBeenCalled()
    expect(onCompactionError).toHaveBeenCalledTimes(1)
    expect(compaction.compactIfNeeded).toHaveBeenCalledWith(expect.anything(), 'pressure', expect.anything())

    // Also cover append throw and compactIfNeeded throw containment
    currentTotal = 130_000
    ;(session as unknown as { append: ReturnType<typeof vi.fn> }).append.mockImplementationOnce(() => {
      throw new Error('readonly session')
    })
    compaction.compactIfNeeded.mockRejectedValueOnce(new Error('fallback failed'))
    const warn = vi.fn()
    const res2 = await governPreStepCompaction(
      { tokenMeter, compaction, warn, onCompactionError },
      { session, options: {} },
      cfg,
      stats,
      new Set(),
      new AbortController().signal,
    )
    expect(res2.prunedChars).toBe(0)
    expect(res2.compactedTokens).toBe(0)
    expect(warn).toHaveBeenCalled()

    // Direct guard branches on pruneOldToolResultsBuiltIn: short node list, stale length, retain-all, & already below targetTokens
    const zeroPrune = { charsRemoved: 0, imagesOffloaded: 0, imageTokensSaved: 0 }
    expect(await pruneOldToolResultsBuiltIn(session, [{ seq: seq(0), tokens: 100 }], 100, 50, 20, 0)).toEqual(zeroPrune)
    expect(
      await pruneOldToolResultsBuiltIn(
        session,
        [{ seq: seq(0), tokens: 100 }, { seq: seq(1), tokens: 100 }, { seq: seq(2), tokens: 100 }],
        300,
        50,
        20,
        0,
      ),
    ).toEqual(zeroPrune)
    expect(
      await pruneOldToolResultsBuiltIn(
        session,
        events.map((e) => ({ seq: e.seq, tokens: 100 })),
        700,
        100,
        999_999,
        0,
      ),
    ).toEqual(zeroPrune)
    expect(
      await pruneOldToolResultsBuiltIn(
        session,
        events.map((e) => ({ seq: e.seq, tokens: 100 })),
        500,
        1000,
        100,
        0,
      ),
    ).toEqual(zeroPrune)
  })

  it('offloads stale multimodal images outside retainImageSteps even when tokenMeter is absent', async () => {
    const cfg = Config({ maxContextTokens: 100_000, retainRecentTokens: 20_000, retainImageSteps: 2 })
    const ledger = new TelemetryLedger()
    const stats = ledger.getOrCreate('session-img-offload')
    stats.lastPromptTokens = 210_000 // Real provider pressure > 100K ceiling, with NO tokenMeter!

    const staleImgEv = {
      seq: seq(2),
      time: 2,
      type: 'tool/result',
      data: {
        turn: 1,
        step: 1,
        message: {
          role: 'tool',
          toolCallId: 'img_1',
          content: [
            { type: 'text', text: '<path>C:\\shots\\old-slide.png</path>' },
            { type: 'image', url: 'data:image/png;base64,AAA' },
          ],
        },
      },
    } as unknown as SessionEvent
    const recentImgEv = {
      seq: seq(6),
      time: 6,
      type: 'tool/result',
      data: {
        turn: 1,
        step: 3,
        message: {
          role: 'tool',
          toolCallId: 'img_2',
          content: [{ type: 'image', url: 'data:image/png;base64,BBB' }],
        },
      },
    } as unknown as SessionEvent

    const events = [
      ev(0, 'system/message'),
      ev(1, 'assistant/message', 1),
      staleImgEv,
      ev(3, 'assistant/message', 0),
      ev(4, 'user/message'),
      ev(5, 'assistant/message', 1),
      recentImgEv,
    ]
    const appended: unknown[] = []
    const session = makeFakeSession(events, [0])
    ;(session as unknown as { append: (inputs: readonly unknown[]) => unknown[] }).append = vi.fn((inputs: readonly unknown[]) => {
      appended.push(inputs)
      return []
    })

    // tokenMeter is intentionally undefined -> fallback uses stats.lastPromptTokens + synthesizeSurfaceNodes!
    const res = await governPreStepCompaction(
      {},
      { session, options: {} },
      cfg,
      stats,
      new Set(),
      new AbortController().signal,
    )

    expect(res.imagesOffloaded).toBe(1)
    expect(stats.imagesOffloaded).toBe(1)
    expect(appended).toHaveLength(1)
    const batch = appended[0] as [string, { message?: { content?: { text?: string }[] } }, { surfaceOp?: { op: string; startSeq: number; endSeq: number }; sourceEventSeqs?: number[] }][]
    expect(Array.isArray(batch[0])).toBe(true)
    expect(batch[0]?.[0]).toBe('tool/result')
    expect(batch[0]?.[2]?.surfaceOp).toEqual({ op: 'replace', startSeq: 2, endSeq: 2 })
    expect(batch[0]?.[2]?.sourceEventSeqs).toEqual([2])
    expect(batch[0]?.[1]?.message?.content?.[0]?.text).toContain('old-slide.png')
  })
})

describe('REQ-201 multimodal-safe built-in tool-result pruning', () => {
  it('prunes oversized text while preserving a recent protected image block untouched', async () => {
    const longText = `prefix-${'A'.repeat(3200 - 'prefix-'.length)}`
    const imageBlock = { type: 'image', url: 'data:image/png;base64,PROTECTED' }
    const events = [
      ev(0, 'system/message'),
      ev(1, 'assistant/message', 1),
      toolResultEvent(2, 'call_recent', [{ type: 'text', text: longText }, imageBlock]),
      ev(3, 'assistant/message', 0),
      ev(4, 'assistant/message', 0),
      ev(5, 'assistant/message', 0),
      ev(6, 'user/message'),
    ]
    const nodes = [
      { seq: seq(0), tokens: 5_000 },
      { seq: seq(1), tokens: 2_000 },
      { seq: seq(2), tokens: 50_000 },
      { seq: seq(3), tokens: 100 },
      { seq: seq(4), tokens: 100 },
      { seq: seq(5), tokens: 100 },
      { seq: seq(6), tokens: 100 },
    ]
    const appended: unknown[] = []
    const session = makeFakeSession(events, [0])
    installSurfaceReplaceAppend(session, events, appended)

    // retainImageSteps=4 keeps seq2's image protected; retainTokens=300 puts its 3200-char text inside the prune window.
    const res = await pruneOldToolResultsBuiltIn(session, nodes, 80_000, 30_000, 300, 4)
    expect(res.imagesOffloaded).toBe(0)
    expect(res.imageTokensSaved).toBe(0)
    expect(res.charsRemoved).toBeGreaterThan(2500)
    expect(appended).toHaveLength(1)

    const tuple = appendedTuples(appended)[0]!
    const content = tuple[1].message?.content ?? []
    expect(content).toHaveLength(2)
    const pruneStub = content[0] as { type?: string; text?: string }
    expect(pruneStub.type).toBe('text')
    expect(pruneStub.text?.startsWith('[dsh-token-governor: pruned old tool output')).toBe(true)
    expect(pruneStub.text).toContain('3,200 chars')
    expect(content[1]).toEqual(imageBlock)
    expect(content.some((block) => (block as { type?: string }).type === 'image')).toBe(true)
    expect(tuple[2]?.surfaceOp).toEqual({ op: 'replace', startSeq: 2, endSeq: 2 })

    // Second pass sees the prune stub and must not re-prune or count the protected image as offloaded.
    const res2 = await pruneOldToolResultsBuiltIn(session, nodes, 80_000, 30_000, 300, 4)
    expect(res2).toEqual({ charsRemoved: 0, imagesOffloaded: 0, imageTokensSaved: 0 })
    expect(appended).toHaveLength(1)
  })

  it('offloads only stale images from an old mixed result while preserving its short text verbatim', async () => {
    const pathPrefix = '<path>C:/shots/old-figure.png</path>'
    const shortText = `${pathPrefix}${'c'.repeat(300 - pathPrefix.length)}`
    const firstImage = { type: 'image', url: 'data:image/png;base64,OLD1' }
    const secondImage = { type: 'image', url: 'data:image/png;base64,OLD2' }
    const recentImage = { type: 'image', url: 'data:image/png;base64,RECENT' }
    const shortTextBlock = { type: 'text', text: shortText }
    const events = [
      ev(0, 'system/message'),
      ev(1, 'assistant/message', 1),
      toolResultEvent(2, 'call_stale', [shortTextBlock, firstImage, secondImage]),
      ev(3, 'assistant/message', 0),
      ev(4, 'user/message'),
      ev(5, 'assistant/message', 1),
      toolResultEvent(6, 'call_fresh', [{ type: 'text', text: 'fresh caption' }, recentImage]),
    ]
    const nodes = [
      { seq: seq(0), tokens: 5_000 },
      { seq: seq(1), tokens: 2_000 },
      { seq: seq(2), tokens: 60_000 },
      { seq: seq(3), tokens: 1_000 },
      { seq: seq(4), tokens: 1_000 },
      { seq: seq(5), tokens: 2_000 },
      { seq: seq(6), tokens: 9_000 },
    ]
    const appended: unknown[] = []
    const session = makeFakeSession(events, [0])
    installSurfaceReplaceAppend(session, events, appended)

    // retainImageSteps=2 makes seq2 stale; its 300-char text is below PRUNE_MIN_TOOL_CHARS and must survive.
    const res = await pruneOldToolResultsBuiltIn(session, nodes, 80_000, 30_000, 10_000, 2)
    expect(res).toEqual({ charsRemoved: 0, imagesOffloaded: 2, imageTokensSaved: 12_000 })
    expect(appended).toHaveLength(1)

    const tuple = appendedTuples(appended)[0]!
    expect(tuple[2]?.surfaceOp).toEqual({ op: 'replace', startSeq: 2, endSeq: 2 })
    expect(tuple[2]?.sourceEventSeqs).toEqual([2])
    expect(tuple[1].message?.role).toBe('tool')
    expect(tuple[1].message?.toolCallId).toBe('call_stale')
    const content = tuple[1].message?.content ?? []
    expect(content).toHaveLength(2)
    expect(content[0]).toEqual(shortTextBlock)
    expect((content[0] as { text?: string }).text).toBe(shortText)
    const imageStub = content[1] as { type?: string; text?: string }
    expect(imageStub.type).toBe('text')
    expect(imageStub.text?.startsWith('[dsh-token-governor: offloaded 2 stale image(s)')).toBe(true)
    expect(imageStub.text).toContain('old-figure.png')
    expect(content.some((block) => (block as { type?: string }).type === 'image')).toBe(false)

    // Second pass: imageAlreadyOffloaded with zero real image blocks -> no rewrite loop.
    const res2 = await pruneOldToolResultsBuiltIn(session, nodes, 80_000, 30_000, 10_000, 2)
    expect(res2).toEqual({ charsRemoved: 0, imagesOffloaded: 0, imageTokensSaved: 0 })
    expect(appended).toHaveLength(1)
  })

  it('handles simultaneous text+image pruning and a two-phase offload-then-text-prune idempotently', async () => {
    const pathPrefix = '<path>C:/shots/mixed-figure.png</path>'
    const longText = `${pathPrefix}${'m'.repeat(3200 - pathPrefix.length)}`
    const extA = { type: 'extension/annotation', id: 'ext-a', payload: { keep: true } }
    const extB = { type: 'citation', ref: 'doc#2' }
    const imageA = { type: 'image', url: 'data:image/png;base64,MIXA' }
    const imageB = { type: 'image', url: 'data:image/png;base64,MIXB' }
    const nodes = [
      { seq: seq(0), tokens: 5_000 },
      { seq: seq(1), tokens: 2_000 },
      { seq: seq(2), tokens: 50_000 },
      { seq: seq(3), tokens: 1_000 },
      { seq: seq(4), tokens: 1_000 },
      { seq: seq(5), tokens: 1_000 },
    ]
    const makeScenario = () => {
      const events = [
        ev(0, 'system/message'),
        ev(1, 'assistant/message', 1),
        toolResultEvent(2, 'call_mixed', [{ type: 'text', text: longText }, extA, imageA, extB, imageB]),
        ev(3, 'assistant/message', 0),
        ev(4, 'user/message'),
        ev(5, 'assistant/message', 0),
      ]
      const appended: unknown[] = []
      const session = makeFakeSession(events, [0])
      installSurfaceReplaceAppend(session, events, appended)
      return { events, appended, session }
    }

    // 1) Both eligible in one pass: retainImageSteps=2 makes seq2 stale, and total 80K > target 30K plus retainTokens=2K puts its 3200-char text in the prune window.
    const single = makeScenario()
    const both = await pruneOldToolResultsBuiltIn(single.session, nodes, 80_000, 30_000, 2_000, 2)
    expect(both.imagesOffloaded).toBe(2)
    expect(both.imageTokensSaved).toBe(12_000)
    expect(both.charsRemoved).toBeGreaterThan(2500)
    expect(single.appended).toHaveLength(1)

    const bothTuple = appendedTuples(single.appended)[0]!
    expect(bothTuple[0]).toBe('tool/result')
    expect(bothTuple[1].message?.role).toBe('tool')
    expect(bothTuple[1].message?.toolCallId).toBe('call_mixed')
    expect(bothTuple[2]).toEqual({
      surfaceOp: { op: 'replace', startSeq: 2, endSeq: 2 },
      sourceEventSeqs: [2],
    })
    const bothContent = bothTuple[1].message?.content ?? []
    expect(bothContent).toHaveLength(4)
    const bothPruneStub = bothContent[0] as { type?: string; text?: string }
    const bothImageStub = bothContent[2] as { type?: string; text?: string }
    expect(bothPruneStub.type).toBe('text')
    expect(bothPruneStub.text?.startsWith('[dsh-token-governor: pruned old tool output')).toBe(true)
    expect(bothPruneStub.text).toContain('3,200 chars')
    expect(bothImageStub.type).toBe('text')
    expect(bothImageStub.text?.startsWith('[dsh-token-governor: offloaded 2 stale image(s)')).toBe(true)
    expect(bothImageStub.text).toContain('mixed-figure.png')
    expect(bothContent[1]).toEqual(extA)
    expect(bothContent[3]).toEqual(extB)
    expect(bothContent.some((block) => (block as { type?: string }).type === 'image')).toBe(false)
    // charsRemoved is the net text-replacement saving only: original text minus the prune stub.
    expect(both.charsRemoved).toBe(longText.length - (bothPruneStub.text?.length ?? 0))

    // Second pass over both stubs: zero writes, no stub re-prune, no double counting.
    const bothAgain = await pruneOldToolResultsBuiltIn(single.session, nodes, 80_000, 30_000, 2_000, 2)
    expect(bothAgain).toEqual({ charsRemoved: 0, imagesOffloaded: 0, imageTokensSaved: 0 })
    expect(single.appended).toHaveLength(1)

    // 2) Two-phase: first pass sits below the text target but still offloads stale images; text stays intact.
    const phased = makeScenario()
    const phase1 = await pruneOldToolResultsBuiltIn(phased.session, nodes, 25_000, 30_000, 2_000, 2)
    expect(phase1).toEqual({ charsRemoved: 0, imagesOffloaded: 2, imageTokensSaved: 12_000 })
    expect(phased.appended).toHaveLength(1)
    const phase1Content = appendedTuples(phased.appended)[0]![1].message?.content ?? []
    expect(phase1Content).toHaveLength(4)
    expect(phase1Content[0]).toEqual({ type: 'text', text: longText })
    expect(phase1Content[1]).toEqual(extA)
    expect((phase1Content[2] as { text?: string }).text?.startsWith('[dsh-token-governor: offloaded 2 stale image(s)')).toBe(true)
    expect(phase1Content[3]).toEqual(extB)

    // Later pass above target: imageAlreadyOffloaded does NOT skip text pruning, and the existing offload stub is kept.
    const phase2 = await pruneOldToolResultsBuiltIn(phased.session, nodes, 80_000, 30_000, 2_000, 2)
    expect(phase2.imagesOffloaded).toBe(0)
    expect(phase2.imageTokensSaved).toBe(0)
    expect(phase2.charsRemoved).toBeGreaterThan(2500)
    expect(phased.appended).toHaveLength(2)
    const phase2Content = appendedTuples(phased.appended, 1)[0]![1].message?.content ?? []
    expect(phase2Content).toEqual(bothContent)
    expect(phase2Content[0]).toEqual(bothPruneStub)
    expect(phase2Content[2]).toEqual(bothImageStub)
    // Offload-then-prune reports the same total counters as the one-pass both-hit path.
    expect(phase1.imagesOffloaded + phase2.imagesOffloaded).toBe(both.imagesOffloaded)
    expect(phase1.imageTokensSaved + phase2.imageTokensSaved).toBe(both.imageTokensSaved)
    expect(phase1.charsRemoved + phase2.charsRemoved).toBe(both.charsRemoved)

    // Third pass on the two-phase result: fully idempotent, no loop.
    const phase3 = await pruneOldToolResultsBuiltIn(phased.session, nodes, 80_000, 30_000, 2_000, 2)
    expect(phase3).toEqual({ charsRemoved: 0, imagesOffloaded: 0, imageTokensSaved: 0 })
    expect(phased.appended).toHaveLength(2)
  })

  it('still offloads stale images from a previously text-pruned result and stays idempotent', async () => {
    // Reverse two-phase: text pruning happens first while the image is still within retainImageSteps,
    // then a later pass beyond the image window must offload the image without re-pruning the text stub.
    const longText = 'p'.repeat(3200)
    const image = { type: 'image', url: 'data:image/png;base64,LATE' }
    const events = [
      ev(0, 'system/message'),
      ev(1, 'assistant/message', 1),
      toolResultEvent(2, 'call_late', [{ type: 'text', text: longText }, image]),
      ev(3, 'assistant/message', 0),
      ev(4, 'assistant/message', 0),
      ev(5, 'assistant/message', 0),
      ev(6, 'user/message'),
    ]
    const nodes = [
      { seq: seq(0), tokens: 5_000 },
      { seq: seq(1), tokens: 2_000 },
      { seq: seq(2), tokens: 50_000 },
      { seq: seq(3), tokens: 100 },
      { seq: seq(4), tokens: 100 },
      { seq: seq(5), tokens: 100 },
      { seq: seq(6), tokens: 100 },
    ]
    const appended: unknown[] = []
    const session = makeFakeSession(events, [0])
    installSurfaceReplaceAppend(session, events, appended)

    // Pass 1: retainImageSteps=4 protects the image, but text is pruned; the image block must remain.
    const pass1 = await pruneOldToolResultsBuiltIn(session, nodes, 80_000, 30_000, 300, 4)
    expect(pass1.imagesOffloaded).toBe(0)
    expect(pass1.charsRemoved).toBeGreaterThan(2500)
    const pass1Content = appendedTuples(appended)[0]![1].message?.content ?? []
    expect(pass1Content).toHaveLength(2)
    expect((pass1Content[0] as { text?: string }).text?.startsWith('[dsh-token-governor: pruned old tool output')).toBe(true)
    expect(pass1Content[1]).toEqual(image)

    // Pass 2: retainImageSteps=2 now makes the image stale; textAlreadyPruned must not block image offload.
    const pass2 = await pruneOldToolResultsBuiltIn(session, nodes, 80_000, 30_000, 300, 2)
    expect(pass2).toEqual({ charsRemoved: 0, imagesOffloaded: 1, imageTokensSaved: 6_000 })
    expect(appended).toHaveLength(2)
    const pass2Content = appendedTuples(appended, 1)[0]![1].message?.content ?? []
    expect(pass2Content).toHaveLength(2)
    expect((pass2Content[0] as { text?: string }).text).toBe((pass1Content[0] as { text?: string }).text)
    expect((pass2Content[1] as { text?: string }).text?.startsWith('[dsh-token-governor: offloaded 1 stale image(s)')).toBe(true)

    // Pass 3: zero writes.
    const pass3 = await pruneOldToolResultsBuiltIn(session, nodes, 80_000, 30_000, 300, 2)
    expect(pass3).toEqual({ charsRemoved: 0, imagesOffloaded: 0, imageTokensSaved: 0 })
    expect(appended).toHaveLength(2)
  })
})
