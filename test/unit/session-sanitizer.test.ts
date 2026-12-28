import { describe, expect, it, vi } from 'vitest'
import type { Session, SessionEvent, SessionEventInput, SessionSeq } from '@deepseek-ai/dsh-session'
import { compileContentGuardRules } from '../../src/content-guard-rules.js'
import {
  applySanitizeSelection,
  getNonReplaceableGuidance,
  listSanitizeCandidates,
  runLocalBisect,
  SANITIZED_TOOL_PLACEHOLDER,
} from '../../src/session-sanitizer.js'

const SYNTH_BLOCK = 'SYNTH_BLOCK_TERM_01'
const SYNTH_REDACT = 'SYNTH_REDACT_TERM_01'

function makeRules() {
  return compileContentGuardRules({
    pii: false,
    blockPatterns: [SYNTH_BLOCK],
    redactPatterns: [SYNTH_REDACT],
    blockRegex: [],
    redactRegex: [],
  })
}

function makeFakeSession(initialEvents: SessionEvent[], opts?: { readOnly?: boolean; failAppend?: boolean; inheritedBefore?: number }) {
  const events = new Map<number, SessionEvent>(initialEvents.map((e) => [e.seq as number, e]))
  const surfaceNodes: SessionSeq[] = initialEvents.map((e) => e.seq)
  let seq = initialEvents.length
  let contentGeneration = 0
  const appendSpy = vi.fn((inputs: readonly SessionEventInput[]) => {
    if (opts?.failAppend) throw new Error('write rejected')
    const added: SessionEvent[] = []
    for (const tuple of inputs) {
      const [type, data, meta] = tuple as unknown as [
        SessionEvent['type'],
        SessionEvent['data'],
        { surfaceOp?: { op: string; startSeq: SessionSeq; endSeq: SessionSeq } },
      ]
      const nextSeq = seq as SessionSeq
      seq += 1
      const ev = { seq: nextSeq, type, time: Date.now(), data } as SessionEvent
      events.set(nextSeq, ev)
      if (meta?.surfaceOp?.op === 'replace') {
        const idx = surfaceNodes.indexOf(meta.surfaceOp.startSeq)
        if (idx >= 0) surfaceNodes[idx] = nextSeq
        contentGeneration += 1
      } else {
        surfaceNodes.push(nextSeq)
      }
      added.push(ev)
    }
    return added
  })

  const session = {
    id: 'san-s1',
    get seq() {
      return seq
    },
    surface: {
      get nodes() {
        return surfaceNodes
      },
      systemNodes: [],
      replaceGeneration: 0,
      get contentGeneration() {
        return contentGeneration
      },
    },
    eventAt: (s: SessionSeq) => events.get(s),
    isOwnSeq: (s: SessionSeq) => (s as number) >= (opts?.inheritedBefore ?? 0),
    ...(opts?.readOnly ? {} : { append: appendSpy }),
  } as unknown as Session

  return { session, events, surfaceNodes, appendSpy, bumpSeq: () => { seq += 1 } }
}

