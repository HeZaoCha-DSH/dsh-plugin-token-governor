import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import type { PostToolDecision, ToolExecution, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import { buildBiReport, renderBiHtml } from '../../src/bi.js'
import { assertValidConfig, Config, resolveContentGuardConfig } from '../../src/config.js'
import {
  buildSafeSummary,
  classifyModelFailure,
  createLocalRefusedFinishChunk,
  guardInputMessages,
  guardToolResult,
  GuardSummaryStore,
  isSafeProviderRequestId,
  LOCAL_STREAM_BLOCK_MESSAGE,
  scanOutboundRequest,
} from '../../src/content-guard.js'
import {
  applyRedactionSpans,
  compileContentGuardRules,
  createScanBudget,
  describeCompiledRules,
  FIXED_REDACT_PLACEHOLDER,
  MAX_SINGLE_TEXT_UNITS,
  SCAN_WINDOW_UNITS,
  scanText,
  validateAndMeasureBoundedRegex,
} from '../../src/content-guard-rules.js'
import { PersistentLedgerStore, readLedgerRecords, writeFileSafeAtomic } from '../../src/ledger-store.js'
import { apply } from '../../src/plugin.js'
import { formatStatusReport, TelemetryLedger } from '../../src/telemetry.js'

const SYNTH_BLOCK = 'SYNTH_BLOCK_TERM_01'
const SYNTH_REDACT = 'SYNTH_REDACT_TERM_01'
const FAKE_SK = 'sk-test-fake-0000000000000000'
const FAKE_AKIA = 'AKIAFAKE000000000000'
const FAKE_GH = 'ghp_012345678901234567890123'
const FAKE_BEARER = 'Bearer abcdefghijklmnopqrstuvwx123456'
const FAKE_EMAIL = 'synthetic@example.invalid'
const FAKE_PHONE = '13800138000'

function makeRules(overrides?: Partial<{
  pii: boolean
  blockPatterns: string[]
  redactPatterns: string[]
  blockRegex: string[]
  redactRegex: string[]
}>) {
  return compileContentGuardRules({
    pii: overrides?.pii ?? false,
    blockPatterns: overrides?.blockPatterns ?? [SYNTH_BLOCK],
    redactPatterns: overrides?.redactPatterns ?? [SYNTH_REDACT],
    blockRegex: overrides?.blockRegex ?? [],
    redactRegex: overrides?.redactRegex ?? [],
  })
}

function deepFreeze<T>(val: T): T {
  if (val && typeof val === 'object') {
    Object.freeze(val)
    for (const k of Object.keys(val as Record<string, unknown>)) {
      deepFreeze((val as Record<string, unknown>)[k])
    }
  }
  return val
}

describe('content-guard-rules: bounded regex, windowing, and redaction', () => {
  it('accepts provably bounded regexes and rejects ReDoS/unsupported syntax (TC-401-10)', () => {
    expect(validateAndMeasureBoundedRegex('TOK-[0-9]{4,8}')).toEqual({ ok: true, maxWidth: 12 })
    expect(validateAndMeasureBoundedRegex('[A-Z]{2}\\d{3}')).toEqual({ ok: true, maxWidth: 5 })
    for (const bad of [
      '',
      'a'.repeat(129),
      '(a+)+$',
      '(foo|bar)',
      'a*',
      'a+',
      'a?',
      '^abc',
      'abc$',
      'a{0,5}',
      'a{5,2}',
      'a{257}',
      'a{2}{3}',
      '[[a]]',
      '[a',
      'a]',
      'a{1,2',
      'a{x}',
      '\\1',
      '[\\1]',
      '[]',
      'a{100}b{100}c{100}',
    ]) {
      expect(validateAndMeasureBoundedRegex(bad).ok, `expected rejected: ${bad}`).toBe(false)
    }
  })

  it('rejects empty/oversized/count-exceeded rules and placeholder-colliding rules', () => {
    expect(() => compileContentGuardRules({ pii: false, blockPatterns: [''], redactPatterns: [], blockRegex: [], redactRegex: [] })).toThrow()
    expect(() => compileContentGuardRules({ pii: false, blockPatterns: ['x'.repeat(129)], redactPatterns: [], blockRegex: [], redactRegex: [] })).toThrow()
    expect(() => compileContentGuardRules({ pii: false, blockPatterns: [FIXED_REDACT_PLACEHOLDER], redactPatterns: [], blockRegex: [], redactRegex: [] })).toThrow()
    expect(() => compileContentGuardRules({ pii: false, blockPatterns: [], redactPatterns: [], blockRegex: ['A{2}', 'B{2}', 'C{2}', 'D{2}', 'E{2}'], redactRegex: [] })).toThrow()
    expect(() => compileContentGuardRules({ pii: false, blockPatterns: Array.from({ length: 61 }, (_, i) => `B${i}`), redactPatterns: [], blockRegex: [], redactRegex: [] })).toThrow()
    const summary = describeCompiledRules(makeRules({ pii: true, blockRegex: ['X{4}'], redactRegex: ['Y{4}'] }))
    expect(summary.join(',')).not.toContain(SYNTH_BLOCK)
    expect(summary.join(',')).not.toContain('X{4}')
  })

  it('detects credentials, optional PII with digit boundary, and merges overlapping spans with block priority (TC-401-03/04/11)', () => {
    const actionOf = (r: ReturnType<typeof scanText>) => (r.ok ? r.action : r.reason)
    const noPii = makeRules({ pii: false })
    expect(actionOf(scanText(noPii, `safe ${FAKE_EMAIL} ${FAKE_PHONE}`))).toBe('allow')
    for (const secret of [FAKE_SK, FAKE_AKIA, FAKE_GH, FAKE_BEARER]) {
      const r = scanText(noPii, `prefix ${secret} suffix`)
      expect(r.ok && r.action === 'redact').toBe(true)
      if (r.ok) {
        const cleaned = applyRedactionSpans(`prefix ${secret} suffix`, r.spans)
        expect(cleaned).toBe(`prefix ${FIXED_REDACT_PLACEHOLDER} suffix`)
        expect(cleaned).not.toContain(secret)
      }
    }

    const withPii = makeRules({ pii: true })
    expect(actionOf(scanText(withPii, `mail ${FAKE_EMAIL}`))).toBe('redact')
    expect(actionOf(scanText(withPii, `tel ${FAKE_PHONE}`))).toBe('redact')
    // Long numeric ID must not false-positive as mobile phone.
    expect(actionOf(scanText(withPii, `id 123456${FAKE_PHONE}99`))).toBe('allow')

    // Overlapping redact + block must promote merged span to block.
    const overlapRules = makeRules({ redactPatterns: ['ABCD'], blockPatterns: ['CDEF'] })
    const ov = scanText(overlapRules, 'xxABCDEFyy')
    expect(ov.ok && ov.action === 'block' && ov.spans.length === 1).toBe(true)
  })

  it('handles window boundaries, UTF-16 surrogates, CRLF, and Windows paths cleanly (TC-401-11/13)', () => {
    const rules = makeRules()
    const pad = '中文A🙂'.repeat(Math.floor(SCAN_WINDOW_UNITS / 5))
    const sample = `${pad}${SYNTH_REDACT}\r\nC:\\SYNTH\\safe.txt🙂末尾`
    const res = scanText(rules, sample)
    expect(res.ok && res.action === 'redact').toBe(true)
    if (res.ok) {
      const out = applyRedactionSpans(sample, res.spans)
      expect(out).not.toContain(SYNTH_REDACT)
      expect(out).toContain('C:\\SYNTH\\safe.txt🙂末尾')
      expect(out).toContain('\r\n')
    }

    // Over single-text limit fails closed.
    const tooBig = 'a'.repeat(MAX_SINGLE_TEXT_UNITS + 1)
    const lim = scanText(rules, tooBig)
    expect(lim.ok).toBe(false)
    if (!lim.ok) expect(lim.reason).toBe('limit')

    // Aborted signal fails closed.
    const ac = new AbortController()
    ac.abort()
    const ab = scanText(rules, 'hello', createScanBudget(ac.signal))
    expect(ab.ok).toBe(false)

    // Expired budget fails closed.
    const expired = createScanBudget(undefined, Date.now() - 10_000)
    const to = scanText(rules, 'hello', expired)
    expect(to.ok).toBe(false)

    // Span limit fails closed.
    const spanBudget = createScanBudget()
    spanBudget.remainingSpans = 1
    const sp = scanText(rules, `${SYNTH_REDACT} ${SYNTH_REDACT}`, spanBudget)
    expect(sp.ok).toBe(false)
    if (!sp.ok) expect(sp.reason).toBe('span-limit')
  })

  it('meets 64 KiB and 256 KiB P95 scan budgets (TC-401-12)', () => {
    const rules = makeRules({ pii: true, blockRegex: ['BLK-[0-9]{4}'], redactRegex: ['RED-[0-9]{4}'] })
    const s64 = 'a'.repeat(65_536 - 20) + SYNTH_REDACT
    const s256 = 'a'.repeat(262_144 - 20) + SYNTH_REDACT
    const s256At = 'a'.repeat(262_144 - 16) + 'u@example.com'
    const s64AtSpam = '@'.repeat(65_536)
    const measureP95 = (text: string): number => {
      for (let i = 0; i < 5; i += 1) scanText(rules, text)
      const times: number[] = []
      for (let i = 0; i < 25; i += 1) {
        const t0 = performance.now()
        const res = scanText(rules, text)
        expect(res.ok).toBe(true)
        times.push(performance.now() - t0)
      }
      times.sort((a, b) => a - b)
      return times[Math.ceil(0.95 * times.length) - 1]!
    }
    expect(measureP95(s64)).toBeLessThan(100)
    expect(measureP95(s256)).toBeLessThan(150)
    expect(measureP95(s256At)).toBeLessThan(150)
    expect(measureP95(s64AtSpam)).toBeLessThan(100)
    const emailHit = scanText(rules, s256At)
    expect(emailHit.ok && emailHit.action === 'redact' && emailHit.matches.some((m) => m.category === 'pii')).toBe(true)
  })
})

describe('content-guard: input, tool result, deep-frozen stream, and failure classification', () => {
  it('blocks input messages, redacts tool text preserving images, and blocks unsafe block/value/additionalContexts (TC-401-01/03/04/06)', () => {
    const rules = makeRules()
    const badMsg = [{ role: 'user', content: [{ type: 'text', text: `ask ${SYNTH_BLOCK}` }] }] as unknown as UserMessage[]
    expect(guardInputMessages(rules, badMsg).action).toBe('block')
    const okMsg = [{ role: 'user', content: [{ type: 'text', text: 'SYNTH_SAFE_01' }] }] as unknown as UserMessage[]
    expect(guardInputMessages(rules, okMsg).action).toBe('allow')

    const exec = { name: 'read', callId: 'c1', signal: new AbortController().signal } as unknown as ToolExecution
    const imgBlock = { type: 'image', attachment: { path: 'a.png', mediaType: 'image/png' } }
    const result = { content: [{ type: 'text', text: `before ${FAKE_SK} after` }, imgBlock] } as unknown as ToolExecutionResult
    const acceptDec = { kind: 'accept', content: result.content } as unknown as PostToolDecision
    const redacted = guardToolResult(rules, exec, result, acceptDec)
    expect(redacted.kind).toBe('redact')
    if (redacted.decision.kind === 'accept' && redacted.decision.content) {
      expect(redacted.decision.content[0]).toEqual({ type: 'text', text: `before ${FIXED_REDACT_PLACEHOLDER} after` })
      expect(redacted.decision.content[1]).toBe(imgBlock)
    }

    const hardBlockDec = { kind: 'accept', content: [{ type: 'text', text: SYNTH_BLOCK }] } as unknown as PostToolDecision
    const blocked = guardToolResult(rules, exec, result, hardBlockDec)
    expect(blocked.kind).toBe('block')
    expect(blocked.decision.kind).toBe('block')

    // Existing block decision with tainted feedback must stay blocked and stripped.
    const taintedBlock = { kind: 'block', feedback: [{ type: 'text', text: SYNTH_BLOCK }] } as unknown as PostToolDecision
    const strippedBlock = guardToolResult(rules, exec, result, taintedBlock)
    expect(strippedBlock.kind).toBe('block')
    expect(JSON.stringify(strippedBlock.decision)).not.toContain(SYNTH_BLOCK)

    // Structured value decision with sensitive content blocks without mixing content+value.
    const valDec = { kind: 'accept', value: { secret: FAKE_SK } } as unknown as PostToolDecision
    expect(guardToolResult(rules, exec, result, valDec).kind).toBe('block')

    // Tainted additionalContexts blocks cleanly.
    const acDec = { kind: 'accept', content: [{ type: 'text', text: 'clean' }], additionalContexts: [{ text: SYNTH_BLOCK }] } as unknown as PostToolDecision
    expect(guardToolResult(rules, exec, result, acDec).kind).toBe('block')
  })

  it('scans deep-frozen llm/stream requests read-only without mutating or throwing (TC-401-08/09)', () => {
    const rules = makeRules()
    const frozen = deepFreeze({
      system: 'clean system',
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'clean' }] },
        { role: 'assistant', content: [{ type: 'reasoning', text: `leak ${SYNTH_BLOCK}` }] },
        { role: 'user', content: [{ type: 'image', data: `base64-${SYNTH_BLOCK}` }] },
      ],
      tools: [{ name: 'read', description: 'read file' }],
    })
    const res = scanOutboundRequest(rules, frozen)
    expect(res.ok && res.action === 'block').toBe(true)

    const cleanImg = deepFreeze({
      messages: [{ role: 'user', content: [{ type: 'image', data: `base64-${SYNTH_BLOCK}` }] }],
    })
    expect(scanOutboundRequest(rules, cleanImg).action).toBe('allow')

    const chunk = createLocalRefusedFinishChunk()
    expect(chunk.type).toBe('finish')
    expect(chunk.reason.kind).toBe('error')
    expect(chunk.reason.failure.code).toBe('CONTENT_REFUSED')
    expect(chunk.reason.failure.message).toBe(LOCAL_STREAM_BLOCK_MESSAGE)
  })

  it('classifies upstream content refusals accurately without swallowing ordinary errors (TC-402-01/02/03)', () => {
    expect(classifyModelFailure({ code: 'CONTENT_REFUSED', message: 'refused' })).toEqual({ action: 'stop', kind: 'content-refused' })
    expect(classifyModelFailure({ code: 'INVALID_REQUEST', status: 400, message: 'invalid_request_error: sensitive_words_detected' })).toEqual({ action: 'stop', kind: 'sensitive-words' })
    expect(classifyModelFailure({ code: 'HTTP_400', message: 'sensitive_words_detected' })).toEqual({ action: 'stop', kind: 'sensitive-words' })
    expect(classifyModelFailure({ code: 'INVALID_REQUEST', status: 400, message: 'bad JSON parameter' }).action).toBe('delegate')
    expect(classifyModelFailure({ code: 'HTTP_400', message: 'prefix_sensitive_words_detected_suffix' }).action).toBe('delegate')
    expect(classifyModelFailure({ code: 'RATE_LIMIT', status: 429, message: 'sensitive_words_detected' }).action).toBe('delegate')
    expect(classifyModelFailure({ code: 'AUTH', status: 401, message: 'bad key' }).action).toBe('delegate')
    const ac = new AbortController()
    ac.abort()
    expect(classifyModelFailure({ code: 'CONTENT_REFUSED' }, ac.signal)).toEqual({ action: 'delegate', kind: 'aborted' })

    expect(isSafeProviderRequestId('req_123.abc-4')).toBe('req_123.abc-4')
    expect(isSafeProviderRequestId(FAKE_SK)).toBeNull()
    expect(isSafeProviderRequestId(FAKE_AKIA)).toBeNull()
    expect(isSafeProviderRequestId(FAKE_GH)).toBeNull()
    expect(isSafeProviderRequestId(123)).toBeNull()
    expect(isSafeProviderRequestId('bad id with spaces')).toBeNull()
    expect(classifyModelFailure(undefined).action).toBe('delegate')
    expect(classifyModelFailure({ code: 'HTTP_400', message: 'sensitive_words_detected ' + 'a'.repeat(4100) }).action).toBe('delegate')
    expect(classifyModelFailure({ code: 'HTTP_400', message: '' }).action).toBe('delegate')
    expect(classifyModelFailure({ code: 'INTERNAL', status: 500, message: 'sensitive_words_detected' }).action).toBe('delegate')
  })

  it('covers traversal depth/container caps, aborted/incomplete paths, metadata hits, and additionalContexts', () => {
    const rules = makeRules()
    const abortedAc = new AbortController()
    abortedAc.abort()

    // Input incomplete on abort.
    expect(guardInputMessages(rules, [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] as unknown as UserMessage[], abortedAc.signal).action).toBe('incomplete')

    // Deeply nested outbound object triggers traversal depth cap.
    let nested: Record<string, unknown> = { leaf: 'ok' }
    for (let i = 0; i < 20; i += 1) nested = { child: nested }
    expect(scanOutboundRequest(rules, { messages: [nested] }).action).toBe('incomplete')

    // Container item cap triggers incomplete.
    const many = Array.from({ length: 4_105 }, () => 'ok')
    expect(scanOutboundRequest(rules, { messages: many }).action).toBe('incomplete')

    // Key name matching block rule blocks cleanly.
    expect(scanOutboundRequest(rules, { messages: [{ [SYNTH_BLOCK]: 'v' }] }).action).toBe('block')

    // Tool result: aborted, non-string text, metadata hit, clean block, tainted value/additionalContexts.
    const execAborted = { name: 'read', callId: 'c2', signal: abortedAc.signal } as unknown as ToolExecution
    const execOk = { name: 'read', callId: 'c3', signal: new AbortController().signal } as unknown as ToolExecution
    const baseRes = { content: [{ type: 'text', text: 'ok' }] } as unknown as ToolExecutionResult

    expect(guardToolResult(rules, execAborted, baseRes, { kind: 'accept', content: baseRes.content } as unknown as PostToolDecision).kind).toBe('incomplete')
    expect(guardToolResult(rules, execAborted, baseRes, { kind: 'block', feedback: [{ type: 'text', text: 'x' }] } as unknown as PostToolDecision).kind).toBe('incomplete')
    expect(guardToolResult(rules, execOk, baseRes, { kind: 'block', feedback: [{ type: 'text', text: 'safe err' }] } as unknown as PostToolDecision).kind).toBe('allow')
    expect(guardToolResult(rules, execOk, baseRes, { kind: 'block', feedback: [{ type: 'text', text: 'ok' }], additionalContexts: [{ text: SYNTH_BLOCK }] } as unknown as PostToolDecision).kind).toBe('block')
    expect(guardToolResult(rules, execOk, baseRes, { kind: 'accept', content: [{ type: 'text', text: 42 }] } as unknown as PostToolDecision).kind).toBe('incomplete')
    expect(guardToolResult(rules, execOk, baseRes, { kind: 'accept', content: [{ type: 'image', attachment: { path: SYNTH_BLOCK } }] } as unknown as PostToolDecision).kind).toBe('block')
    expect(guardToolResult(rules, execOk, baseRes, { kind: 'accept', value: { safe: true } } as unknown as PostToolDecision).kind).toBe('allow')
    expect(guardToolResult(rules, execOk, baseRes, { kind: 'accept', value: { safe: true }, additionalContexts: [{ text: SYNTH_BLOCK }] } as unknown as PostToolDecision).kind).toBe('block')
    expect(guardToolResult(rules, execAborted, baseRes, { kind: 'accept', value: { safe: true } } as unknown as PostToolDecision).kind).toBe('incomplete')
    expect(guardToolResult(rules, execOk, baseRes, { kind: 'accept', content: [{ type: 'text', text: 'ok' }], additionalContexts: [{ text: 'ok' }] } as unknown as PostToolDecision).kind).toBe('allow')
    const redWithAc = guardToolResult(rules, execOk, baseRes, { kind: 'accept', content: [{ type: 'text', text: SYNTH_REDACT }], additionalContexts: [{ text: 'ok' }] } as unknown as PostToolDecision)
    expect(redWithAc.kind).toBe('redact')
    const redAcAborted = { kind: 'accept', content: [{ type: 'text', text: 'ok' }], additionalContexts: [{ text: 'ok' }] } as unknown as PostToolDecision
    expect(guardToolResult(rules, execAborted, baseRes, redAcAborted).kind).toBe('incomplete')
    // Non-text block preserved when clean alongside redacted text.
    const cleanNonText = { type: 'file', attachment: { path: 'clean.txt' } }
    const mixed = guardToolResult(rules, execOk, baseRes, { kind: 'accept', content: [{ type: 'text', text: 'ok' }, cleanNonText] } as unknown as PostToolDecision)
    expect(mixed.kind).toBe('allow')
  })

  it('keeps GuardSummaryStore LRU-bounded and zero-text, and rejects invalid contentGuard config', () => {
    const store = new GuardSummaryStore(2)
    store.record('s1', buildSafeSummary('input', 'block', [{ ruleId: 'lit-block-1', category: 'custom-literal', action: 'block', offset: 0, length: 5 }]))
    store.record('s2', buildSafeSummary('tool', 'redact', []))
    // Touch s1 so s2 becomes oldest.
    for (let i = 0; i < 18; i += 1) {
      store.record('s1', buildSafeSummary('tool', 'redact', [], 'r'))
    }
    expect(store.get('s1').length).toBe(16)
    store.record('s3', buildSafeSummary('stream', 'block', []))
    expect(store.get('s2')).toEqual([])
    expect(store.get('s3').length).toBe(1)
    store.delete('s3')
    expect(store.get('s3')).toEqual([])
    store.clear()

    const badUnknown = { ...Config({}), contentGuard: { ...resolveContentGuardConfig(Config({})), extra: true } }
    expect(() => assertValidConfig(badUnknown as never)).toThrow(/unknown contentGuard/)
    const badBool = { ...Config({}), contentGuard: { ...resolveContentGuardConfig(Config({})), enabled: 'yes' } }
    expect(() => assertValidConfig(badBool as never)).toThrow(/must be a boolean/)
    const badArr = { ...Config({}), contentGuard: { ...resolveContentGuardConfig(Config({})), blockPatterns: [123] } }
    expect(() => assertValidConfig(badArr as never)).toThrow(/must be a string array/)
  })
})

