import type { ContentBlock } from '@deepseek-ai/dsh-llm'

export interface SpillSaveInput {
  readonly owner: { readonly sessionId: string }
  readonly source: {
    readonly kind: 'tool'
    readonly toolName: string
    readonly callId: string
    readonly label: string
  }
  readonly suggestedName: string
  readonly content: string
}

export interface SpillSavedRef {
  readonly locator: unknown
  readonly bytes: number
  readonly retrievalHint: string
}

export interface MinimalSpillStore {
  saveText(input: SpillSaveInput): Promise<SpillSavedRef>
}

export interface SliceOptions {
  maxChars: number
  headChars: number
  tailChars: number
  toolName: string
  callId: string
  sessionId?: string | undefined
  spillStore?: MinimalSpillStore | undefined
  signal?: AbortSignal | undefined
}

export interface SliceOutcome {
  changed: boolean
  spilled: boolean
  charsSaved: number
  content: ContentBlock[]
  spillLocator?: string | undefined
}

/** Exact code-point scan cutoff; larger payloads report UTF-16 unit counts in O(1) without scanning the middle. */
const EXACT_COUNT_UTF16_LIMIT = 65_536
/** Safety cap (~32 MiB UTF-16) above which multi-block payloads skip full-string join/spill to prevent V8 heap spikes. */
const MAX_SPILL_UTF16_UNITS = 16_777_216
/** Cap semantic anchor scan window in the omitted middle to 256 KiB so hot-path latency stays strictly O(1). */
const MAX_ANCHOR_SCAN_UTF16 = 262_144
const MAX_ANCHOR_LINES = 10
const MAX_ANCHOR_CHARS = 1_200
const SEMANTIC_ANCHOR_RE =
  /^\s*(?:FAIL\b|ERROR\b|FATAL\b|AssertionError\b|TypeError\b|ReferenceError\b|SyntaxError\b|RangeError\b|Traceback\b|panic:|error\[E\d+\]|✖|❌|at\s+(?:[^\s(]+\s+\()?[^\s():]+:\d+:\d+\)?|diff --git |@@ -\d+)/u

/**
 * Extract high-signal diagnostic/diff anchor lines with 1-based line numbers from the omitted middle
 * so test failures, stack traces, and diff headers are never silently lost during slicing.
 */
export function extractSemanticAnchors(omittedMiddle: string, startLineNumber = 1): string {
  if (omittedMiddle.length === 0) return ''
  const sample =
    omittedMiddle.length > MAX_ANCHOR_SCAN_UTF16 ? omittedMiddle.slice(0, MAX_ANCHOR_SCAN_UTF16) : omittedMiddle
  const seen = new Set<string>()
  const picked: string[] = []
  let usedChars = 0
  let lineNo = Math.max(1, startLineNumber)
  let pos = 0
  while (pos <= sample.length && picked.length < MAX_ANCHOR_LINES) {
    const nl = sample.indexOf('\n', pos)
    const rawLine = nl < 0 ? sample.slice(pos) : sample.slice(pos, nl)
    if (rawLine.length > 0 && SEMANTIC_ANCHOR_RE.test(rawLine)) {
      const cleaned = sanitizeInlineLabel(rawLine, 140)
      if (!seen.has(cleaned)) {
        const entry = `  [L${lineNo}] ${cleaned}`
        if (usedChars + entry.length + 1 > MAX_ANCHOR_CHARS) break
        seen.add(cleaned)
        picked.push(entry)
        usedChars += entry.length + 1
      }
    }
    if (nl < 0) break
    pos = nl + 1
    lineNo += 1
  }
  return picked.length > 0 ? `\nKey diagnostics preserved from omitted middle:\n${picked.join('\n')}` : ''
}

function isSurrogatePairAt(text: string, index: number): boolean {
  if (index + 1 >= text.length) return false
  const high = text.charCodeAt(index)
  if (high < 0xd800 || high > 0xdbff) return false
  const low = text.charCodeAt(index + 1)
  return low >= 0xdc00 && low <= 0xdfff
}

/** Count Unicode code points in `text`, stopping early once `stopAfter` is exceeded. */
export function countCodePoints(text: string, stopAfter = Number.MAX_SAFE_INTEGER): number {
  let count = 0
  let i = 0
  const len = text.length
  while (i < len) {
    i += isSurrogatePairAt(text, i) ? 2 : 1
    count += 1
    if (count > stopAfter) return count
  }
  return count
}

function measureHead(text: string, maxCodePoints: number): { endUtf16: number; codePoints: number } {
  if (maxCodePoints <= 0 || text.length === 0) return { endUtf16: 0, codePoints: 0 }
  let codePoints = 0
  let i = 0
  const len = text.length
  while (i < len && codePoints < maxCodePoints) {
    i += isSurrogatePairAt(text, i) ? 2 : 1
    codePoints += 1
  }
  return { endUtf16: i, codePoints }
}

function measureTail(text: string, maxCodePoints: number): { startUtf16: number; codePoints: number } {
  if (maxCodePoints <= 0 || text.length === 0) return { startUtf16: text.length, codePoints: 0 }
  let codePoints = 0
  let i = text.length
  while (i > 0 && codePoints < maxCodePoints) {
    const low = text.charCodeAt(i - 1)
    if (low >= 0xdc00 && low <= 0xdfff && i >= 2) {
      const high = text.charCodeAt(i - 2)
      if (high >= 0xd800 && high <= 0xdbff) {
        i -= 2
        codePoints += 1
        continue
      }
    }
    i -= 1
    codePoints += 1
  }
  return { startUtf16: i, codePoints }
}

/** O(headCodePoints) prefix slice that never splits a UTF-16 surrogate pair. */
export function sliceHeadCodePoints(text: string, headCodePoints: number): string {
  return text.slice(0, measureHead(text, headCodePoints).endUtf16)
}

/** O(tailCodePoints) suffix slice that never splits a UTF-16 surrogate pair. */
export function sliceTailCodePoints(text: string, tailCodePoints: number): string {
  return text.slice(measureTail(text, tailCodePoints).startUtf16)
}

export function sanitizeInlineLabel(value: string, maxLen = 64): string {
  let out = ''
  for (let i = 0; i < value.length && out.length < maxLen; i += 1) {
    if (isSurrogatePairAt(value, i)) {
      if (out.length + 2 > maxLen) break
      out += value[i]! + value[i + 1]!
      i += 1
      continue
    }
    const code = value.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f || code === 0x5b || code === 0x5d) {
      if (out.length > 0 && !out.endsWith(' ')) out += ' '
    } else {
      out += value[i]!
    }
  }
  return out.trim() || 'tool'
}

