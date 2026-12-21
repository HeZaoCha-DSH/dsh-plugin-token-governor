import { createReadStream } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import { StringDecoder } from 'node:string_decoder'
import { isMainThread, parentPort, workerData } from 'node:worker_threads'
import { zstdDecompressSync } from 'node:zlib'

const ZSTD_MAGIC_BUF = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
const ASSISTANT_MSG_BUF = Buffer.from('"assistant/message"')
const USAGE_KEY_BUF = Buffer.from('"usage"')

/** Cap individual compressed log read at 128 MiB to keep heap bounded. */
export const MAX_ZSTD_FILE_BYTES = 128 * 1024 * 1024
/** Cap cumulative decompressed output per ZSTD file at 256 MiB (anti-decompression-bomb). */
export const DEFAULT_MAX_ZSTD_DECOMPRESSED_BYTES = 256 * 1024 * 1024
/** Maximum allowed decompressed/compressed expansion ratio once past the ratio check floor. */
export const DEFAULT_MAX_ZSTD_EXPANSION_RATIO = 200
/** Minimum decompressed bytes (4 MiB) before applying expansion-ratio guard so tiny logs never false-positive. */
export const ZSTD_RATIO_CHECK_FLOOR_BYTES = 4 * 1024 * 1024

export interface CandidateFile {
  readonly path: string
  readonly mtimeMs: number
  readonly size: number
}

export interface ScannedLogSummary {
  sessionId: string
  timestampMs: number
  workspace: string
  isSubagent: boolean
  calls: number
  inputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  outputTokens: number
  totalTokens: number
  peakPromptTokens: number
}

export interface ZstdSafetyLimits {
  readonly maxDecompressedBytes?: number | undefined
  readonly maxExpansionRatio?: number | undefined
  readonly ratioCheckFloorBytes?: number | undefined
}

interface LineAccumulator {
  sessionId: string
  timestampMs: number
  workspace: string
  isSubagent: boolean
  calls: number
  inputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  outputTokens: number
  totalTokens: number
  peakPromptTokens: number
  lineNo: number
}

function safePos(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0
}

export function fallbackSessionIdFromPath(filePath: string): string {
  const parts = filePath.split(/[\\/]/u).filter(Boolean)
  const file = parts[parts.length - 1] ?? 'unknown'
  const parent = parts[parts.length - 2]
  if (parent !== undefined && /^session(?:\.v\d+)?\.jsonl(?:\.zstd)?$/u.test(file)) {
    return `${parent}/${file}`
  }
  return file
}

export function createLineAccumulator(): LineAccumulator {
  return {
    sessionId: '',
    timestampMs: 0,
    workspace: '',
    isSubagent: false,
    calls: 0,
    inputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    peakPromptTokens: 0,
    lineNo: 0,
  }
}

export function ingestJsonlLine(acc: LineAccumulator, line: string): void {
  if (line.length === 0) return
  acc.lineNo += 1
  if (acc.lineNo === 1) {
    try {
      const hdr = JSON.parse(line) as Record<string, unknown>
      if (typeof hdr.id === 'string') acc.sessionId = hdr.id
      if (typeof hdr.createdAt === 'number' && Number.isFinite(hdr.createdAt)) acc.timestampMs = hdr.createdAt
      if (typeof hdr.cwd === 'string') acc.workspace = hdr.cwd
      if (hdr.origin === 'subagent' || (typeof hdr.delegationDepth === 'number' && hdr.delegationDepth > 0)) {
        acc.isSubagent = true
      }
    } catch {
      // Malformed header line; continue scanning for usage events.
    }
    return
  }

  // Fast substring pre-filter skips 95%+ of lines (tool outputs, stream chunks) without JSON.parse.
  if (!line.includes('"assistant/message"') || !line.includes('"usage"')) return

  try {
    const ev = JSON.parse(line) as {
      type?: string
      time?: number
      data?: { usage?: Record<string, unknown> }
    }
    if (ev.type !== 'assistant/message') return
    const u = ev.data?.usage
    if (u === undefined || u === null || typeof u !== 'object') return

    if (typeof ev.time === 'number' && Number.isFinite(ev.time) && ev.time > acc.timestampMs) {
      acc.timestampMs = ev.time
    }

    const cr = safePos(u.cacheReadTokens ?? u.cachedInputTokens)
    const cw = safePos(u.cacheWriteTokens)
    const out = safePos(u.outputTokens ?? u.completionTokens)
    const uncachedIn =
      u.inputTokens !== undefined
        ? safePos(u.inputTokens)
        : Math.max(0, safePos(u.promptTokens) - cr - cw)
    const stepPrompt = uncachedIn + cr + cw
    const tot = u.totalTokens !== undefined ? safePos(u.totalTokens) : stepPrompt + out

    acc.calls += 1
    acc.inputTokens += uncachedIn
    acc.cacheReadTokens += cr
    acc.cacheWriteTokens += cw
    acc.outputTokens += out
    acc.totalTokens += tot
    if (stepPrompt > acc.peakPromptTokens) acc.peakPromptTokens = stepPrompt
  } catch {
    // Ignore truncated JSON line.
  }
}

