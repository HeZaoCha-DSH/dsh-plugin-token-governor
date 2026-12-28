import type { Session, SessionEventInput, SessionSeq } from '@deepseek-ai/dsh-session'
import {
  applyRedactionSpans,
  createScanBudget,
  scanText,
  type CompiledGuardRules,
  type GuardCategory,
} from './content-guard-rules.js'

export const MAX_SANITIZE_CANDIDATES = 16
export const PREVIEW_TTL_MS = 60_000
export const MAX_BISECT_DEPTH = 4
export const MAX_BISECT_EVALS = 8
export const SANITIZED_TOOL_PLACEHOLDER = '[dsh-token-governor: tool result sanitized by user confirmation]'

export interface SanitizeCandidate {
  readonly surfaceIndex: number
  readonly seq: SessionSeq
  readonly role: 'tool' | 'user' | 'assistant' | 'system' | 'developer' | 'unknown'
  readonly replaceable: boolean
  readonly hitAction: 'allow' | 'redact' | 'block' | 'incomplete'
  readonly categories: readonly GuardCategory[]
  readonly textUnits: number
  readonly reason: string
}

export interface SanitizePreview {
  readonly sessionId: string
  readonly sessionSeq: number
  readonly contentGeneration: number
  readonly configGen: number
  readonly createdAtMs: number
  readonly expiresAtMs: number
  readonly candidates: readonly SanitizeCandidate[]
  readonly scannedCount: number
  readonly totalVisible: number
  readonly incomplete: boolean
}

export interface SanitizeApplyResult {
  readonly ok: boolean
  readonly status: 'applied' | 'noop' | 'rejected' | 'uncertain'
  readonly sanitizedCount: number
  readonly message: string
}

export interface LocalBisectResult {
  readonly ok: boolean
  readonly status: 'found' | 'none' | 'incomplete' | 'disabled'
  readonly candidateSeqs: readonly number[]
  readonly evaluations: number
  readonly message: string
}

export function getNonReplaceableGuidance(role: string): string {
  return `节点角色 "${role}" 在 DSH 会话日志契约中不允许原地替换。请优先新建干净会话继续（或仅在输入安全且工具配对平衡、经您单独确认后使用 compactRegion）。`
}

function classifyRole(eventType: string): SanitizeCandidate['role'] {
  if (eventType === 'tool/result') return 'tool'
  if (eventType === 'user/message') return 'user'
  if (eventType === 'assistant/message') return 'assistant'
  if (eventType === 'system/message') return 'system'
  if (eventType === 'developer/message') return 'developer'
  return 'unknown'
}

function countTextUnits(content: unknown): number {
  if (!Array.isArray(content)) return 0
  let total = 0
  for (const b of content) {
    if (b !== null && typeof b === 'object' && (b as { type?: unknown }).type === 'text') {
      const t = (b as { text?: unknown }).text
      if (typeof t === 'string') total += t.length
    }
  }
  return total
}

function extractEventContent(ev: { data?: unknown }): unknown {
  const data = ev.data as { content?: unknown; message?: { content?: unknown } } | undefined
  if (Array.isArray(data?.message?.content)) return data.message.content
  if (Array.isArray(data?.content)) return data.content
  return undefined
}

function getSessionEventAt(session: Session, seq: SessionSeq) {
  return typeof session.eventAt === 'function' ? session.eventAt(seq) : undefined
}

function isOwnedSeq(session: Session, seq: SessionSeq): boolean {
  return typeof session.isOwnSeq === 'function' ? session.isOwnSeq(seq) : true
}