const LINE_SNAP_WINDOW = 256
const ANSI_SCAN_WINDOW = 32

function isAnsiCsiFinal(code: number): boolean {
  return code >= 0x40 && code <= 0x7e
}

/**
 * Align a head cut backward so it never splits CRLF (`\r\n`), an ANSI CSI escape sequence,
 * or (when a newline exists within LINE_SNAP_WINDOW) the middle of a line.
 */
function alignHeadCut(text: string, endUtf16: number): number {
  let pos = endUtf16
  if (pos <= 0 || pos >= text.length) return pos

  // Never split a CRLF pair leaving a dangling bare '\r'.
  if (text.charCodeAt(pos - 1) === 0x0d && text.charCodeAt(pos) === 0x0a) {
    pos -= 1
  }

  // Never cut in the middle of an ANSI CSI escape sequence (`\x1b[...`).
  const escFloor = Math.max(0, pos - ANSI_SCAN_WINDOW)
  for (let i = pos - 1; i >= escFloor; i -= 1) {
    if (text.charCodeAt(i) === 0x1b && i + 1 < text.length && text.charCodeAt(i + 1) === 0x5b) {
      let terminated = false
      for (let j = i + 2; j < pos; j += 1) {
        if (isAnsiCsiFinal(text.charCodeAt(j))) {
          terminated = true
          break
        }
      }
      if (!terminated) pos = i
      break
    }
  }

  // Prefer snapping backward to a clean line boundary within LINE_SNAP_WINDOW.
  const snapFloor = Math.max(1, pos - LINE_SNAP_WINDOW)
  for (let i = pos - 1; i >= snapFloor; i -= 1) {
    if (text.charCodeAt(i) === 0x0a) {
      let cut = i
      if (cut > 0 && text.charCodeAt(cut - 1) === 0x0d) cut -= 1
      return cut > 0 ? cut : pos
    }
  }
  return pos
}

