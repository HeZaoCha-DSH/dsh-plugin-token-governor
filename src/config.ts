import Schema from '@deepseek-ai/schemastery'
import { compileContentGuardRules } from './content-guard-rules.js'

export const EFFORT_OVERRIDES = ['inherit', 'off', 'low', 'medium', 'high'] as const
export type EffortOverride = (typeof EFFORT_OVERRIDES)[number]
export const FULL_POWER_MODES = ['auto', 'on', 'off'] as const
export type FullPowerMode = (typeof FULL_POWER_MODES)[number]
export const DASHBOARD_LOCALES = ['auto', 'zh', 'en'] as const
export type DashboardLocale = (typeof DASHBOARD_LOCALES)[number]

export interface ContentGuardConfig {
  /** Master switch for pre-flight content guard, tool redaction, stop-retry, and sanitize commands. */
  enabled: boolean
  /** Enable conservative built-in email and CN mobile PII redaction rules. */
  pii: boolean
  /** Case-sensitive literal strings that hard-block inputs, tool outputs, or outbound requests. */
  blockPatterns: string[]
  /** Case-sensitive literal strings redacted to `[REDACTED]` in tool outputs (blocked in user/outbound). */
  redactPatterns: string[]
  /** Provably finite-width regex patterns that hard-block matches. */
  blockRegex: string[]
  /** Provably finite-width regex patterns redacted to `[REDACTED]` in tool outputs. */
  redactRegex: string[]
  /** Allow explicit, user-confirmed local-only bounded bisection (zero network requests). */
  allowLocalBisect: boolean
}

export const DEFAULT_CONTENT_GUARD_CONFIG: Readonly<ContentGuardConfig> = Object.freeze({
  enabled: false,
  pii: false,
  blockPatterns: [],
  redactPatterns: [],
  blockRegex: [],
  redactRegex: [],
  allowLocalBisect: false,
})

const CONTENT_GUARD_ALLOWED_KEYS = new Set([
  'enabled',
  'pii',
  'blockPatterns',
  'redactPatterns',
  'blockRegex',
  'redactRegex',
  'allowLocalBisect',
])

export interface Config {
  /** Master switch for runtime governance hooks. */
  enabled: boolean
  /** Root session token ceiling triggering proactive prune + compaction (0 disables). */
  maxContextTokens: number
  /** Recent surface token budget preserved when compacting a root session. */
  retainRecentTokens: number
  /** Subagent session token ceiling triggering proactive prune + compaction (0 disables). */
  subagentMaxContextTokens: number
  /** Recent surface token budget preserved when compacting a subagent session. */
  subagentRetainRecentTokens: number
  /** Maximum inline Unicode code points per tool result before slicing/spilling (0 disables). */
  maxToolResultChars: number
  /** Leading Unicode code points retained when slicing an oversized tool result. */
  toolResultHeadChars: number
  /** Trailing Unicode code points retained when slicing an oversized tool result. */
  toolResultTailChars: number
  /** Dedicated inline Unicode char ceiling for `read` tool results before head+tail slicing & spill (0 disables). */
  maxReadToolResultChars: number
  /** Deduplicate identical re-reads of unmodified files (>=4K chars) within the same session. */
  deduplicateReads: boolean
  /** Tool names exempted from post-execute inline slicing. */
  exemptTools: string[]
  /** Reasoning effort cap applied when a subagent requests max/xhigh ('inherit' leaves untouched). */
  subagentReasoningEffort: EffortOverride
  /** Consecutive steps in one root turn after which 'max' steps down (0 disables). */
  stepDownAfterSteps: number
  /** Target reasoning effort after stepDownAfterSteps in a root turn. */
  stepDownReasoningEffort: EffortOverride
  /** Per-turn step threshold that appends a one-time tail convergence nudge (0 disables). */
  warnTurnSteps: number
  /** Hard per-turn step ceiling that halts runaway loops while preserving queued inbox (0 disables). */
  maxTurnSteps: number
  /** Subagent-specific per-turn step threshold for convergence nudge (0 disables). */
  subagentWarnTurnSteps: number
  /** Subagent-specific hard per-turn step ceiling (0 disables). */
  subagentMaxTurnSteps: number
  /** Recent assistant steps whose tool/result images are retained before offloading stale images (0 disables). */
  retainImageSteps: number
  /** Automatically defer overlapping Tool-Plane dedup/slicing when dsh-token-stride is installed. */
  cooperateWithTokenStride: boolean
  /** Relative drop in cacheReadTokens (0 < r <= 1) counted as a KV cache drop event. */
  cacheDropRatioThreshold: number
  /** Minimum prior-step cacheReadTokens required before evaluating cache drops. */
  cacheDropMinBaselineTokens: number
  /** Maximum active/recent session telemetry records retained in memory (LRU bound). */
  maxTrackedSessions: number
  /** Path to append-only JSONL savings ledger ('' uses $DSH_HOME/data/token-governor/ledger.jsonl; 'off' disables). */
  ledgerPath: string
  /** Reference USD price per 1M uncached input tokens for BI cost estimation. */
  pricingUncachedInputPerM: number
  /** Reference USD price per 1M cached input read tokens for BI cost estimation. */
  pricingCacheReadPerM: number
  /** Reference USD price per 1M output tokens for BI cost estimation. */
  pricingOutputPerM: number
  /** USD to CNY exchange rate used in dual-currency BI reports. */
  usdToCnyRate: number
  /** Spill re-read ratio threshold above which per-tool inline cap auto-relaxes (0 disables). */
  adaptiveSpillReReadRate: number
  /** Default display language for the built-in BI dashboard ('auto' follows host/browser locale). */
  dashboardDefaultLocale: DashboardLocale
  /** Default rows per page in the BI dashboard session table (5-100). */
  dashboardPageSize: number
  /** Full-Power ("满血模式") policy: 'auto' detects prompt intent & /token-guard turbo, 'on' enables globally, 'off' disables auto-activation. */
  fullPowerMode: FullPowerMode
  /** Ask user permission via native option card before enabling Agent Team Mode on complex multi-module prompts. */
  autoPromptTeamMode: boolean
  /** Optional pre-flight content safety guard, tool-output redaction, and stop-retry policy (default off). */
  contentGuard?: ContentGuardConfig | undefined
}