/** Build a zero-text preview bound to the live session surface generation and config generation. */
export function listSanitizeCandidates(
  session: Session,
  rules: CompiledGuardRules | undefined,
  configGen: number,
  options?: { lastN?: number | undefined; nowMs?: number | undefined; signal?: AbortSignal | undefined },
): SanitizePreview {
  const now = options?.nowMs ?? Date.now()
  const surface = session.surface
  const nodes = surface?.nodes ?? []
  const lastN = options?.lastN
  const budget = createScanBudget(options?.signal)
  const allCandidates: SanitizeCandidate[] = []
  let incomplete = false
  let scannedCount = 0

  for (let i = 0; i < nodes.length; i += 1) {
    const seq = nodes[i]!
    const ev = getSessionEventAt(session, seq)
    if (ev === undefined) {
      allCandidates.push({
        surfaceIndex: i,
        seq,
        role: 'unknown',
        replaceable: false,
        hitAction: 'allow',
        categories: [],
        textUnits: 0,
        reason: 'event-unavailable',
      })
      continue
    }

    const role = classifyRole(ev.type)
    const owned = isOwnedSeq(session, seq)
    const content = extractEventContent(ev)
    const units = countTextUnits(content)

    let hitAction: SanitizeCandidate['hitAction'] = 'allow'
    const cats = new Set<GuardCategory>()
    if (rules !== undefined && Array.isArray(content)) {
      for (const b of content) {
        if (b !== null && typeof b === 'object' && (b as { type?: unknown }).type === 'text') {
          const text = (b as { text?: unknown }).text
          if (typeof text !== 'string') continue
          const res = scanText(rules, text, budget)
          if (!res.ok) {
            hitAction = 'incomplete'
            incomplete = true
            break
          }
          if (res.action === 'block') hitAction = 'block'
          else if (res.action === 'redact' && hitAction === 'allow') hitAction = 'redact'
          for (const m of res.matches) cats.add(m.category)
        }
      }
    }
    scannedCount += 1

    const isTool = role === 'tool'
    const replaceable = isTool && owned && typeof (session as { append?: unknown }).append === 'function'
    const reason = !isTool
      ? `role-${role}-readonly`
      : !owned
        ? 'inherited-prefix-readonly'
        : typeof (session as { append?: unknown }).append !== 'function'
          ? 'append-unavailable'
          : hitAction === 'block'
            ? 'hard-block-hit'
            : hitAction === 'redact'
              ? 'redact-hit'
              : hitAction === 'incomplete'
                ? 'scan-incomplete'
                : 'clean-tool-result'

    allCandidates.push({
      surfaceIndex: i,
      seq,
      role,
      replaceable,
      hitAction,
      categories: Array.from(cats),
      textUnits: units,
      reason,
    })
  }

  let selected: SanitizeCandidate[]
  if (lastN !== undefined) {
    const tools = allCandidates.filter((c) => c.role === 'tool')
    selected = tools.slice(-Math.min(MAX_SANITIZE_CANDIDATES, Math.max(1, lastN)))
  } else {
    const prioritized = allCandidates.filter((c) => c.hitAction !== 'allow' || c.reason === 'event-unavailable')
    selected = (prioritized.length > 0 ? prioritized : allCandidates.filter((c) => c.role === 'tool')).slice(
      -MAX_SANITIZE_CANDIDATES,
    )
  }

  return {
    sessionId: session.id,
    sessionSeq: session.seq,
    contentGeneration: surface?.contentGeneration ?? 0,
    configGen,
    createdAtMs: now,
    expiresAtMs: now + PREVIEW_TTL_MS,
    candidates: selected,
    scannedCount,
    totalVisible: nodes.length,
    incomplete,
  }
}

export interface SanitizeApplyOptions {
  readonly isBusy: boolean
  readonly configGen: number
  readonly nowMs?: number | undefined
  readonly confirmWholeReplace?: boolean | undefined
  readonly signal?: AbortSignal | undefined
}

/**
 * Atomically replace explicitly selected, previously previewed `tool/result` surface nodes
 * using one `Session.append([...])` batch. Never mutates non-tool roles or raw event history.
 */
