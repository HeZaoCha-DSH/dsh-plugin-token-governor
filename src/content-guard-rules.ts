export const MAX_TOTAL_RULES = 64
export const MAX_RULE_LENGTH = 128
export const MAX_REGEX_RULES = 8
export const MAX_REGEX_MATCH_WIDTH = 256
export const MAX_SINGLE_TEXT_UNITS = 1_048_576
export const MAX_REQUEST_TOTAL_UNITS = 2_097_152
export const SCAN_WINDOW_UNITS = 16_384
export const MAX_WINDOW_OVERLAP = 255
export const MAX_SCAN_BUDGET_MS = 100
export const MAX_TRAVERSAL_DEPTH = 16
export const MAX_CONTAINER_ITEMS = 4_096
export const MAX_MATCH_SPANS = 1_024
export const FIXED_REDACT_PLACEHOLDER = '[REDACTED]'

export type GuardAction = 'block' | 'redact'
export type GuardCategory = 'credential' | 'pii' | 'custom-literal' | 'custom-regex'

export interface ContentGuardRuleInput {
  readonly pii: boolean
  readonly blockPatterns: readonly string[]
  readonly redactPatterns: readonly string[]
  readonly blockRegex: readonly string[]
  readonly redactRegex: readonly string[]
}

export interface CompiledLiteralRule {
  readonly id: string
  readonly category: GuardCategory
  readonly action: GuardAction
  readonly pattern: string
}

export interface CompiledRegexRule {
  readonly id: string
  readonly category: GuardCategory
  readonly action: GuardAction
  readonly pattern: string
  readonly maxWidth: number
  readonly requireNonDigitBoundary: boolean
  readonly regex: RegExp
  readonly anchor?: string | undefined
  readonly anchorBefore?: number | undefined
  readonly anchorAfter?: number | undefined
}

export interface CompiledGuardRules {
  readonly literals: readonly CompiledLiteralRule[]
  readonly regexes: readonly CompiledRegexRule[]
  readonly maxRuleWidth: number
  readonly totalRules: number
}

export interface GuardMatchSummary {
  readonly ruleId: string
  readonly category: GuardCategory
  readonly action: GuardAction
  readonly offset: number
  readonly length: number
}

export interface GuardMergedSpan {
  readonly start: number
  readonly end: number
  readonly action: GuardAction
}

export type ScanFailureReason = 'timeout' | 'aborted' | 'limit' | 'span-limit' | 'placeholder-conflict'

export type ScanResult =
  | {
      readonly ok: true
      readonly action: 'allow' | 'redact' | 'block'
      readonly matches: readonly GuardMatchSummary[]
      readonly spans: readonly GuardMergedSpan[]
      readonly scannedUnits: number
    }
  | {
      readonly ok: false
      readonly reason: ScanFailureReason
      readonly scannedUnits: number
    }

export interface ScanBudget {
  readonly deadlineMs: number
  remainingUnits: number
  remainingSpans: number
  readonly signal?: AbortSignal | undefined
}

export function createScanBudget(signal?: AbortSignal, nowMs = Date.now()): ScanBudget {
  return {
    deadlineMs: nowMs + MAX_SCAN_BUDGET_MS,
    remainingUnits: MAX_REQUEST_TOTAL_UNITS,
    remainingSpans: MAX_MATCH_SPANS,
    signal,
  }
}

const BUILTIN_CREDENTIAL_SPECS: readonly { pattern: string; anchor: string }[] = [
  { pattern: 'sk-[A-Za-z0-9_-]{20,128}', anchor: 'sk-' },
  { pattern: 'AKIA[0-9A-Z]{16}', anchor: 'AKIA' },
  { pattern: 'gh[posr]_[A-Za-z0-9]{20,100}', anchor: 'gh' },
  { pattern: 'Bearer [A-Za-z0-9._-]{20,160}', anchor: 'Bearer ' },
]

