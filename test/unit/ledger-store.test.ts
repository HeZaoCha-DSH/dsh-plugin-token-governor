import { appendFile, mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  PersistentLedgerStore,
  readLedgerRecords,
  resolveConfiguredLedgerPath,
  resolveDefaultLedgerPath,
  resolveDefaultReportDir,
  resolveDefaultSessionsDir,
  resolveDshHome,
  writeFileSafeAtomic,
} from '../../src/ledger-store.js'
import { TelemetryLedger } from '../../src/telemetry.js'

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

describe('PersistentLedgerStore and DSH_HOME path resolution', () => {
  it('resolves DSH_HOME paths and honors off/disabled/custom ledgerPath settings', () => {
    const prev = process.env.DSH_HOME
    try {
      process.env.DSH_HOME = '/custom/dsh-home'
      expect(resolveDshHome()).toContain('dsh-home')
      expect(resolveDefaultLedgerPath()).toContain('ledger.jsonl')
      expect(resolveDefaultSessionsDir()).toContain('sessions')
      expect(resolveDefaultReportDir()).toContain('token-governor')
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
    const dir = await mkdtemp(join(tmpdir(), 'dsh-ledger-test-'))
    tempDirs.push(dir)
    const ledgerPath = join(dir, 'nested', 'ledger.jsonl')
    const warn = vi.fn()
    const store = new PersistentLedgerStore(ledgerPath, warn, 1600)

    const mem = new TelemetryLedger(16)
    // Untouched empty session -> skipped!
    store.enqueue(mem.getOrCreate('empty-sess'))
    await store.flush()
    expect((await readLedgerRecords(ledgerPath)).size).toBe(0)

    // Populate 5 sessions (~2.1 KiB total) to trigger exactly 1 rotation into ledger.1.jsonl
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
    // Update sess-0 with a second step -> deduplication keeps latest step count!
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
    await appendFile(ledgerPath, 'not-json\n{"missing":"sessionId"}\n{"sessionId":"bad-cause","lastCacheDropCause":"compaction","steps":1}\n', 'utf8')

    const rotatedStat = await stat(join(dir, 'nested', 'ledger.1.jsonl'))
    expect(rotatedStat.size).toBeGreaterThan(0)

    const loaded = await readLedgerRecords(ledgerPath)
    expect(loaded.size).toBe(6) // sess-0..sess-4 + bad-cause
    const s0 = loaded.get('sess-0')!
    expect(s0.steps).toBe(2)
    expect(s0.compoundedTokensSaved).toBeGreaterThan(100_000)
    expect(s0.imagesOffloaded).toBe(3)
    expect(s0.llmRetries).toBe(1)
    expect(warn).not.toHaveBeenCalled()

    // Verify writeFileSafeAtomic writes atomically and rejects directories
    const atomicTarget = join(dir, 'atomic-out', 'report.txt')
    await writeFileSafeAtomic(atomicTarget, 'hello atomic')
    expect((await stat(atomicTarget)).size).toBe(12)
    await expect(writeFileSafeAtomic(dir, 'cannot overwrite dir')).rejects.toThrow()
  })

  it('contains write errors gracefully via warn callback', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-ledger-err-'))
    tempDirs.push(dir)
    // Passing an existing directory path as filePath forces appendFile EISDIR error
    const warn = vi.fn()
    const store = new PersistentLedgerStore(dir, warn)
    const mem = new TelemetryLedger(4)
    mem.recordInlineSlice('s-err', 5000, false)
    store.enqueue(mem.getOrCreate('s-err'))
    await store.flush()
    expect(warn).toHaveBeenCalledTimes(1)
  })
})
