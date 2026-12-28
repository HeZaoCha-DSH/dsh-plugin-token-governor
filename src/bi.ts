import { existsSync } from 'node:fs'
import { lstat, readdir, readFile } from 'node:fs/promises'
import { availableParallelism } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'
import {
  parseSessionFileUncached,
  type CandidateFile,
  type ScannedLogSummary,
  type ScanWorkerInput,
  type ScanWorkerOutputItem,
  type ZstdSafetyLimits,
} from './bi-scanner.js'
import {
  readLedgerRecords,
  resolveDefaultLedgerPath,
  resolveDefaultProjCacheDir,
  resolveDefaultScanCachePath,
  resolveDefaultSessionsDir,
  toLedgerRecord,
  writeFileSafeAtomic,
  type LedgerRecord,
} from './ledger-store.js'
import { sliceHeadCodePoints } from './slicer.js'
import {
  CHARS_PER_TOKEN_ESTIMATE,
  createEmptyContentGuardStats,
  hasAnyContentGuardCount,
  type ContentGuardStats,
  type SessionStats,
} from './telemetry.js'

const MAX_SCAN_DEPTH = 4
const SCAN_CONCURRENCY = 8
/** Minimum uncached file count before spawning worker_threads pool (amortizes thread startup). */
const WORKER_MIN_UNCACHED_FILES = 24
/** Cap worker_threads pool at 4 on POSIX; use 1 dedicated off-main-thread worker on win32 to avoid heap-lock contention across small zstd frames. */
const MAX_SCAN_WORKERS = 4
const WORKER_BATCH_TIMEOUT_MS = 180_000
/** Bounded LRU cache for immutable historical session log summaries keyed by path+mtime+size. */
const MAX_SCAN_CACHE_ENTRIES = 8192
const FORBIDDEN_CACHE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

export interface PricingConfig {
  readonly uncachedInputPerM: number
  readonly cacheReadPerM: number
  readonly outputPerM: number
  readonly usdToCnyRate: number
}

export const DEFAULT_PRICING: PricingConfig = {
  uncachedInputPerM: 0.28,
  cacheReadPerM: 0.028,
  outputPerM: 0.42,
  usdToCnyRate: 7.2,
}

export interface BiSessionRow {
  readonly sessionId: string
  readonly sessionTitle: string
  readonly date: string
  readonly timestampMs: number
  readonly workspace: string
  readonly isSubagent: boolean
  readonly governed: boolean
  readonly calls: number
  readonly inputTokens: number
  readonly cacheReadTokens: number
  readonly cacheWriteTokens: number
  readonly outputTokens: number
  readonly totalTokens: number
  readonly avgTokensPerCall: number
  readonly peakPromptTokens: number
  readonly cacheHitRate: number
  readonly cacheDrops: number
  readonly slicedResults: number
  readonly charsSavedInline: number
  readonly proactivePrunes: number
  readonly charsSavedPrune: number
  readonly proactiveCompactions: number
  readonly tokensCompacted: number
  readonly compoundedTokensSaved: number
  readonly effortAdjustments: number
  readonly runawayHalts: number
  readonly spilledResults: number
  readonly spillReReads: number
  readonly adaptiveRelaxations: number
  readonly imagesOffloaded: number
  readonly llmRetries: number
  readonly estSavedUsd: number
  readonly estSavedCny: number
  readonly estCostUsd: number
  readonly estCostCny: number
}

export interface GroupMetrics {
  readonly sessions: number
  readonly subagentSessions: number
  readonly calls: number
  readonly inputTokens: number
  readonly cacheReadTokens: number
  readonly cacheWriteTokens: number
  readonly outputTokens: number
  readonly totalTokens: number
  readonly avgTokensPerCall: number
  readonly p50PeakPrompt: number
  readonly p90PeakPrompt: number
  readonly cacheHitRate: number
  readonly subagentAvgOutput: number
  readonly estCostUsd: number
  readonly estCostCny: number
  readonly compoundedTokensSaved: number
  readonly estSavedUsd: number
  readonly estSavedCny: number
  readonly spilledResults: number
  readonly spillReReads: number
  readonly spillReReadRate: number
  readonly adaptiveRelaxations: number
}

export interface BiComparison {
  readonly hasBaselineAndGoverned: boolean
  readonly avgTokensPerCallDeltaPct: number | null
  readonly p90PeakPromptDeltaPct: number | null
  readonly cacheHitRateDeltaPp: number | null
  readonly subagentOutputDeltaPct: number | null
  readonly estCostPerCallDeltaPct: number | null
}

export interface DailyPoint {
  readonly date: string
  readonly governedSessions: number
  readonly baselineSessions: number
  readonly calls: number
  readonly totalTokens: number
  readonly avgTokensPerCall: number
  readonly peakPromptTokens: number
  readonly cacheHitRate: number
  readonly compoundedTokensSaved: number
  readonly estCostUsd: number
}

export interface SavingsBreakdown {
  readonly inlineSlicingTokens: number
  readonly pruneTokens: number
  readonly compactionTokens: number
  readonly reasoningTieringEstTokens: number
  readonly totalCompoundedTokens: number
}

export interface BiReport {
  readonly generatedAt: string
  readonly governorActivatedAt: string | null
  readonly pricing: PricingConfig
  readonly scannedFiles: number
  readonly skippedFiles: number
  readonly ledgerSessions: number
  readonly overall: GroupMetrics
  readonly before: GroupMetrics
  readonly after: GroupMetrics
  readonly comparison: BiComparison
  readonly savingsBreakdown: SavingsBreakdown
  readonly daily: readonly DailyPoint[]
  readonly topSessions: readonly BiSessionRow[]
  readonly contentGuard?: ContentGuardStats | undefined
}

export interface BuildBiReportOptions {
  sessionsDir?: string | undefined
  ledgerPath?: string | null | undefined
  scanCachePath?: string | null | undefined
  projCacheDir?: string | null | undefined
  liveSnapshots?: readonly SessionStats[] | undefined
  since?: string | number | undefined
  pricing?: Partial<PricingConfig> | undefined
  maxFiles?: number | undefined
  zstdLimits?: ZstdSafetyLimits | undefined
  redactSessionTitles?: boolean | undefined
  includeContentGuard?: boolean | undefined
}

export interface RenderBiHtmlOptions {
  readonly scriptNonce?: string | undefined
  readonly defaultLocale?: 'auto' | 'zh' | 'en' | undefined
  readonly pageSize?: number | undefined
  readonly pluginVersion?: string | undefined
}

const scanSummaryCache = new Map<string, ScannedLogSummary | null>()
const loadedDiskCaches = new Set<string>()

function cacheGet(key: string): ScannedLogSummary | null | undefined {
  if (!scanSummaryCache.has(key)) return undefined
  const val = scanSummaryCache.get(key)!
  scanSummaryCache.delete(key)
  scanSummaryCache.set(key, val)
  return val
}

function cacheSet(key: string, value: ScannedLogSummary | null): void {
  if (scanSummaryCache.size >= MAX_SCAN_CACHE_ENTRIES) {
    const oldest = scanSummaryCache.keys().next().value
    if (oldest !== undefined) scanSummaryCache.delete(oldest)
  }
  scanSummaryCache.set(key, value)
}

function validateCachedSummary(val: unknown): ScannedLogSummary | null | undefined {
  if (val === null) return null
  if (typeof val !== 'object' || Array.isArray(val)) return undefined
  const o = val as Record<string, unknown>
  if (typeof o.sessionId !== 'string' || o.sessionId.length === 0 || o.sessionId.length > 256) return undefined
  if (typeof o.workspace !== 'string' || o.workspace.length > 1024) return undefined
  if (typeof o.isSubagent !== 'boolean') return undefined
  const numKeys = [
    'timestampMs',
    'calls',
    'inputTokens',
    'cacheReadTokens',
    'cacheWriteTokens',
    'outputTokens',
    'totalTokens',
    'peakPromptTokens',
  ] as const
  for (const k of numKeys) {
    const n = o[k]
    if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) return undefined
  }
  return {
    sessionId: o.sessionId,
    timestampMs: o.timestampMs as number,
    workspace: o.workspace,
    isSubagent: o.isSubagent,
    calls: o.calls as number,
    inputTokens: o.inputTokens as number,
    cacheReadTokens: o.cacheReadTokens as number,
    cacheWriteTokens: o.cacheWriteTokens as number,
    outputTokens: o.outputTokens as number,
    totalTokens: o.totalTokens as number,
    peakPromptTokens: o.peakPromptTokens as number,
  }
}

async function loadDiskScanCache(cachePath: string): Promise<void> {
  if (loadedDiskCaches.has(cachePath)) return
  loadedDiskCaches.add(cachePath)
  try {
    const st = await lstat(cachePath)
    if (!st.isFile() || st.isSymbolicLink() || st.size > 32 * 1024 * 1024) return
    const raw = JSON.parse(await readFile(cachePath, 'utf8')) as {
      v?: unknown
      entries?: unknown
    }
    if (raw?.v !== 2 || raw.entries === null || typeof raw.entries !== 'object' || Array.isArray(raw.entries)) return
    for (const [k, v] of Object.entries(raw.entries as Record<string, unknown>)) {
      if (FORBIDDEN_CACHE_KEYS.has(k) || scanSummaryCache.has(k)) continue
      const validated = validateCachedSummary(v)
      if (validated !== undefined) cacheSet(k, validated)
    }
  } catch {
    // Ignore missing or corrupt disk cache; will be rebuilt cleanly.
  }
}

async function saveDiskScanCache(cachePath: string): Promise<void> {
  try {
    try {
      const st = await lstat(cachePath)
      if (st.isSymbolicLink()) return
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') return
    }
    const entries = Object.create(null) as Record<string, ScannedLogSummary | null>
    for (const [k, v] of scanSummaryCache.entries()) {
      if (!FORBIDDEN_CACHE_KEYS.has(k)) entries[k] = v
    }
    // Reuse the shared symlink-safe atomic writer; writeFileSafeAtomic re-checks the symlink and cleans its temp file.
    await writeFileSafeAtomic(cachePath, JSON.stringify({ v: 2, entries }))
  } catch {
    // Best-effort scan cache: a write failure must never break BI scanning.
  }
}