const BUILTIN_PII_SPECS: readonly {
  pattern: string
  nonDigitBoundary: boolean
  anchor: string
  anchorBefore?: number
  anchorAfter?: number
}[] = [
  {
    pattern: '[A-Za-z0-9._+-]{1,64}@[A-Za-z0-9.-]{1,120}\\.[A-Za-z]{2,24}',
    nonDigitBoundary: false,
    anchor: '@',
    // Exact upper bounds from pattern: 64 before '@', then '@'(1) + domain(120) + '.'(1) + tld(24) = 146.
    anchorBefore: 64,
    anchorAfter: 146,
  },
  { pattern: '1[3-9][0-9]{9}', nonDigitBoundary: true, anchor: '1' },
]

const SAFE_ESCAPES = new Set(['d', 'w', 's', '\\', '.', '-', '+', '*', '?', '[', ']', '(', ')', '/', '_', ':', '@'])

/**
 * Parse a strictly linear, provably finite-width regex subset:
 * - Allowed atoms: literal chars, safe escapes, and non-nested `[...]` classes.
 * - Allowed quantifiers: `{m}` or `{m,n}` with `1 <= m <= n <= MAX_REGEX_MATCH_WIDTH`.
 * - Disallowed: groups, lookarounds, alternation `|`, backreferences, `*`, `+`, `?`, `^`, `$`, nested quantifiers.
 */
export function validateAndMeasureBoundedRegex(pattern: string): { ok: true; maxWidth: number } | { ok: false; reason: string } {
  if (typeof pattern !== 'string' || pattern.length === 0) return { ok: false, reason: 'empty-pattern' }
  if (pattern.length > MAX_RULE_LENGTH) return { ok: false, reason: 'pattern-too-long' }

  let i = 0
  let totalMin = 0
  let totalMax = 0

  while (i < pattern.length) {
    const ch = pattern[i]!
    if (ch === '(' || ch === ')' || ch === '|' || ch === '^' || ch === '$') {
      return { ok: false, reason: 'unsupported-syntax' }
    }
    if (ch === '*' || ch === '+' || ch === '?' || ch === '{') {
      return { ok: false, reason: 'unexpected-quantifier' }
    }

    if (ch === '\\') {
      const esc = pattern[i + 1]
      if (esc === undefined || !SAFE_ESCAPES.has(esc)) return { ok: false, reason: 'unsupported-escape' }
      i += 2
    } else if (ch === '[') {
      i += 1
      let closed = false
      let count = 0
      while (i < pattern.length) {
        const c = pattern[i]!
        if (c === ']') {
          i += 1
          closed = true
          break
        }
        if (c === '[') return { ok: false, reason: 'nested-class' }
        if (c === '\\') {
          const esc = pattern[i + 1]
          if (esc === undefined || !SAFE_ESCAPES.has(esc)) return { ok: false, reason: 'unsupported-class-escape' }
          i += 2
          count += 1
          continue
        }
        i += 1
        count += 1
      }
      if (!closed || count === 0) return { ok: false, reason: 'invalid-class' }
    } else if (ch === ']') {
      return { ok: false, reason: 'unmatched-bracket' }
    } else {
      i += 1
    }

    let minRep = 1
    let maxRep = 1
    if (pattern[i] === '{') {
      const closeIdx = pattern.indexOf('}', i + 1)
      if (closeIdx < 0) return { ok: false, reason: 'unclosed-quantifier' }
      const body = pattern.slice(i + 1, closeIdx)
      const exactMatch = /^(\d{1,3})$/u.exec(body)
      const rangeMatch = /^(\d{1,3}),(\d{1,3})$/u.exec(body)
      if (exactMatch !== null) {
        minRep = Number.parseInt(exactMatch[1]!, 10)
        maxRep = minRep
      } else if (rangeMatch !== null) {
        minRep = Number.parseInt(rangeMatch[1]!, 10)
        maxRep = Number.parseInt(rangeMatch[2]!, 10)
      } else {
        return { ok: false, reason: 'invalid-quantifier' }
      }
      if (minRep < 1 || maxRep < minRep || maxRep > MAX_REGEX_MATCH_WIDTH) {
        return { ok: false, reason: 'quantifier-out-of-bounds' }
      }
      i = closeIdx + 1
      if (pattern[i] === '{' || pattern[i] === '*' || pattern[i] === '+' || pattern[i] === '?') {
        return { ok: false, reason: 'nested-quantifier' }
      }
    }

    totalMin += minRep
    totalMax += maxRep
    if (totalMax > MAX_REGEX_MATCH_WIDTH) return { ok: false, reason: 'max-width-exceeded' }
  }

  if (totalMin === 0 || totalMax === 0) return { ok: false, reason: 'empty-match' }
  return { ok: true, maxWidth: totalMax }
}