describe('session-sanitizer: preview, atomic tool/result replace, stale/role guards, and local bisect', () => {
  it('previews visible nodes without raw text, atomically replaces hit tool/result keeping images, and is idempotent (TC-403-01/03/04)', () => {
    const img = { type: 'image', attachment: { path: 'x.png', mediaType: 'image/png' } }
    const rules = makeRules()
    const { session, events, appendSpy } = makeFakeSession([
      { seq: 0 as SessionSeq, type: 'system/message', time: 1, data: { message: { role: 'system', content: [{ type: 'text', text: 'sys' }] } } } as unknown as SessionEvent,
      { seq: 1 as SessionSeq, type: 'user/message', time: 2, data: { message: { role: 'user', content: [{ type: 'text', text: 'hi' }] } } } as unknown as SessionEvent,
      {
        seq: 2 as SessionSeq,
        type: 'tool/result',
        time: 3,
        data: {
          turn: 1,
          step: 1,
          message: { role: 'tool', toolCallId: 'tc-2', content: [{ type: 'text', text: `pre ${SYNTH_REDACT} post` }, img] },
        },
      } as unknown as SessionEvent,
      {
        seq: 3 as SessionSeq,
        type: 'tool/result',
        time: 4,
        data: {
          turn: 1,
          step: 2,
          message: { role: 'tool', toolCallId: 'tc-3', content: [{ type: 'text', text: `hard ${SYNTH_BLOCK}` }] },
        },
      } as unknown as SessionEvent,
    ])

    const preview = listSanitizeCandidates(session, rules, 1, { nowMs: 1_000 })
    expect(preview.candidates.map((c) => c.seq)).toEqual([2, 3])
    expect(JSON.stringify(preview)).not.toContain(SYNTH_REDACT)
    expect(JSON.stringify(preview)).not.toContain(SYNTH_BLOCK)

    // Mixed valid + invalid seq rejects entire batch with 0 appends.
    const mixed = applySanitizeSelection(session, preview, [2, 999], rules, { isBusy: false, configGen: 1, nowMs: 2_000 })
    expect(mixed.ok).toBe(false)
    expect(appendSpy).not.toHaveBeenCalled()

    // Apply both valid tool/result nodes in one atomic batch.
    const applied = applySanitizeSelection(session, preview, [2, 3], rules, { isBusy: false, configGen: 1, nowMs: 2_000 })
    expect(applied).toMatchObject({ ok: true, status: 'applied', sanitizedCount: 2 })
    expect(appendSpy).toHaveBeenCalledTimes(1)

    // Old events remain in append-only log, surface points to sanitized nodes, image preserved.
    expect(events.get(2)).toBeDefined()
    expect(session.surface.nodes).toEqual([0, 1, 4, 5])
    const rep2 = events.get(4)?.data as { message: { toolCallId: string; content: unknown[] } }
    expect(rep2.message.toolCallId).toBe('tc-2')
    expect(rep2.message.content[0]).toEqual({ type: 'text', text: 'pre [REDACTED] post' })
    expect(rep2.message.content[1]).toBe(img)
    const rep3 = events.get(5)?.data as { message: { content: Array<{ text: string }> } }
    expect(rep3.message.content[0]!.text).toBe(SANITIZED_TOOL_PLACEHOLDER)

    // Re-running on replaced clean nodes is a safe noop with zero additional writes.
    const preview2 = listSanitizeCandidates(session, rules, 1, { lastN: 2, nowMs: 3_000 })
    const noop = applySanitizeSelection(session, preview2, [4, 5], rules, { isBusy: false, configGen: 1, confirmWholeReplace: false, nowMs: 3_000 })
    expect(noop.ok).toBe(false) // clean node without confirmWholeReplace refuses rewrite
    const noop2 = applySanitizeSelection(session, preview2, [5], rules, { isBusy: false, configGen: 1, confirmWholeReplace: true, nowMs: 3_000 })
    expect(noop2.status).toBe('noop')
    expect(appendSpy).toHaveBeenCalledTimes(1)
  })

  it('rejects expired/stale previews, busy/read-only sessions, non-tool roles, and reports uncertain append failures (TC-403-02/05/06/07)', () => {
    const rules = makeRules()
    const { session, bumpSeq } = makeFakeSession([
      { seq: 0 as SessionSeq, type: 'user/message', time: 1, data: { message: { role: 'user', content: [{ type: 'text', text: SYNTH_BLOCK }] } } } as unknown as SessionEvent,
      { seq: 1 as SessionSeq, type: 'tool/result', time: 2, data: { turn: 1, step: 1, message: { role: 'tool', content: [{ type: 'text', text: SYNTH_REDACT }] } } } as unknown as SessionEvent,
    ])
    const preview = listSanitizeCandidates(session, rules, 1, { nowMs: 1_000 })
    expect(applySanitizeSelection(session, preview, [0], rules, { isBusy: false, configGen: 1, nowMs: 2_000 }).message).toContain('不允许原地替换')
    expect(getNonReplaceableGuidance('assistant')).toContain('新建干净会话')
    expect(applySanitizeSelection(session, preview, [1], rules, { isBusy: true, configGen: 1, nowMs: 2_000 }).ok).toBe(false)
    expect(applySanitizeSelection(session, preview, [1], rules, { isBusy: false, configGen: 1, nowMs: 70_000 }).ok).toBe(false)
    expect(applySanitizeSelection(session, preview, [1], rules, { isBusy: false, configGen: 2, nowMs: 2_000 }).ok).toBe(false)
    bumpSeq()
    expect(applySanitizeSelection(session, preview, [1], rules, { isBusy: false, configGen: 1, nowMs: 2_000 }).ok).toBe(false)

    // Read-only session rejects cleanly.
    const ro = makeFakeSession([
      { seq: 0 as SessionSeq, type: 'tool/result', time: 1, data: { turn: 1, step: 1, message: { role: 'tool', content: [{ type: 'text', text: SYNTH_REDACT }] } } } as unknown as SessionEvent,
    ], { readOnly: true })
    const roPrev = listSanitizeCandidates(ro.session, rules, 1, { nowMs: 1_000 })
    expect(applySanitizeSelection(ro.session, roPrev, [0], rules, { isBusy: false, configGen: 1, nowMs: 1_000 }).ok).toBe(false)

    // Failed append reports uncertain status (never claims applied or auto-replays).
    const fail = makeFakeSession([
      { seq: 0 as SessionSeq, type: 'tool/result', time: 1, data: { turn: 1, step: 1, message: { role: 'tool', content: [{ type: 'text', text: SYNTH_REDACT }] } } } as unknown as SessionEvent,
    ], { failAppend: true })
    const failPrev = listSanitizeCandidates(fail.session, rules, 1, { nowMs: 1_000 })
    expect(applySanitizeSelection(fail.session, failPrev, [0], rules, { isBusy: false, configGen: 1, nowMs: 1_000 }).status).toBe('uncertain')
  })

  it('keeps local bisect disabled by default and finds local hits boundedly when confirmed (TC-403-09)', () => {
    const rules = makeRules()
    const { session } = makeFakeSession([
      { seq: 0 as SessionSeq, type: 'tool/result', time: 1, data: { turn: 1, step: 1, message: { role: 'tool', content: [{ type: 'text', text: 'clean 0' }] } } } as unknown as SessionEvent,
      { seq: 1 as SessionSeq, type: 'tool/result', time: 2, data: { turn: 1, step: 2, message: { role: 'tool', content: [{ type: 'text', text: `hit ${SYNTH_BLOCK}` }] } } } as unknown as SessionEvent,
      { seq: 2 as SessionSeq, type: 'tool/result', time: 3, data: { turn: 1, step: 3, message: { role: 'tool', content: [{ type: 'text', text: 'clean 2' }] } } } as unknown as SessionEvent,
    ])
    const preview = listSanitizeCandidates(session, rules, 1, { lastN: 3, nowMs: 1_000 })
    expect(runLocalBisect(session, preview, rules, { allowLocalBisect: false, confirmed: true }).status).toBe('disabled')
    expect(runLocalBisect(session, preview, rules, { allowLocalBisect: true, confirmed: false }).status).toBe('disabled')
    const found = runLocalBisect(session, preview, rules, { allowLocalBisect: true, confirmed: true })
    expect(found.ok && found.status === 'found').toBe(true)
    expect(found.candidateSeqs).toEqual([1])
    expect(found.evaluations).toBeLessThanOrEqual(8)

    // Missing preview, none found, and aborted signal paths.
    expect(runLocalBisect(session, undefined, rules, { allowLocalBisect: true, confirmed: true }).status).toBe('none')
    const cleanOnly = makeFakeSession([
      { seq: 0 as SessionSeq, type: 'tool/result', time: 1, data: { turn: 1, step: 1, message: { role: 'tool', content: [{ type: 'text', text: 'clean' }] } } } as unknown as SessionEvent,
    ])
    const cleanPrev = listSanitizeCandidates(cleanOnly.session, rules, 1, { nowMs: 1_000 })
    expect(cleanPrev.candidates.length).toBe(1)
    expect(runLocalBisect(cleanOnly.session, cleanPrev, rules, { allowLocalBisect: true, confirmed: true }).status).toBe('none')
    const ab = new AbortController()
    ab.abort()
    expect(runLocalBisect(session, preview, rules, { allowLocalBisect: true, confirmed: true, signal: ab.signal }).status).toBe('incomplete')

    // Multi-hit candidates hit eval cap safely and return partial hits or incomplete without throwing.
    const multiEvents = Array.from({ length: 16 }, (_, idx) => ({
      seq: idx as SessionSeq,
      type: 'tool/result',
      time: idx + 1,
      data: { turn: 1, step: idx + 1, message: { role: 'tool', content: [{ type: 'text', text: idx % 2 === 0 ? SYNTH_BLOCK : 'clean' }] } },
    }) as unknown as SessionEvent)
    const multi = makeFakeSession(multiEvents)
    const multiPrev = listSanitizeCandidates(multi.session, rules, 1, { lastN: 16 })
    const multiRes = runLocalBisect(multi.session, multiPrev, rules, { allowLocalBisect: true, confirmed: true })
    expect(multiRes.evaluations).toBeLessThanOrEqual(8)

    // append-unavailable reason when session is read-only.
    const ro2 = makeFakeSession([
      { seq: 0 as SessionSeq, type: 'tool/result', time: 1, data: { turn: 1, step: 1, message: { role: 'tool', content: [{ type: 'text', text: 'clean' }] } } } as unknown as SessionEvent,
    ], { readOnly: true })
    expect(listSanitizeCandidates(ro2.session, rules, 1).candidates[0]?.reason).toBe('append-unavailable')
  })

  it('covers missing events, inherited prefix, error/meta taint, non-array content, and uncertain post-append verification', () => {
    const rules = makeRules()
    const { session } = makeFakeSession(
      [
        { seq: 0 as SessionSeq, type: 'assistant/message', time: 1, data: { message: { role: 'assistant', content: [{ type: 'text', text: 'a' }] } } } as unknown as SessionEvent,
        { seq: 1 as SessionSeq, type: 'developer/message', time: 2, data: { message: { role: 'developer', content: [{ type: 'text', text: 'd' }] } } } as unknown as SessionEvent,
        { seq: 2 as SessionSeq, type: 'tool/result', time: 3, data: { turn: 1, step: 1, message: { role: 'tool', content: [{ type: 'text', text: SYNTH_REDACT }] } } } as unknown as SessionEvent,
        { seq: 3 as SessionSeq, type: 'tool/result', time: 4, data: { turn: 1, step: 2, error: { reason: SYNTH_BLOCK }, message: { role: 'tool', content: [{ type: 'text', text: SYNTH_REDACT }] } } } as unknown as SessionEvent,
        { seq: 4 as SessionSeq, type: 'tool/result', time: 5, data: { turn: 1, step: 3, meta: { note: SYNTH_BLOCK }, message: { role: 'tool', content: [{ type: 'text', text: SYNTH_REDACT }] } } } as unknown as SessionEvent,
        { seq: 5 as SessionSeq, type: 'tool/result', time: 6, data: { turn: 1, step: 4, message: { role: 'tool', content: 'not-array' } } } as unknown as SessionEvent,
      ],
      { inheritedBefore: 3 },
    )
    const preview = listSanitizeCandidates(session, rules, 1, { lastN: 4, nowMs: 1_000 })
    expect(preview.candidates.find((c) => c.seq === 2)?.reason).toBe('inherited-prefix-readonly')
    expect(applySanitizeSelection(session, undefined, [3], rules, { isBusy: false, configGen: 1 }).ok).toBe(false)
    expect(applySanitizeSelection(session, preview, [], rules, { isBusy: false, configGen: 1 }).ok).toBe(false)
    expect(applySanitizeSelection(session, preview, [-1], rules, { isBusy: false, configGen: 1 }).ok).toBe(false)
    expect(applySanitizeSelection(session, preview, [3, 3], rules, { isBusy: false, configGen: 1 }).ok).toBe(false)
    expect(applySanitizeSelection(session, preview, [3], rules, { isBusy: false, configGen: 1, nowMs: 1_000 }).message).toContain('error 元数据')
    expect(applySanitizeSelection(session, preview, [4], rules, { isBusy: false, configGen: 1, nowMs: 1_000 }).message).toContain('meta 元数据')
    expect(applySanitizeSelection(session, preview, [5], rules, { isBusy: false, configGen: 1, nowMs: 1_000 }).message).toContain('结构不可无损保留')

    // Missing event + aborted list preview.
    const hole = makeFakeSession([
      { seq: 0 as SessionSeq, type: 'tool/result', time: 1, data: { turn: 1, step: 1, message: { role: 'tool', content: [{ type: 'text', text: SYNTH_REDACT }] } } } as unknown as SessionEvent,
    ])
    hole.surfaceNodes.push(99 as SessionSeq)
    const holePrev = listSanitizeCandidates(hole.session, rules, 1, { nowMs: 1_000 })
    expect(holePrev.candidates.some((c) => c.reason === 'event-unavailable')).toBe(true)

    const ab = new AbortController()
    ab.abort()
    expect(listSanitizeCandidates(hole.session, rules, 1, { signal: ab.signal }).incomplete).toBe(true)

    // Uncertain when host append returns without removing old seq from surface.nodes.
    const sticky = makeFakeSession([
      { seq: 0 as SessionSeq, type: 'tool/result', time: 1, data: { turn: 1, step: 1, message: { role: 'tool', content: [{ type: 'text', text: SYNTH_REDACT }] } } } as unknown as SessionEvent,
    ])
    const stickySession = {
      ...sticky.session,
      append: vi.fn(() => []),
    } as unknown as Session
    const sp = listSanitizeCandidates(stickySession, rules, 1, { nowMs: 1_000 })
    expect(applySanitizeSelection(stickySession, sp, [0], rules, { isBusy: false, configGen: 1, nowMs: 1_000 }).status).toBe('uncertain')
  })
})