/**
 * Align a tail cut forward so it never starts on the `\n` of a split CRLF,
 * inside an ANSI CSI sequence, or (when a newline exists within LINE_SNAP_WINDOW) mid-line.
 */
function alignTailCut(text: string, startUtf16: number): number {
  let pos = startUtf16
  if (pos <= 0 || pos >= text.length) return pos

  if (text.charCodeAt(pos - 1) === 0x0d && text.charCodeAt(pos) === 0x0a) {
    pos += 1
  }

  const escFloor = Math.max(0, pos - ANSI_SCAN_WINDOW)
  for (let i = pos - 1; i >= escFloor; i -= 1) {
    if (text.charCodeAt(i) === 0x1b && i + 1 < text.length && text.charCodeAt(i + 1) === 0x5b) {
      let terminated = false
      for (let j = i + 2; j < pos; j += 1) {
        if (isAnsiCsiFinal(text.charCodeAt(j))) {
          terminated = true
          break
        }
      }
      if (!terminated) {
        let end = pos
        const limit = Math.min(text.length, i + ANSI_SCAN_WINDOW)
        while (end < limit && !isAnsiCsiFinal(text.charCodeAt(end))) end += 1
        if (end < limit) pos = end + 1
      }
      break
    }
  }

  if (text.charCodeAt(pos - 1) === 0x0a) return pos

  const snapCeil = Math.min(text.length - 1, pos + LINE_SNAP_WINDOW)
  for (let i = pos; i < snapCeil; i += 1) {
    if (text.charCodeAt(i) === 0x0a) {
      return i + 1 < text.length ? i + 1 : pos
    }
  }
  return pos
}

export function sanitizeBaseName(toolName: string): string {
  const cleaned = toolName
    .replace(/[^A-Za-z0-9._-]+/gu, '_')
    .replace(/^[._-]+|[._-]+$/gu, '')
    .slice(0, 48)
  return `${cleaned || 'tool'}-result.txt`
}

/**
 * Cap oversized text across `blocks` in strict O(headChars + tailChars) time
 * independent of middle payload size, preserving exact chronological ordering
 * of interleaved text and non-text (e.g. image) blocks without unconditional string joins.
 */