function assertValidLiteral(pattern: string, label: string): void {
  if (typeof pattern !== 'string' || pattern.length === 0) {
    throw new RangeError(`dsh-token-governor: contentGuard ${label} contains an empty pattern`)
  }
  if (pattern.length > MAX_RULE_LENGTH) {
    throw new RangeError(`dsh-token-governor: contentGuard ${label} pattern exceeds ${MAX_RULE_LENGTH} UTF-16 units`)
  }
}

function compileRegexEntry(
  id: string,
  category: GuardCategory,
  action: GuardAction,
  pattern: string,
  requireNonDigitBoundary: boolean,
  anchor?: string,
  anchorBefore?: number,
  anchorAfter?: number,
): CompiledRegexRule {
  const checked = validateAndMeasureBoundedRegex(pattern)
  if (!checked.ok) {
    throw new RangeError(`dsh-token-governor: contentGuard regex ${id} rejected (${checked.reason})`)
  }
  let regex: RegExp
  try {
    regex = new RegExp(pattern, 'gu')
  } catch {
    throw new RangeError(`dsh-token-governor: contentGuard regex ${id} failed to compile`)
  }
  return { id, category, action, pattern, maxWidth: checked.maxWidth, requireNonDigitBoundary, regex, anchor, anchorBefore, anchorAfter }
}

export function compileContentGuardRules(input: ContentGuardRuleInput): CompiledGuardRules {
  const literals: CompiledLiteralRule[] = []
  const regexes: CompiledRegexRule[] = []

  BUILTIN_CREDENTIAL_SPECS.forEach((spec, idx) => {
    regexes.push(compileRegexEntry(`builtin-cred-${idx + 1}`, 'credential', 'redact', spec.pattern, false, spec.anchor))
  })
  if (input.pii) {
    BUILTIN_PII_SPECS.forEach((spec, idx) => {
      regexes.push(
        compileRegexEntry(
          `builtin-pii-${idx + 1}`,
          'pii',
          'redact',
          spec.pattern,
          spec.nonDigitBoundary,
          spec.anchor,
          spec.anchorBefore,
          spec.anchorAfter,
        ),
      )
    })
  }

  input.blockPatterns.forEach((pat, idx) => {
    assertValidLiteral(pat, 'blockPatterns')
    literals.push({ id: `lit-block-${idx + 1}`, category: 'custom-literal', action: 'block', pattern: pat })
  })
  input.redactPatterns.forEach((pat, idx) => {
    assertValidLiteral(pat, 'redactPatterns')
    literals.push({ id: `lit-redact-${idx + 1}`, category: 'custom-literal', action: 'redact', pattern: pat })
  })
  input.blockRegex.forEach((pat, idx) => {
    regexes.push(compileRegexEntry(`re-block-${idx + 1}`, 'custom-regex', 'block', pat, false))
  })
  input.redactRegex.forEach((pat, idx) => {
    regexes.push(compileRegexEntry(`re-redact-${idx + 1}`, 'custom-regex', 'redact', pat, false))
  })

  if (regexes.length > MAX_REGEX_RULES) {
    throw new RangeError(`dsh-token-governor: contentGuard total regex rules exceed ${MAX_REGEX_RULES}`)
  }
  const totalRules = literals.length + regexes.length
  if (totalRules > MAX_TOTAL_RULES) {
    throw new RangeError(`dsh-token-governor: contentGuard total rules exceed ${MAX_TOTAL_RULES}`)
  }

  let maxRuleWidth = 1
  for (const l of literals) if (l.pattern.length > maxRuleWidth) maxRuleWidth = l.pattern.length
  for (const r of regexes) if (r.maxWidth > maxRuleWidth) maxRuleWidth = r.maxWidth

  const compiled: CompiledGuardRules = { literals, regexes, maxRuleWidth, totalRules }
  // Ensure the fixed redaction placeholder itself cannot re-trigger any loaded rule.
  const selfCheck = scanText(compiled, FIXED_REDACT_PLACEHOLDER, createScanBudget())
  if (!selfCheck.ok || selfCheck.action !== 'allow') {
    throw new RangeError('dsh-token-governor: contentGuard rule matches fixed redaction placeholder')
  }
  return compiled
}