describe('content-guard: plugin integration, dual 0.3/0.4 stop-retry, zero-call ledger & BI title redaction', () => {
  it('persists zero-call blocked sessions and redacts sessionTitle without inflating token call denominators (TC-402-05/08)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-cg-bi-'))
    const prevHome = process.env.DSH_HOME
    try {
      const ledgerFile = join(dir, 'ledger.jsonl')
      const projDir = join(dir, 'proj')
      const store = new PersistentLedgerStore(ledgerFile)
      const tel = new TelemetryLedger(16)
      tel.recordContentGuard('session-zero-call', 'blockedInputs', 1)
      tel.recordContentGuard('session-zero-call', 'retriesStopped', 1)
      const snap = tel.peek('session-zero-call')!
      expect(formatStatusReport(snap, 180_000)).toContain('Content Guard')
      store.enqueue(snap)
      await store.flush()

      const records = await readLedgerRecords(ledgerFile)
      expect(records.get('session-zero-call')?.contentGuard?.blockedInputs).toBe(1)

      // Durable atomic write with sync() succeeds cleanly.
      const outJson = join(dir, 'atomic.json')
      await writeFileSafeAtomic(outJson, '{"ok":true}\n')
      expect(readFileSync(outJson, 'utf8')).toBe('{"ok":true}\n')

      // BI report counts guard stats without inflating overall.sessions/calls, and redacts first-prompt title.
      const report = await buildBiReport({
        sessionsDir: join(dir, 'empty-sessions'),
        ledgerPath: ledgerFile,
        projCacheDir: projDir,
        liveSnapshots: tel.snapshotAll(),
        redactSessionTitles: true,
        includeContentGuard: true,
      })
      expect(report.overall.sessions).toBe(0)
      expect(report.contentGuard?.blockedInputs).toBe(1)
      expect(report.contentGuard?.retriesStopped).toBe(1)
      const html = renderBiHtml(report, { pluginVersion: '1.10.0' })
      expect(html).toContain('Content Guard')
      expect(html).toContain('stop-retry')
    } finally {
      if (prevHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = prevHome
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('wires pre-step reject, post-execute redact-before-spill, deep-frozen stream block, and dual 0.3/0.4 stop-retry in Cordis (TC-401-01/05/08, TC-402-01/02)', async () => {
    const ctx = new Context()
    const warnings: string[] = []
    ctx.logger = (() => ({ warn: (m: string) => warnings.push(m), info: () => {}, debug: () => {} })) as never

    const savedSpills: string[] = []
    const cmds = new Map<string, { handler: (inv: unknown) => Promise<{ kind: string; text: string }> }>()
    ctx.provide('commands')
    ;(ctx as unknown as Record<string, unknown>).commands = {
      register(def: { name: string; handler: (inv: unknown) => Promise<{ kind: string; text: string }> }) {
        cmds.set(def.name, def)
        return () => cmds.delete(def.name)
      },
    }

    const cfg = Config({
      ledgerPath: 'off',
      autoPromptTeamMode: false,
      maxToolResultChars: 500,
      toolResultHeadChars: 200,
      toolResultTailChars: 100,
      contentGuard: {
        enabled: true,
        pii: false,
        blockPatterns: [SYNTH_BLOCK],
        redactPatterns: [SYNTH_REDACT],
        blockRegex: [],
        redactRegex: [],
        allowLocalBisect: false,
      },
    })
    apply(ctx, cfg)

    const session = {
      id: 'cg-host-s1',
      seq: 2,
      header: { origin: 'user' },
      surface: { nodes: [], systemNodes: [], replaceGeneration: 0, contentGeneration: 0 },
    }
    const agent = {
      id: session.id,
      status: 'idle',
      session,
      options: {},
      model: { current: () => undefined, select: () => {} },
      ctx: {
        get: (k: string) =>
          k === 'spillStore'
            ? {
                saveText: async (req: { content: string }) => {
                  savedSpills.push(req.content)
                  return { locator: 'mem://spill/1', bytes: req.content.length, retrievalHint: 'hint' }
                },
              }
            : undefined,
      },
    }
    const signal = new AbortController().signal

    // 1. Pre-step blocks polluted user message before calling next().
    const preNext = vi.fn(async () => ({ kind: 'enter' as const, messages: [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'ok' }] }] }))
    const preRes = await ctx.waterfall(
      'agent/pre-step' as never,
      { agent, messages: [{ role: 'user', content: [{ type: 'text', text: `send ${SYNTH_BLOCK}` }] }], turn: 1, step: 1, signal } as never,
      preNext as never,
    )
    expect(preRes).toEqual({ kind: 'reject' })
    expect(preNext).not.toHaveBeenCalled()

    // 2. Post-execute redacts BEFORE slicing and spillStore.saveText sees ZERO raw secrets.
    const longText = `${'x'.repeat(400)} ${FAKE_SK} ${'y'.repeat(400)}`
    const toolExec = { name: 'pwsh', callId: 't1', agent, signal } as unknown as ToolExecution
    const toolRes = { content: [{ type: 'text', text: longText }] } as unknown as ToolExecutionResult
    const postRes = (await ctx.waterfall(
      'tools/post-execute' as never,
      toolExec as never,
      toolRes as never,
      (async () => ({ kind: 'accept', content: toolRes.content })) as never,
    )) as PostToolDecision
    expect(postRes.kind).toBe('accept')
    expect(JSON.stringify(postRes)).not.toContain(FAKE_SK)
    expect(savedSpills.length).toBeGreaterThan(0)
    expect(savedSpills.join('')).not.toContain(FAKE_SK)
    expect(savedSpills.join('')).toContain(FIXED_REDACT_PLACEHOLDER)

    // 3. Deep-frozen llm/stream short-circuits with zero downstream calls.
    const streamNext = vi.fn(async function* () {
      yield { type: 'finish', reason: { kind: 'stop' } }
    })
    const frozenOpts = deepFreeze({
      sessionId: session.id,
      messages: [{ role: 'user', content: [{ type: 'text', text: SYNTH_BLOCK }] }],
    })
    const chunks: unknown[] = []
    for await (const c of (ctx as unknown as { waterfall: (...a: unknown[]) => AsyncIterable<unknown> }).waterfall(
      'llm/stream',
      frozenOpts,
      streamNext,
    )) {
      chunks.push(c)
    }
    expect(streamNext).not.toHaveBeenCalled()
    expect(chunks.length).toBe(1)
    expect((chunks[0] as { reason: { failure: { code: string } } }).reason.failure.code).toBe('CONTENT_REFUSED')

    // 4. DSH 0.3 agent/request-error stops downstream mode: 'always' retry.
    const retry03 = vi.fn(async () => ({ kind: 'retry' as const }))
    const err03 = await ctx.waterfall(
      'agent/request-error' as never,
      {
        agent,
        turn: 1,
        step: 1,
        failure: { code: 'INVALID_REQUEST', status: 400, message: 'invalid_request_error: sensitive_words_detected', requestId: 'prov-1' },
        signal,
      } as never,
      retry03 as never,
    )
    expect(err03).toBeUndefined()
    expect(retry03).not.toHaveBeenCalled()

    // 5. DSH 0.4 agent/request-finish stops downstream mode: 'always' retry.
    const retry04 = vi.fn(async () => ({ kind: 'retry' as const }))
    const err04 = await ctx.waterfall(
      'agent/request-finish' as never,
      {
        agent,
        turn: 1,
        step: 2,
        attemptId: 'att-4',
        reason: { kind: 'error', failure: { code: 'CONTENT_REFUSED', message: 'upstream refusal', requestId: 'prov-2' } },
        signal,
      } as never,
      retry04 as never,
    )
    expect(err04).toBeUndefined()
    expect(retry04).not.toHaveBeenCalled()

    // Ordinary error still delegates cleanly.
    const retryOther = vi.fn(async () => ({ kind: 'retry' as const }))
    const otherRes = await ctx.waterfall(
      'agent/request-finish' as never,
      {
        agent,
        turn: 1,
        step: 3,
        attemptId: 'att-5',
        reason: { kind: 'error', failure: { code: 'RATE_LIMIT', status: 429, message: 'slow down' } },
        signal,
      } as never,
      retryOther as never,
    )
    expect(otherRes).toEqual({ kind: 'retry' })
    expect(retryOther).toHaveBeenCalledTimes(1)

    // 6. /token-guard guard status | rules | test never leak raw pattern text.
    const cmd = cmds.get('token-guard')!
    const gs = await cmd.handler({ agent, rawInput: 'guard status', commandId: '1', attachments: [], signal })
    expect(gs.kind).toBe('success')
    expect(gs.text).toContain('inBlock=1')
    expect(gs.text).toContain('toolRedact=1')
    expect(gs.text).toContain('streamBlock=1')
    expect(gs.text).toContain('upstreamRefusal=2')
    expect(gs.text).toContain('stopRetry=2')
    const gr = await cmd.handler({ agent, rawInput: 'guard rules', commandId: '2', attachments: [], signal })
    expect(gr.kind).toBe('success')
    expect(gr.text).not.toContain(SYNTH_BLOCK)
    const gt = await cmd.handler({ agent, rawInput: 'guard test', commandId: '3', attachments: [], signal })
    expect(gt.kind).toBe('success')
    expect(gt.text).toContain('safe=allow')
    expect(gt.text).toContain('fakeCred=redact')
    expect(warnings.join('\n')).not.toContain(SYNTH_BLOCK)
    expect(warnings.join('\n')).not.toContain(FAKE_SK)

    // 7. Disabled / invalid guard & sanitize commands, full sanitize round-trip, bisect, post-check & incomplete stream.
    expect((await cmd.handler({ agent, rawInput: 'guard bogus', commandId: '4', attachments: [], signal })).kind).toBe('error')
    expect((await cmd.handler({ agent, rawInput: 'sanitize bogus', commandId: '5', attachments: [], signal })).kind).toBe('error')
    expect((await cmd.handler({ agent, rawInput: 'sanitize last 0', commandId: '6', attachments: [], signal })).kind).toBe('error')
    expect((await cmd.handler({ agent, rawInput: 'sanitize apply bad', commandId: '7', attachments: [], signal })).kind).toBe('error')
    expect((await cmd.handler({ agent, rawInput: 'sanitize bisect confirm', commandId: '8', attachments: [], signal })).kind).toBe('error')

    // Populate a tool/result node on session surface and run list -> last -> apply end-to-end.
    const sanEvents = new Map<number, Record<string, unknown>>([
      [0, { seq: 0, type: 'tool/result', time: 1, data: { turn: 1, step: 1, message: { role: 'tool', content: [{ type: 'text', text: SYNTH_REDACT }] } } }],
    ])
    const sanNodes = [0]
    const sanSession = {
      id: 'cg-san-cmd',
      seq: 1,
      header: { origin: 'user' },
      surface: {
        get nodes() { return sanNodes },
        systemNodes: [],
        replaceGeneration: 0,
        contentGeneration: 0,
      },
      eventAt: (s: number) => sanEvents.get(s),
      isOwnSeq: () => true,
      append: (inputs: unknown[][]) => {
        const tuple = inputs[0]!
        const nextSeq = 1
        sanEvents.set(nextSeq, { seq: nextSeq, type: tuple[0], data: tuple[1] })
        sanNodes[0] = nextSeq
        return [sanEvents.get(nextSeq)]
      },
    }
    const sanAgent = { ...agent, id: sanSession.id, session: sanSession }
    expect((await cmd.handler({ agent: sanAgent, rawInput: 'sanitize list', commandId: '9', attachments: [], signal })).kind).toBe('success')
    expect((await cmd.handler({ agent: sanAgent, rawInput: 'sanitize last 1', commandId: '10', attachments: [], signal })).kind).toBe('success')
    const appRes = await cmd.handler({ agent: sanAgent, rawInput: 'sanitize apply 0', commandId: '11', attachments: [], signal })
    expect(appRes.kind).toBe('success')
    expect(appRes.text).toContain('已净化 1')

    // Default subcommands ('guard', 'sanitize', 'sanitize last') and sanitize-uncertain status path.
    expect((await cmd.handler({ agent: sanAgent, rawInput: 'guard', commandId: '11a', attachments: [], signal })).kind).toBe('success')
    expect((await cmd.handler({ agent: sanAgent, rawInput: 'sanitize', commandId: '11b', attachments: [], signal })).kind).toBe('success')
    expect((await cmd.handler({ agent: sanAgent, rawInput: 'sanitize last', commandId: '11c', attachments: [], signal })).kind).toBe('success')
    const failSanSession = {
      ...sanSession,
      id: 'cg-san-uncertain',
      seq: 2,
      eventAt: (s: number) => (s === 0 ? { seq: 0, type: 'tool/result', time: 1, data: { turn: 1, step: 1, message: { role: 'tool', content: [{ type: 'text', text: SYNTH_REDACT }] } } } : undefined),
      surface: { nodes: [0], systemNodes: [], replaceGeneration: 0, contentGeneration: 0 },
      append: () => { throw new Error('disk full') },
    }
    const failSanAgent = { ...agent, id: failSanSession.id, session: failSanSession }
    expect((await cmd.handler({ agent: failSanAgent, rawInput: 'sanitize list', commandId: '11d', attachments: [], signal })).kind).toBe('success')
    const uncRes = await cmd.handler({ agent: failSanAgent, rawInput: 'sanitize apply 0', commandId: '11e', attachments: [], signal })
    expect(uncRes.kind).toBe('error')
    expect(uncRes.text).toContain('状态不明')
    const gsUnc = await cmd.handler({ agent: failSanAgent, rawInput: 'guard status', commandId: '11f', attachments: [], signal })
    expect(gsUnc.text).toContain('sanitize-uncertain')

    // Hard block and incomplete scan on tools/post-execute.
    const blockOut = (await ctx.waterfall(
      'tools/post-execute' as never,
      toolExec as never,
      { content: [{ type: 'text', text: SYNTH_BLOCK }] } as never,
      (async () => ({ kind: 'accept', content: [{ type: 'text', text: SYNTH_BLOCK }] })) as never,
    )) as PostToolDecision
    expect(blockOut.kind).toBe('block')

    const ab = new AbortController()
    ab.abort()
    const incToolOut = (await ctx.waterfall(
      'tools/post-execute' as never,
      { name: 'pwsh', callId: 't2', agent, signal: ab.signal } as never,
      toolRes as never,
      (async () => ({ kind: 'accept', content: [{ type: 'text', text: 'ok' }] })) as never,
    )) as PostToolDecision
    expect(incToolOut.kind).toBe('block')

    // Post-check rejects tainted message returned by downstream pre-step listener.
    const ctx2 = new Context()
    ctx2.logger = (() => ({ warn: () => {}, info: () => {}, debug: () => {} })) as never
    ctx2.provide('commands')
    const cmds2 = new Map<string, { handler: (inv: unknown) => Promise<{ kind: string; text: string }> }>()
    ;(ctx2 as unknown as Record<string, unknown>).commands = {
      register(def: { name: string; handler: (inv: unknown) => Promise<{ kind: string; text: string }> }) {
        cmds2.set(def.name, def)
        return () => cmds2.delete(def.name)
      },
    }
    apply(ctx2, Config({ ledgerPath: 'off', autoPromptTeamMode: false, contentGuard: { ...resolveContentGuardConfig(Config({})), enabled: false } }))
    await new Promise((r) => setImmediate(r))
    expect((await cmds2.get('token-guard')!.handler({ agent, rawInput: 'guard status', commandId: 'd1', attachments: [], signal })).kind).toBe('error')
    expect((await cmds2.get('token-guard')!.handler({ agent, rawInput: 'sanitize list', commandId: 'd2', attachments: [], signal })).kind).toBe('error')

    // Downstream pre-step tainting + safe stream pass-through + aborted stream + non-error request-finish.
    const postTaint = await ctx.waterfall(
      'agent/pre-step' as never,
      { agent, messages: [{ role: 'user', content: [{ type: 'text', text: 'clean' }] }], turn: 1, step: 1, signal } as never,
      (async () => ({ kind: 'enter', messages: [{ role: 'user', content: [{ type: 'text', text: SYNTH_BLOCK }] }] })) as never,
    )
    expect(postTaint).toEqual({ kind: 'reject' })

    const safeStreamNext = vi.fn(async function* () { yield { type: 'finish', reason: { kind: 'stop' } } })
    const safeChunks: unknown[] = []
    for await (const c of (ctx as unknown as { waterfall: (...a: unknown[]) => AsyncIterable<unknown> }).waterfall(
      'llm/stream',
      deepFreeze({ sessionId: session.id, messages: [{ role: 'user', content: [{ type: 'text', text: 'clean' }] }] }),
      safeStreamNext,
    )) safeChunks.push(c)
    expect(safeStreamNext).toHaveBeenCalledTimes(1)
    expect(safeChunks.length).toBe(1)

    const abChunks: unknown[] = []
    for await (const c of (ctx as unknown as { waterfall: (...a: unknown[]) => AsyncIterable<unknown> }).waterfall(
      'llm/stream',
      deepFreeze({ sessionId: session.id, signal: ab.signal, messages: [{ role: 'user', content: [{ type: 'text', text: 'clean' }] }] }),
      safeStreamNext,
    )) abChunks.push(c)
    expect((abChunks[0] as { reason: { failure: { code: string } } }).reason.failure.code).toBe('CONTENT_REFUSED')

    // Non-error request-finish delegates; local stream refusal stops without bumping upstreamRefusals.
    const stopFinishNext = vi.fn(async () => undefined)
    await ctx.waterfall(
      'agent/request-finish' as never,
      { agent, turn: 1, step: 4, attemptId: 'att-stop', reason: { kind: 'stop' }, signal } as never,
      stopFinishNext as never,
    )
    expect(stopFinishNext).toHaveBeenCalledTimes(1)

    await ctx.waterfall(
      'agent/request-finish' as never,
      { agent, turn: 1, step: 5, attemptId: 'att-local', reason: { kind: 'error', failure: { code: 'CONTENT_REFUSED', message: LOCAL_STREAM_BLOCK_MESSAGE } }, signal } as never,
      retry04 as never,
    )
    const gsAfter = await cmd.handler({ agent, rawInput: 'guard status', commandId: '12', attachments: [], signal })
    expect(gsAfter.text).toContain('upstreamRefusal=2')
    expect(gsAfter.text).toContain('stopRetry=3')
  })

  it('prepends stop-retry listeners ahead of pre-registered always-retry listeners on DSH 0.3 and 0.4', async () => {
    const ctx = new Context()
    ctx.logger = (() => ({ warn: () => {}, info: () => {}, debug: () => {} })) as never
    const preRetry03 = vi.fn(async () => ({ kind: 'retry' as const }))
    const preRetry04 = vi.fn(async () => ({ kind: 'retry' as const }))
    ctx.on('agent/request-error' as never, preRetry03 as never, { global: true })
    ctx.on('agent/request-finish' as never, preRetry04 as never, { global: true })

    apply(
      ctx,
      Config({
        ledgerPath: 'off',
        autoPromptTeamMode: false,
        contentGuard: { ...resolveContentGuardConfig(Config({})), enabled: true, blockPatterns: [SYNTH_BLOCK] },
      }),
    )

    const session = { id: 's-prepend', header: { cwd: process.cwd(), origin: 'interactive' } }
    const agent = { id: 'a-prepend', status: 'idle', session, ctx: { get: () => undefined }, options: { model: 'm' }, model: { current: () => ({ model: 'm' }), set: () => {} } }
    const signal = new AbortController().signal

    const r03 = await ctx.waterfall(
      'agent/request-error' as never,
      { agent, turn: 1, step: 1, failure: { status: 400, message: 'sensitive_words_detected', requestId: 'req-p03' }, signal } as never,
      (async () => ({ kind: 'retry' })) as never,
    )
    const r04 = await ctx.waterfall(
      'agent/request-finish' as never,
      { agent, turn: 1, step: 2, attemptId: 'att-p04', reason: { kind: 'error', failure: { code: 'CONTENT_REFUSED', message: 'refused', requestId: 'req-p04' } }, signal } as never,
      (async () => ({ kind: 'retry' })) as never,
    )
    expect(r03).toBeUndefined()
    expect(r04).toBeUndefined()
    expect(preRetry03).not.toHaveBeenCalled()
    expect(preRetry04).not.toHaveBeenCalled()
  })
})