export async function sliceToolResultContent(
  blocks: readonly ContentBlock[],
  options: SliceOptions,
): Promise<SliceOutcome> {
  const noOp = (): SliceOutcome => ({
    changed: false,
    spilled: false,
    charsSaved: 0,
    content: blocks as ContentBlock[],
  })

  if (options.maxChars <= 0 || blocks.length === 0) return noOp()

  let rawTextUtf16 = 0
  const textIndexes: number[] = []
  for (let i = 0; i < blocks.length; i += 1) {
    const b = blocks[i]
    if (b?.type === 'text') {
      rawTextUtf16 += b.text.length
      textIndexes.push(i)
    }
  }
  if (textIndexes.length === 0) return noOp()

  const separatorCount = textIndexes.length - 1
  const joinedUtf16Total = rawTextUtf16 + separatorCount
  if (joinedUtf16Total <= options.maxChars) return noOp()

  const textAt = (pos: number): string => (blocks[textIndexes[pos]!] as { type: 'text'; text: string }).text

  // Every Unicode code point takes <= 2 UTF-16 units; above maxChars * 2, overflow is guaranteed in O(1).
  let exactTotalCp: number | undefined
  if (joinedUtf16Total <= options.maxChars * 2 || joinedUtf16Total <= EXACT_COUNT_UTF16_LIMIT) {
    const stopLimit = joinedUtf16Total <= EXACT_COUNT_UTF16_LIMIT ? Number.MAX_SAFE_INTEGER : options.maxChars
    let cpTotal = 0
    for (let t = 0; t < textIndexes.length; t += 1) {
      if (t > 0) cpTotal += 1
      cpTotal += countCodePoints(textAt(t), Math.max(0, stopLimit - cpTotal))
      if (cpTotal > stopLimit) break
    }
    if (cpTotal <= options.maxChars) return noOp()
    if (joinedUtf16Total <= EXACT_COUNT_UTF16_LIMIT) exactTotalCp = cpTotal
  }

  // Front walk: retain options.headChars code points across leading text blocks.
  let headTextPos = 0
  let headEndUtf16 = 0
  let headConsumedCp = 0
  if (options.headChars > 0) {
    let rem = options.headChars
    for (let t = 0; t < textIndexes.length; t += 1) {
      const txt = textAt(t)
      const m = measureHead(txt, rem)
      headTextPos = t
      headEndUtf16 = m.endUtf16
      headConsumedCp += m.codePoints
      rem -= m.codePoints
      if (m.endUtf16 < txt.length || rem <= 0 || t === textIndexes.length - 1) break
      // Account for inter-block newline separator before continuing into next text block.
      headConsumedCp += 1
      rem -= 1
      if (rem <= 0) break
    }
  }

  // Back walk: retain options.tailChars code points across trailing text blocks.
  let tailTextPos = textIndexes.length - 1
  let tailStartUtf16 = textAt(tailTextPos).length
  let tailConsumedCp = 0
  if (options.tailChars > 0) {
    let rem = options.tailChars
    for (let t = textIndexes.length - 1; t >= 0; t -= 1) {
      const txt = textAt(t)
      const m = measureTail(txt, rem)
      tailTextPos = t
      tailStartUtf16 = m.startUtf16
      tailConsumedCp += m.codePoints
      rem -= m.codePoints
      if (m.startUtf16 > 0 || rem <= 0 || t === 0) break
      tailConsumedCp += 1
      rem -= 1
      if (rem <= 0) break
    }
  }

  // Align head and tail cuts to clean line / CRLF / ANSI boundaries so output never breaks mid-escape or leaves bare '\r'.
  if (headEndUtf16 > 0) {
    const txt = textAt(headTextPos)
    const alignedHead = alignHeadCut(txt, headEndUtf16)
    if (alignedHead < headEndUtf16) {
      headConsumedCp -= countCodePoints(txt.slice(alignedHead, headEndUtf16))
      headEndUtf16 = alignedHead
    }
  }
  if (tailStartUtf16 < textAt(tailTextPos).length) {
    const txt = textAt(tailTextPos)
    const alignedTail = alignTailCut(txt, tailStartUtf16)
    if (alignedTail > tailStartUtf16) {
      tailConsumedCp -= countCodePoints(txt.slice(tailStartUtf16, alignedTail))
      tailStartUtf16 = alignedTail
    }
  }

  // Abort before touching spillStore if head and tail touch or overlap.
  if (headTextPos > tailTextPos) return noOp()
  if (headTextPos === tailTextPos && headEndUtf16 >= tailStartUtf16) return noOp()

  let retainedTextUtf16 = headEndUtf16 + (textAt(tailTextPos).length - tailStartUtf16)
  for (let t = 0; t < headTextPos; t += 1) retainedTextUtf16 += textAt(t).length
  for (let t = tailTextPos + 1; t < textIndexes.length; t += 1) retainedTextUtf16 += textAt(t).length
  const retainedSeparators = headTextPos + (textIndexes.length - 1 - tailTextPos)
  const retainedJoinedUtf16 = retainedTextUtf16 + retainedSeparators

  const safeToolName = sanitizeInlineLabel(options.toolName, 64)
  const omittedUnits =
    exactTotalCp !== undefined
      ? Math.max(0, exactTotalCp - headConsumedCp - tailConsumedCp)
      : Math.max(0, joinedUtf16Total - retainedJoinedUtf16)
  const totalDisplay = exactTotalCp ?? joinedUtf16Total
  const unitLabel = exactTotalCp !== undefined ? 'chars' : 'UTF-16 units'

  // Extract high-signal diagnostic anchors from the omitted middle (bounded O(1) scan) before discarding it.
  let omittedPreview = ''
  if (headTextPos === tailTextPos) {
    omittedPreview = textAt(headTextPos).slice(headEndUtf16, tailStartUtf16)
  } else {
    const parts: string[] = []
    let budget = MAX_ANCHOR_SCAN_UTF16
    const firstRem = textAt(headTextPos).slice(headEndUtf16)
    parts.push(firstRem.slice(0, budget))
    budget -= parts[0]!.length
    for (let t = headTextPos + 1; t < tailTextPos && budget > 0; t += 1) {
      const seg = textAt(t).slice(0, budget)
      parts.push(seg)
      budget -= seg.length
    }
    if (budget > 0) parts.push(textAt(tailTextPos).slice(0, Math.min(tailStartUtf16, budget)))
    omittedPreview = parts.join('\n')
  }
  let startLineNumber = 1
  for (let t = 0; t <= headTextPos; t += 1) {
    const seg = t === headTextPos ? textAt(t).slice(0, headEndUtf16) : textAt(t)
    for (let k = 0; k < seg.length; k += 1) {
      if (seg.charCodeAt(k) === 10) startLineNumber += 1
    }
    if (t < headTextPos) startLineNumber += 1
  }
  const rawAnchorBlock = extractSemanticAnchors(omittedPreview, startLineNumber)

  const buildMarker = (ref: SpillSavedRef | undefined, anchorBlock = ''): string => {
    const spillLine =
      ref !== undefined
        ? ` Full output (${ref.bytes} bytes) saved to ${sanitizeInlineLabel(String(ref.locator), 256)} - ${sanitizeInlineLabel(ref.retrievalHint, 256)}`
        : ''
    return `\n\n... [dsh-token-governor: omitted ${omittedUnits} of ${totalDisplay} ${unitLabel} from ${safeToolName} output.${spillLine}] ...${anchorBlock}\n\n`
  }

  // Pre-spill shrink check: never write an orphan spill file if slicing cannot reduce inline size.
  const baseMarker = buildMarker(undefined)
  if (retainedJoinedUtf16 + baseMarker.length >= joinedUtf16Total) return noOp()
  const baseMarkerCp = exactTotalCp !== undefined ? countCodePoints(baseMarker) : 0
  if (exactTotalCp !== undefined && headConsumedCp + tailConsumedCp + baseMarkerCp >= exactTotalCp) {
    return noOp()
  }

  // Reserve spill-hint slack before embedding semantic anchors so anchors never starve spilling.
  let chosenAnchorBlock = ''
  if (rawAnchorBlock.length > 0) {
    const spillSlack = options.spillStore !== undefined ? 160 : 0
    const withAnchors = buildMarker(undefined, rawAnchorBlock)
    const withAnchorsCp = exactTotalCp !== undefined ? countCodePoints(withAnchors) : 0
    if (
      retainedJoinedUtf16 + withAnchors.length + spillSlack < joinedUtf16Total &&
      (exactTotalCp === undefined || headConsumedCp + tailConsumedCp + withAnchorsCp + spillSlack < exactTotalCp)
    ) {
      chosenAnchorBlock = rawAnchorBlock
    }
  }

  let spillRef: SpillSavedRef | undefined
  let finalMarker = buildMarker(undefined, chosenAnchorBlock)
  let finalMarkerCp = exactTotalCp !== undefined ? countCodePoints(finalMarker) : 0
  const canFitSpillHint =
    retainedJoinedUtf16 + baseMarker.length + 120 < joinedUtf16Total &&
    (exactTotalCp === undefined || headConsumedCp + tailConsumedCp + baseMarkerCp + 80 < exactTotalCp)

  if (
    canFitSpillHint &&
    options.spillStore !== undefined &&
    options.sessionId !== undefined &&
    options.sessionId.length > 0 &&
    options.signal?.aborted !== true &&
    joinedUtf16Total <= MAX_SPILL_UTF16_UNITS
  ) {
    try {
      const fullText =
        textIndexes.length === 1
          ? textAt(0)
          : textIndexes.map((idx) => (blocks[idx] as { type: 'text'; text: string }).text).join('\n')
      const candidate = await options.spillStore.saveText({
        owner: { sessionId: options.sessionId },
        source: {
          kind: 'tool',
          toolName: safeToolName,
          callId: options.callId,
          label: 'result',
        },
        suggestedName: sanitizeBaseName(options.toolName),
        content: fullText,
      })
      const withSpillAndAnchors = buildMarker(candidate, chosenAnchorBlock)
      const withSpillAndAnchorsCp = exactTotalCp !== undefined ? countCodePoints(withSpillAndAnchors) : 0
      if (
        retainedJoinedUtf16 + withSpillAndAnchors.length < joinedUtf16Total &&
        (exactTotalCp === undefined || headConsumedCp + tailConsumedCp + withSpillAndAnchorsCp < exactTotalCp)
      ) {
        spillRef = candidate
        finalMarker = withSpillAndAnchors
        finalMarkerCp = withSpillAndAnchorsCp
      } else if (chosenAnchorBlock.length > 0) {
        // Fall back to spill marker without anchors rather than stranding an orphan spill file.
        const withSpillOnly = buildMarker(candidate, '')
        const withSpillOnlyCp = exactTotalCp !== undefined ? countCodePoints(withSpillOnly) : 0
        if (
          retainedJoinedUtf16 + withSpillOnly.length < joinedUtf16Total &&
          (exactTotalCp === undefined || headConsumedCp + tailConsumedCp + withSpillOnlyCp < exactTotalCp)
        ) {
          spillRef = candidate
          finalMarker = withSpillOnly
          finalMarkerCp = withSpillOnlyCp
        }
      }
    } catch {
      spillRef = undefined
    }
  }

  const marker = finalMarker
  const charsSaved =
    exactTotalCp !== undefined
      ? exactTotalCp - (headConsumedCp + tailConsumedCp + finalMarkerCp)
      : Math.max(1, joinedUtf16Total - (retainedJoinedUtf16 + marker.length))

  const headBlockIdx = textIndexes[headTextPos]!
  const tailBlockIdx = textIndexes[tailTextPos]!
  const headSlice = textAt(headTextPos).slice(0, headEndUtf16)
  const tailSlice = textAt(tailTextPos).slice(tailStartUtf16)

  const nextContent: ContentBlock[] = []
  for (let i = 0; i < blocks.length; i += 1) {
    const b = blocks[i]!
    if (b.type !== 'text') {
      nextContent.push(b)
      continue
    }
    if (i < headBlockIdx || i > tailBlockIdx) {
      nextContent.push(b)
    } else if (i === headBlockIdx && i === tailBlockIdx) {
      nextContent.push({ type: 'text', text: `${headSlice}${marker}${tailSlice}` })
    } else if (i === headBlockIdx) {
      nextContent.push({ type: 'text', text: headSlice.length > 0 ? `${headSlice}${marker}` : marker.trimStart() })
    } else if (i === tailBlockIdx && tailSlice.length > 0) {
      nextContent.push({ type: 'text', text: tailSlice })
    }
  }

  return {
    changed: true,
    spilled: spillRef !== undefined,
    charsSaved,
    content: nextContent,
    spillLocator: spillRef !== undefined ? String(spillRef.locator) : undefined,
  }
}