function isDigitCode(code: number): boolean {
  return code >= 0x30 && code <= 0x39
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff
}

function adjustWindowStart(text: string, pos: number): number {
  if (pos > 0 && pos < text.length && isLowSurrogate(text.charCodeAt(pos)) && isHighSurrogate(text.charCodeAt(pos - 1))) {
    return pos - 1
  }
  return pos
}

function adjustWindowEnd(text: string, pos: number): number {
  if (pos > 0 && pos < text.length && isHighSurrogate(text.charCodeAt(pos - 1)) && isLowSurrogate(text.charCodeAt(pos))) {
    return pos + 1
  }
  return pos
}

function mergeSpans(raw: readonly GuardMatchSummary[]): GuardMergedSpan[] {
  if (raw.length === 0) return []
  const sorted = [...raw].sort((a, b) => (a.offset !== b.offset ? a.offset - b.offset : b.length - a.length))
  const merged: GuardMergedSpan[] = []
  let curStart = sorted[0]!.offset
  let curEnd = curStart + sorted[0]!.length
  let curAction: GuardAction = sorted[0]!.action

  for (let i = 1; i < sorted.length; i += 1) {
    const item = sorted[i]!
    const itemStart = item.offset
    const itemEnd = itemStart + item.length
    if (itemStart <= curEnd) {
      if (itemEnd > curEnd) curEnd = itemEnd
      if (item.action === 'block') curAction = 'block'
    } else {
      merged.push({ start: curStart, end: curEnd, action: curAction })
      curStart = itemStart
      curEnd = itemEnd
      curAction = item.action
    }
  }
  merged.push({ start: curStart, end: curEnd, action: curAction })
  return merged
}