export const DEFAULT_EXEMPT_TOOLS = ['todowrite', 'todoread', 'task', 'skill', 'ask_user'] as const

export const Config: Schema<Partial<Config>, Config> = Schema.object({
  enabled: Schema.boolean().default(true).description('启用会话上下文水位压缩、大输出落盘与推理分级治理。'),
  maxContextTokens: Schema.natural().default(180_000).description('主会话触发主动裁剪/压缩的绝对 Token 水位上限（0 为关闭）。'),
  retainRecentTokens: Schema.natural().default(48_000).description('主会话主动压缩时保留的最近上下文 Token 预算。'),
  subagentMaxContextTokens: Schema.natural().default(110_000).description('子代理（Subagent）触发主动裁剪/压缩的绝对 Token 水位上限（0 为关闭）。'),
  subagentRetainRecentTokens: Schema.natural().default(32_000).description('子代理主动压缩时保留的最近上下文 Token 预算。'),
  maxToolResultChars: Schema.natural().default(20_000).description('单次工具返回允许内联的最大 Unicode 字符数，超出将落盘并截断（0 为关闭）。'),
  toolResultHeadChars: Schema.natural().default(12_000).description('超大工具返回截断时保留的头部字符数。'),
  toolResultTailChars: Schema.natural().default(4_000).description('超大工具返回截断时保留的尾部字符数。'),
  maxReadToolResultChars: Schema.natural().default(24_000).description('read 工具单次返回允许内联的最大 Unicode 字符数，超出将头尾切片并落盘提示按行精读（0 为不限）。'),
  deduplicateReads: Schema.boolean().default(true).description('同一会话内重复 read 同一未变更大文件时自动折叠为轻量引用（编辑/写入/压缩后自动失效）。'),
  exemptTools: Schema.array(Schema.string()).default([...DEFAULT_EXEMPT_TOOLS]).description('免除单次返回长度截断的工具名称列表。'),
  subagentReasoningEffort: Schema.union(EFFORT_OVERRIDES).default('medium').description('子代理请求 max/xhigh 推理强度时的降档上限（inherit 为不干预）。'),
  stepDownAfterSteps: Schema.natural().default(18).description('主会话单轮连续执行超过该步数后自动将 max 推理降档一次（默认 18，填 0 关闭）。'),
  stepDownReasoningEffort: Schema.union(EFFORT_OVERRIDES).default('high').description('主会话单轮长循环触发降档后的目标推理强度。'),
  warnTurnSteps: Schema.natural().default(40).description('主会话单轮步数达到该值时在历史尾部注入一次轻量收敛提示（0 为关闭）。'),
  maxTurnSteps: Schema.natural().default(120).description('主会话单轮硬熔断步数上限，防止无限死循环并保留待办队列（0 为关闭）。'),
  subagentWarnTurnSteps: Schema.natural().default(25).description('子代理单轮步数达到该值时注入一次轻量收敛提示（0 为关闭）。'),
  subagentMaxTurnSteps: Schema.natural().default(60).description('子代理单轮硬熔断步数上限，防止单子代理长尾空转拖慢整棵任务树（0 为关闭）。'),
  retainImageSteps: Schema.natural().default(4).description('高水位裁剪时保留最近多少步的图片结果，更早的历史图片将卸载为轻量占位提示（0 为关闭图片卸载）。'),
  cooperateWithTokenStride: Schema.boolean().default(true).description('检测到宿主机已安装 dsh-token-stride 时自动进入零冲突协同模式（退让 read 去重并将大输出切片降级为 40K 兜底网）。'),
  cacheDropRatioThreshold: Schema.number().min(0.05).max(1).default(0.3).description('判定 KV 缓存发生断崖跌落的相对跌幅比例（默认 0.3 即跌落超 30%）。'),
  cacheDropMinBaselineTokens: Schema.natural().default(16_384).description('判定 KV 缓存跌落所需的上一轮最小已缓存 Token 基线。'),
  maxTrackedSessions: Schema.natural().min(8).max(4096).default(256).description('内存中最多保留的会话遥测条目数（LRU 硬上限，防长驻内存增长）。'),
  ledgerPath: Schema.string().default('').description('跨会话持久化节省账本 JSONL 路径（留空默认写入 $DSH_HOME/data/token-governor/ledger.jsonl，填 off 关闭持久化）。'),
  pricingUncachedInputPerM: Schema.number().min(0).default(0.28).description('BI 成本估算参考单价：每百万未命中缓存输入 Token（USD）。'),
  pricingCacheReadPerM: Schema.number().min(0).default(0.028).description('BI 成本估算参考单价：每百万命中缓存输入 Token（USD）。'),
  pricingOutputPerM: Schema.number().min(0).default(0.42).description('BI 成本估算参考单价：每百万输出 Token（USD）。'),
  usdToCnyRate: Schema.number().min(0.1).default(7.2).description('BI 报表双币种换算汇率（USD → CNY）。'),
  adaptiveSpillReReadRate: Schema.number().min(0).max(1).default(0.3).description('落盘回读率自适应阈值：某工具截断落盘后被模型回读比例超过该值（默认 0.3 即 30%）时自动放宽该工具内联上限（0 为关闭）。'),
  dashboardDefaultLocale: Schema.union(DASHBOARD_LOCALES).default('auto').description('内置 BI 看板默认语言（auto 跟随系统/浏览器语言，可选 zh / en，支持看板内一键实时切换）。'),
  dashboardPageSize: Schema.natural().min(5).max(100).default(20).description('内置 BI 看板会话列表默认每页显示条数（5–100，支持在看板内切换 10/20/50/100）。'),
  fullPowerMode: Schema.union(FULL_POWER_MODES).default('auto').description('满血模式策略：auto 根据用户提示词（如“满血模式 / 无限token / 极致质量”）或 /token-guard turbo 自动切换，on 全局启用，off 关闭自动触发。'),
  autoPromptTeamMode: Schema.boolean().default(true).description('检测到多模块并行任务且团队模式未开启时，通过原生选项卡片向用户申请开启权限（附高 Token 消耗警示）。'),
  contentGuard: Schema.object({
    enabled: Schema.boolean().default(false).description('启用输入前检、工具输出脱敏、敏感词拒绝止重试与 /token-guard sanitize（默认关闭）。'),
    pii: Schema.boolean().default(false).description('启用保守内置邮箱与手机号脱敏规则（默认关闭）。'),
    blockPatterns: Schema.array(Schema.string()).default([]).description('硬阻断字面量列表（区分大小写，不回显命中原文）。'),
    redactPatterns: Schema.array(Schema.string()).default([]).description('工具结果脱敏字面量列表（替换为 [REDACTED]）。'),
    blockRegex: Schema.array(Schema.string()).default([]).description('硬阻断受限有限宽度正则列表（禁止分组/断言/无界量词）。'),
    redactRegex: Schema.array(Schema.string()).default([]).description('工具结果脱敏受限有限宽度正则列表。'),
    allowLocalBisect: Schema.boolean().default(false).description('允许显式确认后的纯本地有界二分定位（零网络请求，默认关闭）。'),
  }).default({
    enabled: false,
    pii: false,
    blockPatterns: [],
    redactPatterns: [],
    blockRegex: [],
    redactRegex: [],
    allowLocalBisect: false,
  }).description('上游敏感词/内容安全前置阻断、脱敏止损与历史净化策略。'),
}) as unknown as Schema<Partial<Config>, Config>