export function applySanitizeSelection(
  session: Session,
  preview: SanitizePreview | undefined,
  selectedSeqs: readonly number[],
  rules: CompiledGuardRules | undefined,
  options: SanitizeApplyOptions,
): SanitizeApplyResult {
  if (options.isBusy) {
    return { ok: false, status: 'rejected', sanitizedCount: 0, message: '会话正在运行或压缩中，请空闲后再净化。' }
  }
  if (preview === undefined || preview.sessionId !== session.id) {
    return { ok: false, status: 'rejected', sanitizedCount: 0, message: '未找到有效预览，请先执行 /token-guard sanitize list。' }
  }
  const now = options.nowMs ?? Date.now()
  if (now > preview.expiresAtMs) {
    return { ok: false, status: 'rejected', sanitizedCount: 0, message: '预览已过期（>60s），请重新执行 list。' }
  }
  if (
    preview.sessionSeq !== session.seq ||
    preview.contentGeneration !== (session.surface?.contentGeneration ?? 0) ||
    preview.configGen !== options.configGen
  ) {
    return { ok: false, status: 'rejected', sanitizedCount: 0, message: '会话或规则已变更，预览已失效，请重新执行 list。' }
  }
  if (selectedSeqs.length === 0 || selectedSeqs.length > MAX_SANITIZE_CANDIDATES) {
    return { ok: false, status: 'rejected', sanitizedCount: 0, message: `单次仅允许提交 1–${MAX_SANITIZE_CANDIDATES} 个序号。` }
  }

  const seen = new Set<number>()
  for (const seq of selectedSeqs) {
    if (!Number.isSafeInteger(seq) || seq < 0 || seen.has(seq)) {
      return { ok: false, status: 'rejected', sanitizedCount: 0, message: '序号必须为无重复的非负整数。' }
    }
    seen.add(seq)
  }

  const appendFn = (session as { append?: (inputs: readonly SessionEventInput[]) => readonly unknown[] }).append
  if (typeof appendFn !== 'function') {
    return { ok: false, status: 'rejected', sanitizedCount: 0, message: '当前宿主会话不支持追加替换（只读模式）。' }
  }

  const previewMap = new Map(preview.candidates.map((c) => [c.seq as number, c]))
  const visibleSet = new Set<number>(session.surface?.nodes ?? [])
  const tuples: SessionEventInput[] = []
  const replacedSeqs: number[] = []
  let skippedClean = 0

  for (const seqNum of selectedSeqs) {
    const seq = seqNum as SessionSeq
    const entry = previewMap.get(seqNum)
    if (entry === undefined) {
      return { ok: false, status: 'rejected', sanitizedCount: 0, message: `序号 ${seqNum} 不在当前预览中，已整批拒绝。` }
    }
    if (!entry.replaceable) {
      return { ok: false, status: 'rejected', sanitizedCount: 0, message: getNonReplaceableGuidance(entry.role) }
    }
    if (!visibleSet.has(seq) || !isOwnedSeq(session, seq)) {
      return { ok: false, status: 'rejected', sanitizedCount: 0, message: `序号 ${seqNum} 已不在当前可见面中，请重新预览。` }
    }
    const ev = getSessionEventAt(session, seq)
    if (ev === undefined || ev.type !== 'tool/result') {
      return { ok: false, status: 'rejected', sanitizedCount: 0, message: `序号 ${seqNum} 不是可替换的 tool/result 事件。` }
    }

    const data = ev.data as unknown as {
      turn?: number
      step?: number
      error?: unknown
      meta?: unknown
      message?: { content?: unknown } & Record<string, unknown>
    }
    const origContent = data?.message?.content
    if (!Array.isArray(origContent)) {
      return { ok: false, status: 'rejected', sanitizedCount: 0, message: `序号 ${seqNum} 消息结构不可无损保留，已拒绝。` }
    }
    const budget = createScanBudget(options.signal)
    if (rules !== undefined && data.error !== undefined) {
      const errScan = scanText(rules, JSON.stringify(data.error), budget)
      if (!errScan.ok || errScan.action !== 'allow') {
        return { ok: false, status: 'rejected', sanitizedCount: 0, message: `序号 ${seqNum} error 元数据含受限内容或扫描未完成，已拒写。` }
      }
    }
    if (rules !== undefined && data.meta !== undefined) {
      const metaScan = scanText(rules, JSON.stringify(data.meta), budget)
      if (!metaScan.ok || metaScan.action !== 'allow') {
        return { ok: false, status: 'rejected', sanitizedCount: 0, message: `序号 ${seqNum} meta 元数据含受限内容或扫描未完成，已拒写。` }
      }
    }
    let changed = false
    const nextContent: unknown[] = []
    for (const block of origContent) {
      if (block !== null && typeof block === 'object' && (block as { type?: unknown }).type === 'text') {
        const tb = block as { type: 'text'; text?: unknown }
        if (typeof tb.text !== 'string') {
          nextContent.push(block)
          continue
        }
        if (tb.text === SANITIZED_TOOL_PLACEHOLDER) {
          nextContent.push(block)
          continue
        }
        if (rules !== undefined && entry.hitAction === 'redact') {
          const res = scanText(rules, tb.text, budget)
          if (!res.ok) {
            return { ok: false, status: 'rejected', sanitizedCount: 0, message: `序号 ${seqNum} 扫描未完成，已整批拒绝。` }
          }
          if (res.action === 'redact') {
            nextContent.push({ ...tb, text: applyRedactionSpans(tb.text, res.spans) })
            changed = true
          } else {
            nextContent.push(block)
          }
        } else if (options.confirmWholeReplace === true || entry.hitAction === 'block') {
          nextContent.push({ ...tb, text: SANITIZED_TOOL_PLACEHOLDER })
          changed = true
        } else {
          return {
            ok: false,
            status: 'rejected',
            sanitizedCount: 0,
            message: `序号 ${seqNum} 无局部脱敏匹配，整段替换需显式确认（confirmWholeReplace）。`,
          }
        }
      } else {
        // Keep image/file and extension blocks intact.
        nextContent.push(block)
      }
    }

    if (!changed) {
      skippedClean += 1
      continue
    }

    tuples.push([
      'tool/result',
      {
        ...(data.turn === undefined ? {} : { turn: data.turn }),
        ...(data.step === undefined ? {} : { step: data.step }),
        ...(data.error === undefined ? {} : { error: data.error }),
        ...(data.meta === undefined ? {} : { meta: data.meta }),
        message: {
          ...data.message,
          content: nextContent,
        },
      },
      {
        surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq },
        sourceEventSeqs: [seq],
      },
    ] as unknown as SessionEventInput)
    replacedSeqs.push(seqNum)
  }

  if (tuples.length === 0) {
    return {
      ok: true,
      status: 'noop',
      sanitizedCount: 0,
      message: skippedClean > 0 ? '目标节点已净化或无须替换（零追加）。' : '无可处理节点。',
    }
  }

  try {
    appendFn.call(session, tuples)
  } catch {
    return {
      ok: false,
      status: 'uncertain',
      sanitizedCount: 0,
      message: '提交替换失败或状态不明，请重新执行 list 并核查可见面后再决定，切勿自动重放。',
    }
  }

  // Verify shadowed seqs left the active surface.
  const afterSet = new Set<number>(session.surface?.nodes ?? [])
  const remaining = replacedSeqs.filter((s) => afterSet.has(s))
  if (remaining.length > 0) {
    return {
      ok: false,
      status: 'uncertain',
      sanitizedCount: replacedSeqs.length - remaining.length,
      message: '部分替换节点仍在可见面上，状态不明，请重新预览并重启核查。',
    }
  }

  return {
    ok: true,
    status: 'applied',
    sanitizedCount: replacedSeqs.length,
    message: `已净化 ${replacedSeqs.length} 个 tool/result 节点（原始追加日志保留，模型可见面已替换为安全占位）。`,
  }
}