export function scanText(
  rules: CompiledGuardRules,
  text: string,
  budget: ScanBudget = createScanBudget(),
): ScanResult {
  if (budget.signal?.aborted) return { ok: false, reason: 'aborted', scannedUnits: 0 }
  if (text.length > MAX_SINGLE_TEXT_UNITS || text.length > budget.remainingUnits) {
    return { ok: false, reason: 'limit', scannedUnits: 0 }
  }
  if (text.length === 0 || rules.totalRules === 0) {
    return { ok: true, action: 'allow', matches: [], spans: [], scannedUnits: text.length }
  }

  budget.remainingUnits -= text.length
  const overlap = Math.min(MAX_WINDOW_OVERLAP, Math.max(0, rules.maxRuleWidth - 1))
  const seen = new Set<string>()
  const matches: GuardMatchSummary[] = []

  let winStart = 0
  while (winStart < text.length) {
    if (budget.signal?.aborted) return { ok: false, reason: 'aborted', scannedUnits: text.length }
    if (Date.now() > budget.deadlineMs) return { ok: false, reason: 'timeout', scannedUnits: text.length }

    const rawEnd = Math.min(text.length, winStart + SCAN_WINDOW_UNITS)
    const winEnd = adjustWindowEnd(text, rawEnd)
    const slice = winStart === 0 && winEnd === text.length ? text : text.slice(winStart, winEnd)

    for (const rule of rules.literals) {
      if (Date.now() > budget.deadlineMs) return { ok: false, reason: 'timeout', scannedUnits: text.length }
      let from = 0
      while (from <= slice.length - rule.pattern.length) {
        const hit = slice.indexOf(rule.pattern, from)
        if (hit < 0) break
        const offset = winStart + hit
        const key = `${rule.id}:${offset}:${rule.pattern.length}`
        if (!seen.has(key)) {
          if (budget.remainingSpans <= 0) return { ok: false, reason: 'span-limit', scannedUnits: text.length }
          seen.add(key)
          budget.remainingSpans -= 1
          matches.push({ ruleId: rule.id, category: rule.category, action: rule.action, offset, length: rule.pattern.length })
        }
        from = hit + Math.max(1, rule.pattern.length)
      }
    }

    for (const rule of rules.regexes) {
      if (Date.now() > budget.deadlineMs) return { ok: false, reason: 'timeout', scannedUnits: text.length }
      // Fast substring prefilter avoids NFA backtracking when the required literal anchor is absent.
      if (rule.anchor !== undefined && !slice.includes(rule.anchor)) continue

      const ranges: Array<[number, number]> = []
      if (rule.anchor !== undefined && rule.anchorBefore !== undefined && rule.anchorAfter !== undefined) {
        let fromAt = 0
        while (fromAt < slice.length) {
          const at = slice.indexOf(rule.anchor, fromAt)
          if (at < 0) break
          const s = Math.max(0, at - rule.anchorBefore)
          const e = Math.min(slice.length, at + rule.anchorAfter)
          const prev = ranges[ranges.length - 1]
          if (prev !== undefined && s <= prev[1]) {
            if (e > prev[1]) prev[1] = e
          } else {
            ranges.push([s, e])
          }
          fromAt = at + 1
        }
      } else {
        ranges.push([0, slice.length])
      }

      const re = rule.regex
      for (const [subStart, subEnd] of ranges) {
        if (Date.now() > budget.deadlineMs) return { ok: false, reason: 'timeout', scannedUnits: text.length }
        const sub = subStart === 0 && subEnd === slice.length ? slice : slice.slice(subStart, subEnd)
        re.lastIndex = 0
        let m: RegExpExecArray | null
        while ((m = re.exec(sub)) !== null) {
          const len = m[0].length
          if (len === 0) {
            re.lastIndex += 1
            continue
          }
          const offset = winStart + subStart + m.index
          if (rule.requireNonDigitBoundary) {
            const prevDigit = offset > 0 && isDigitCode(text.charCodeAt(offset - 1))
            const nextIdx = offset + len
            const nextDigit = nextIdx < text.length && isDigitCode(text.charCodeAt(nextIdx))
            if (prevDigit || nextDigit) continue
          }
          const key = `${rule.id}:${offset}:${len}`
          if (!seen.has(key)) {
            if (budget.remainingSpans <= 0) return { ok: false, reason: 'span-limit', scannedUnits: text.length }
            seen.add(key)
            budget.remainingSpans -= 1
            matches.push({ ruleId: rule.id, category: rule.category, action: rule.action, offset, length: len })
          }
        }
      }
    }

    if (winEnd >= text.length) break
    const nextRaw = Math.max(winStart + 1, winEnd - overlap)
    winStart = adjustWindowStart(text, nextRaw)
  }

  const spans = mergeSpans(matches)
  const action =
    spans.length === 0 ? 'allow' : spans.some((s) => s.action === 'block') ? 'block' : 'redact'
  return { ok: true, action, matches, spans, scannedUnits: text.length }
}

/** Rebuild text from original offsets in a single pass, replacing matched spans with `[REDACTED]`. */
export function applyRedactionSpans(text: string, spans: readonly GuardMergedSpan[]): string {
  if (spans.length === 0) return text
  const parts: string[] = []
  let cursor = 0
  for (const s of spans) {
    if (s.start > cursor) parts.push(text.slice(cursor, s.start))
    parts.push(FIXED_REDACT_PLACEHOLDER)
    cursor = s.end
  }
  if (cursor < text.length) parts.push(text.slice(cursor))
  return parts.join('')
}

/** Summarize rules safely without exposing literal pattern text or regex source strings. */
export function describeCompiledRules(rules: CompiledGuardRules): string[] {
  const counts = new Map<string, number>()
  for (const l of rules.literals) {
    const k = `${l.category}:${l.action}`
    counts.set(k, (counts.get(k) ?? 0) + 1)
  }
  for (const r of rules.regexes) {
    const k = `${r.category}:${r.action}`
    counts.set(k, (counts.get(k) ?? 0) + 1)
  }
  return Array.from(counts.entries(), ([k, n]) => `${k}=${n}`).sort()
}
