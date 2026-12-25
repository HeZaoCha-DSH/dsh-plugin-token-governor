import { existsSync } from 'node:fs'
import { appendFile, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  MAX_PENDING_SESSIONS,
  PersistentLedgerStore,
  readLedgerRecords,
  resolveConfiguredLedgerPath,
  resolveDefaultLedgerPath,
  resolveDefaultProjCacheDir,
  resolveDefaultReportDir,
  resolveDefaultScanCachePath,
  resolveDefaultSessionsDir,
  resolveDshHome,
  writeFileSafeAtomic,
} from '../../src/ledger-store.js'
import { TelemetryLedger, type SessionStats } from '../../src/telemetry.js'

interface AppendOpts {
  encoding: 'utf8'
  mode: number
}

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function codeError(code: string, message: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: ${message}`), { code })
}

function makeAppendSpy() {
  return vi.fn(async (path: string, data: string, opts: AppendOpts) => {
    await appendFile(path, data, opts)
  })
}

function makeSessionStats(ledger: TelemetryLedger, sessionId: string, steps: number): SessionStats {
  const stats = ledger.getOrCreate(sessionId)
  stats.steps = steps
  return stats
}

/** Seed a parseable ledger line plus trailing padding so the active file lands at an exact size. */
async function writePaddedLedger(ledgerPath: string, targetBytes: number): Promise<number> {
  const seed = JSON.stringify({ v: 1, sessionId: 'seed', updatedAt: 1, steps: 1 })
  const paddingLength = Math.max(0, targetBytes - seed.length - 2)
  await writeFile(ledgerPath, `${seed}\n${'x'.repeat(paddingLength)}\n`, 'utf8')
  return (await stat(ledgerPath)).size
}

describe('PersistentLedgerStore and DSH_HOME path resolution', () => {
  it('resolves DSH_HOME paths and honors off/disabled/custom ledgerPath settings', () => {
    const prev = process.env.DSH_HOME
    try {
      process.env.DSH_HOME = '/custom/dsh-home'
      expect(resolveDshHome()).toContain('dsh-home')
      expect(resolveDefaultLedgerPath()).toContain('ledger.jsonl')
      expect(resolveDefaultSessionsDir()).toContain('sessions')
      expect(resolveDefaultReportDir()).toContain('token-governor')
      expect(resolveDefaultScanCachePath()).toBe(join(resolveDefaultReportDir(), 'scan-cache.json'))
      expect(resolveDefaultProjCacheDir()).toContain('session_projcache')
      expect(resolveConfiguredLedgerPath('off')).toBeNull()
      expect(resolveConfiguredLedgerPath('disabled')).toBeNull()
      expect(resolveConfiguredLedgerPath('')).toBe(resolveDefaultLedgerPath())
      expect(resolveConfiguredLedgerPath('custom/my.jsonl')).toContain('my.jsonl')
      expect(() => resolveConfiguredLedgerPath('../../escape.jsonl')).toThrow(/must stay within DSH_HOME/u)
    } finally {
      if (prev === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = prev
    }
  })

  it('persists snapshots, skips untouched sessions, rotates past maxBytes, and deduplicates across rotated + active files', async () => {
    const dir = await makeTempDir('dsh-ledger-test-')
    const ledgerPath = join(dir, 'nested', 'ledger.jsonl')
    const rotatedPath = join(dir, 'nested', 'ledger.1.jsonl')
    const warn = vi.fn()
    const store = new PersistentLedgerStore(ledgerPath, warn, 1600)

    const mem = new TelemetryLedger(16)
    // Untouched empty session -> skipped!
    store.enqueue(mem.getOrCreate('empty-sess'))
    await store.flush()
    expect((await readLedgerRecords(ledgerPath)).size).toBe(0)

    // Populate 5 sessions (~2.1 KiB total). They are enqueued in one burst, so the coalescing
    // writer persists them as a single append to the still-empty ledger: no rotation yet.
    for (let i = 0; i < 5; i += 1) {
      const id = `sess-${i}`
      mem.recordInlineSlice(id, 40_000, true)
      mem.recordProactivePrune(id, 12_000)
      mem.recordProactiveCompaction(id, 60_000)
      mem.recordLlmRetry(id)
      mem.getOrCreate(id).imagesOffloaded += 3
      mem.recordAssistantUsage(
        id,
        1,
        { inputTokens: 4000, cacheReadTokens: 32_000, outputTokens: 800, totalTokens: 36_800 },
        0.3,
        16_384,
      )
      store.enqueue(mem.getOrCreate(id))
    }
    await store.flush()
    expect((await stat(ledgerPath)).size).toBeGreaterThanOrEqual(1600)
    expect(existsSync(rotatedPath)).toBe(false)

    // Update sess-0 with a second step in a fresh batch: the now-oversized active ledger rotates
    // first, so the latest sess-0 snapshot lands in the new active file while the older steps-1
    // snapshot stays in ledger.1.jsonl; dedup across both files must keep the latest steps.
    mem.recordAssistantUsage(
      'sess-0',
      1,
      { inputTokens: 2000, cacheReadTokens: 36_000, outputTokens: 600, totalTokens: 38_600 },
      0.3,
      16_384,
    )
    store.enqueue(mem.getOrCreate('sess-0'))
    await store.flush()

    // Inject corrupt/partial lines to verify safe parsing tolerance
    const corruptLines = [
      'not-json',
      '{"missing":"sessionId"}',
      '{"sessionId":"bad-cause","lastCacheDropCause":"compaction","steps":1}',
    ]
    await appendFile(ledgerPath, `${corruptLines.join('\n')}\n`, 'utf8')

    const rotatedStat = await stat(rotatedPath)
    expect(rotatedStat.size).toBeGreaterThanOrEqual(1600)
    const activeLines = (await readFile(ledgerPath, 'utf8'))
      .split('\n')
      .filter((line) => line.trim().startsWith('{') && line.includes('"steps":2'))
    expect(activeLines).toHaveLength(1) // only the latest sess-0 snapshot in the active file
    const activeFirst = JSON.parse(activeLines[0]!) as { sessionId: string; steps: number }
    expect(activeFirst.sessionId).toBe('sess-0')
    expect(activeFirst.steps).toBe(2)

    const loaded = await readLedgerRecords(ledgerPath)
    expect(loaded.size).toBe(6) // sess-0..sess-4 + bad-cause
    const s0 = loaded.get('sess-0')!
    expect(s0.steps).toBe(2)
    expect(s0.compoundedTokensSaved).toBeGreaterThan(100_000)
    expect(s0.imagesOffloaded).toBe(3)
    expect(s0.llmRetries).toBe(1)
    expect(s0.startedAt).toBeGreaterThan(0)
    expect(warn).not.toHaveBeenCalled()

    // Verify writeFileSafeAtomic writes atomically and rejects directories
    const atomicTarget = join(dir, 'atomic-out', 'report.txt')
    await writeFileSafeAtomic(atomicTarget, 'hello atomic')
    expect((await stat(atomicTarget)).size).toBe(12)
    await expect(writeFileSafeAtomic(dir, 'cannot overwrite dir')).rejects.toThrow()
  })

  it('coalesces a 100-enqueue same-session burst into one append of only the latest snapshot', async () => {
    const dir = await makeTempDir('dsh-ledger-burst-')
    const ledgerPath = join(dir, 'ledger.jsonl')
    const warn = vi.fn()
    const appendSpy = makeAppendSpy()
    const store = new PersistentLedgerStore(ledgerPath, warn, 20 * 1024, { appendFile: appendSpy })

    // Initial health is all-clear; getHealth returns a snapshot copy.
    expect(store.getHealth()).toEqual({
      healthy: true,
      pendingSessions: 0,
      writeErrors: 0,
      lastErrorCode: null,
      lastErrorAt: null,
    })

    const mem = new TelemetryLedger(8)
    for (let i = 1; i <= 100; i += 1) {
      mem.recordAssistantUsage(
        'burst-sess',
        1,
        { inputTokens: i * 10, cacheReadTokens: i, outputTokens: i, totalTokens: i * 12 },
        0.3,
        16_384,
      )
      store.enqueue(mem.getOrCreate('burst-sess'))
      // The pending map is keyed by sessionId, so 100 updates never pile up behind each other.
      expect(store.getHealth().pendingSessions).toBeLessThanOrEqual(1)
    }
    expect(store.getHealth().pendingSessions).toBe(1)
    // Nothing has been appended yet: the drain yields once so the whole burst collapses.
    expect(appendSpy).not.toHaveBeenCalled()

    await store.flush()
    expect(appendSpy).toHaveBeenCalledTimes(1)
    const content = await readFile(ledgerPath, 'utf8')
    expect(content.trimEnd().split('\n')).toHaveLength(1)
    const parsed = JSON.parse(content.trim()) as { sessionId: string; steps: number; peakPromptTokens: number }
    expect(parsed.sessionId).toBe('burst-sess')
    expect(parsed.steps).toBe(100)

    const loaded = await readLedgerRecords(ledgerPath)
    expect(loaded.size).toBe(1)
    const rec = loaded.get('burst-sess')!
    expect(rec.steps).toBe(100)
    expect(rec.inputTokens).toBe(50_500) // sum 10 * (1..100)
    expect(rec.peakPromptTokens).toBe(1100) // latest step only: 1000 uncached + 100 cacheRead
    expect(rec.totalTokens).toBe(60_600)
    expect(warn).not.toHaveBeenCalled()
    expect(store.getHealth()).toEqual({
      healthy: true,
      pendingSessions: 0,
      writeErrors: 0,
      lastErrorCode: null,
      lastErrorAt: null,
    })
  })
  it.each(['EPERM', 'EBUSY', 'EACCES'])(
    'keeps the snapshot when rotation hits a Windows %s lock conflict below the 2x hard cap',
    async (code) => {
      const dir = await makeTempDir('dsh-ledger-lock-')
      const ledgerPath = join(dir, 'ledger.jsonl')
      const warn = vi.fn()
      const beforeSize = await writePaddedLedger(ledgerPath, 1700)
      expect(beforeSize).toBeGreaterThanOrEqual(1600)
      expect(beforeSize).toBeLessThan(3200)
      const appendSpy = makeAppendSpy()
      const renameSpy = vi.fn(async () => {
        throw codeError(code, 'resource busy or locked')
      })
      const store = new PersistentLedgerStore(ledgerPath, warn, 1600, {
        rename: renameSpy,
        appendFile: appendSpy,
      })
      const mem = new TelemetryLedger(4)
      mem.recordInlineSlice('lock-sess', 4000, false)
      store.enqueue(mem.getOrCreate('lock-sess'))
      await store.flush()

      expect(renameSpy).toHaveBeenCalledTimes(1)
      expect(appendSpy).toHaveBeenCalledTimes(1)
      expect(warn).toHaveBeenCalledTimes(1)
      expect(existsSync(join(dir, 'ledger.1.jsonl'))).toBe(false)
      expect((await stat(ledgerPath)).size).toBeGreaterThan(beforeSize)

      const loaded = await readLedgerRecords(ledgerPath)
      expect(loaded.get('seed')?.steps).toBe(1)
      expect(loaded.get('lock-sess')?.slicedResults).toBe(1)
      expect(loaded.get('lock-sess')?.steps).toBe(0)

      // Lock conflict stays visible as a recent diagnostic, but the append succeeded so the store
      // remains healthy and the conflict is not counted as a real write failure.
      const health = store.getHealth()
      expect(health.healthy).toBe(true)
      expect(health.pendingSessions).toBe(0)
      expect(health.writeErrors).toBe(0)
      expect(health.lastErrorCode).toBe(code)
      expect(typeof health.lastErrorAt).toBe('number')
    },
  )

  it('refuses appends at the 2x hard cap under a rename lock, reports unhealthy health, and recovers after the lock clears', async () => {
    const dir = await makeTempDir('dsh-ledger-cap-')
    const ledgerPath = join(dir, 'ledger.jsonl')
    const warn = vi.fn()
    const capSize = await writePaddedLedger(ledgerPath, 3400)
    expect(capSize).toBeGreaterThanOrEqual(3200)
    let lockHeld = true
    const renameSpy = vi.fn(async (from: string, to: string) => {
      if (lockHeld) throw codeError('EPERM', 'operation not permitted, rename')
      await rename(from, to)
    })
    const appendSpy = makeAppendSpy()
    const store = new PersistentLedgerStore(ledgerPath, warn, 1600, {
      rename: renameSpy,
      appendFile: appendSpy,
    })
    const mem = new TelemetryLedger(4)
    mem.recordInlineSlice('cap-sess', 5000, false)
    store.enqueue(mem.getOrCreate('cap-sess'))
    await store.flush()

    // Hard cap: append is refused outright so the oversized active ledger never grows further.
    expect(renameSpy).toHaveBeenCalledTimes(1)
    expect(appendSpy).not.toHaveBeenCalled()
    expect((await stat(ledgerPath)).size).toBe(capSize)
    expect(warn).toHaveBeenCalledTimes(1)
    const failed = store.getHealth()
    expect(failed.healthy).toBe(false)
    expect(failed.pendingSessions).toBe(0)
    expect(failed.writeErrors).toBe(1)
    expect(failed.lastErrorCode).toBe('EPERM')
    expect(typeof failed.lastErrorAt).toBe('number')
    expect(failed.lastErrorAt).toBeGreaterThan(0)
    expect((await readLedgerRecords(ledgerPath)).has('cap-sess')).toBe(false)
    const firstErrorAt = failed.lastErrorAt

    // Once the lock clears the next snapshot rotates the oversized ledger successfully and the
    // store flips back to healthy=true while retaining cumulative counter + latest error diagnostics.
    lockHeld = false
    mem.recordAssistantUsage(
      'cap-sess',
      1,
      { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
      0.3,
      16_384,
    )
    store.enqueue(mem.getOrCreate('cap-sess'))
    await store.flush()
    expect(renameSpy).toHaveBeenCalledTimes(2)
    expect(appendSpy).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledTimes(1)
    expect((await stat(join(dir, 'ledger.1.jsonl'))).size).toBe(capSize)
    const loaded = await readLedgerRecords(ledgerPath)
    expect(loaded.get('seed')?.steps).toBe(1)
    expect(loaded.get('cap-sess')?.steps).toBe(1)
    expect(loaded.get('cap-sess')?.slicedResults).toBe(1)
    const recovered = store.getHealth()
    expect(recovered.healthy).toBe(true)
    expect(recovered.pendingSessions).toBe(0)
    expect(recovered.writeErrors).toBe(1)
    expect(recovered.lastErrorCode).toBe('EPERM')
    expect(recovered.lastErrorAt).toBe(firstErrorAt)

    // A brand-new store starts from the clean initial health snapshot and can write successfully.
    const fresh = new PersistentLedgerStore(join(dir, 'fresh.jsonl'), warn, 1600)
    fresh.enqueue(mem.getOrCreate('cap-sess'))
    await fresh.flush()
    expect(fresh.getHealth()).toEqual({
      healthy: true,
      pendingSessions: 0,
      writeErrors: 0,
      lastErrorCode: null,
      lastErrorAt: null,
    })
    expect((await readLedgerRecords(join(dir, 'fresh.jsonl'))).get('cap-sess')?.steps).toBe(1)
  })

  it('contains write errors gracefully via warn callback and records EISDIR health', async () => {
    const dir = await makeTempDir('dsh-ledger-err-')
    // Passing an existing directory path as filePath forces appendFile EISDIR error
    const warn = vi.fn()
    const store = new PersistentLedgerStore(dir, warn)
    const mem = new TelemetryLedger(4)
    mem.recordInlineSlice('s-err', 5000, false)
    store.enqueue(mem.getOrCreate('s-err'))
    await store.flush()
    expect(warn).toHaveBeenCalledTimes(1)
    const health = store.getHealth()
    expect(health.healthy).toBe(false)
    expect(health.pendingSessions).toBe(0)
    expect(health.writeErrors).toBe(1)
    expect(health.lastErrorCode).toBe('EISDIR')
    expect(typeof health.lastErrorAt).toBe('number')
  })
  it('counts symlink refusal, lstat EACCES, mkdir failures and non-lock rename errors as real write failures', async () => {
    const dir = await makeTempDir('dsh-ledger-fail-')
    const warn = vi.fn()
    const mem = new TelemetryLedger(8)
    mem.recordInlineSlice('bad-sess', 1000, false)
    const stats = mem.getOrCreate('bad-sess')

    // 1. Symlink target is refused without appending; a code-less error gets an explicit fallback code.
    const symlinkAppend = vi.fn(async () => undefined)
    const symlinkStore = new PersistentLedgerStore(join(dir, 'symlink.jsonl'), warn, 1600, {
      lstat: async () => ({ size: 0, isSymbolicLink: () => true }),
      appendFile: symlinkAppend,
    })
    symlinkStore.enqueue(stats)
    await symlinkStore.flush()
    expect(symlinkAppend).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalledTimes(1)
    expect(symlinkStore.getHealth()).toMatchObject({
      healthy: false,
      pendingSessions: 0,
      writeErrors: 1,
      lastErrorCode: 'LEDGER_SYMLINK_REFUSED',
    })
    expect(typeof symlinkStore.getHealth().lastErrorAt).toBe('number')

    // 2. lstat failing with a non-ENOENT error is a real failure; nothing is appended.
    warn.mockClear()
    const statAppend = vi.fn(async () => undefined)
    const statStore = new PersistentLedgerStore(join(dir, 'stat-fail.jsonl'), warn, 1600, {
      lstat: async () => {
        throw codeError('EACCES', 'permission denied, lstat')
      },
      appendFile: statAppend,
    })
    statStore.enqueue(stats)
    await statStore.flush()
    expect(statAppend).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalledTimes(1)
    expect(statStore.getHealth()).toMatchObject({
      healthy: false,
      pendingSessions: 0,
      writeErrors: 1,
      lastErrorCode: 'EACCES',
    })
    expect(typeof statStore.getHealth().lastErrorAt).toBe('number')

    // 3. mkdir failing is a real failure and leaves the directory uncreated.
    warn.mockClear()
    const mkdirStore = new PersistentLedgerStore(join(dir, 'not-created', 'ledger.jsonl'), warn, 1600, {
      mkdir: async () => {
        throw codeError('EACCES', 'mkdir denied')
      },
    })
    mkdirStore.enqueue(stats)
    await mkdirStore.flush()
    expect(existsSync(join(dir, 'not-created'))).toBe(false)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(mkdirStore.getHealth()).toMatchObject({
      healthy: false,
      pendingSessions: 0,
      writeErrors: 1,
      lastErrorCode: 'EACCES',
    })
    expect(typeof mkdirStore.getHealth().lastErrorAt).toBe('number')

    // 4. A non-lock rename error (EIO) is a real failure: the snapshot is not appended.
    warn.mockClear()
    const renameAppend = vi.fn(async () => undefined)
    const renameStore = new PersistentLedgerStore(join(dir, 'rename-fail.jsonl'), warn, 1600, {
      lstat: async () => ({ size: 1700, isSymbolicLink: () => false }),
      rename: async () => {
        throw codeError('EIO', 'i/o error, rename')
      },
      appendFile: renameAppend,
    })
    renameStore.enqueue(stats)
    await renameStore.flush()
    expect(renameAppend).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalledTimes(1)
    expect(renameStore.getHealth()).toMatchObject({
      healthy: false,
      pendingSessions: 0,
      writeErrors: 1,
      lastErrorCode: 'EIO',
    })
    expect(typeof renameStore.getHealth().lastErrorAt).toBe('number')
  })

  it('uses explicit fallback codes for code-less errors and never lets a throwing warn sink escape drain/flush', async () => {
    const dir = await makeTempDir('dsh-ledger-nocode-')
    const mem = new TelemetryLedger(4)
    mem.recordInlineSlice('nocode-sess', 500, false)
    const stats = mem.getOrCreate('nocode-sess')
    const warn = vi.fn()

    // An empty error code is not a lock conflict: it is a real rename failure with a fallback code.
    const emptyCodeAppend = vi.fn(async () => undefined)
    const emptyCodeStore = new PersistentLedgerStore(join(dir, 'rename-empty-code.jsonl'), warn, 1600, {
      lstat: async () => ({ size: 1700, isSymbolicLink: () => false }),
      rename: async () => {
        throw Object.assign(new Error('rotation exploded'), { code: '' })
      },
      appendFile: emptyCodeAppend,
    })
    emptyCodeStore.enqueue(stats)
    await emptyCodeStore.flush()
    expect(emptyCodeAppend).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalledTimes(1)
    expect(emptyCodeStore.getHealth()).toMatchObject({
      healthy: false,
      pendingSessions: 0,
      writeErrors: 1,
      lastErrorCode: 'LEDGER_ROTATE_FAILED',
    })
    expect(typeof emptyCodeStore.getHealth().lastErrorAt).toBe('number')

    // A non-Error rejection without a warn sink resolves and records the explicit append fallback code.
    const noWarnStore = new PersistentLedgerStore(join(dir, 'append-nocode.jsonl'), undefined, 1600, {
      appendFile: async () => {
        throw 'disk full'
      },
    })
    noWarnStore.enqueue(stats)
    await expect(noWarnStore.flush()).resolves.toBeUndefined()
    expect(noWarnStore.getHealth()).toMatchObject({
      healthy: false,
      pendingSessions: 0,
      writeErrors: 1,
      lastErrorCode: 'LEDGER_APPEND_FAILED',
    })
    expect(typeof noWarnStore.getHealth().lastErrorAt).toBe('number')

    // A throwing warn sink must never escape drain()/flush().
    const throwingWarn = vi.fn(() => {
      throw new Error('warn sink failed')
    })
    const throwingWarnStore = new PersistentLedgerStore(join(dir, 'append-eio.jsonl'), throwingWarn, 1600, {
      appendFile: async () => {
        throw codeError('EIO', 'i/o error, append')
      },
    })
    throwingWarnStore.enqueue(stats)
    await expect(throwingWarnStore.flush()).resolves.toBeUndefined()
    expect(throwingWarn).toHaveBeenCalledTimes(1)
    expect(throwingWarnStore.getHealth()).toMatchObject({
      healthy: false,
      pendingSessions: 0,
      writeErrors: 1,
      lastErrorCode: 'EIO',
    })
  })

  it('recovers healthy after a transient append failure while keeping the latest error diagnostics', async () => {
    const dir = await makeTempDir('dsh-ledger-recover-')
    const ledgerPath = join(dir, 'recover.jsonl')
    const warn = vi.fn()
    let failAppend = true
    const appendSpy = vi.fn(async (path: string, data: string, opts: AppendOpts) => {
      if (failAppend) throw codeError('EIO', 'i/o error, append')
      await appendFile(path, data, opts)
    })
    const store = new PersistentLedgerStore(ledgerPath, warn, 1600, { appendFile: appendSpy })
    const mem = new TelemetryLedger(4)
    mem.recordInlineSlice('recover-sess', 1000, false)
    store.enqueue(mem.getOrCreate('recover-sess'))
    await store.flush()

    const failed = store.getHealth()
    expect(failed).toMatchObject({
      healthy: false,
      pendingSessions: 0,
      writeErrors: 1,
      lastErrorCode: 'EIO',
    })
    expect(typeof failed.lastErrorAt).toBe('number')
    const failedAt = failed.lastErrorAt
    expect(existsSync(ledgerPath)).toBe(false)
    expect(warn).toHaveBeenCalledTimes(1)

    failAppend = false
    store.enqueue(mem.getOrCreate('recover-sess'))
    await store.flush()
    expect(appendSpy).toHaveBeenCalledTimes(2)
    expect(warn).toHaveBeenCalledTimes(1)
    const recovered = store.getHealth()
    expect(recovered).toMatchObject({
      healthy: true,
      pendingSessions: 0,
      writeErrors: 1,
      lastErrorCode: 'EIO',
    })
    expect(recovered.lastErrorAt).toBe(failedAt)
    expect((await readLedgerRecords(ledgerPath)).get('recover-sess')?.slicedResults).toBe(1)
  })
  it('bounds the pending map at MAX_PENDING_SESSIONS with LRU eviction and refreshes touched sessions', async () => {
    const dir = await makeTempDir('dsh-ledger-lru-')
    const ledgerPath = join(dir, 'lru.jsonl')
    const warn = vi.fn()
    const store = new PersistentLedgerStore(ledgerPath, warn)
    const mem = new TelemetryLedger(1024)
    expect(MAX_PENDING_SESSIONS).toBe(512)

    for (let i = 0; i < MAX_PENDING_SESSIONS; i += 1) {
      store.enqueue(makeSessionStats(mem, `lru-${i}`, 1))
    }
    expect(store.getHealth().pendingSessions).toBe(MAX_PENDING_SESSIONS)

    // A new key beyond the cap evicts the oldest entry (lru-0) and keeps the map bounded.
    store.enqueue(makeSessionStats(mem, 'lru-512', 1))
    expect(store.getHealth().pendingSessions).toBe(MAX_PENDING_SESSIONS)

    // Touching an existing session refreshes it to newest, so the next eviction drops lru-2 instead.
    store.enqueue(makeSessionStats(mem, 'lru-1', 2))
    store.enqueue(makeSessionStats(mem, 'lru-513', 1))
    expect(store.getHealth().pendingSessions).toBe(MAX_PENDING_SESSIONS)

    await store.flush()
    const loaded = await readLedgerRecords(ledgerPath)
    expect(loaded.size).toBe(MAX_PENDING_SESSIONS)
    expect(loaded.has('lru-0')).toBe(false)
    expect(loaded.has('lru-2')).toBe(false)
    expect(loaded.has('lru-1')).toBe(true)
    expect(loaded.get('lru-1')?.steps).toBe(2) // refreshed session keeps its latest snapshot
    expect(loaded.has('lru-513')).toBe(true)
    expect(warn).not.toHaveBeenCalled()
  })

  it('drains multiple batches, waits for in-flight appends, and keeps flushing across late enqueues', async () => {
    const dir = await makeTempDir('dsh-ledger-batches-')
    const ledgerPath = join(dir, 'batches.jsonl')
    const warn = vi.fn()
    let releaseGate: (() => void) | undefined
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve
    })
    let appendCallCount = 0
    const appendSpy = vi.fn(async (path: string, data: string, opts: AppendOpts) => {
      appendCallCount += 1
      if (appendCallCount === 1) await gate
      if (appendCallCount === 2) {
        // Enqueue a third batch from inside the second append: the drain loop must pick it up.
        mem.recordInlineSlice('batch-d', 4000, false)
        store.enqueue(mem.getOrCreate('batch-d'))
        await Promise.resolve()
      }
      await appendFile(path, data, opts)
    })
    const store = new PersistentLedgerStore(ledgerPath, warn, 1600, { appendFile: appendSpy })
    const mem = new TelemetryLedger(8)

    mem.recordInlineSlice('batch-a', 1000, false)
    store.enqueue(mem.getOrCreate('batch-a'))
    await vi.waitFor(() => expect(appendSpy).toHaveBeenCalledTimes(1))
    // The first batch was taken out of the pending map and its append is now in flight.
    expect(store.getHealth().pendingSessions).toBe(0)

    // Enqueue while the first append is still in flight -> second batch drains after it.
    mem.recordInlineSlice('batch-b', 2000, false)
    store.enqueue(mem.getOrCreate('batch-b'))
    expect(store.getHealth().pendingSessions).toBe(1)
    let flushed = false
    const flushP = store.flush().then(() => {
      flushed = true
    })
    await Promise.resolve()
    await Promise.resolve()
    expect(flushed).toBe(false)

    // A late sync enqueue while flush() is pending joins the next batch and must still be awaited.
    mem.recordInlineSlice('batch-c', 3000, false)
    store.enqueue(mem.getOrCreate('batch-c'))
    releaseGate?.()
    await flushP

    expect(flushed).toBe(true)
    expect(appendSpy).toHaveBeenCalledTimes(3)
    expect(store.getHealth()).toMatchObject({ healthy: true, pendingSessions: 0, writeErrors: 0 })
    const loaded = await readLedgerRecords(ledgerPath)
    expect(loaded.get('batch-a')?.slicedResults).toBe(1)
    expect(loaded.get('batch-b')?.slicedResults).toBe(1)
    expect(loaded.get('batch-c')?.slicedResults).toBe(1)
    expect(loaded.get('batch-d')?.slicedResults).toBe(1)
    expect(warn).not.toHaveBeenCalled()
  })
})
