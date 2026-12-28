import { randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { appendFile, lstat, mkdir, open, rename, unlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import {
  hasAnyContentGuardCount,
  type CacheDropCause,
  type ContentGuardStats,
  type SessionStats,
} from './telemetry.js'

/** Rotate active JSONL ledger once it exceeds 20 MiB to keep daemon disk footprint bounded. */
const MAX_LEDGER_BYTES = 20 * 1024 * 1024
/** Upper bound on distinct session snapshots buffered for the next coalesced append (oldest LRU key is evicted). */
export const MAX_PENDING_SESSIONS = 512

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
  readonly contentGuard?: ContentGuardStats | undefined
}

/** Storage write-health snapshot surfaced by runtime diagnostics; `pendingSessions` is the buffered LRU key count. */
export interface LedgerHealth {
  healthy: boolean
  pendingSessions: number
  writeErrors: number
  lastErrorCode: string | null
  lastErrorAt: number | null
}

/** Minimal stat surface used by the ledger writer (satisfied by `node:fs` `Stats`). */
export interface LedgerFileStat {
  readonly size: number
  isSymbolicLink(): boolean
}

/**
 * Injectable low-level filesystem operations; production defaults to `node:fs/promises`.
 * Tests inject rename/append/lstat failures (e.g. Windows NTFS EPERM/EBUSY lock conflicts).
 */
export interface LedgerFsOps {
  readonly mkdir?: ((path: string, options: { recursive: true; mode: number }) => Promise<unknown>) | undefined
  readonly lstat?: ((path: string) => Promise<LedgerFileStat>) | undefined
  readonly rename?: ((oldPath: string, newPath: string) => Promise<void>) | undefined
  readonly appendFile?:
    | ((path: string, data: string, options: { encoding: 'utf8'; mode: number }) => Promise<void>)
    | undefined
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
    const fh = await open(tmpPath, 'wx', 0o600)
    try {
      await fh.writeFile(content, 'utf8')
      await fh.sync()
    } finally {
      await fh.close()
    }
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
    ...(stats.contentGuard === undefined ? {} : { contentGuard: { ...stats.contentGuard } }),
  }
}

function rotatedPathFor(filePath: string): string {
  return filePath.endsWith('.jsonl') ? `${filePath.slice(0, -6)}.1.jsonl` : `${filePath}.1`
}

const SYMLINK_REFUSED_CODE = 'LEDGER_SYMLINK_REFUSED'
const STAT_FAILED_CODE = 'LEDGER_STAT_FAILED'
const ROTATE_FAILED_CODE = 'LEDGER_ROTATE_FAILED'
const APPEND_FAILED_CODE = 'LEDGER_APPEND_FAILED'
const MKDIR_FAILED_CODE = 'LEDGER_MKDIR_FAILED'

function errorCodeOf(err: unknown): string | null {
  const code = (err as { code?: unknown } | null | undefined)?.code
  return typeof code === 'string' && code.length > 0 ? code : null
}

function errorMessageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function isRecordObject(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null
}

function numField(obj: Record<string, unknown>, key: string): number {
  const v = obj[key]
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0
}

function safeIntField(obj: Record<string, unknown>, key: string): number {
  const v = obj[key]
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : 0
}