const MAX_PROJCACHE_FILE_BYTES = 2 * 1024 * 1024
const SAFE_SESSION_FILENAME_RE = /^[a-zA-Z0-9._-]{1,160}$/u

function cleanTitleText(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  const collapsed = raw.replace(/\s+/gu, ' ').trim()
  if (collapsed.length === 0) return ''
  const head = sliceHeadCodePoints(collapsed, 79)
  return head.length < collapsed.length ? `${head}…` : collapsed
}

function workspaceBasename(workspace: string): string {
  const parts = workspace.split(/[\\/]+/u).filter(Boolean)
  return parts[parts.length - 1] ?? ''
}

function fallbackSessionTitle(sessionId: string, workspace: string): string {
  const ws = workspaceBasename(workspace)
  const shortId = sessionId.replace(/^session-/u, '').slice(0, 8)
  return ws.length > 0 ? `${ws} (${shortId})` : sessionId
}

async function readProjCacheTitle(
  sessionId: string,
  isSubagent: boolean,
  projCacheDir: string,
): Promise<string> {
  if (!SAFE_SESSION_FILENAME_RE.test(sessionId)) return ''
  const candidates = sessionId.startsWith('session-')
    ? [`${sessionId}.json`, `${sessionId.slice(8)}.json`]
    : [`${sessionId}.json`, `session-${sessionId}.json`]

  for (const name of candidates) {
    const filePath = join(projCacheDir, name)
    try {
      const st = await lstat(filePath)
      if (!st.isFile() || st.isSymbolicLink() || st.size === 0 || st.size > MAX_PROJCACHE_FILE_BYTES) continue
      const parsed = JSON.parse(await readFile(filePath, 'utf8')) as {
        record?: {
          rows?: {
            title?: { val?: unknown }
            titleSnapshot?: { val?: { title?: unknown } }
            subagent?: { val?: { identity?: { label?: unknown } } }
            titleInput?: { val?: { first?: { text?: unknown } } }
          }
        }
      }
      const r = parsed?.record?.rows
      if (r === undefined || r === null) continue
      const subLabel = cleanTitleText(r.subagent?.val?.identity?.label)
      const explicitTitle = cleanTitleText(r.title?.val) || cleanTitleText(r.titleSnapshot?.val?.title)
      const firstPrompt = cleanTitleText(r.titleInput?.val?.first?.text)
      if (isSubagent && subLabel.length > 0) return subLabel
      if (explicitTitle.length > 0) return explicitTitle
      if (subLabel.length > 0) return subLabel
      if (firstPrompt.length > 0) return firstPrompt
    } catch {
      // Missing or unreadable projection cache file; try next candidate.
    }
  }
  return ''
}

async function enrichSessionTitles(
  rows: readonly BiSessionRow[],
  projCacheDir: string | null,
  redactAll: boolean,
  guardedIds: ReadonlySet<string>,
): Promise<BiSessionRow[]> {
  if (projCacheDir === null || projCacheDir.length === 0 || rows.length === 0) {
    return rows.map((r) => ({
      ...r,
      sessionTitle:
        redactAll || guardedIds.has(r.sessionId)
          ? fallbackSessionTitle(r.sessionId, r.workspace)
          : r.sessionTitle || fallbackSessionTitle(r.sessionId, r.workspace),
    }))
  }
  const out: BiSessionRow[] = []
  const BATCH = 16
  for (let i = 0; i < rows.length; i += BATCH) {
    const chunk = rows.slice(i, i + BATCH)
    const titles = await Promise.all(
      chunk.map((r) =>
        redactAll || guardedIds.has(r.sessionId)
          ? Promise.resolve('')
          : readProjCacheTitle(r.sessionId, r.isSubagent, projCacheDir),
      ),
    )
    for (let j = 0; j < chunk.length; j += 1) {
      const row = chunk[j]!
      const mustRedact = redactAll || guardedIds.has(row.sessionId)
      const resolved = mustRedact
        ? fallbackSessionTitle(row.sessionId, row.workspace)
        : titles[j] || row.sessionTitle || fallbackSessionTitle(row.sessionId, row.workspace)
      out.push({ ...row, sessionTitle: resolved })
    }
  }
  return out
}

export function estimateCostUsd(
  uncachedInput: number,
  cacheRead: number,
  cacheWrite: number,
  output: number,
  pricing: PricingConfig,
): number {
  return (
    ((uncachedInput + cacheWrite) * pricing.uncachedInputPerM +
      cacheRead * pricing.cacheReadPerM +
      output * pricing.outputPerM) /
    1_000_000
  )
}

function formatLocalDate(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '1970-01-01'
  const d = new Date(ms)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

function percentile(sortedAsc: readonly number[], p: number): number {
  if (sortedAsc.length === 0) return 0
  const idx = Math.min(sortedAsc.length - 1, Math.max(0, Math.floor((sortedAsc.length - 1) * p)))
  return sortedAsc[idx]!
}

function pctDelta(before: number, after: number): number | null {
  if (before <= 0) return null
  return Number((((after - before) / before) * 100).toFixed(2))
}

async function collectCandidateFiles(dir: string, depth: number, out: CandidateFile[]): Promise<void> {
  if (depth > MAX_SCAN_DEPTH) return
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      await collectCandidateFiles(full, depth + 1, out)
    } else if (entry.isFile() && (entry.name.endsWith('.jsonl.zstd') || entry.name.endsWith('.jsonl'))) {
      try {
        const st = await lstat(full)
        if (!st.isSymbolicLink() && st.isFile()) {
          out.push({ path: full, mtimeMs: st.mtimeMs, size: st.size })
        }
      } catch {
        // Ignore vanished files.
      }
    }
  }
}

/* v8 ignore start */
async function runWorkerBatch(
  workerUrl: URL,
  candidates: readonly CandidateFile[],
  activeWorkers: Set<Worker>,
  limits?: ZstdSafetyLimits,
): Promise<ScanWorkerOutputItem[]> {
  return new Promise<ScanWorkerOutputItem[]>((resolvePromise, rejectPromise) => {
    const workerData: ScanWorkerInput = { candidates, limits }
    const worker = new Worker(workerUrl, { workerData })
    activeWorkers.add(worker)
    let settled = false
    const timer = setTimeout(() => {
      finish(new Error(`bi-scanner worker timed out after ${WORKER_BATCH_TIMEOUT_MS}ms`))
    }, WORKER_BATCH_TIMEOUT_MS)
    timer.unref()
    const finish = (err: Error | null, value?: ScanWorkerOutputItem[]): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      activeWorkers.delete(worker)
      void worker.terminate().catch(() => undefined)
      if (err !== null) rejectPromise(err)
      else resolvePromise(value ?? [])
    }
    worker.once('message', (items: ScanWorkerOutputItem[]) => finish(null, items))
    worker.once('error', (err) => finish(err instanceof Error ? err : new Error(String(err))))
    worker.once('exit', (code) => {
      if (!settled) finish(new Error(`bi-scanner worker exited prematurely with code ${code}`))
    })
  })
}
/* v8 ignore stop */

async function parseUncachedInProcess(
  uncached: readonly CandidateFile[],
  limits?: ZstdSafetyLimits,
): Promise<ScanWorkerOutputItem[]> {
  const results: ScanWorkerOutputItem[] = []
  let cursor = 0
  const worker = async (): Promise<void> => {
    while (cursor < uncached.length) {
      const idx = cursor
      cursor += 1
      const c = uncached[idx]!
      const summary = await parseSessionFileUncached(c, limits)
      results.push({ key: `${c.path}:${c.mtimeMs}:${c.size}`, summary })
    }
  }
  const pool = Array.from({ length: Math.min(SCAN_CONCURRENCY, Math.max(1, uncached.length)) }, () => worker())
  await Promise.all(pool)
  return results
}

function resolveCompiledScannerWorkerUrl(): URL | null {
  try {
    const url = new URL('./bi-scanner.js', import.meta.url)
    const fsPath = fileURLToPath(url)
    if (fsPath.endsWith('.js') && existsSync(fsPath)) return url
  } catch {
    // Fall back to in-process pool when running uncompiled TS sources.
  }
  return null
}

export async function scanSessionLogs(
  sessionsDir: string,
  maxFiles = 5000,
  options: { readonly scanCachePath?: string | null | undefined; readonly zstdLimits?: ZstdSafetyLimits | undefined } = {},
): Promise<{ sessions: Map<string, ScannedLogSummary>; scannedFiles: number; skippedFiles: number }> {
  const useCache = options.zstdLimits === undefined
  const cachePath =
    !useCache ? null : options.scanCachePath === undefined ? resolveDefaultScanCachePath() : options.scanCachePath
  if (cachePath !== null && cachePath.length > 0) {
    await loadDiskScanCache(cachePath)
  }

  const allCandidates: CandidateFile[] = []
  await collectCandidateFiles(sessionsDir, 0, allCandidates)

  // Always retain the newest sessions first when maxFiles caps the scan window.
  allCandidates.sort((a, b) => b.mtimeMs - a.mtimeMs)
  const candidates = allCandidates.slice(0, Math.max(1, maxFiles))

  const uncached: CandidateFile[] = []
  for (const c of candidates) {
    const key = `${c.path}:${c.mtimeMs}:${c.size}`
    if (!useCache || cacheGet(key) === undefined) {
      uncached.push(c)
    }
  }

  const ephemeralResults = new Map<string, ScannedLogSummary | null>()
  if (uncached.length > 0) {
    let parsedItems: ScanWorkerOutputItem[] | undefined
    const workerUrl = uncached.length >= WORKER_MIN_UNCACHED_FILES ? resolveCompiledScannerWorkerUrl() : null
    /* v8 ignore start */
    if (workerUrl !== null) {
      const workerCount =
        process.platform === 'win32'
          ? 1
          : Math.min(MAX_SCAN_WORKERS, Math.max(1, availableParallelism() - 1), Math.ceil(uncached.length / 8))
      // LPT bin-packing by descending file size balances giant multi-MB logs evenly across workers.
      const bySizeDesc = [...uncached].sort((a, b) => b.size - a.size)
      const chunks: CandidateFile[][] = Array.from({ length: workerCount }, () => [])
      const chunkBytes = Array.from({ length: workerCount }, () => 0)
      for (const item of bySizeDesc) {
        let minIdx = 0
        for (let j = 1; j < workerCount; j += 1) {
          if (chunkBytes[j]! < chunkBytes[minIdx]!) minIdx = j
        }
        chunks[minIdx]!.push(item)
        chunkBytes[minIdx]! += item.size
      }
      const activeWorkers = new Set<Worker>()
      try {
        const batches = await Promise.all(
          chunks
            .filter((ch) => ch.length > 0)
            .map((ch) => runWorkerBatch(workerUrl, ch, activeWorkers, options.zstdLimits)),
        )
        parsedItems = batches.flat()
      } catch {
        parsedItems = undefined
      } finally {
        await Promise.all(Array.from(activeWorkers, (w) => w.terminate().catch(() => undefined)))
        activeWorkers.clear()
      }
    }
    /* v8 ignore stop */
    if (parsedItems === undefined) {
      parsedItems = await parseUncachedInProcess(uncached, options.zstdLimits)
    }
    for (const item of parsedItems) {
      if (useCache) cacheSet(item.key, item.summary)
      else ephemeralResults.set(item.key, item.summary)
    }
    if (cachePath !== null && cachePath.length > 0) {
      await saveDiskScanCache(cachePath)
    }
  }

  const sessions = new Map<string, ScannedLogSummary>()
  let skippedFiles = 0
  for (const c of candidates) {
    const key = `${c.path}:${c.mtimeMs}:${c.size}`
    const summary = (useCache ? cacheGet(key) : ephemeralResults.get(key)) ?? null
    if (summary === null) {
      skippedFiles += 1
      continue
    }
    const existing = sessions.get(summary.sessionId)
    if (existing === undefined || summary.calls > existing.calls) {
      sessions.set(summary.sessionId, summary)
    }
  }

  return { sessions, scannedFiles: candidates.length, skippedFiles }
}

