import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import { buildBiReport, estimateCostUsd, renderBiCsv, renderBiHtml, scanSessionLogs, DEFAULT_PRICING } from '../../src/bi.js'
import { createLineAccumulator, parseMultiFrameZstd, parseSessionFileUncached } from '../../src/bi-scanner.js'
import { PersistentLedgerStore } from '../../src/ledger-store.js'
import { TelemetryLedger } from '../../src/telemetry.js'

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

describe('BI session-log scanner, Before/After analytics, HTML dashboard, and safe CSV export', () => {
  it('computes dual-currency cost estimates accurately', () => {
    const cost = estimateCostUsd(1_000_000, 10_000_000, 0, 1_000_000, DEFAULT_PRICING)
    // 0.28 + 10*0.028 + 0.42 = 0.98 USD
    expect(cost).toBeCloseTo(0.98, 4)
  })

  it('scans .jsonl.zstd and .jsonl logs, tolerates corrupt files, computes Before/After deltas, and renders XSS/formula-safe HTML & CSV', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-bi-test-'))
    tempDirs.push(root)
    const sessionsDir = join(root, 'sessions')
    const subDir1 = join(sessionsDir, 'ws-a', 'sess-before-1')
    const subDir2 = join(sessionsDir, 'ws-b', 'sess-after-1')
    const subDir3 = join(sessionsDir, 'ws-c', 'sess-corrupt')
    await mkdir(subDir1, { recursive: true })
    await mkdir(subDir2, { recursive: true })
    await mkdir(subDir3, { recursive: true })

    // 1. Baseline (Before) MULTI-FRAME concatenated .jsonl.zstd session (3 separate zstd frames, matching real DSH v4 logs!)
    const frame1 = zstdCompressSync(
      Buffer.from(
        `${JSON.stringify({
          type: 'session',
          version: 4,
          id: 'sess-before-1',
          createdAt: Date.parse('2026-12-10T10:00:00Z'),
          cwd: ' =CMD|"/C calc"!A0', // leading space + CSV formula injection test!
          origin: 'subagent',
          delegationDepth: 1,
        })}\n`,
        'utf8',
      ),
    )
    const frame2 = zstdCompressSync(
      Buffer.from(
        `${JSON.stringify({
          seq: 1,
          time: Date.parse('2026-12-10T10:01:00Z'),
          type: 'assistant/message',
          data: { usage: { inputTokens: 20_000, cacheReadTokens: 270_000, outputTokens: 10_000, totalTokens: 300_000 } },
        })}\n`,
        'utf8',
      ),
    )
    const frame3 = zstdCompressSync(
      Buffer.from(
        `${JSON.stringify({
          seq: 2,
          time: Date.parse('2026-12-10T10:02:00Z'),
          type: 'assistant/message',
          data: { usage: { promptTokens: 340_000, cachedInputTokens: 300_000, completionTokens: 10_000 } },
        })}\n`,
        'utf8',
      ),
    )
    await writeFile(join(subDir1, 'session.v4.jsonl.zstd'), Buffer.concat([frame1, frame2, frame3]))

    // 2. Governed (After) plain .jsonl session with lower avg tok/call (120K) and XSS probe in workspace
    const afterLines = [
      JSON.stringify({
        type: 'session',
        version: 4,
        id: 'sess-after-1',
        createdAt: Date.parse('2026-12-19T12:00:00Z'),
        cwd: '</script><script>alert(1)</script>',
        origin: 'subagent',
        delegationDepth: 1,
      }),
      JSON.stringify({
        seq: 1,
        time: Date.parse('2026-12-19T12:01:00Z'),
        type: 'assistant/message',
        data: { usage: { inputTokens: 8_000, cacheReadTokens: 110_000, outputTokens: 2_000, totalTokens: 120_000 } },
      }),
    ].join('\n')
    await writeFile(join(subDir2, 'session.v4.jsonl'), afterLines, 'utf8')

    // 3. Corrupt truncated .jsonl.zstd + 0-byte .jsonl.zstd + plain-text .zstd fallback -> all handled cleanly!
    await writeFile(join(subDir3, 'broken.jsonl.zstd'), Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0xff, 0x00, 0x01]))
    await writeFile(join(subDir3, 'empty.jsonl.zstd'), Buffer.alloc(0))
    await writeFile(
      join(subDir3, 'plain-ext.jsonl.zstd'),
      `${JSON.stringify({ type: 'session', id: 'plain-zstd-s1', createdAt: Date.parse('2026-12-11T00:00:00Z') })}\n${JSON.stringify({ seq: 1, type: 'assistant/message', data: { usage: { inputTokens: 500, outputTokens: 100 } } })}\n`,
      'utf8',
    )

    // 4. Persistent ledger record for sess-after-1 + live in-memory snapshot for sess-live-1
    const ledgerPath = join(root, 'ledger.jsonl')
    const store = new PersistentLedgerStore(ledgerPath)
    const mem = new TelemetryLedger(16)
    const afterStats = mem.getOrCreate('sess-after-1')
    afterStats.isSubagent = true
    afterStats.startedAt = Date.parse('2026-12-19T12:00:00Z')
    afterStats.effortAdjustments = 1
    mem.recordInlineSlice('sess-after-1', 64_000, true)
    mem.recordProactiveCompaction('sess-after-1', 80_000)
    mem.recordAssistantUsage(
      'sess-after-1',
      1,
      { inputTokens: 8_000, cacheReadTokens: 110_000, outputTokens: 2_000, totalTokens: 120_000 },
      0.3,
      16_384,
    )
    store.enqueue(afterStats)
    await store.flush()

    const liveMem = new TelemetryLedger(8)
    liveMem.recordProactivePrune('sess-live-1', 32_000)
    liveMem.recordAssistantUsage(
      'sess-live-1',
      1,
      { inputTokens: 5_000, cacheReadTokens: 50_000, outputTokens: 1_000, totalTokens: 56_000 },
      0.3,
      16_384,
    )

    const report = await buildBiReport({
      sessionsDir,
      ledgerPath,
      liveSnapshots: liveMem.snapshotAll(),
    })

    expect(report.scannedFiles).toBe(5)
    expect(report.skippedFiles).toBe(2)
    expect(report.before.sessions).toBe(2)
    expect(report.after.sessions).toBe(2)
    expect(report.comparison.hasBaselineAndGoverned).toBe(true)
    expect(report.comparison.avgTokensPerCallDeltaPct).toBeLessThan(-30)
    expect(report.savingsBreakdown.totalCompoundedTokens).toBeGreaterThan(100_000)
    expect(report.daily.length).toBeGreaterThanOrEqual(2)

    // Second buildBiReport hits mtime+size incremental scan cache cleanly
    const cachedReport = await buildBiReport({ sessionsDir, ledgerPath })
    expect(cachedReport.overall.calls).toBe(report.overall.calls - 1)

    // CSV formula-injection neutralization check (including leading space before '=')
    const csv = renderBiCsv(report)
    expect(csv).toContain("' =CMD|\"\"/C calc\"\"!A0")
    expect(csv).toContain('sess-before-1')
    expect(csv).toContain('sess-after-1')
    expect(report.before.calls).toBe(3)
    expect(report.topSessions.find((s) => s.sessionId === 'sess-before-1')?.calls).toBe(2) // proves frames 2 and 3 were BOTH decoded from multi-frame zstd!

    // HTML XSS escaping, CSP nonce, & embedded JSON script-breakout protection check
    const html = renderBiHtml(report, { scriptNonce: 'testnonce123' })
    expect(html).toContain('<script nonce="testnonce123">')
    expect(html).toContain('dsh-token-governor — Token Governance')
    expect(html).not.toContain('</script><script>alert(1)</script>')
    expect(html).toContain('\\u003c/script\\u003e')

    // Exercise billion-scale fmtCompact, numeric since, and reverse-order daily sorting
    const bigSession = [
      'not-json-header',
      JSON.stringify({
        seq: 1,
        time: Date.parse('2026-12-01T00:00:00Z'),
        type: 'assistant/message',
        data: { usage: { inputTokens: 1_200_000_000, cacheReadTokens: 0, outputTokens: 500_000 } },
      }),
    ].join('\n')
    await writeFile(join(sessionsDir, 'giant.jsonl'), bigSession, 'utf8')
    const report2 = await buildBiReport({
      sessionsDir,
      ledgerPath,
      since: Date.parse('2026-12-19T00:00:00Z'),
    })
    expect(renderBiHtml(report2)).toContain('B')
  })

  it('handles empty directories and corrupt zstd frames gracefully without NaN or division by zero', async () => {
    const emptyDir = await mkdtemp(join(tmpdir(), 'dsh-bi-empty-'))
    tempDirs.push(emptyDir)
    // Corrupt zstd file with valid RFC 8878 magic followed by invalid payload bytes.
    await writeFile(
      join(emptyDir, 'corrupt.jsonl.zstd'),
      Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0xff, 0xff, 0x00, 0x01]),
    )
    // Valid JSONL header with zero assistant/message usage events.
    await writeFile(
      join(emptyDir, 'nocalls.jsonl'),
      `${JSON.stringify({ id: 'no-calls', createdAt: Date.now() })}\n`,
      'utf8',
    )
    const report = await buildBiReport({
      sessionsDir: emptyDir,
      ledgerPath: null,
      since: '2026-12-19T00:00:00Z',
    })
    expect(report.scannedFiles).toBe(2)
    expect(report.skippedFiles).toBe(2)
    expect(report.overall.sessions).toBe(0)
    expect(report.comparison.hasBaselineAndGoverned).toBe(false)
    expect(renderBiHtml(report, { scriptNonce: 'test-nonce-123', defaultLocale: 'zh', pageSize: 10 })).toContain(
      'nonce="test-nonce-123"',
    )
    const zhHtml = renderBiHtml(report, { defaultLocale: 'zh', pageSize: 10 })
    expect(zhHtml).toContain('"defaultLocale":"zh"')
    expect(zhHtml).toContain('"defaultPageSize":10')
    expect(zhHtml).toContain('id="btn-lang"')
    expect(zhHtml).toContain('id="page-size"')
    expect(zhHtml).toContain('id="pg-next"')
    expect(zhHtml).toContain('Token 治理与 BI 节省看板')
    expect(renderBiCsv(report).trim().split('\n')).toHaveLength(1)
  })

  it('covers legacy usage field fallbacks, nested session path ids, and duplicate session deduplication', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-bi-edge-'))
    tempDirs.push(dir)
    const nested = join(dir, 'ws-sub', 'sess-dir')
    await mkdir(nested, { recursive: true })
    // Header without id -> exercises fallbackSessionIdFromPath on session.v4.jsonl,
    // plus legacy promptTokens/cachedInputTokens/completionTokens fields and delegationDepth > 0.
    const legacyLines = [
      JSON.stringify({ delegationDepth: 1, cwd: 'C:/proj' }),
      JSON.stringify({
        type: 'assistant/message',
        time: Date.parse('2026-12-18T10:00:00Z'),
        data: { usage: { promptTokens: 5000, cachedInputTokens: 4000, completionTokens: 200 } },
      }),
      '{"type":"assistant/message","data":{"usage":INVALID',
      JSON.stringify({ type: 'user/message', data: { usage: {} } }),
    ].join('\n')
    await writeFile(join(nested, 'session.v4.jsonl'), legacyLines, 'utf8')

    // Duplicate session id across two files: second has more calls and should win.
    await writeFile(
      join(dir, 'dup-a.jsonl'),
      [
        JSON.stringify({ id: 'dup-sess', createdAt: Date.parse('2026-12-18T11:00:00Z') }),
        JSON.stringify({ type: 'assistant/message', data: { usage: { inputTokens: 100, outputTokens: 10 } } }),
      ].join('\n'),
      'utf8',
    )
    await writeFile(
      join(dir, 'dup-b.jsonl'),
      [
        JSON.stringify({ id: 'dup-sess', createdAt: Date.parse('2026-12-18T11:00:00Z') }),
        JSON.stringify({ type: 'assistant/message', data: { usage: { inputTokens: 100, outputTokens: 10 } } }),
        JSON.stringify({ type: 'assistant/message', data: { usage: { inputTokens: 200, outputTokens: 20 } } }),
      ].join('\n'),
      'utf8',
    )

    const report = await buildBiReport({
      sessionsDir: dir,
      ledgerPath: null,
      since: 'not-a-valid-date',
      maxFiles: 10,
    })
    expect(report.overall.sessions).toBe(2)
    expect(report.overall.subagentSessions).toBe(1)
    expect(report.overall.calls).toBe(3)
    const fallbackRow = report.topSessions.find((r) => r.sessionId === 'sess-dir/session.v4.jsonl')
    expect(fallbackRow?.isSubagent).toBe(true)
    const dupRow = report.topSessions.find((r) => r.sessionId === 'dup-sess')
    expect(dupRow?.calls).toBe(2)

    // Verify local-time date formatting and latest activity timestamp override old createdAt header
    const resumedDir = await mkdtemp(join(tmpdir(), 'dsh-bi-resumed-'))
    tempDirs.push(resumedDir)
    const oldCreatedAt = Date.parse('2026-11-20T12:00:00Z')
    const latestEventTime = Date.parse('2026-12-19T20:11:28Z')
    await writeFile(
      join(resumedDir, 'resumed.jsonl'),
      [
        JSON.stringify({ id: 'resumed-sess', createdAt: oldCreatedAt }),
        JSON.stringify({
          type: 'assistant/message',
          time: latestEventTime,
          data: { usage: { inputTokens: 1000, cacheReadTokens: 9000, outputTokens: 200 } },
        }),
      ].join('\n'),
      'utf8',
    )
    const resumedReport = await buildBiReport({ sessionsDir: resumedDir, ledgerPath: null, scanCachePath: null })
    const resumedRow = resumedReport.topSessions.find((r) => r.sessionId === 'resumed-sess')
    expect(resumedRow?.timestampMs).toBe(latestEventTime)
    const d = new Date(latestEventTime)
    const expectedLocal = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
    expect(resumedRow?.date).toBe(expectedLocal)
  })

  it('aborts ZSTD decompression bombs by output cap and expansion ratio, and persists disk scan cache', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-bi-bomb-'))
    tempDirs.push(dir)

    // 1. ZSTD bomb: 1 MiB of repeated 'A' compresses to ~50 bytes (>20,000x ratio)
    const bombBuf = zstdCompressSync(Buffer.alloc(1024 * 1024, 0x41))
    const acc1 = createLineAccumulator()
    const capRes = parseMultiFrameZstd(bombBuf, acc1, { maxDecompressedBytes: 65_536 })
    expect(capRes.abortedByLimit).toBe(true)
    expect(capRes.ok).toBe(false)

    // 2. Ratio-guard trigger: decompresses under maxDecompressedBytes but exceeds maxExpansionRatio past floor
    const acc2 = createLineAccumulator()
    const ratioRes = parseMultiFrameZstd(bombBuf, acc2, {
      maxDecompressedBytes: 2 * 1024 * 1024,
      maxExpansionRatio: 50,
      ratioCheckFloorBytes: 4096,
    })
    expect(ratioRes.abortedByLimit).toBe(true)

    // 2b. Repeated ZSTD magic bytes with invalid frame descriptor O(N^2) CPU DoS guard
    const repeatedMagic = Buffer.concat(
      Array.from({ length: 120 }, () => Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0xff, 0xff, 0xff, 0xff])),
    )
    const acc3 = createLineAccumulator()
    const dosRes = parseMultiFrameZstd(repeatedMagic, acc3)
    expect(dosRes.abortedByLimit).toBe(true)

    // 3. Persistent disk scan cache writes and reloads cleanly across calls
    const bombFile = join(dir, 'bomb.jsonl.zstd')
    const validFile = join(dir, 'valid.jsonl.zstd')
    await writeFile(bombFile, bombBuf)
    await writeFile(
      validFile,
      zstdCompressSync(
        Buffer.from(
          [
            JSON.stringify({ id: 'cache-s1', createdAt: Date.parse('2026-12-19T00:00:00Z') }),
            JSON.stringify({ type: 'assistant/message', data: { usage: { inputTokens: 500, outputTokens: 100 } } }),
          ].join('\n'),
        ),
      ),
    )
    const cacheFile = join(dir, 'scan-cache.json')
    const first = await scanSessionLogs(dir, 100, {
      scanCachePath: cacheFile,
      zstdLimits: { maxDecompressedBytes: 65_536 },
    })
    expect(first.scannedFiles).toBe(2)
    expect(first.skippedFiles).toBe(1) // bomb rejected, valid kept
    expect(first.sessions.has('cache-s1')).toBe(true)

    // Reload from disk cache on a second call
    const second = await scanSessionLogs(dir, 100, { scanCachePath: cacheFile })
    expect(second.sessions.get('cache-s1')?.calls).toBe(1)

    // Missing plain .jsonl candidate exercises stream error handler safely
    const missing = await parseSessionFileUncached({ path: join(dir, 'does-not-exist.jsonl'), mtimeMs: 1, size: 10 })
    expect(missing).toBeNull()

    // Parallel worker_threads pool test (>= 24 uncached files) + fresh disk cache reload
    const workerDir = await mkdtemp(join(tmpdir(), 'dsh-bi-workers-'))
    tempDirs.push(workerDir)
    const sampleBuf = zstdCompressSync(
      Buffer.from(
        [
          JSON.stringify({ id: 'w-base', createdAt: Date.parse('2026-12-19T00:00:00Z') }),
          JSON.stringify({ type: 'assistant/message', data: { usage: { inputTokens: 100, outputTokens: 20 } } }),
        ].join('\n'),
      ),
    )
    await Promise.all(
      Array.from({ length: 26 }, (_, i) => {
        const content =
          i === 0
            ? sampleBuf
            : zstdCompressSync(
                Buffer.from(
                  [
                    JSON.stringify({ id: `w-sess-${i}`, createdAt: Date.parse('2026-12-19T00:00:00Z') }),
                    JSON.stringify({ type: 'assistant/message', data: { usage: { inputTokens: 100 + i, outputTokens: 20 } } }),
                  ].join('\n'),
                ),
              )
        return writeFile(join(workerDir, `s-${i}.jsonl.zstd`), content)
      }),
    )
    const workerCache = join(workerDir, 'worker-cache.json')
    const parallelRes = await scanSessionLogs(workerDir, 100, { scanCachePath: workerCache })
    expect(parallelRes.scannedFiles).toBe(26)
    expect(parallelRes.sessions.size).toBe(26)

    // Corrupt disk cache file is ignored cleanly and overwritten on next scan
    const corruptCache = join(workerDir, 'corrupt-cache.json')
    await writeFile(corruptCache, '{not-valid-json', 'utf8')
    const afterCorrupt = await scanSessionLogs(workerDir, 100, { scanCachePath: corruptCache })
    expect(afterCorrupt.sessions.size).toBe(26)

    // Wrong-version disk cache JSON is ignored cleanly
    const oldVerCache = join(workerDir, 'oldver-cache.json')
    await writeFile(oldVerCache, JSON.stringify({ v: 99, entries: {} }), 'utf8')
    const afterOldVer = await scanSessionLogs(workerDir, 100, { scanCachePath: oldVerCache })
    expect(afterOldVer.sessions.size).toBe(26)

    // Poisoned disk cache with __proto__ and invalid field types is safely validated & sanitized
    const poisonedCache = join(workerDir, 'poisoned-cache.json')
    await writeFile(
      poisonedCache,
      JSON.stringify({
        v: 2,
        entries: {
          // Computed key keeps `__proto__` as an own JSON entry so the forbidden-key guard is exercised.
          ['__proto__']: { polluted: true },
          'bad-type': 'not-an-object',
          'bad-id': { sessionId: '', workspace: '', isSubagent: false },
          'bad-num': { sessionId: 'x', workspace: '', isSubagent: false, calls: -5 },
          'valid-null': null,
          'valid-row': {
            sessionId: 'hydrated-s',
            timestampMs: 1,
            workspace: '/w',
            isSubagent: false,
            calls: 1,
            inputTokens: 10,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            outputTokens: 5,
            totalTokens: 15,
            peakPromptTokens: 10,
          },
        },
      }),
      'utf8',
    )
    const afterPoison = await scanSessionLogs(workerDir, 100, { scanCachePath: poisonedCache })
    expect(afterPoison.sessions.size).toBe(26)
  })

  it('enriches human-readable session titles from projCacheDir and computes per-session saved value', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-bi-titles-'))
    const projDir = join(dir, 'projcache')
    await mkdir(projDir, { recursive: true })
    tempDirs.push(dir)

    await writeFile(
      join(dir, 'root.jsonl'),
      [
        JSON.stringify({ id: 'session-root-12345678', createdAt: Date.parse('2026-12-19T10:00:00Z'), cwd: '/work/Cratlas' }),
        JSON.stringify({ type: 'assistant/message', time: Date.parse('2026-12-19T10:05:00Z'), data: { usage: { inputTokens: 1000, cacheReadTokens: 9000, outputTokens: 200 } } }),
      ].join('\n'),
      'utf8',
    )
    await writeFile(
      join(dir, 'sub.jsonl'),
      [
        JSON.stringify({ id: 'session-sub-87654321', origin: 'subagent', createdAt: Date.parse('2026-12-19T10:00:00Z'), cwd: '/work/HarnessAgent' }),
        JSON.stringify({ type: 'assistant/message', time: Date.parse('2026-12-19T10:06:00Z'), data: { usage: { inputTokens: 500, cacheReadTokens: 4500, outputTokens: 100 } } }),
      ].join('\n'),
      'utf8',
    )
    await writeFile(
      join(dir, 'fallback.jsonl'),
      [
        JSON.stringify({ id: 'session-nofiles-99999999', createdAt: Date.parse('2026-12-19T10:00:00Z'), cwd: '/work/MyApp' }),
        JSON.stringify({ type: 'assistant/message', time: Date.parse('2026-12-19T10:07:00Z'), data: { usage: { inputTokens: 500, cacheReadTokens: 500, outputTokens: 50 } } }),
      ].join('\n'),
      'utf8',
    )

    // Root session projcache uses title.val
    await writeFile(
      join(projDir, 'session-root-12345678.json'),
      JSON.stringify({ record: { rows: { title: { val: '  分析本项目   架构  ' } } } }),
      'utf8',
    )
    // Subagent projcache (stored without session- prefix) prefers subagent.identity.label over generic title
    // Whitespace-only projcache title is ignored: no title/subagent/first-prompt text -> fallback title stays.
    await writeFile(
      join(projDir, 'session-nofiles-99999999.json'),
      JSON.stringify({ record: { rows: { title: { val: '   ' } } } }),
      'utf8',
    )
    // Subagent projcache (stored without session- prefix) prefers subagent.identity.label over generic title
    await writeFile(
      join(projDir, 'sub-87654321.json'),
      JSON.stringify({
        record: {
          rows: {
            title: { val: 'You have joined the team' },
            subagent: { val: { identity: { label: '核验可再生缓存与证据' } } },
          },
        },
      }),
      'utf8',
    )

    const tl = new TelemetryLedger(8)
    tl.recordInlineSlice('session-root-12345678', 400_000, true)
    tl.recordAssistantUsage(
      'session-root-12345678',
      1,
      { inputTokens: 1000, cacheReadTokens: 9000, outputTokens: 200, totalTokens: 10200 },
      0.3,
      16_384,
    )

    const report = await buildBiReport({
      sessionsDir: dir,
      ledgerPath: null,
      scanCachePath: null,
      projCacheDir: projDir,
      liveSnapshots: [tl.getOrCreate('session-root-12345678')],
    })

    const rootRow = report.topSessions.find((r) => r.sessionId === 'session-root-12345678')
    const subRow = report.topSessions.find((r) => r.sessionId === 'session-sub-87654321')
    const fbRow = report.topSessions.find((r) => r.sessionId === 'session-nofiles-99999999')

    expect(rootRow?.sessionTitle).toBe('分析本项目 架构')
    expect(rootRow?.estSavedUsd).toBeGreaterThan(0)
    expect(rootRow?.estSavedCny).toBeGreaterThan(0)
    expect(subRow?.sessionTitle).toBe('核验可再生缓存与证据')
    expect(fbRow?.sessionTitle).toBe('MyApp (nofiles-)')

    const csv = renderBiCsv(report)
    expect(csv.startsWith('\uFEFF')).toBe(true)
    expect(csv).toContain('\r\n')
    expect(csv).toContain('session_title')
    expect(csv).toContain('est_saved_cny')
    expect(csv).toContain('分析本项目 架构')

    const html = renderBiHtml(report, { defaultLocale: 'zh' })
    expect(html).toContain('会话名称')
    expect(html).toContain('已节省')
    expect(html).toContain('实耗费用')
  })

  it('decodes multi-byte UTF-8 split across ZSTD frames cleanly and truncates emoji titles without lone surrogates', async () => {
    // 1. Split a 3-byte Chinese UTF-8 character ('中' = 0xE4 0xB8 0xAD) right across two ZSTD frames!
    const rawHeader = Buffer.from(
      `${JSON.stringify({ id: 'split-utf8', createdAt: Date.parse('2026-12-20T00:00:00Z'), cwd: '/work/中文项目' })}\n`,
      'utf8',
    )
    const cjkIdx = rawHeader.indexOf(Buffer.from('中', 'utf8'))
    expect(cjkIdx).toBeGreaterThan(0)
    const f1 = zstdCompressSync(rawHeader.subarray(0, cjkIdx + 1)) // ends with 0xE4
    const f2 = zstdCompressSync(rawHeader.subarray(cjkIdx + 1)) // starts with 0xB8 0xAD
    const f3 = zstdCompressSync(
      Buffer.from(
        `${JSON.stringify({ type: 'assistant/message', time: Date.parse('2026-12-20T00:01:00Z'), data: { usage: { inputTokens: 100, outputTokens: 20 } } })}\n`,
        'utf8',
      ),
    )
    const acc = createLineAccumulator()
    const res = parseMultiFrameZstd(Buffer.concat([f1, f2, f3]), acc)
    expect(res.ok).toBe(true)
    expect(acc.workspace).toBe('/work/中文项目')
    expect(acc.workspace).not.toContain('\uFFFD')
    expect(acc.calls).toBe(1)

    // 2. Session title with emoji at the 79-char truncation boundary must not produce a lone surrogate
    const dir = await mkdtemp(join(tmpdir(), 'dsh-bi-emoji-title-'))
    const projDir = join(dir, 'proj')
    await mkdir(projDir, { recursive: true })
    tempDirs.push(dir)
    await writeFile(
      join(dir, 's.jsonl'),
      [
        JSON.stringify({ id: 'session-emoji-1', createdAt: Date.parse('2026-12-20T00:00:00Z'), cwd: '/w' }),
        JSON.stringify({ type: 'assistant/message', time: Date.parse('2026-12-20T00:01:00Z'), data: { usage: { inputTokens: 100, outputTokens: 20 } } }),
      ].join('\n'),
      'utf8',
    )
    await writeFile(
      join(projDir, 'session-emoji-1.json'),
      JSON.stringify({ record: { rows: { title: { val: `${'a'.repeat(78)}🚀额外后缀内容` } } } }),
      'utf8',
    )
    const report = await buildBiReport({ sessionsDir: dir, ledgerPath: null, scanCachePath: null, projCacheDir: projDir })
    const title = report.topSessions[0]?.sessionTitle ?? ''
    expect(title.endsWith('…')).toBe(true)
    expect(title).toContain('🚀')
    // Verify zero lone UTF-16 surrogates
    for (let i = 0; i < title.length; i += 1) {
      const c = title.charCodeAt(i)
      if (c >= 0xd800 && c <= 0xdbff) {
        const next = title.charCodeAt(i + 1)
        expect(next >= 0xdc00 && next <= 0xdfff).toBe(true)
        i += 1
      } else {
        expect(c >= 0xdc00 && c <= 0xdfff).toBe(false)
      }
    }
  })
})