function parseContentGuardField(raw: unknown): ContentGuardStats | undefined {
  if (!isRecordObject(raw)) return undefined
  return {
    blockedInputs: safeIntField(raw, 'blockedInputs'),
    redactedResults: safeIntField(raw, 'redactedResults'),
    blockedResults: safeIntField(raw, 'blockedResults'),
    blockedRequests: safeIntField(raw, 'blockedRequests'),
    upstreamRefusals: safeIntField(raw, 'upstreamRefusals'),
    retriesStopped: safeIntField(raw, 'retriesStopped'),
    sanitizedNodes: safeIntField(raw, 'sanitizedNodes'),
    incompleteScans: safeIntField(raw, 'incompleteScans'),
  }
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
      ...(parseContentGuardField(raw.contentGuard) === undefined
        ? {}
        : { contentGuard: parseContentGuardField(raw.contentGuard) }),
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

/**
 * Bounded coalescing JSONL writer with symlink rejection and size-capped rotation.
 * Enqueues buffer the latest serialized snapshot per session (LRU-bounded) and a single-flight
 * drain batches them into one append, so bursts collapse while multi-session batches stay atomic.
 */
export class PersistentLedgerStore {
  private pendingBySession = new Map<string, string>()
  private drainPromise: Promise<void> | null = null
  private dirReady = false
  private readonly maxBytes: number
  private readonly fs: Required<LedgerFsOps>
  private healthy = true
  private writeErrors = 0
  private lastErrorCode: string | null = null
  private lastErrorAt: number | null = null

  constructor(
    readonly filePath: string,
    private readonly warn?: (msg: string) => void,
    maxBytes = MAX_LEDGER_BYTES,
    fsOps?: LedgerFsOps,
  ) {
    this.maxBytes = Math.max(1024, maxBytes)
    this.fs = {
      mkdir: fsOps?.mkdir ?? mkdir,
      lstat: fsOps?.lstat ?? lstat,
      rename: fsOps?.rename ?? rename,
      appendFile: fsOps?.appendFile ?? appendFile,
    }
  }

  /**
   * Storage health snapshot. `healthy` flips back to `true` after any successful append, while
   * `writeErrors` (cumulative real failures) and `lastErrorCode`/`lastErrorAt` (most recent real
   * failure or recoverable rotation lock conflict) are retained as diagnostics.
   */
  getHealth(): LedgerHealth {
    return {
      healthy: this.healthy,
      pendingSessions: this.pendingBySession.size,
      writeErrors: this.writeErrors,
      lastErrorCode: this.lastErrorCode,
      lastErrorAt: this.lastErrorAt,
    }
  }

  enqueue(stats: SessionStats): void {
    if (
      stats.steps === 0 &&
      stats.slicedResults === 0 &&
      stats.proactivePrunes === 0 &&
      stats.proactiveCompactions === 0 &&
      stats.effortAdjustments === 0 &&
      stats.runawayHalts === 0 &&
      !hasAnyContentGuardCount(stats.contentGuard)
    ) {
      return
    }
    const line = `${JSON.stringify(toLedgerRecord(stats))}\n`
    // Delete + re-insert refreshes LRU order so the most recently updated session is newest;
    // a new key beyond the cap evicts the oldest key and keeps the map bounded.
    this.pendingBySession.delete(stats.sessionId)
    this.pendingBySession.set(stats.sessionId, line)
    if (this.pendingBySession.size > MAX_PENDING_SESSIONS) {
      this.pendingBySession.delete(this.pendingBySession.keys().next().value!)
    }
    this.ensureDraining()
  }

  /** Wait until every buffered snapshot and in-flight append has completed (never rejects). */
  async flush(): Promise<void> {
    while (this.drainPromise !== null) {
      await this.drainPromise
    }
  }

  private ensureDraining(): void {
    if (this.drainPromise === null) this.drainPromise = this.drain()
  }

  private async drain(): Promise<void> {
    while (this.pendingBySession.size > 0) {
      // Yield one event-loop turn before taking the batch so a burst of enqueues in the same tick
      // (e.g. 100 updates to one session) collapses into the latest snapshot per session.
      await new Promise<void>((resolve) => setImmediate(resolve))
      const batch = this.pendingBySession
      this.pendingBySession = new Map<string, string>()
      const payload = Array.from(batch.values()).join('')
      await this.persistBatch(payload)
    }
    // Synchronous hand-off: pending can only grow while drainPromise is non-null, so any enqueue
    // after this point starts a fresh drain via ensureDraining() and flush() keeps awaiting.
    this.drainPromise = null
  }

  private async persistBatch(payload: string): Promise<void> {
    if (!this.dirReady) {
      try {
        await this.fs.mkdir(dirname(this.filePath), { recursive: true, mode: 0o700 })
        this.dirReady = true
      } catch (err) {
        this.recordFailure(err, MKDIR_FAILED_CODE)
        return
      }
    }
    let size = 0
    try {
      const info = await this.fs.lstat(this.filePath)
      if (info.isSymbolicLink()) {
        this.recordFailure(
          new Error(`refusing to write through symlink at ${this.filePath}`),
          SYMLINK_REFUSED_CODE,
        )
        return
      }
      size = info.size
    } catch (err) {
      if (errorCodeOf(err) !== 'ENOENT') {
        this.recordFailure(err, STAT_FAILED_CODE)
        return
      }
    }
    if (size >= this.maxBytes) {
      try {
        await this.fs.rename(this.filePath, rotatedPathFor(this.filePath))
      } catch (err) {
        const code = errorCodeOf(err)
        if (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') {
          // Windows NTFS lock conflict (e.g. a reader streaming the ledger): keep the snapshot.
          this.lastErrorCode = code
          this.lastErrorAt = Date.now()
          if (size >= this.maxBytes * 2) {
            this.writeErrors += 1
            this.healthy = false
            this.emitWarn(
              `dsh-token-governor: ledger rotation blocked (${code}) and active ledger reached the ${this.maxBytes * 2}-byte hard cap (${size} bytes); refusing to append snapshot: ${errorMessageOf(err)}`,
            )
            return
          }
          this.emitWarn(
            `dsh-token-governor: ledger rotation blocked (${code}); appending to active ledger (${size} bytes < ${this.maxBytes * 2}-byte hard cap): ${errorMessageOf(err)}`,
          )
        } else {
          this.recordFailure(err, ROTATE_FAILED_CODE)
          return
        }
      }
    }
    try {
      await this.fs.appendFile(this.filePath, payload, { encoding: 'utf8', mode: 0o600 })
    } catch (err) {
      this.recordFailure(err, APPEND_FAILED_CODE)
      return
    }
    this.healthy = true
  }

  private recordFailure(err: unknown, fallbackCode: string): void {
    this.writeErrors += 1
    this.healthy = false
    this.lastErrorCode = errorCodeOf(err) ?? fallbackCode
    this.lastErrorAt = Date.now()
    this.emitWarn(`dsh-token-governor: failed to persist ledger snapshot: ${errorMessageOf(err)}`)
  }

  private emitWarn(message: string): void {
    try {
      this.warn?.(message)
    } catch {
      // A failing warn sink must never escape drain()/flush().
    }
  }
}