/**
 * Decode concatenated multi-frame ZSTD buffers (RFC 8878) cleanly in native Node
 * with strict cumulative decompressed-byte and expansion-ratio bomb guards.
 */
export function parseMultiFrameZstd(
  buf: Buffer,
  acc: LineAccumulator,
  limits?: ZstdSafetyLimits,
): { ok: boolean; abortedByLimit: boolean } {
  const maxDecompressed = Math.max(1024, limits?.maxDecompressedBytes ?? DEFAULT_MAX_ZSTD_DECOMPRESSED_BYTES)
  const maxRatio = Math.max(2, limits?.maxExpansionRatio ?? DEFAULT_MAX_ZSTD_EXPANSION_RATIO)
  const ratioFloor = Math.max(1024, limits?.ratioCheckFloorBytes ?? ZSTD_RATIO_CHECK_FLOOR_BYTES)

  const offsets: number[] = []
  let pos = 0
  while (pos < buf.length) {
    const hit = buf.indexOf(ZSTD_MAGIC_BUF, pos)
    if (hit < 0) break
    offsets.push(hit)
    pos = hit + 4
  }
  if (offsets.length === 0) return { ok: false, abortedByLimit: false }

  const decoder = new StringDecoder('utf8')
  let pendingUtf8 = false
  let carry = ''
  let decodedAnyFrame = false
  let totalDecompressed = 0
  let failedAttempts = 0
  let i = 0
  while (i < offsets.length) {
    const remainingBudget = maxDecompressed - totalDecompressed
    if (remainingBudget <= 0) {
      return { ok: false, abortedByLimit: true }
    }
    const start = offsets[i]!
    let decoded: Buffer | undefined
    let nextIdx = i + 1
    let hitOutputCap = false

    // Cap lookahead and total failed attempts to prevent O(N^2) CPU DoS on repeated magic bytes.
    const maxEndIdx = Math.min(offsets.length, i + 8)
    for (let endIdx = i + 1; endIdx <= maxEndIdx; endIdx += 1) {
      const end = endIdx < offsets.length ? offsets[endIdx]! : buf.length
      try {
        decoded = zstdDecompressSync(buf.subarray(start, end), { maxOutputLength: remainingBudget })
        nextIdx = endIdx
        break
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | undefined)?.code
        if (code === 'ERR_BUFFER_TOO_LARGE') {
          hitOutputCap = true
          break
        }
        failedAttempts += 1
        if (failedAttempts > 64) {
          return { ok: false, abortedByLimit: true }
        }
      }
    }

    if (hitOutputCap) {
      return { ok: false, abortedByLimit: true }
    }
    if (decoded === undefined) {
      i += 1
      continue
    }
    if (decoded.length === 0) {
      failedAttempts += 1
      if (failedAttempts > 64) {
        return { ok: false, abortedByLimit: true }
      }
      i = nextIdx
      continue
    }

    totalDecompressed += decoded.length
    if (
      totalDecompressed > maxDecompressed ||
      (totalDecompressed >= ratioFloor && totalDecompressed / Math.max(1, buf.length) > maxRatio)
    ) {
      return { ok: false, abortedByLimit: true }
    }

    decodedAnyFrame = true
    // Fast byte-level pre-filter: after line 1 header is parsed, skip UTF-8 decode & line split
    // for frames that cannot possibly contain an assistant/message usage record (unless carry is non-empty).
    if (
      acc.lineNo > 0 &&
      carry.length === 0 &&
      !pendingUtf8 &&
      decoded[decoded.length - 1] === 0x0a &&
      (!decoded.includes(ASSISTANT_MSG_BUF) || !decoded.includes(USAGE_KEY_BUF))
    ) {
      i = nextIdx
      continue
    }
    const chunk = carry + decoder.write(decoded)
    pendingUtf8 = (decoded[decoded.length - 1]! & 0x80) !== 0
    const lines = chunk.split(/\r?\n/u)
    carry = lines.pop() ?? ''
    for (const line of lines) ingestJsonlLine(acc, line)
    i = nextIdx
  }
  const flushed = carry + decoder.end()
  if (flushed.length > 0) {
    for (const line of flushed.split(/\r?\n/u)) ingestJsonlLine(acc, line)
  }
  return { ok: decodedAnyFrame, abortedByLimit: false }
}