/**
 * Purely local, bounded bisection over already-previewed candidates using the loaded local rule set.
 * Default disabled (`allowLocalBisect: false`); zero network requests, zero writes.
 */
export function runLocalBisect(
  session: Session,
  preview: SanitizePreview | undefined,
  rules: CompiledGuardRules | undefined,
  options: { allowLocalBisect: boolean; confirmed: boolean; signal?: AbortSignal | undefined },
): LocalBisectResult {
  if (!options.allowLocalBisect || !options.confirmed) {
    return {
      ok: false,
      status: 'disabled',
      candidateSeqs: [],
      evaluations: 0,
      message: '本地二分诊断默认关闭，需开启 allowLocalBisect 且本次显式确认后方可运行。',
    }
  }
  if (preview === undefined || rules === undefined || preview.sessionId !== session.id) {
    return { ok: false, status: 'none', candidateSeqs: [], evaluations: 0, message: '无可诊断的本地预览或规则。' }
  }

  const budget = createScanBudget(options.signal)
  const items = preview.candidates.slice(0, MAX_SANITIZE_CANDIDATES)
  let evaluations = 0
  const found: number[] = []
  let incomplete = false

  const checkRange = (slice: readonly SanitizeCandidate[], depth: number): void => {
    if (slice.length === 0 || incomplete || evaluations >= MAX_BISECT_EVALS || depth > MAX_BISECT_DEPTH) {
      if (slice.length > 0 && (evaluations >= MAX_BISECT_EVALS || depth > MAX_BISECT_DEPTH)) incomplete = true
      return
    }
    if (options.signal?.aborted) {
      incomplete = true
      return
    }
    evaluations += 1
    let rangeHit = false
    for (const c of slice) {
      const ev = getSessionEventAt(session, c.seq)
      if (ev === undefined) continue
      const content = extractEventContent(ev)
      if (!Array.isArray(content)) continue
      for (const b of content) {
        if (b !== null && typeof b === 'object' && (b as { type?: unknown }).type === 'text') {
          const t = (b as { text?: unknown }).text
          if (typeof t !== 'string') continue
          const res = scanText(rules, t, budget)
          if (!res.ok) {
            incomplete = true
            return
          }
          if (res.action !== 'allow') {
            rangeHit = true
            break
          }
        }
      }
      if (rangeHit) break
    }
    if (!rangeHit) return
    if (slice.length === 1) {
      found.push(slice[0]!.seq)
      return
    }
    const mid = Math.floor(slice.length / 2)
    checkRange(slice.slice(0, mid), depth + 1)
    checkRange(slice.slice(mid), depth + 1)
  }

  checkRange(items, 0)
  if (incomplete && found.length === 0) {
    return {
      ok: false,
      status: 'incomplete',
      candidateSeqs: [],
      evaluations,
      message: '本地二分受预算/取消/深度限制未完成（零网络调用）。',
    }
  }
  return {
    ok: true,
    status: found.length > 0 ? 'found' : 'none',
    candidateSeqs: found,
    evaluations,
    message:
      found.length > 0
        ? `本地规则二分命中候选序号：${found.join(', ')}（评估 ${evaluations} 次，零网络）。`
        : `本地规则二分未发现命中（评估 ${evaluations} 次，零网络）。`,
  }
}
