import type { UserMessage } from '@deepseek-ai/dsh-llm'
import type { PostToolDecision, ToolExecution, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import {
  applyRedactionSpans,
  createScanBudget,
  MAX_CONTAINER_ITEMS,
  MAX_TRAVERSAL_DEPTH,
  scanText,
  type CompiledGuardRules,
  type GuardCategory,
  type GuardMatchSummary,
  type ScanBudget,
  type ScanFailureReason,
} from './content-guard-rules.js'

export const MAX_SUMMARIES_PER_SESSION = 16
export const LOCAL_INPUT_REJECT_MESSAGE = '[dsh-token-governor] 本次输入未发送：检测到受限内容或凭据（未记录原文），请修改后再试。'
export const LOCAL_TOOL_BLOCK_MESSAGE = '[dsh-token-governor] 工具结果已阻断：命中内容安全策略或超出扫描限制。'
export const LOCAL_STREAM_BLOCK_MESSAGE = '本地内容检查未通过（请求未发送至上游）'

export interface SafeGuardEventSummary {
  readonly at: number
  readonly stage: 'input' | 'tool' | 'stream' | 'upstream' | 'sanitize'
  readonly action: 'block' | 'redact' | 'stop-retry' | 'incomplete' | 'sanitized'
  readonly ruleIds: readonly string[]
  readonly categories: readonly GuardCategory[]
  readonly matchCount: number
  readonly reason?: string | undefined
}

export class GuardSummaryStore {
  private readonly bySession = new Map<string, SafeGuardEventSummary[]>()
  private readonly maxSessions: number

  constructor(maxSessions = 256) {
    this.maxSessions = Math.max(1, maxSessions)
  }

  record(sessionId: string, entry: SafeGuardEventSummary): void {
    let list = this.bySession.get(sessionId)
    if (list !== undefined) {
      this.bySession.delete(sessionId)
      this.bySession.set(sessionId, list)
    } else {
      if (this.bySession.size >= this.maxSessions) {
        const oldest = this.bySession.keys().next().value
        if (oldest !== undefined) this.bySession.delete(oldest)
      }
      list = []
      this.bySession.set(sessionId, list)
    }
    list.push(entry)
    if (list.length > MAX_SUMMARIES_PER_SESSION) {
      list.splice(0, list.length - MAX_SUMMARIES_PER_SESSION)
    }
  }

  get(sessionId: string): readonly SafeGuardEventSummary[] {
    return this.bySession.get(sessionId) ?? []
  }

  delete(sessionId: string): void {
    this.bySession.delete(sessionId)
  }

  clear(): void {
    this.bySession.clear()
  }
}

export interface GuardCheckOutcome {
  readonly ok: boolean
  readonly action: 'allow' | 'redact' | 'block' | 'incomplete'
  readonly matches: readonly GuardMatchSummary[]
  readonly failureReason?: ScanFailureReason | undefined
}

interface WalkState {
  items: number
}

function scanValueReadOnly(
  rules: CompiledGuardRules,
  value: unknown,
  budget: ScanBudget,
  depth: number,
  state: WalkState,
  outMatches: GuardMatchSummary[],
): { ok: true; action: 'allow' | 'redact' | 'block' } | { ok: false; reason: ScanFailureReason } {
  if (depth > MAX_TRAVERSAL_DEPTH) return { ok: false, reason: 'limit' }
  if (state.items >= MAX_CONTAINER_ITEMS) return { ok: false, reason: 'limit' }
  state.items += 1

  if (typeof value === 'string') {
    const res = scanText(rules, value, budget)
    if (!res.ok) return { ok: false, reason: res.reason }
    if (res.matches.length > 0) outMatches.push(...res.matches)
    return { ok: true, action: res.action }
  }
  if (value === null || value === undefined || typeof value !== 'object') {
    return { ok: true, action: 'allow' }
  }

  let worst: 'allow' | 'redact' | 'block' = 'allow'
  if (Array.isArray(value)) {
    for (const item of value) {
      const sub = scanValueReadOnly(rules, item, budget, depth + 1, state, outMatches)
      if (!sub.ok) return sub
      if (sub.action === 'block') return sub
      if (sub.action === 'redact') worst = 'redact'
    }
    return { ok: true, action: worst }
  }

  const record = value as Record<string, unknown>
  for (const key of Object.keys(record)) {
    // Skip raw binary blobs (`attachment` bytes/data URLs) while scanning readable metadata & arguments.
    if (key === 'data' && (record.type === 'image' || record.type === 'file')) continue
    const keyRes = scanText(rules, key, budget)
    if (!keyRes.ok) return { ok: false, reason: keyRes.reason }
    if (keyRes.action === 'block') {
      outMatches.push(...keyRes.matches)
      return { ok: true, action: 'block' }
    }
    const sub = scanValueReadOnly(rules, record[key], budget, depth + 1, state, outMatches)
    if (!sub.ok) return sub
    if (sub.action === 'block') return sub
    if (sub.action === 'redact') worst = 'redact'
  }
  return { ok: true, action: worst }
}

/** Pre-flight read-only check on incoming/admitted user messages (never silently mutates user prompts). */
export function guardInputMessages(
  rules: CompiledGuardRules,
  messages: readonly UserMessage[],
  signal?: AbortSignal,
): GuardCheckOutcome {
  const budget = createScanBudget(signal)
  const matches: GuardMatchSummary[] = []
  const state: WalkState = { items: 0 }
  for (const msg of messages) {
    const res = scanValueReadOnly(rules, msg.content, budget, 0, state, matches)
    if (!res.ok) return { ok: false, action: 'incomplete', matches, failureReason: res.reason }
    if (res.action === 'block' || res.action === 'redact') {
      return { ok: true, action: 'block', matches }
    }
  }
  return { ok: true, action: 'allow', matches }
}

export interface ToolGuardOutcome {
  readonly kind: 'allow' | 'redact' | 'block' | 'incomplete'
  readonly decision: PostToolDecision
  readonly matches: readonly GuardMatchSummary[]
  readonly failureReason?: ScanFailureReason | undefined
}

function makeBlockedToolDecision(): PostToolDecision {
  return {
    kind: 'block',
    feedback: [{ type: 'text', text: LOCAL_TOOL_BLOCK_MESSAGE }],
  }
}

function scanAndOptionalRedactBlocks(
  rules: CompiledGuardRules,
  blocks: readonly unknown[],
  budget: ScanBudget,
  outMatches: GuardMatchSummary[],
):
  | { ok: true; changed: boolean; blocked: boolean; blocks: unknown[] }
  | { ok: false; reason: ScanFailureReason } {
  const state: WalkState = { items: 0 }
  let changed = false
  const nextBlocks: unknown[] = []

  for (const rawBlock of blocks) {
    if (rawBlock !== null && typeof rawBlock === 'object' && (rawBlock as { type?: unknown }).type === 'text') {
      const tb = rawBlock as { type: 'text'; text?: unknown }
      if (typeof tb.text !== 'string') return { ok: false, reason: 'limit' }
      const scanned = scanText(rules, tb.text, budget)
      if (!scanned.ok) return { ok: false, reason: scanned.reason }
      if (scanned.matches.length > 0) outMatches.push(...scanned.matches)
      if (scanned.action === 'block') return { ok: true, changed: false, blocked: true, blocks: [] }
      if (scanned.action === 'redact') {
        nextBlocks.push({ ...tb, text: applyRedactionSpans(tb.text, scanned.spans) })
        changed = true
      } else {
        nextBlocks.push(rawBlock)
      }
      continue
    }

    // Preserve image/file/extension blocks intact unless their readable metadata triggers a rule.
    const metaScan = scanValueReadOnly(rules, rawBlock, budget, 0, state, outMatches)
    if (!metaScan.ok) return { ok: false, reason: metaScan.reason }
    if (metaScan.action === 'block' || metaScan.action === 'redact') {
      return { ok: true, changed: false, blocked: true, blocks: [] }
    }
    nextBlocks.push(rawBlock)
  }

  return { ok: true, changed, blocked: false, blocks: nextBlocks }
}

/**
 * Guard tool outputs BEFORE dedup, slicing, or spillStore persistence.
 * Never turns an existing `block` into `accept`, never mixes `content` with `value`,
 * and preserves non-text (`image`/`file`) blocks intact on text-only redactions.
 */
export function guardToolResult(
  rules: CompiledGuardRules,
  exec: ToolExecution,
  result: Readonly<ToolExecutionResult>,
  decision: PostToolDecision,
): ToolGuardOutcome {
  const budget = createScanBudget(exec.signal)
  const matches: GuardMatchSummary[] = []
  const state: WalkState = { items: 0 }

  if (decision.kind === 'block') {
    const fbScan = scanValueReadOnly(rules, decision.feedback, budget, 0, state, matches)
    const acScan =
      decision.additionalContexts === undefined
        ? { ok: true as const, action: 'allow' as const }
        : scanValueReadOnly(rules, decision.additionalContexts, budget, 0, state, matches)
    if (!fbScan.ok || !acScan.ok) {
      return {
        kind: 'incomplete',
        decision: makeBlockedToolDecision(),
        matches,
        failureReason: !fbScan.ok ? fbScan.reason : (!acScan.ok ? acScan.reason : undefined),
      }
    }
    if (fbScan.action !== 'allow' || acScan.action !== 'allow') {
      return { kind: 'block', decision: makeBlockedToolDecision(), matches }
    }
    return { kind: 'allow', decision, matches }
  }

  // `accept` with structured `value` cannot be safely projected without losing schema fidelity; fail closed if hit.
  if (Object.hasOwn(decision, 'value') || (decision as { value?: unknown }).value !== undefined) {
    const valScan = scanValueReadOnly(rules, (decision as { value?: unknown }).value, budget, 0, state, matches)
    if (!valScan.ok) {
      return { kind: 'incomplete', decision: makeBlockedToolDecision(), matches, failureReason: valScan.reason }
    }
    if (valScan.action !== 'allow') {
      return { kind: 'block', decision: makeBlockedToolDecision(), matches }
    }
    if (decision.additionalContexts !== undefined) {
      const acScan = scanValueReadOnly(rules, decision.additionalContexts, budget, 0, state, matches)
      if (!acScan.ok || acScan.action !== 'allow') {
        return {
          kind: !acScan.ok ? 'incomplete' : 'block',
          decision: makeBlockedToolDecision(),
          matches,
          failureReason: !acScan.ok ? acScan.reason : undefined,
        }
      }
    }
    return { kind: 'allow', decision, matches }
  }

  const rawBlocks = (decision.content ?? result.content) as readonly unknown[]
  const blockScan = scanAndOptionalRedactBlocks(rules, rawBlocks, budget, matches)
  if (!blockScan.ok) {
    return { kind: 'incomplete', decision: makeBlockedToolDecision(), matches, failureReason: blockScan.reason }
  }
  if (blockScan.blocked) {
    return { kind: 'block', decision: makeBlockedToolDecision(), matches }
  }

  if (decision.additionalContexts !== undefined) {
    const acScan = scanValueReadOnly(rules, decision.additionalContexts, budget, 0, state, matches)
    if (!acScan.ok) {
      return { kind: 'incomplete', decision: makeBlockedToolDecision(), matches, failureReason: acScan.reason }
    }
    if (acScan.action !== 'allow') {
      return { kind: 'block', decision: makeBlockedToolDecision(), matches }
    }
  }

  if (!blockScan.changed) {
    return { kind: 'allow', decision, matches }
  }

  return {
    kind: 'redact',
    decision: {
      kind: 'accept',
      content: blockScan.blocks as NonNullable<Extract<PostToolDecision, { kind: 'accept' }>['content']>,
      ...(decision.additionalContexts === undefined ? {} : { additionalContexts: decision.additionalContexts }),
    },
    matches,
  }
}

/** Read-only scan of an assembled (possibly deep-frozen) `llm/stream` request. Never mutates `options`. */
export function scanOutboundRequest(
  rules: CompiledGuardRules,
  options: unknown,
  signal?: AbortSignal,
): GuardCheckOutcome {
  const budget = createScanBudget(signal)
  const matches: GuardMatchSummary[] = []
  const state: WalkState = { items: 0 }
  const rec = (options ?? {}) as Record<string, unknown>

  const targets: unknown[] = [rec.system, rec.messages, rec.tools, rec.toolHistory]
  for (const target of targets) {
    if (target === undefined) continue
    const res = scanValueReadOnly(rules, target, budget, 0, state, matches)
    if (!res.ok) return { ok: false, action: 'incomplete', matches, failureReason: res.reason }
    if (res.action === 'block' || res.action === 'redact') {
      return { ok: true, action: 'block', matches }
    }
  }
  return { ok: true, action: 'allow', matches }
}

/** Short-circuit error chunk matching DSH `StreamChunk` finish/error contract. */
export function createLocalRefusedFinishChunk() {
  return {
    type: 'finish' as const,
    reason: {
      kind: 'error' as const,
      failure: {
        code: 'CONTENT_REFUSED',
        message: LOCAL_STREAM_BLOCK_MESSAGE,
      },
    },
  }
}

export interface MinimalFailureLike {
  readonly code?: unknown
  readonly status?: unknown
  readonly message?: unknown
  readonly requestId?: unknown
}

export type FailureClassification =
  | { readonly action: 'stop'; readonly kind: 'content-refused' | 'sensitive-words' }
  | { readonly action: 'delegate'; readonly kind: 'aborted' | 'other' }

const MAX_FAILURE_MESSAGE_UNITS = 4_096
const SENSITIVE_MARKER_RE = /\bsensitive_words_detected\b/u

/**
 * Exact classifier for upstream/local content-safety refusals.
 * Only stops retries for `CONTENT_REFUSED` or HTTP 400 + exact `sensitive_words_detected` token.
 * Ordinary 400/INVALID_REQUEST, 401/403, 429, timeout, 5xx, and context-overflow ALWAYS delegate.
 */
export function classifyModelFailure(
  failure: MinimalFailureLike | undefined,
  signal?: AbortSignal,
): FailureClassification {
  if (signal?.aborted) return { action: 'delegate', kind: 'aborted' }
  if (failure === undefined) return { action: 'delegate', kind: 'other' }
  if (failure.code === 'CONTENT_REFUSED') {
    return { action: 'stop', kind: 'content-refused' }
  }

  const status = typeof failure.status === 'number' && Number.isFinite(failure.status) ? failure.status : undefined
  const isHttp400 = status === 400 || (status === undefined && failure.code === 'HTTP_400')
  if (!isHttp400) return { action: 'delegate', kind: 'other' }

  const rawMsg = typeof failure.message === 'string' ? failure.message : ''
  if (rawMsg.length === 0 || rawMsg.length > MAX_FAILURE_MESSAGE_UNITS) {
    return { action: 'delegate', kind: 'other' }
  }
  if (SENSITIVE_MARKER_RE.test(rawMsg)) {
    return { action: 'stop', kind: 'sensitive-words' }
  }
  return { action: 'delegate', kind: 'other' }
}

export function buildSafeSummary(
  stage: SafeGuardEventSummary['stage'],
  action: SafeGuardEventSummary['action'],
  matches: readonly GuardMatchSummary[],
  reason?: string,
): SafeGuardEventSummary {
  const ruleIds = Array.from(new Set(matches.map((m) => m.ruleId))).slice(0, 8)
  const categories = Array.from(new Set(matches.map((m) => m.category))).slice(0, 4)
  return {
    at: Date.now(),
    stage,
    action,
    ruleIds,
    categories,
    matchCount: matches.length,
    ...(reason === undefined ? {} : { reason }),
  }
}

export function isSafeProviderRequestId(value: unknown): string | null {
  if (typeof value !== 'string') return null
  if (!/^[A-Za-z0-9._-]{1,64}$/u.test(value)) return null
  if (/^(?:sk-|AKIA|gh[posr]_)/u.test(value)) return null
  return value
}