function summarizeGroup(rows: readonly BiSessionRow[], pricing: PricingConfig): GroupMetrics {
  let subagentSessions = 0
  let subagentCalls = 0
  let subagentOutputTokens = 0
  let calls = 0
  let inputTokens = 0
  let cacheReadTokens = 0
  let cacheWriteTokens = 0
  let outputTokens = 0
  let totalTokens = 0
  let compoundedTokensSaved = 0
  let estCostUsd = 0
  let spilledResults = 0
  let spillReReads = 0
  let adaptiveRelaxations = 0
  const peaks: number[] = []

  for (const r of rows) {
    if (r.isSubagent) {
      subagentSessions += 1
      subagentCalls += r.calls
      subagentOutputTokens += r.outputTokens
    }
    calls += r.calls
    inputTokens += r.inputTokens
    cacheReadTokens += r.cacheReadTokens
    cacheWriteTokens += r.cacheWriteTokens
    outputTokens += r.outputTokens
    totalTokens += r.totalTokens
    compoundedTokensSaved += r.compoundedTokensSaved
    estCostUsd += r.estCostUsd
    spilledResults += r.spilledResults
    spillReReads += r.spillReReads
    adaptiveRelaxations += r.adaptiveRelaxations
    peaks.push(r.peakPromptTokens)
  }

  peaks.sort((a, b) => a - b)
  const promptTotal = inputTokens + cacheReadTokens + cacheWriteTokens
  const cacheHitRate = promptTotal > 0 ? Number(((cacheReadTokens / promptTotal) * 100).toFixed(2)) : 0
  const spillReReadRate = spilledResults > 0 ? Number(((spillReReads / spilledResults) * 100).toFixed(2)) : 0
  const blendedPromptPricePerM = pricing.cacheReadPerM * 0.9 + pricing.uncachedInputPerM * 0.1
  const estSavedUsd = (compoundedTokensSaved * blendedPromptPricePerM) / 1_000_000

  return {
    sessions: rows.length,
    subagentSessions,
    calls,
    inputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    outputTokens,
    totalTokens,
    avgTokensPerCall: calls > 0 ? Math.round(totalTokens / calls) : 0,
    p50PeakPrompt: percentile(peaks, 0.5),
    p90PeakPrompt: percentile(peaks, 0.9),
    cacheHitRate,
    subagentAvgOutput: subagentCalls > 0 ? Math.round(subagentOutputTokens / subagentCalls) : 0,
    estCostUsd: Number(estCostUsd.toFixed(4)),
    estCostCny: Number((estCostUsd * pricing.usdToCnyRate).toFixed(2)),
    compoundedTokensSaved,
    estSavedUsd: Number(estSavedUsd.toFixed(4)),
    estSavedCny: Number((estSavedUsd * pricing.usdToCnyRate).toFixed(2)),
    spilledResults,
    spillReReads,
    spillReReadRate,
    adaptiveRelaxations,
  }
}