/** Fail fast at plugin mount when cross-field budget relationships are contradictory. */
export function assertValidConfig(config: Config): void {
  if (config.maxContextTokens > 0 && config.retainRecentTokens >= config.maxContextTokens) {
    throw new RangeError(
      `dsh-token-governor: retainRecentTokens (${config.retainRecentTokens}) must be strictly less than maxContextTokens (${config.maxContextTokens})`,
    )
  }
  if (config.subagentMaxContextTokens > 0 && config.subagentRetainRecentTokens >= config.subagentMaxContextTokens) {
    throw new RangeError(
      `dsh-token-governor: subagentRetainRecentTokens (${config.subagentRetainRecentTokens}) must be strictly less than subagentMaxContextTokens (${config.subagentMaxContextTokens})`,
    )
  }
  if (config.maxToolResultChars > 0 && config.toolResultHeadChars + config.toolResultTailChars >= config.maxToolResultChars) {
    throw new RangeError(
      `dsh-token-governor: toolResultHeadChars (${config.toolResultHeadChars}) + toolResultTailChars (${config.toolResultTailChars}) must be strictly less than maxToolResultChars (${config.maxToolResultChars})`,
    )
  }
  if (config.maxTurnSteps > 0 && config.warnTurnSteps > config.maxTurnSteps) {
    throw new RangeError(
      `dsh-token-governor: warnTurnSteps (${config.warnTurnSteps}) cannot exceed maxTurnSteps (${config.maxTurnSteps})`,
    )
  }
  if (config.subagentMaxTurnSteps > 0 && config.subagentWarnTurnSteps > config.subagentMaxTurnSteps) {
    throw new RangeError(
      `dsh-token-governor: subagentWarnTurnSteps (${config.subagentWarnTurnSteps}) cannot exceed subagentMaxTurnSteps (${config.subagentMaxTurnSteps})`,
    )
  }
  if (config.contentGuard !== undefined) {
    if (typeof config.contentGuard !== 'object' || config.contentGuard === null || Array.isArray(config.contentGuard)) {
      throw new RangeError('dsh-token-governor: contentGuard must be an object')
    }
    for (const key of Object.keys(config.contentGuard)) {
      if (!CONTENT_GUARD_ALLOWED_KEYS.has(key)) {
        throw new RangeError(`dsh-token-governor: unknown contentGuard option "${key}"`)
      }
    }
    const cg = config.contentGuard
    for (const bKey of ['enabled', 'pii', 'allowLocalBisect'] as const) {
      if (typeof cg[bKey] !== 'boolean') {
        throw new RangeError(`dsh-token-governor: contentGuard.${bKey} must be a boolean`)
      }
    }
    for (const aKey of ['blockPatterns', 'redactPatterns', 'blockRegex', 'redactRegex'] as const) {
      const arr = cg[aKey]
      if (!Array.isArray(arr) || arr.some((item) => typeof item !== 'string')) {
        throw new RangeError(`dsh-token-governor: contentGuard.${aKey} must be a string array`)
      }
    }
    if (config.enabled && cg.enabled) {
      compileContentGuardRules(cg)
    }
  }
}

export function resolveContentGuardConfig(config: Config): ContentGuardConfig {
  const cg = config.contentGuard
  if (cg === undefined) {
    return {
      ...DEFAULT_CONTENT_GUARD_CONFIG,
      blockPatterns: [],
      redactPatterns: [],
      blockRegex: [],
      redactRegex: [],
    }
  }
  return {
    enabled: cg.enabled,
    pii: cg.pii,
    blockPatterns: [...cg.blockPatterns],
    redactPatterns: [...cg.redactPatterns],
    blockRegex: [...cg.blockRegex],
    redactRegex: [...cg.redactRegex],
    allowLocalBisect: cg.allowLocalBisect,
  }
}