export async function parseSessionFileUncached(
  candidate: CandidateFile,
  limits?: ZstdSafetyLimits,
): Promise<ScannedLogSummary | null> {
  const acc = createLineAccumulator()

  if (candidate.path.endsWith('.zstd')) {
    if (candidate.size === 0 || candidate.size > MAX_ZSTD_FILE_BYTES) {
      return null
    }
    let buf: Buffer
    try {
      buf = await readFile(candidate.path)
    } catch {
      return null
    }
    if (buf.length === 0 || buf.length > MAX_ZSTD_FILE_BYTES) {
      return null
    }
    const isZstd = buf.length >= 4 && buf.subarray(0, 4).equals(ZSTD_MAGIC_BUF)
    if (isZstd) {
      const res = parseMultiFrameZstd(buf, acc, limits)
      if (res.abortedByLimit || (!res.ok && acc.calls === 0)) {
        return null
      }
    } else {
      for (const line of buf.toString('utf8').split(/\r?\n/u)) {
        ingestJsonlLine(acc, line)
      }
    }
  } else {
    const fileStream = createReadStream(candidate.path, { encoding: 'utf8' })
    fileStream.on('error', () => {
      fileStream.destroy()
    })
    const rl = createInterface({ input: fileStream, crlfDelay: Infinity })
    try {
      for await (const line of rl) {
        ingestJsonlLine(acc, line)
      }
    } catch {
      // Fall through with any lines parsed prior to read error.
    } finally {
      rl.close()
      fileStream.destroy()
    }
  }

  if (acc.calls === 0) return null

  return {
    sessionId: acc.sessionId || fallbackSessionIdFromPath(candidate.path),
    timestampMs: acc.timestampMs,
    workspace: acc.workspace,
    isSubagent: acc.isSubagent,
    calls: acc.calls,
    inputTokens: acc.inputTokens,
    cacheReadTokens: acc.cacheReadTokens,
    cacheWriteTokens: acc.cacheWriteTokens,
    outputTokens: acc.outputTokens,
    totalTokens: acc.totalTokens,
    peakPromptTokens: acc.peakPromptTokens,
  }
}

export interface ScanWorkerInput {
  readonly candidates: readonly CandidateFile[]
  readonly limits?: ZstdSafetyLimits | undefined
}

export interface ScanWorkerOutputItem {
  readonly key: string
  readonly summary: ScannedLogSummary | null
}

/* v8 ignore start */
if (!isMainThread && parentPort !== null) {
  const payload = workerData as ScanWorkerInput | undefined
  if (payload !== undefined && Array.isArray(payload.candidates)) {
    void (async () => {
      const results: ScanWorkerOutputItem[] = []
      for (const c of payload.candidates) {
        const key = `${c.path}:${c.mtimeMs}:${c.size}`
        const summary = await parseSessionFileUncached(c, payload.limits)
        results.push({ key, summary })
      }
      parentPort!.postMessage(results)
    })()
  }
}
/* v8 ignore stop */