export async function buildBiReport(options: BuildBiReportOptions = {}): Promise<BiReport> {
  const pricing: PricingConfig = {
    uncachedInputPerM: options.pricing?.uncachedInputPerM ?? DEFAULT_PRICING.uncachedInputPerM,
    cacheReadPerM: options.pricing?.cacheReadPerM ?? DEFAULT_PRICING.cacheReadPerM,
    outputPerM: options.pricing?.outputPerM ?? DEFAULT_PRICING.outputPerM,
    usdToCnyRate: options.pricing?.usdToCnyRate ?? DEFAULT_PRICING.usdToCnyRate,
  }

  const sessionsDir = options.sessionsDir ?? resolveDefaultSessionsDir()
  const ledgerPath = options.ledgerPath === undefined ? resolveDefaultLedgerPath() : options.ledgerPath

  const [{ sessions: scannedMap, scannedFiles, skippedFiles }, persistedMap] = await Promise.all([
    sessionsDir
      ? scanSessionLogs(sessionsDir, options.maxFiles, {
          scanCachePath: options.scanCachePath,
          zstdLimits: options.zstdLimits,
        })
      : Promise.resolve({ sessions: new Map<string, ScannedLogSummary>(), scannedFiles: 0, skippedFiles: 0 }),
    ledgerPath ? readLedgerRecords(ledgerPath) : Promise.resolve(new Map<string, LedgerRecord>()),
  ])

  const ledgerMap = new Map<string, LedgerRecord>(persistedMap)
  if (options.liveSnapshots !== undefined) {
    for (const s of options.liveSnapshots) {
      if (
        s.steps === 0 &&
        s.slicedResults === 0 &&
        s.proactiveCompactions === 0 &&
        s.effortAdjustments === 0 &&
        !hasAnyContentGuardCount(s.contentGuard)
      ) {
        continue
      }
      const rec = toLedgerRecord(s)
      const prev = ledgerMap.get(rec.sessionId)
      if (prev === undefined || rec.updatedAt >= prev.updatedAt || rec.steps >= prev.steps) {
        ledgerMap.set(rec.sessionId, rec)
      }
    }
  }

  const contentGuardTotals = createEmptyContentGuardStats()
  const guardedIds = new Set<string>()
  for (const rec of ledgerMap.values()) {
    const cg = rec.contentGuard
    if (cg !== undefined) {
      if (hasAnyContentGuardCount(cg)) guardedIds.add(rec.sessionId)
      contentGuardTotals.blockedInputs += cg.blockedInputs
      contentGuardTotals.redactedResults += cg.redactedResults
      contentGuardTotals.blockedResults += cg.blockedResults
      contentGuardTotals.blockedRequests += cg.blockedRequests
      contentGuardTotals.upstreamRefusals += cg.upstreamRefusals
      contentGuardTotals.retriesStopped += cg.retriesStopped
      contentGuardTotals.sanitizedNodes += cg.sanitizedNodes
      contentGuardTotals.incompleteScans += cg.incompleteScans
    }
  }

  let sinceMs: number | null = null
  if (typeof options.since === 'number' && Number.isFinite(options.since)) {
    sinceMs = options.since
  } else if (typeof options.since === 'string' && options.since.trim().length > 0) {
    const parsed = Date.parse(options.since)
    if (Number.isFinite(parsed)) sinceMs = parsed
  } else {
    for (const rec of ledgerMap.values()) {
      const ts = rec.startedAt > 0 ? rec.startedAt : rec.updatedAt
      if (ts > 0 && (sinceMs === null || ts < sinceMs)) sinceMs = ts
    }
  }

  const allSessionIds = new Set<string>([...scannedMap.keys(), ...ledgerMap.keys()])
  const rows: BiSessionRow[] = []

  for (const id of allSessionIds) {
    const log = scannedMap.get(id)
    const led = ledgerMap.get(id)
    const calls = Math.max(log?.calls ?? 0, led?.steps ?? 0)
    if (calls === 0) continue

    // Use the latest real activity timestamp across session events and ledger snapshots
    // so resumed sessions reflect when work actually ran rather than an old creation header.
    const timestampMs = Math.max(
      log?.timestampMs && log.timestampMs > 0 ? log.timestampMs : 0,
      led?.updatedAt && led.updatedAt > 0 ? led.updatedAt : 0,
      led?.startedAt && led.startedAt > 0 ? led.startedAt : 0,
    )
    const governed = led !== undefined || (sinceMs !== null && timestampMs >= sinceMs)
    const preferLog = log !== undefined && log.calls >= (led?.steps ?? 0)
    const inputTokens = preferLog ? log.inputTokens : (led?.inputTokens ?? 0)
    const cacheReadTokens = preferLog ? log.cacheReadTokens : (led?.cacheReadTokens ?? 0)
    const cacheWriteTokens = preferLog ? log.cacheWriteTokens : (led?.cacheWriteTokens ?? 0)
    const outputTokens = preferLog ? log.outputTokens : (led?.outputTokens ?? 0)
    const totalTokens = preferLog ? log.totalTokens : (led?.totalTokens ?? 0)
    const peakPromptTokens = Math.max(log?.peakPromptTokens ?? 0, led?.peakPromptTokens ?? 0)
    const promptTotal = inputTokens + cacheReadTokens + cacheWriteTokens
    const cacheHitRate = promptTotal > 0 ? Number(((cacheReadTokens / promptTotal) * 100).toFixed(2)) : 0
    const estCostUsd = estimateCostUsd(inputTokens, cacheReadTokens, cacheWriteTokens, outputTokens, pricing)
    const compoundedTokensSaved = led?.compoundedTokensSaved ?? 0
    const blendedPromptPricePerM = pricing.cacheReadPerM * 0.9 + pricing.uncachedInputPerM * 0.1
    const estSavedUsd = (compoundedTokensSaved * blendedPromptPricePerM) / 1_000_000

    rows.push({
      sessionId: id,
      sessionTitle: '',
      date: formatLocalDate(timestampMs),
      timestampMs,
      workspace: log?.workspace ?? '',
      isSubagent: Boolean(log?.isSubagent || led?.isSubagent),
      governed,
      calls,
      inputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      outputTokens,
      totalTokens,
      avgTokensPerCall: Math.round(totalTokens / calls),
      peakPromptTokens,
      cacheHitRate,
      cacheDrops: led?.cacheDrops ?? 0,
      slicedResults: led?.slicedResults ?? 0,
      charsSavedInline: led?.charsSavedInline ?? 0,
      proactivePrunes: led?.proactivePrunes ?? 0,
      charsSavedPrune: led?.charsSavedPrune ?? 0,
      proactiveCompactions: led?.proactiveCompactions ?? 0,
      tokensCompacted: led?.tokensCompacted ?? 0,
      compoundedTokensSaved,
      effortAdjustments: led?.effortAdjustments ?? 0,
      runawayHalts: led?.runawayHalts ?? 0,
      spilledResults: led?.spilledResults ?? 0,
      spillReReads: led?.spillReReads ?? 0,
      adaptiveRelaxations: led?.adaptiveRelaxations ?? 0,
      imagesOffloaded: led?.imagesOffloaded ?? 0,
      llmRetries: led?.llmRetries ?? 0,
      estSavedUsd: Number(estSavedUsd.toFixed(4)),
      estSavedCny: Number((estSavedUsd * pricing.usdToCnyRate).toFixed(2)),
      estCostUsd: Number(estCostUsd.toFixed(4)),
      estCostCny: Number((estCostUsd * pricing.usdToCnyRate).toFixed(2)),
    })
  }

  const beforeRows = rows.filter((r) => !r.governed)
  const afterRows = rows.filter((r) => r.governed)

  const overall = summarizeGroup(rows, pricing)
  const before = summarizeGroup(beforeRows, pricing)
  const after = summarizeGroup(afterRows, pricing)

  const hasBoth = before.calls > 0 && after.calls > 0
  const beforeCostPerCall = before.calls > 0 ? before.estCostUsd / before.calls : 0
  const afterCostPerCall = after.calls > 0 ? after.estCostUsd / after.calls : 0

  const comparison: BiComparison = {
    hasBaselineAndGoverned: hasBoth,
    avgTokensPerCallDeltaPct: hasBoth ? pctDelta(before.avgTokensPerCall, after.avgTokensPerCall) : null,
    p90PeakPromptDeltaPct: hasBoth ? pctDelta(before.p90PeakPrompt, after.p90PeakPrompt) : null,
    cacheHitRateDeltaPp: hasBoth ? Number((after.cacheHitRate - before.cacheHitRate).toFixed(2)) : null,
    subagentOutputDeltaPct:
      hasBoth && before.subagentAvgOutput > 0 && after.subagentAvgOutput > 0
        ? pctDelta(before.subagentAvgOutput, after.subagentAvgOutput)
        : null,
    estCostPerCallDeltaPct: hasBoth ? pctDelta(beforeCostPerCall, afterCostPerCall) : null,
  }

  let directInlineTok = 0
  let directPruneTok = 0
  let directCompactionTok = 0
  let effortAdjCount = 0
  let governedSubCalls = 0
  for (const r of afterRows) {
    directInlineTok += Math.round(r.charsSavedInline / CHARS_PER_TOKEN_ESTIMATE)
    directPruneTok += Math.round(r.charsSavedPrune / CHARS_PER_TOKEN_ESTIMATE)
    directCompactionTok += r.tokensCompacted
    effortAdjCount += r.effortAdjustments
    if (r.isSubagent) governedSubCalls += r.calls
  }
  const directSum = directInlineTok + directPruneTok + directCompactionTok
  const scale = directSum > 0 && after.compoundedTokensSaved > directSum ? after.compoundedTokensSaved / directSum : 1
  const inlineSlicingTokens = Math.round(directInlineTok * scale)
  const pruneTokens = Math.round(directPruneTok * scale)
  const compactionTokens = Math.round(directCompactionTok * scale)
  const reasoningTieringEstTokens =
    before.subagentAvgOutput > after.subagentAvgOutput && after.subagentAvgOutput > 0 && governedSubCalls > 0
      ? (before.subagentAvgOutput - after.subagentAvgOutput) * governedSubCalls
      : effortAdjCount * 1_200

  const savingsBreakdown: SavingsBreakdown = {
    inlineSlicingTokens,
    pruneTokens,
    compactionTokens,
    reasoningTieringEstTokens,
    totalCompoundedTokens: inlineSlicingTokens + pruneTokens + compactionTokens + reasoningTieringEstTokens,
  }

  const dailyMap = new Map<
    string,
    {
      governedSessions: number
      baselineSessions: number
      calls: number
      totalTokens: number
      peakPromptTokens: number
      cacheRead: number
      promptTotal: number
      compoundedTokensSaved: number
      estCostUsd: number
    }
  >()
  for (const r of rows) {
    const cur = dailyMap.get(r.date) ?? {
      governedSessions: 0,
      baselineSessions: 0,
      calls: 0,
      totalTokens: 0,
      peakPromptTokens: 0,
      cacheRead: 0,
      promptTotal: 0,
      compoundedTokensSaved: 0,
      estCostUsd: 0,
    }
    if (r.governed) cur.governedSessions += 1
    else cur.baselineSessions += 1
    cur.calls += r.calls
    cur.totalTokens += r.totalTokens
    if (r.peakPromptTokens > cur.peakPromptTokens) cur.peakPromptTokens = r.peakPromptTokens
    cur.cacheRead += r.cacheReadTokens
    cur.promptTotal += r.inputTokens + r.cacheReadTokens + r.cacheWriteTokens
    cur.compoundedTokensSaved += r.compoundedTokensSaved
    cur.estCostUsd += r.estCostUsd
    dailyMap.set(r.date, cur)
  }

  const daily: DailyPoint[] = Array.from(dailyMap.entries())
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([date, d]) => ({
      date,
      governedSessions: d.governedSessions,
      baselineSessions: d.baselineSessions,
      calls: d.calls,
      totalTokens: d.totalTokens,
      avgTokensPerCall: d.calls > 0 ? Math.round(d.totalTokens / d.calls) : 0,
      peakPromptTokens: d.peakPromptTokens,
      cacheHitRate: d.promptTotal > 0 ? Number(((d.cacheRead / d.promptTotal) * 100).toFixed(2)) : 0,
      compoundedTokensSaved: d.compoundedTokensSaved,
      estCostUsd: Number(d.estCostUsd.toFixed(4)),
    }))

  // Always retain up to 100 newest governed sessions PLUS up to 100 highest-spend baseline sessions
  // so lean governed sessions are never hidden behind giant historical baseline logs.
  const newestGoverned = [...afterRows].sort((a, b) => b.timestampMs - a.timestampMs).slice(0, 100)
  const biggestBaseline = [...beforeRows].sort((a, b) => b.totalTokens - a.totalTokens).slice(0, 100)
  const rawTopSessions = [...newestGoverned, ...biggestBaseline].sort((a, b) =>
    a.governed !== b.governed ? (a.governed ? -1 : 1) : b.totalTokens - a.totalTokens,
  )
  const projCacheDir = options.projCacheDir === undefined ? resolveDefaultProjCacheDir() : options.projCacheDir
  const topSessions = await enrichSessionTitles(
    rawTopSessions,
    projCacheDir,
    options.redactSessionTitles === true,
    guardedIds,
  )

  return {
    generatedAt: new Date().toISOString(),
    governorActivatedAt: sinceMs !== null ? new Date(sinceMs).toISOString() : null,
    pricing,
    scannedFiles,
    skippedFiles,
    ledgerSessions: ledgerMap.size,
    overall,
    before,
    after,
    comparison,
    savingsBreakdown,
    daily,
    topSessions,
    ...(options.includeContentGuard === true || hasAnyContentGuardCount(contentGuardTotals)
      ? { contentGuard: contentGuardTotals }
      : {}),
  }
}

