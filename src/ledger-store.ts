import { randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { appendFile, lstat, mkdir, rename, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import type { CacheDropCause, SessionStats } from './telemetry.js'

/** Rotate active JSONL ledger once it exceeds 20 MiB to keep daemon disk footprint bounded. */
const MAX_LEDGER_BYTES = 20 * 1024 * 1024

export interface LedgerRecord {
  readonly v: 1
  readonly sessionId: string
  readonly isSubagent: boolean
  readonly startedAt: number
  readonly updatedAt: number
  readonly steps: number
  readonly inputTokens: number
  readonly cacheReadTokens: number
  readonly cacheWriteTokens: number
  readonly outputTokens: number
  readonly totalTokens: number
  readonly promptTokensTotal: number
  readonly peakPromptTokens: number
  readonly cacheDrops: number
  readonly cacheDropTokensLost: number
  readonly lastCacheDropCause: CacheDropCause
  readonly slicedResults: number
  readonly spilledResults: number
  readonly charsSavedInline: number
  readonly proactivePrunes: number
  readonly charsSavedPrune: number
  readonly proactiveCompactions: number
  readonly tokensCompacted: number
  readonly compoundedTokensSaved: number
  readonly effortAdjustments: number
  readonly runawayHalts: number
  readonly spillReReads?: number | undefined
  readonly adaptiveRelaxations?: number | undefined
  readonly imagesOffloaded?: number | undefined
  readonly llmRetries?: number | undefined
}

export function resolveDshHome(): string {
  const fromEnv = process.env.DSH_HOME?.trim()
  return fromEnv && fromEnv.length > 0 ? resolve(fromEnv) : join(homedir(), '.dsh')
}

export function resolveDefaultLedgerPath(): string {
  return join(resolveDshHome(), 'data', 'token-governor', 'ledger.jsonl')
}

export function resolveDefaultSessionsDir(): string {
  return join(resolveDshHome(), 'sessions')
}

export function resolveDefaultReportDir(): string {
  return join(resolveDshHome(), 'data', 'token-governor')
}

export function resolveDefaultScanCachePath(): string {
  return join(resolveDefaultReportDir(), 'scan-cache.json')
}

export function resolveDefaultProjCacheDir(): string {
  return join(resolveDshHome(), 'storages', 'session_projcache', 'sessions')
}

/**
 * Symlink-safe atomic UTF-8 file writer (`0o600` file / `0o700` parent dir)
 * shared by report exports and CLI outputs.
 */
export async function writeFileSafeAtomic(filePath: string, content: string): Promise<void> {
  try {
    const st = await lstat(filePath)
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing to overwrite symlink at ${filePath}`)
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err
  }
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 })
  const tmpPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`
  try {
    await writeFile(tmpPath, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    await rename(tmpPath, filePath)
  } catch (err) {
    await unlink(tmpPath).catch(() => undefined)
    throw err
  }
}

/**
 * Resolve configured `ledgerPath`, confining plugin-configured paths strictly inside `$DSH_HOME`
 * so untrusted workspace configs cannot traverse or overwrite arbitrary host files.
 */
export function resolveConfiguredLedgerPath(configured: string): string | null {
  const trimmed = configured.trim()
  if (trimmed === 'off' || trimmed === 'disabled') return null
  if (trimmed.length === 0) return resolveDefaultLedgerPath()
  const baseDir = resolveDshHome()
  const candidate = isAbsolute(trimmed) ? resolve(trimmed) : resolve(baseDir, trimmed)
  const rel = relative(baseDir, candidate)
  if (rel.startsWith('..') || isAbsolute(rel)) {
    throw new RangeError(
      `dsh-token-governor: ledgerPath (${trimmed}) must stay within DSH_HOME (${baseDir})`,
    )
  }
  return candidate
}

export function toLedgerRecord(stats: SessionStats): LedgerRecord {
  return {
    v: 1,
    sessionId: stats.sessionId,
    isSubagent: stats.isSubagent,
    startedAt: stats.startedAt,
    updatedAt: stats.updatedAt,
    steps: stats.steps,
    inputTokens: stats.inputTokens,
    cacheReadTokens: stats.cacheReadTokens,
    cacheWriteTokens: stats.cacheWriteTokens,
    outputTokens: stats.outputTokens,
    totalTokens: stats.totalTokens,
    promptTokensTotal: stats.promptTokensTotal,
    peakPromptTokens: stats.peakPromptTokens,
    cacheDrops: stats.cacheDrops,
    cacheDropTokensLost: stats.cacheDropTokensLost,
    lastCacheDropCause: stats.lastCacheDropCause,
    slicedResults: stats.slicedResults,
    spilledResults: stats.spilledResults,
    charsSavedInline: stats.charsSavedInline,
    proactivePrunes: stats.proactivePrunes,
    charsSavedPrune: stats.charsSavedPrune,
    proactiveCompactions: stats.proactiveCompactions,
    tokensCompacted: stats.tokensCompacted,
    compoundedTokensSaved: stats.compoundedTokensSaved,
    effortAdjustments: stats.effortAdjustments,
    runawayHalts: stats.runawayHalts,
    spillReReads: stats.spillReReads,
    adaptiveRelaxations: stats.adaptiveRelaxations,
    imagesOffloaded: stats.imagesOffloaded,
    llmRetries: stats.llmRetries,
  }
}

function rotatedPathFor(filePath: string): string {
  return filePath.endsWith('.jsonl') ? `${filePath.slice(0, -6)}.1.jsonl` : `${filePath}.1`
}

function isRecordObject(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null
}

function numField(obj: Record<string, unknown>, key: string): number {
  const v = obj[key]
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0
}

function parseLedgerLine(line: string): LedgerRecord | null {
  const trimmed = line.trim()
  if (!trimmed.startsWith('{')) return null
  try {
    const raw: unknown = JSON.parse(trimmed)
    if (!isRecordObject(raw) || typeof raw.sessionId !== 'string' || raw.sessionId.length === 0) return null
    const causeRaw = raw.lastCacheDropCause
    const cause: CacheDropCause =
      causeRaw === 'system-prompt-mutated' || causeRaw === 'compaction' || causeRaw === 'prefix-miss'
        ? causeRaw
        : 'none'
    return {
      v: 1,
      sessionId: raw.sessionId,
      isSubagent: raw.isSubagent === true,
      startedAt: numField(raw, 'startedAt'),
      updatedAt: numField(raw, 'updatedAt'),
      steps: numField(raw, 'steps'),
      inputTokens: numField(raw, 'inputTokens'),
      cacheReadTokens: numField(raw, 'cacheReadTokens'),
      cacheWriteTokens: numField(raw, 'cacheWriteTokens'),
      outputTokens: numField(raw, 'outputTokens'),
      totalTokens: numField(raw, 'totalTokens'),
      promptTokensTotal: numField(raw, 'promptTokensTotal'),
      peakPromptTokens: numField(raw, 'peakPromptTokens'),
      cacheDrops: numField(raw, 'cacheDrops'),
      cacheDropTokensLost: numField(raw, 'cacheDropTokensLost'),
      lastCacheDropCause: cause,
      slicedResults: numField(raw, 'slicedResults'),
      spilledResults: numField(raw, 'spilledResults'),
      charsSavedInline: numField(raw, 'charsSavedInline'),
      proactivePrunes: numField(raw, 'proactivePrunes'),
      charsSavedPrune: numField(raw, 'charsSavedPrune'),
      proactiveCompactions: numField(raw, 'proactiveCompactions'),
      tokensCompacted: numField(raw, 'tokensCompacted'),
      compoundedTokensSaved: numField(raw, 'compoundedTokensSaved'),
      effortAdjustments: numField(raw, 'effortAdjustments'),
      runawayHalts: numField(raw, 'runawayHalts'),
      spillReReads: numField(raw, 'spillReReads'),
      adaptiveRelaxations: numField(raw, 'adaptiveRelaxations'),
      imagesOffloaded: numField(raw, 'imagesOffloaded'),
      llmRetries: numField(raw, 'llmRetries'),
    }
  } catch {
    return null
  }
}

async function streamLedgerFile(fp: string, bySession: Map<string, LedgerRecord>): Promise<void> {
  try {
    const st = await lstat(fp)
    if (!st.isFile() || st.isSymbolicLink()) return
  } catch {
    return
  }

  const fileStream = createReadStream(fp, { encoding: 'utf8' })
  fileStream.on('error', () => {
    fileStream.destroy()
  })
  const rl = createInterface({ input: fileStream, crlfDelay: Infinity })
  try {
    for await (const line of rl) {
      const rec = parseLedgerLine(line)
      if (rec === null) continue
      const prev = bySession.get(rec.sessionId)
      if (prev === undefined || rec.updatedAt >= prev.updatedAt || rec.steps >= prev.steps) {
        bySession.set(rec.sessionId, {
          ...rec,
          startedAt:
            prev !== undefined && prev.startedAt > 0 && (rec.startedAt === 0 || prev.startedAt < rec.startedAt)
              ? prev.startedAt
              : rec.startedAt,
        })
      }
    }
  } catch {
    // Ignore transient stream read errors on a single file.
  } finally {
    rl.close()
    fileStream.destroy()
  }
}

/**
 * Stream deduplicated per-session ledger snapshots from rotated + active JSONL files.
 * Peak heap stays O(unique sessions) instead of loading up to 40 MiB as one string.
 */
export async function readLedgerRecords(filePath: string): Promise<Map<string, LedgerRecord>> {
  const bySession = new Map<string, LedgerRecord>()
  for (const fp of [rotatedPathFor(filePath), filePath]) {
    await streamLedgerFile(fp, bySession)
  }
  return bySession
}

/** Non-blocking serialized JSONL writer with symlink rejection and size-bounded rotation. */
export class PersistentLedgerStore {
  private writeQueue: Promise<void> = Promise.resolve()
  private dirReady = false
  private readonly maxBytes: number

  constructor(
    readonly filePath: string,
    private readonly warn?: (msg: string) => void,
    maxBytes = MAX_LEDGER_BYTES,
  ) {
    this.maxBytes = Math.max(1024, maxBytes)
  }

  enqueue(stats: SessionStats): void {
    if (
      stats.steps === 0 &&
      stats.slicedResults === 0 &&
      stats.proactivePrunes === 0 &&
      stats.proactiveCompactions === 0 &&
      stats.effortAdjustments === 0 &&
      stats.runawayHalts === 0
    ) {
      return
    }
    const line = `${JSON.stringify(toLedgerRecord(stats))}\n`
    this.writeQueue = this.writeQueue.then(async () => {
      try {
        if (!this.dirReady) {
          await mkdir(dirname(this.filePath), { recursive: true, mode: 0o700 })
          this.dirReady = true
        }
        try {
          const info = await lstat(this.filePath)
          if (info.isSymbolicLink()) {
            throw new Error(`refusing to write through symlink at ${this.filePath}`)
          }
          if (info.size >= this.maxBytes) {
            await rename(this.filePath, rotatedPathFor(this.filePath))
          }
        } catch (statErr) {
          if ((statErr as NodeJS.ErrnoException)?.code !== 'ENOENT') throw statErr
        }
        await appendFile(this.filePath, line, { encoding: 'utf8', mode: 0o600 })
      } catch (err) {
        this.warn?.(
          `dsh-token-governor: failed to persist ledger snapshot: ${err instanceof Error ? err.message : String(err)}`,
        )
      }
    })
  }

  async flush(): Promise<void> {
    await this.writeQueue
  }
}