function csvCell(value: string | number | boolean): string {
  let str = String(value)
  // Neutralize CSV/Excel/Calc formula injection including leading whitespace/newlines before =,+,-,@.
  if (/^[\t\r\n]|^\s*[=+\-@]/u.test(str)) {
    str = `'${str}`
  }
  if (/[",\r\n]/u.test(str)) {
    return `"${str.replace(/"/gu, '""')}"`
  }
  return str
}

export function renderBiCsv(report: BiReport): string {
  const header = [
    'session_id',
    'session_title',
    'date',
    'governed',
    'is_subagent',
    'workspace',
    'calls',
    'total_tokens',
    'avg_tokens_per_call',
    'peak_prompt_tokens',
    'input_tokens',
    'cache_read_tokens',
    'cache_write_tokens',
    'output_tokens',
    'cache_hit_rate_pct',
    'cache_drops',
    'sliced_results',
    'chars_saved_inline',
    'proactive_prunes',
    'chars_saved_prune',
    'proactive_compactions',
    'tokens_compacted',
    'compounded_tokens_saved',
    'effort_adjustments',
    'runaway_halts',
    'spilled_results',
    'spill_rereads',
    'adaptive_relaxations',
    'images_offloaded',
    'llm_retries',
    'est_saved_usd',
    'est_saved_cny',
    'est_cost_usd',
    'est_cost_cny',
  ].join(',')

  const lines = [header]
  for (const r of report.topSessions) {
    lines.push(
      [
        r.sessionId,
        r.sessionTitle,
        r.date,
        r.governed,
        r.isSubagent,
        r.workspace,
        r.calls,
        r.totalTokens,
        r.avgTokensPerCall,
        r.peakPromptTokens,
        r.inputTokens,
        r.cacheReadTokens,
        r.cacheWriteTokens,
        r.outputTokens,
        r.cacheHitRate,
        r.cacheDrops,
        r.slicedResults,
        r.charsSavedInline,
        r.proactivePrunes,
        r.charsSavedPrune,
        r.proactiveCompactions,
        r.tokensCompacted,
        r.compoundedTokensSaved,
        r.effortAdjustments,
        r.runawayHalts,
        r.spilledResults,
        r.spillReReads,
        r.adaptiveRelaxations,
        r.imagesOffloaded,
        r.llmRetries,
        r.estSavedUsd,
        r.estSavedCny,
        r.estCostUsd,
        r.estCostCny,
      ]
        .map(csvCell)
        .join(','),
    )
  }
  // Prepend UTF-8 BOM and use RFC 4180 CRLF so Windows Excel opens CJK session titles without GBK mojibake.
  return `\uFEFF${lines.join('\r\n')}\r\n`
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/gu, '&amp;')
    .replace(/</gu, '&lt;')
    .replace(/>/gu, '&gt;')
    .replace(/"/gu, '&quot;')
    .replace(/'/gu, '&#39;')
}

function safeEmbeddedJson(obj: unknown): string {
  return JSON.stringify(obj)
    .replace(/</gu, '\\u003c')
    .replace(/>/gu, '\\u003e')
    .replace(/&/gu, '\\u0026')
    .replace(/\u2028/gu, '\\u2028')
    .replace(/\u2029/gu, '\\u2029')
}

function fmtCompact(n: number): string {
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`
  return String(Math.round(n))
}

function renderTrendSvg(daily: readonly DailyPoint[]): string {
  const recent = daily.slice(-30)
  if (recent.length === 0) {
    return '<div class="empty">No daily session usage data yet.</div>'
  }
  const w = 760
  const h = 220
  const padL = 56
  const padR = 46
  const padT = 18
  const padB = 34
  const plotW = w - padL - padR
  const plotH = h - padT - padB
  const maxAvg = Math.max(10_000, ...recent.map((d) => d.avgTokensPerCall))
  const stepX = recent.length > 1 ? plotW / (recent.length - 1) : plotW / 2

  const tokPts = recent
    .map((d, i) => {
      const x = padL + (recent.length > 1 ? i * stepX : plotW / 2)
      const y = padT + plotH - (d.avgTokensPerCall / maxAvg) * plotH
      return `${x.toFixed(1)},${y.toFixed(1)}`
    })
    .join(' ')

  const cachePts = recent
    .map((d, i) => {
      const x = padL + (recent.length > 1 ? i * stepX : plotW / 2)
      const y = padT + plotH - (d.cacheHitRate / 100) * plotH
      return `${x.toFixed(1)},${y.toFixed(1)}`
    })
    .join(' ')

  const dots = recent
    .map((d, i) => {
      const x = padL + (recent.length > 1 ? i * stepX : plotW / 2)
      const y = padT + plotH - (d.avgTokensPerCall / maxAvg) * plotH
      const color = d.governedSessions > 0 ? '#10b981' : '#3b82f6'
      return `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="3.5" fill="${color}"><title>${escapeHtml(d.date)}: ${d.avgTokensPerCall.toLocaleString('en-US')} tok/call | cache ${d.cacheHitRate}% | ${d.calls} calls</title></circle>`
    })
    .join('')

  const labelStep = Math.max(1, Math.ceil(recent.length / 6))
  const xLabels = recent
    .map((d, i) => {
      if (i % labelStep !== 0 && i !== recent.length - 1) return ''
      const x = padL + (recent.length > 1 ? i * stepX : plotW / 2)
      return `<text x="${x.toFixed(1)}" y="${h - 10}" text-anchor="middle" class="axis">${escapeHtml(d.date.slice(5))}</text>`
    })
    .join('')

  return `<svg viewBox="0 0 ${w} ${h}" class="chart-svg" role="img" aria-label="Daily Avg Tokens per Call and Cache Hit Rate">
    <line x1="${padL}" y1="${padT}" x2="${padL}" y2="${padT + plotH}" class="grid"/>
    <line x1="${padL}" y1="${padT + plotH}" x2="${w - padR}" y2="${padT + plotH}" class="grid"/>
    <text x="${padL - 8}" y="${padT + 8}" text-anchor="end" class="axis">${escapeHtml(fmtCompact(maxAvg))}</text>
    <text x="${padL - 8}" y="${padT + plotH}" text-anchor="end" class="axis">0</text>
    <text x="${w - padR + 8}" y="${padT + 8}" text-anchor="start" class="axis">100%</text>
    <text x="${w - padR + 8}" y="${padT + plotH}" text-anchor="start" class="axis">0%</text>
    <polyline fill="none" stroke="#3b82f6" stroke-width="2.2" points="${tokPts}"/>
    <polyline fill="none" stroke="#f59e0b" stroke-width="1.8" stroke-dasharray="4 3" points="${cachePts}"/>
    ${dots}
    ${xLabels}
  </svg>`
}

function renderBreakdownBars(b: SavingsBreakdown): string {
  const items = [
    { key: 'mechInline', label: 'Inline Tool-Result Slicing (tools/post-execute)', val: b.inlineSlicingTokens, color: '#10b981' },
    { key: 'mechCompact', label: 'Proactive Prefix Compaction (agent/pre-step)', val: b.compactionTokens, color: '#3b82f6' },
    { key: 'mechPrune', label: 'Deterministic Tool-Result Prune (zero-LLM)', val: b.pruneTokens, color: '#8b5cf6' },
    { key: 'mechReason', label: 'Subagent Reasoning Effort Tiering (est.)', val: b.reasoningTieringEstTokens, color: '#f59e0b' },
  ]
  const maxVal = Math.max(1, ...items.map((x) => x.val))
  return items
    .map((x) => {
      const pct = Math.min(100, Math.round((x.val / maxVal) * 100))
      return `<div class="bar-row"><div class="bar-head"><span data-i18n="${x.key}">${escapeHtml(x.label)}</span><strong>${escapeHtml(fmtCompact(x.val))} tok</strong></div><div class="bar-track"><div class="bar-fill" style="width:${pct}%;background:${x.color}"></div></div></div>`
    })
    .join('')
}

/**
 * Render a 100% self-contained, offline-ready interactive HTML BI dashboard
 * (zero CDN dependencies, XSS-safe, optional CSP scriptNonce, built-in CSV/JSON export).
 */
export function renderBiHtml(report: BiReport, options?: RenderBiHtmlOptions): string {
  const avgDelta =
    report.comparison.avgTokensPerCallDeltaPct !== null
      ? `${report.comparison.avgTokensPerCallDeltaPct > 0 ? '+' : ''}${report.comparison.avgTokensPerCallDeltaPct}%`
      : 'Baseline only'
  const p90Delta =
    report.comparison.p90PeakPromptDeltaPct !== null
      ? `${report.comparison.p90PeakPromptDeltaPct > 0 ? '+' : ''}${report.comparison.p90PeakPromptDeltaPct}%`
      : '—'
  const cacheDelta =
    report.comparison.cacheHitRateDeltaPp !== null
      ? `${report.comparison.cacheHitRateDeltaPp >= 0 ? '+' : ''}${report.comparison.cacheHitRateDeltaPp} pp`
      : '—'
  const nonceAttr =
    options?.scriptNonce !== undefined && options.scriptNonce.length > 0
      ? ` nonce="${escapeHtml(options.scriptNonce)}"`
      : ''
  const defaultLocale = options?.defaultLocale ?? 'auto'
  const defaultPageSize = Math.min(100, Math.max(5, Math.round(options?.pageSize ?? 20)))
  const versionBadge =
    options?.pluginVersion !== undefined && options.pluginVersion.length > 0
      ? ` <span class="badge badge-info" style="vertical-align:middle;margin-left:6px">v${escapeHtml(options.pluginVersion)}</span>`
      : ''
  const subShare =
    report.overall.sessions > 0
      ? ((report.overall.subagentSessions / report.overall.sessions) * 100).toFixed(1)
      : '0.0'
  const spillHealthy = report.after.spillReReadRate <= 30

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>dsh-token-governor BI Analytics Dashboard</title>
<style>
:root{--bg:#090e1a;--panel:#111827;--panel-alt:#0f172a;--border:#1e293b;--text:#f1f5f9;--muted:#94a3b8;--accent:#10b981;--blue:#3b82f6;--violet:#8b5cf6;--amber:#f59e0b;--red:#ef4444;--shadow:0 8px 24px rgba(0,0,0,.28)}
[data-theme="light"]{--bg:#f8fafc;--panel:#ffffff;--panel-alt:#f1f5f9;--border:#e2e8f0;--text:#0f172a;--muted:#64748b;--shadow:0 4px 16px rgba(15,23,42,.06)}
*{box-sizing:border-box}
body{margin:0;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",Roboto,sans-serif;background:var(--bg);color:var(--text);line-height:1.5;-webkit-font-smoothing:antialiased}
.wrap{max-width:1320px;margin:0 auto;padding:24px 20px 36px}
.hero{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:14px;margin-bottom:18px;padding:18px 20px;border-radius:14px;background:linear-gradient(135deg,rgba(16,185,129,.12),rgba(59,130,246,.08) 55%,var(--panel));border:1px solid var(--border);box-shadow:var(--shadow)}
h1{margin:0;font-size:21px;font-weight:700;letter-spacing:-0.015em}
.sub{color:var(--muted);font-size:12.5px;margin-top:4px}
.actions{display:flex;gap:8px;flex-wrap:wrap}
button{background:var(--panel);color:var(--text);border:1px solid var(--border);padding:6px 12px;border-radius:8px;cursor:pointer;font-size:12.5px;font-weight:500;transition:border-color .15s,background .15s}
button:hover:not(:disabled){border-color:var(--accent);background:var(--panel-alt)}
button:disabled{opacity:.42;cursor:not-allowed}
.btn-accent{border-color:rgba(16,185,129,.45);color:var(--accent)}
.grid-kpi{display:grid;grid-template-columns:repeat(auto-fit,minmax(235px,1fr));gap:14px;margin-bottom:14px}
.card{background:var(--panel);border:1px solid var(--border);border-radius:13px;padding:16px 18px;box-shadow:var(--shadow)}
.kpi-label{font-size:11.5px;color:var(--muted);text-transform:uppercase;letter-spacing:.04em;font-weight:600}
.kpi-val{font-size:27px;font-weight:750;margin:6px 0 4px;font-variant-numeric:tabular-nums;letter-spacing:-0.02em}
.kpi-sub{font-size:12px;color:var(--muted)}
.health-strip{display:flex;flex-wrap:wrap;align-items:center;gap:14px;padding:11px 16px;margin-bottom:16px;border-radius:11px;background:var(--panel);border:1px solid var(--border);font-size:12.5px}
.health-sep{color:var(--border)}
.badge{display:inline-block;padding:2px 8px;border-radius:999px;font-size:11px;font-weight:600}
.badge-good{background:rgba(16,185,129,.16);color:#10b981}
.badge-info{background:rgba(59,130,246,.16);color:#3b82f6}
.badge-warn{background:rgba(245,158,11,.18);color:#f59e0b}
.grid-2{display:grid;grid-template-columns:repeat(auto-fit,minmax(420px,1fr));gap:14px;margin-bottom:16px}
h2{margin:0 0 12px;font-size:15px;font-weight:650}
.chart-svg{width:100%;height:auto;display:block}
.grid{stroke:var(--border);stroke-width:1}
.axis{fill:var(--muted);font-size:11px}
.legend{display:flex;flex-wrap:wrap;gap:14px;font-size:12px;color:var(--muted);margin-top:8px}
.dot{display:inline-block;width:9px;height:9px;border-radius:50%;margin-right:5px}
.bar-row{margin-bottom:12px}
.bar-head{display:flex;justify-content:space-between;font-size:12.5px;margin-bottom:4px;font-variant-numeric:tabular-nums}
.bar-track{height:8px;background:var(--border);border-radius:999px;overflow:hidden}
.bar-fill{height:100%;border-radius:999px}
.toolbar{display:flex;flex-wrap:wrap;gap:9px;margin-bottom:12px;align-items:center}
input,select{background:var(--bg);color:var(--text);border:1px solid var(--border);border-radius:8px;padding:6px 10px;font-size:12.5px}
input[type="search"]{min-width:220px;flex:1 1 220px}
.table-wrap{max-height:460px;overflow:auto;border:1px solid var(--border);border-radius:9px}
table{width:100%;border-collapse:collapse;font-size:12.5px}
thead th{position:sticky;top:0;z-index:2;background:var(--panel-alt);padding:9px 10px;border-bottom:1px solid var(--border);color:var(--muted);font-weight:600;text-align:left;cursor:pointer;user-select:none;white-space:nowrap}
tbody td{padding:8px 10px;border-bottom:1px solid var(--border);white-space:nowrap}
tbody tr:hover{background:rgba(148,163,184,.06)}
.num{text-align:right;font-variant-numeric:tabular-nums}
.sess-cell{max-width:260px;white-space:normal}
.sess-title{font-weight:600;color:var(--text);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:250px}
.sess-meta{font-size:11px;color:var(--muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:250px;margin-top:1px}
.amt-saved{color:var(--accent);font-weight:600}
.amt-saved-sub{font-size:11px;color:var(--accent);opacity:.85}
.amt-spend{color:var(--muted)}
.pager{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:10px;margin-top:12px;font-size:12.5px;color:var(--muted)}
.pager-btns{display:flex;gap:6px;align-items:center}
.empty{padding:24px;color:var(--muted);text-align:center}
</style>
</head>
<body>
<div class="wrap">
  <header class="hero">
    <div>
      <h1><span data-i18n="title">dsh-token-governor — Token Governance &amp; BI Savings Report</span>${versionBadge}</h1>
      <div class="sub" id="hero-sub">Generated ${escapeHtml(report.generatedAt)} · Scanned ${report.scannedFiles.toLocaleString('en-US')} session logs (${report.overall.sessions.toLocaleString('en-US')} active, ${report.overall.calls.toLocaleString('en-US')} LLM calls) · Ledger sessions: ${report.ledgerSessions.toLocaleString('en-US')}</div>
    </div>
    <div class="actions">
      <button id="btn-lang" class="btn-accent" type="button">中文</button>
      <button id="btn-theme" type="button" data-i18n="btnTheme">Toggle Theme</button>
      <button id="btn-csv" type="button" data-i18n="btnCsv">Export CSV</button>
      <button id="btn-json" type="button" data-i18n="btnJson">Export JSON</button>
    </div>
  </header>

  <section class="grid-kpi">
    <div class="card">
      <div class="kpi-label" data-i18n="kpiAvg">Avg Tokens / Call (Before → After)</div>
      <div class="kpi-val" style="color:var(--accent)">${escapeHtml(fmtCompact(report.after.calls > 0 ? report.after.avgTokensPerCall : report.overall.avgTokensPerCall))}</div>
      <div class="kpi-sub"><span data-i18n="baseline">Baseline</span>: ${escapeHtml(fmtCompact(report.before.avgTokensPerCall))} · <span data-i18n="delta">Delta</span>: <span class="badge badge-good">${escapeHtml(avgDelta)}</span></div>
    </div>
    <div class="card">
      <div class="kpi-label" data-i18n="kpiP90">P90 Peak Context Window</div>
      <div class="kpi-val" style="color:var(--blue)">${escapeHtml(fmtCompact(report.after.calls > 0 ? report.after.p90PeakPrompt : report.overall.p90PeakPrompt))}</div>
      <div class="kpi-sub"><span data-i18n="baselineP90">Baseline P90</span>: ${escapeHtml(fmtCompact(report.before.p90PeakPrompt))} · <span data-i18n="delta">Delta</span>: <span class="badge badge-info">${escapeHtml(p90Delta)}</span></div>
    </div>
    <div class="card">
      <div class="kpi-label" data-i18n="kpiCache">KV Prefix Cache Hit Rate</div>
      <div class="kpi-val" style="color:var(--amber)">${(report.after.calls > 0 ? report.after.cacheHitRate : report.overall.cacheHitRate).toFixed(1)}%</div>
      <div class="kpi-sub"><span data-i18n="baseline">Baseline</span>: ${report.before.cacheHitRate.toFixed(1)}% · <span data-i18n="shift">Shift</span>: ${escapeHtml(cacheDelta)}</div>
    </div>
    <div class="card">
      <div class="kpi-label" data-i18n="kpiSaved">Cumulative Savings (Compounded)</div>
      <div class="kpi-val" style="color:var(--violet)">${escapeHtml(fmtCompact(report.savingsBreakdown.totalCompoundedTokens))}</div>
      <div class="kpi-sub"><span class="amt-saved"><span data-i18n="estSaved">Saved</span> ¥${report.after.estSavedCny.toFixed(2)} ($${report.after.estSavedUsd.toFixed(4)})</span> · <span data-i18n="totalSpend">Actual spend</span>: ¥${report.overall.estCostCny.toFixed(2)}</div>
    </div>
  </section>

  <section class="health-strip">
    <span><span data-i18n="healthSpill">Spill Re-read Rate</span>: <strong>${report.after.spillReReadRate.toFixed(1)}%</strong> <span class="badge ${spillHealthy ? 'badge-good' : 'badge-warn'}" data-i18n="${spillHealthy ? 'healthHealthy' : 'healthRelaxed'}">${spillHealthy ? 'Healthy' : 'Auto-Relaxed'}</span> (${report.after.adaptiveRelaxations} <span data-i18n="autoRelax">auto-relaxed</span>)</span>
    <span class="health-sep">|</span>
    <span><span data-i18n="healthSubagent">Subagent Share</span>: <strong>${subShare}%</strong> (${report.overall.subagentSessions}/${report.overall.sessions})</span>
    <span class="health-sep">|</span>
    <span><span data-i18n="healthDays">Active Days</span>: <strong>${report.daily.length}</strong></span>
    <span class="health-sep">|</span>
    <span><span data-i18n="healthTotalTok">Total Tokens</span>: <strong>${escapeHtml(fmtCompact(report.overall.totalTokens))}</strong></span>
    ${
      report.contentGuard !== undefined
        ? `<span class="health-sep">|</span><span>Content Guard: <strong>${report.contentGuard.blockedInputs + report.contentGuard.blockedRequests}</strong> blocked · <strong>${report.contentGuard.redactedResults}</strong> redacted · <strong>${report.contentGuard.retriesStopped}</strong> stop-retry · <strong>${report.contentGuard.sanitizedNodes}</strong> sanitized</span>`
        : ''
    }
  </section>

  <section class="grid-2">
    <div class="card">
      <h2 data-i18n="trendTitle">Daily Avg Tokens / Call &amp; KV Cache Hit Trend (Last 30 Days)</h2>
      ${renderTrendSvg(report.daily)}
      <div class="legend">
        <span><i class="dot" style="background:#3b82f6"></i><span data-i18n="legBase">Baseline Avg Tok/Call</span></span>
        <span><i class="dot" style="background:#10b981"></i><span data-i18n="legGov">Governed Avg Tok/Call</span></span>
        <span><i class="dot" style="background:#f59e0b"></i><span data-i18n="legCache">KV Cache Hit % (dashed)</span></span>
      </div>
    </div>
    <div class="card">
      <h2 data-i18n="breakTitle">Governance Savings Breakdown (Compounded Prompt + Reasoning)</h2>
      ${renderBreakdownBars(report.savingsBreakdown)}
      <div class="kpi-sub" id="pricing-note" style="margin-top:14px">Reference pricing: $${report.pricing.uncachedInputPerM}/M uncached in · $${report.pricing.cacheReadPerM}/M cache read · $${report.pricing.outputPerM}/M out (1 USD = ¥${report.pricing.usdToCnyRate}).</div>
    </div>
  </section>

  <section class="card">
    <h2 data-i18n="tableTitle">Top Sessions Drill-Down (Paginated &amp; Sticky Scroll)</h2>
    <div class="toolbar">
      <input id="q" type="search" placeholder="Filter by session ID or workspace..."/>
      <select id="mode">
        <option value="all" data-i18n="optAll">All Sessions</option>
        <option value="governed" data-i18n="optGov">Governed Only</option>
        <option value="baseline" data-i18n="optBase">Baseline Only</option>
        <option value="subagent" data-i18n="optSub">Subagents Only</option>
        <option value="root" data-i18n="optRoot">Root Only</option>
      </select>
      <select id="page-size">
        ${Array.from(new Set([10, 20, 50, 100, defaultPageSize]))
          .sort((a, b) => a - b)
          .map((n) => `<option value="${n}"${n === defaultPageSize ? ' selected' : ''}>${n} / page</option>`)
          .join('')}
      </select>
      <span id="row-count" class="sub"></span>
    </div>
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th data-k="date" data-i18n="colDate">Date</th>
            <th data-k="sessionTitle" data-i18n="colSession">Session</th>
            <th data-k="governed" data-i18n="colMode">Mode</th>
            <th data-k="isSubagent" data-i18n="colRole">Role</th>
            <th data-k="calls" class="num" data-i18n="colCalls">Calls</th>
            <th data-k="totalTokens" class="num" data-i18n="colTotal">Total Tok</th>
            <th data-k="avgTokensPerCall" class="num" data-i18n="colAvg">Avg Tok/Call</th>
            <th data-k="peakPromptTokens" class="num" data-i18n="colPeak">Peak Prompt</th>
            <th data-k="cacheHitRate" class="num" data-i18n="colCache">Cache Hit %</th>
            <th data-k="spillReReads" class="num" data-i18n="colReread">Re-read</th>
            <th data-k="compoundedTokensSaved" class="num" data-i18n="colSaved">Saved</th>
            <th data-k="estCostCny" class="num" data-i18n="colCost">Actual Spend</th>
          </tr>
        </thead>
        <tbody id="tbody"></tbody>
      </table>
    </div>
    <div class="pager">
      <span id="page-info"></span>
      <div class="pager-btns">
        <button id="pg-first" type="button" data-i18n="pgFirst">First</button>
        <button id="pg-prev" type="button" data-i18n="pgPrev">Prev</button>
        <button id="pg-next" type="button" data-i18n="pgNext">Next</button>
        <button id="pg-last" type="button" data-i18n="pgLast">Last</button>
      </div>
    </div>
  </section>
</div>
<script${nonceAttr}>
const REPORT = ${safeEmbeddedJson(report)};
const UI_DEFAULTS = ${safeEmbeddedJson({ defaultLocale, defaultPageSize })};
const I18N = {
  zh: {
    title: 'dsh-token-governor — Token 治理与 BI 节省看板',
    btnTheme: '切换深/浅色', btnCsv: '导出 CSV', btnJson: '导出 JSON', langBtn: 'EN',
    kpiAvg: '单次调用均耗（治理前 → 后）', kpiP90: 'P90 上下文峰值窗口',
    kpiCache: 'KV 前缀缓存命中率', kpiSaved: '累计复利节省（Token / 金额）',
    baseline: '基线', baselineP90: '基线 P90', delta: '变化', shift: '变动',
    estSaved: '已省', totalSpend: '累计实耗花费',
    healthSpill: '落盘回读率', healthHealthy: '健康', healthRelaxed: '已自适应放宽', autoRelax: '次自动放宽',
    healthSubagent: '子代理占比', healthDays: '活跃天数', healthTotalTok: '累计总消耗',
    trendTitle: '每日单次均耗与 KV 缓存命中趋势（近 30 天）',
    legBase: '基线均耗/次', legGov: '治理后均耗/次', legCache: 'KV 缓存命中率（虚线）',
    breakTitle: '各治理机制复利节省拆解（输入复利 + 推理分级）',
    mechInline: '大输出语义切片落盘（tools/post-execute）', mechCompact: '高水位早期压缩（agent/pre-step）',
    mechPrune: '旧工具结果零 LLM 裁剪', mechReason: '子代理推理强度分级（估算）',
    tableTitle: '高消耗会话明细（支持吸顶滚动与分页）',
    searchPh: '按会话名称 / 项目目录 / ID 搜索…',
    optAll: '全部会话', optGov: '仅已治理', optBase: '仅基线', optSub: '仅子代理', optRoot: '仅主会话',
    colDate: '最近活动', colSession: '会话名称', colMode: '状态', colRole: '角色',
    colCalls: '调用', colTotal: '总 Token', colAvg: '均耗/次', colPeak: '峰值',
    colCache: '缓存%', colReread: '回读', colSaved: '已节省', colCost: '实耗费用',
    savePrefix: '省', spendPrefix: '耗',
    rereadTip: '落盘后模型回读次数 / 落盘总次数（越低说明切片摘要越精准）',
    spendTip: (cny, usd) => '本会话实际 API 估算花费：¥' + cny + ' ($' + usd + ')',
    savedTip: (tok, cny, usd) => '本会话插件拦截节省：' + tok + ' tok，约省 ¥' + cny + ' ($' + usd + ')',
    badgeGov: '已治理', badgeBase: '基线', badgeSub: '子代理', badgeRoot: '主会话',
    pgFirst: '首页', pgPrev: '上一页', pgNext: '下一页', pgLast: '末页',
    empty: '暂无匹配的会话记录。',
    perPage: (n) => '每页 ' + n + ' 条',
    heroSub: (r) => '生成于 ' + fmtLocalTime(r.generatedAt) + ' · 扫描 ' + fmt(r.scannedFiles) + ' 份日志（' + fmt(r.overall.sessions) + ' 个活跃会话，' + fmt(r.overall.calls) + ' 次调用）· 账本 ' + fmt(r.ledgerSessions) + ' 会话',
    pricingNote: (p) => '参考单价：未命中 $' + p.uncachedInputPerM + '/M · 缓存命中 $' + p.cacheReadPerM + '/M · 输出 $' + p.outputPerM + '/M（1 USD = ¥' + p.usdToCnyRate + '）。绿字「省」= 插件拦截节省估算；灰字「耗」= 该会话实际消耗估算。',
    pageInfo: (p, ps, tot, a, b) => '第 ' + p + ' / ' + ps + ' 页 · 共 ' + tot + ' 条（展示 ' + a + '–' + b + '）',
    rowCount: (n) => '匹配 ' + n + ' 条会话',
  },
  en: {
    title: 'dsh-token-governor — Token Governance & BI Savings Report',
    btnTheme: 'Toggle Theme', btnCsv: 'Export CSV', btnJson: 'Export JSON', langBtn: '中文',
    kpiAvg: 'Avg Tokens / Call (Before → After)', kpiP90: 'P90 Peak Context Window',
    kpiCache: 'KV Prefix Cache Hit Rate', kpiSaved: 'Cumulative Savings (Tokens & Value)',
    baseline: 'Baseline', baselineP90: 'Baseline P90', delta: 'Delta', shift: 'Shift',
    estSaved: 'Saved', totalSpend: 'Actual spend',
    healthSpill: 'Spill Re-read Rate', healthHealthy: 'Healthy', healthRelaxed: 'Auto-Relaxed', autoRelax: 'auto-relaxed',
    healthSubagent: 'Subagent Share', healthDays: 'Active Days', healthTotalTok: 'Total Tokens',
    trendTitle: 'Daily Avg Tokens / Call & KV Cache Hit Trend (Last 30 Days)',
    legBase: 'Baseline Avg Tok/Call', legGov: 'Governed Avg Tok/Call', legCache: 'KV Cache Hit % (dashed)',
    breakTitle: 'Governance Savings Breakdown (Compounded Prompt + Reasoning)',
    mechInline: 'Inline Tool-Result Slicing (tools/post-execute)', mechCompact: 'Proactive Prefix Compaction (agent/pre-step)',
    mechPrune: 'Deterministic Tool-Result Prune (zero-LLM)', mechReason: 'Subagent Reasoning Effort Tiering (est.)',
    tableTitle: 'Top Sessions Drill-Down (Paginated & Sticky Scroll)',
    searchPh: 'Search session title, project, or ID...',
    optAll: 'All Sessions', optGov: 'Governed Only', optBase: 'Baseline Only', optSub: 'Subagents Only', optRoot: 'Root Only',
    colDate: 'Last Active', colSession: 'Session Name', colMode: 'Mode', colRole: 'Role',
    colCalls: 'Calls', colTotal: 'Total Tok', colAvg: 'Avg Tok/Call', colPeak: 'Peak Prompt',
    colCache: 'Cache Hit %', colReread: 'Re-read', colSaved: 'Saved', colCost: 'Actual Spend',
    savePrefix: 'Save', spendPrefix: 'Spend',
    rereadTip: 'Spill re-reads / total spilled tool outputs (lower means summaries stayed self-sufficient)',
    spendTip: (cny, usd) => 'Actual est. API spend for this session: ¥' + cny + ' ($' + usd + ')',
    savedTip: (tok, cny, usd) => 'Est. savings from governor in this session: ' + tok + ' tok (¥' + cny + ' / $' + usd + ')',
    badgeGov: 'Governed', badgeBase: 'Baseline', badgeSub: 'Subagent', badgeRoot: 'Root',
    pgFirst: 'First', pgPrev: 'Prev', pgNext: 'Next', pgLast: 'Last',
    empty: 'No matching sessions.',
    perPage: (n) => n + ' / page',
    heroSub: (r) => 'Generated ' + fmtLocalTime(r.generatedAt) + ' · Scanned ' + fmt(r.scannedFiles) + ' session logs (' + fmt(r.overall.sessions) + ' active, ' + fmt(r.overall.calls) + ' LLM calls) · Ledger sessions: ' + fmt(r.ledgerSessions),
    pricingNote: (p) => 'Ref. pricing: $' + p.uncachedInputPerM + '/M uncached in · $' + p.cacheReadPerM + '/M cache read · $' + p.outputPerM + '/M out (1 USD = ¥' + p.usdToCnyRate + '). Green "Save" = est. governor savings; Neutral "Spend" = actual est. session API cost.',
    pageInfo: (p, ps, tot, a, b) => 'Page ' + p + ' of ' + ps + ' · ' + tot + ' sessions (showing ' + a + '–' + b + ')',
    rowCount: (n) => n + ' session(s) matched',
  },
};
let savedLang = null;
try { savedLang = localStorage.getItem('dsh-tg-locale'); } catch {}
let lang =
  savedLang === 'zh' || savedLang === 'en'
    ? savedLang
    : UI_DEFAULTS.defaultLocale === 'zh' || UI_DEFAULTS.defaultLocale === 'en'
      ? UI_DEFAULTS.defaultLocale
      : (navigator.language || '').toLowerCase().startsWith('zh')
        ? 'zh'
        : 'en';
try {
  const savedTheme = localStorage.getItem('dsh-tg-theme');
  if (savedTheme === 'light' || savedTheme === 'dark') {
    document.documentElement.dataset.theme = savedTheme === 'light' ? 'light' : '';
  } else if (window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches) {
    document.documentElement.dataset.theme = 'light';
  }
} catch {}
let sortKey = 'totalTokens', sortAsc = false, page = 1, pageSize = UI_DEFAULTS.defaultPageSize || 20;
const tbody = document.getElementById('tbody');
const qEl = document.getElementById('q');
const modeEl = document.getElementById('mode');
const psEl = document.getElementById('page-size');
const countEl = document.getElementById('row-count');
const pageInfoEl = document.getElementById('page-info');
const btnFirst = document.getElementById('pg-first');
const btnPrev = document.getElementById('pg-prev');
const btnNext = document.getElementById('pg-next');
const btnLast = document.getElementById('pg-last');
psEl.value = String(pageSize);
function fmt(n){ return Number(n||0).toLocaleString('en-US'); }
function fmtLocalTime(isoOrMs){
  const d = new Date(isoOrMs);
  if (!Number.isFinite(d.getTime()) || d.getTime() <= 0) return String(isoOrMs || '—');
  const p = (v) => String(v).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
}
function esc(s){ return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#39;'); }
function applyLang(){
  const d = I18N[lang] || I18N.en;
  document.documentElement.lang = lang === 'zh' ? 'zh-CN' : 'en';
  document.getElementById('btn-lang').textContent = d.langBtn;
  qEl.placeholder = d.searchPh;
  document.querySelectorAll('[data-i18n]').forEach(el => {
    const k = el.getAttribute('data-i18n');
    if (typeof d[k] === 'string') el.textContent = d[k];
  });
  Array.from(psEl.options).forEach(o => { o.textContent = d.perPage(o.value); });
  document.getElementById('hero-sub').textContent = d.heroSub(REPORT);
  document.getElementById('pricing-note').textContent = d.pricingNote(REPORT.pricing);
  renderTable();
}
function updateSortHeaders(){
  const d = I18N[lang] || I18N.en;
  document.querySelectorAll('th[data-k]').forEach(th => {
    const k = th.getAttribute('data-k');
    const i18nKey = th.getAttribute('data-i18n');
    const base = (i18nKey && typeof d[i18nKey] === 'string') ? d[i18nKey] : th.textContent;
    th.textContent = base + (sortKey === k ? (sortAsc ? ' ▲' : ' ▼') : '');
  });
}
function renderTable(){
  updateSortHeaders();
  const d = I18N[lang] || I18N.en;
  const q = qEl.value.trim().toLowerCase();
  const m = modeEl.value;
  const rows = REPORT.topSessions.filter(r => {
    if (m === 'governed' && !r.governed) return false;
    if (m === 'baseline' && r.governed) return false;
    if (m === 'subagent' && !r.isSubagent) return false;
    if (m === 'root' && r.isSubagent) return false;
    if (q && !(String(r.sessionTitle || '').toLowerCase().includes(q) || r.sessionId.toLowerCase().includes(q) || r.workspace.toLowerCase().includes(q))) return false;
    return true;
  }).sort((a,b) => {
    const va = a[sortKey], vb = b[sortKey];
    if (va === vb) return 0;
    return (va < vb ? -1 : 1) * (sortAsc ? 1 : -1);
  });
  const totalPages = Math.max(1, Math.ceil(rows.length / pageSize));
  if (page > totalPages) page = totalPages;
  const start = (page - 1) * pageSize;
  const slice = rows.slice(start, start + pageSize);
  countEl.textContent = d.rowCount(rows.length);
  pageInfoEl.textContent = d.pageInfo(page, totalPages, rows.length, rows.length ? start + 1 : 0, Math.min(rows.length, start + pageSize));
  btnFirst.disabled = page <= 1;
  btnPrev.disabled = page <= 1;
  btnNext.disabled = page >= totalPages;
  btnLast.disabled = page >= totalPages;
  if (slice.length === 0) {
    tbody.innerHTML = '<tr><td colspan="12" class="empty">' + esc(d.empty) + '</td></tr>';
    return;
  }
  const wsBase = (w) => { const p = String(w || '').split(/[\\/]+/).filter(Boolean); return p.length ? p[p.length - 1] : ''; };
  const shortSid = (id) => String(id || '').replace(/^session-/, '').slice(0, 8);
  const fmtC = (n) => n >= 1e6 ? (n / 1e6).toFixed(2) + 'M' : n >= 1e3 ? (n / 1e3).toFixed(1) + 'K' : String(Math.round(n || 0));
  tbody.innerHTML = slice.map(r => {
    const title = r.sessionTitle || r.sessionId;
    const subMeta = [wsBase(r.workspace), shortSid(r.sessionId)].filter(Boolean).join(' · ');
    const fullTip = [title, r.workspace, r.sessionId].filter(Boolean).join(' · ');
    const savedTok = Number(r.compoundedTokensSaved || 0);
    const savedCnyVal = Number(r.estSavedCny || 0);
    const savedCny = savedCnyVal.toFixed(2);
    const savedCnyDisp = savedCnyVal > 0 ? '¥' + savedCny : '<¥0.01';
    const savedUsd = Number(r.estSavedUsd || 0).toFixed(4);
    const costCny = Number(r.estCostCny || 0).toFixed(2);
    const costUsd = Number(r.estCostUsd || 0).toFixed(4);
    const savedCell = savedTok > 0
      ? '<td class="num" title="' + esc(d.savedTip(fmt(savedTok), savedCny, savedUsd)) + '"><div class="amt-saved">' + esc(d.savePrefix) + ' ' + esc(fmtC(savedTok)) + '</div><div class="amt-saved-sub">' + esc(d.savePrefix) + ' ' + savedCnyDisp + '</div></td>'
      : '<td class="num" style="color:var(--muted)">—</td>';
    return '<tr>'
      + '<td title="' + esc(fmtLocalTime(r.timestampMs)) + '">' + esc(r.timestampMs > 0 ? fmtLocalTime(r.timestampMs) : r.date) + '</td>'
      + '<td class="sess-cell" title="' + esc(fullTip) + '"><div class="sess-title">' + esc(title) + '</div><div class="sess-meta">' + esc(subMeta) + '</div></td>'
      + '<td><span class="badge ' + (r.governed ? 'badge-good' : 'badge-info') + '">' + esc(r.governed ? d.badgeGov : d.badgeBase) + '</span></td>'
      + '<td>' + esc(r.isSubagent ? d.badgeSub : d.badgeRoot) + '</td>'
      + '<td class="num">' + fmt(r.calls) + '</td>'
      + '<td class="num">' + fmt(r.totalTokens) + '</td>'
      + '<td class="num">' + fmt(r.avgTokensPerCall) + '</td>'
      + '<td class="num">' + fmt(r.peakPromptTokens) + '</td>'
      + '<td class="num">' + r.cacheHitRate.toFixed(1) + '%</td>'
      + '<td class="num" title="' + esc(d.rereadTip) + '">' + (r.spillReReads || 0) + '/' + (r.spilledResults || 0) + '</td>'
      + savedCell
      + '<td class="num amt-spend" title="' + esc(d.spendTip(costCny, costUsd)) + '">' + esc(d.spendPrefix) + ' ¥' + costCny + '</td>'
      + '</tr>';
  }).join('');
}
document.querySelectorAll('th[data-k]').forEach(th => th.addEventListener('click', () => {
  const k = th.getAttribute('data-k');
  sortAsc = sortKey === k ? !sortAsc : false;
  sortKey = k;
  page = 1;
  renderTable();
}));
qEl.addEventListener('input', () => { page = 1; renderTable(); });
modeEl.addEventListener('change', () => { page = 1; renderTable(); });
psEl.addEventListener('change', () => { pageSize = Number(psEl.value) || 20; page = 1; renderTable(); });
btnFirst.addEventListener('click', () => { page = 1; renderTable(); });
btnPrev.addEventListener('click', () => { page = Math.max(1, page - 1); renderTable(); });
btnNext.addEventListener('click', () => { page += 1; renderTable(); });
btnLast.addEventListener('click', () => { page = 999999; renderTable(); });
document.getElementById('btn-lang').addEventListener('click', () => {
  lang = lang === 'zh' ? 'en' : 'zh';
  try { localStorage.setItem('dsh-tg-locale', lang); } catch {}
  applyLang();
});
document.getElementById('btn-theme').addEventListener('click', () => {
  const next = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light';
  document.documentElement.dataset.theme = next === 'light' ? 'light' : '';
  try { localStorage.setItem('dsh-tg-theme', next); } catch {}
});
function download(name, mime, text){
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type: mime }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
document.getElementById('btn-json').addEventListener('click', () => download('dsh-token-governor-bi.json', 'application/json;charset=utf-8', JSON.stringify(REPORT, null, 2)));
document.getElementById('btn-csv').addEventListener('click', () => {
  const cols = ['sessionId','sessionTitle','date','governed','isSubagent','workspace','calls','totalTokens','avgTokensPerCall','peakPromptTokens','cacheHitRate','spilledResults','spillReReads','adaptiveRelaxations','imagesOffloaded','llmRetries','compoundedTokensSaved','estSavedUsd','estSavedCny','estCostUsd','estCostCny'];
  const csv = [cols.join(',')].concat(REPORT.topSessions.map(r => cols.map(c => {
    let s = String(r[c] ?? '');
    if (/^[\\t\\r\\n]|^\\s*[=+\\-@]/.test(s)) s = "'" + s;
    return /[",\\r\\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }).join(','))).join('\\r\\n') + '\\r\\n';
  download('dsh-token-governor-bi.csv', 'text/csv;charset=utf-8', '\\uFEFF' + csv);
});
applyLang();
</script>
</body>
</html>
`
}
