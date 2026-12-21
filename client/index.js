// dsh-token-governor browser half: renders the live, bilingual (ZH/EN),
// paginated & scrollable Token Governance BI Dashboard directly inside
// DeepSeek Harness Desktop/Web's built-in Plugin Settings page.
window.__ModuleLoader__.load({
  id: 'dsh-token-governor',
  factory: (require) => {
    const module = { exports: {} }
    const { createElement: h, useState, useEffect, useMemo, useCallback, useRef } = require('react')

    const PACKAGE = 'dsh-token-governor'
    const PLUGIN_ID = 'context-governor'
    const NS = 'dsh-token-governor'
    const STORAGE_LANG_KEY = 'dsh-tg-locale'

    const I18N = {
      zh: {
        navLabel: 'Token 治理看板',
        title: 'Token 治理与 BI 节省看板',
        subtitle: '扫描 {files} 份日志 · {sessions} 个活跃会话 · {calls} 次调用 · 账本 {ledger} 会话',
        refresh: '刷新数据',
        refreshing: '加载中…',
        openFull: '全屏看板',
        exportCsv: '导出 CSV',
        exportJson: '导出 JSON',
        langSwitch: 'EN',
        loading: '正在加载本机会话治理 BI 数据…',
        loadError: '加载 BI 数据失败：{error}',
        retry: '重试',
        kpiAvg: '单次调用均耗（治理前 → 后）',
        kpiP90: 'P90 上下文峰值窗口',
        kpiCache: 'KV 前缀缓存命中率',
        kpiSaved: '累计复利节省（Token / 金额）',
        baseline: '基线',
        delta: '变化',
        shift: '变动',
        estSaved: '已省',
        totalSpend: '累计实耗花费',
        healthSpill: '落盘回读率',
        healthHealthy: '健康',
        healthRelaxed: '已自适应放宽',
        healthRelaxCount: '{n} 次自动放宽',
        healthSubagent: '子代理占比',
        healthDays: '统计天数',
        healthDaysVal: '{n} 天',
        healthCoop: '运行模式',
        coopStride: '协同 (Token Stride)',
        coopStandalone: '独立全量',
        breakdownTitle: '各治理机制复利节省拆解',
        trendTitle: '近 30 天每日单次均耗与 KV 缓存命中趋势',
        legBase: '基线均耗',
        legGov: '治理后均耗',
        legCache: '缓存命中%',
        trendEmpty: '暂无每日趋势数据。',
        mechInline: '大输出语义切片落盘',
        mechPrune: '旧工具结果主动裁剪',
        mechCompact: '高水位早期压缩',
        mechReason: '子代理推理强度分级',
        tableTitle: '高消耗会话明细（支持吸顶滚动与分页）',
        searchPlaceholder: '搜索会话名称 / 项目目录 / ID…',
        filterAll: '全部状态',
        filterGov: '仅已治理',
        filterBase: '仅基线',
        roleAll: '全部角色',
        roleRoot: '主会话',
        roleSub: '子代理',
        perPage: '每页 {n} 条',
        colSession: '会话名称',
        colDate: '最近活动',
        colStatus: '状态',
        colRole: '角色',
        colCalls: '调用',
        colTotal: '总 Token',
        colAvg: '均耗/次',
        colPeak: '峰值',
        colCache: '缓存%',
        colReread: '回读',
        colSaved: '已节省',
        colCost: '实耗费用',
        savePrefix: '省',
        spendPrefix: '耗',
        rereadTip: '落盘后模型回读次数 / 落盘总次数（越低说明切片摘要越精准）',
        spendTip: '本会话实际 API 估算花费：¥{cny} (${usd})',
        savedTip: '本会话插件拦截节省：{tok} tok，约省 ¥{cny} (${usd})',
        badgeGov: '已治理',
        badgeBase: '基线',
        badgeSub: '子代理',
        badgeRoot: '主会话',
        emptyRows: '暂无匹配的会话记录。',
        pageInfo: '第 {page} / {pages} 页 · 共 {total} 条（当前展示 {from}–{to}）',
        first: '首页',
        prev: '上一页',
        next: '下一页',
        last: '末页',
        pricingNote: '参考单价：未命中 ${uncached}/M · 缓存命中 ${cache}/M · 输出 ${out}/M（1 USD = ¥{rate}）。绿字「省」= 插件拦截节省估算；灰字「耗」= 该会话实际消耗估算。',
      },
      en: {
        navLabel: 'Token Governor',
        title: 'Token Governance & BI Savings Dashboard',
        subtitle: '{files} logs scanned · {sessions} active sessions · {calls} calls · {ledger} ledger sessions',
        refresh: 'Refresh',
        refreshing: 'Loading…',
        openFull: 'Full Screen',
        exportCsv: 'Export CSV',
        exportJson: 'Export JSON',
        langSwitch: '中文',
        loading: 'Loading local session governance BI analytics…',
        loadError: 'Failed to load BI summary: {error}',
        retry: 'Retry',
        kpiAvg: 'Avg Tokens / Call (Before → After)',
        kpiP90: 'P90 Peak Context Window',
        kpiCache: 'KV Prefix Cache Hit Rate',
        kpiSaved: 'Cumulative Savings (Tokens & Value)',
        baseline: 'Baseline',
        delta: 'Delta',
        shift: 'Shift',
        estSaved: 'Saved',
        totalSpend: 'Actual spend',
        healthSpill: 'Spill Re-read Rate',
        healthHealthy: 'Healthy',
        healthRelaxed: 'Auto-Relaxed',
        healthRelaxCount: '{n} auto-relaxed',
        healthSubagent: 'Subagent Share',
        healthDays: 'Active Days',
        healthDaysVal: '{n}d',
        healthCoop: 'Mode',
        coopStride: 'Co-op (Token Stride)',
        coopStandalone: 'Standalone',
        breakdownTitle: 'Compounded Savings Breakdown by Mechanism',
        trendTitle: '30-Day Daily Avg Tokens/Call & KV Cache Trend',
        legBase: 'Baseline Avg',
        legGov: 'Governed Avg',
        legCache: 'KV Cache %',
        trendEmpty: 'No daily trend data yet.',
        mechInline: 'Semantic Tool-Output Slicing',
        mechPrune: 'Proactive Tool-Result Prune',
        mechCompact: 'Watermark Early Compaction',
        mechReason: 'Adaptive Reasoning Tiering',
        tableTitle: 'Top Sessions (Sticky Scroll & Paginated)',
        searchPlaceholder: 'Search session title, project, or ID…',
        filterAll: 'All status',
        filterGov: 'Governed only',
        filterBase: 'Baseline only',
        roleAll: 'All roles',
        roleRoot: 'Root only',
        roleSub: 'Subagent only',
        perPage: '{n} / page',
        colSession: 'Session Name',
        colDate: 'Last Active',
        colStatus: 'Status',
        colRole: 'Role',
        colCalls: 'Calls',
        colTotal: 'Total Tok',
        colAvg: 'Avg/Call',
        colPeak: 'Peak',
        colCache: 'Cache%',
        colReread: 'Re-read',
        colSaved: 'Saved',
        colCost: 'Actual Spend',
        savePrefix: 'Save',
        spendPrefix: 'Spend',
        rereadTip: 'Spill re-reads / total spilled tool outputs (lower means summaries stayed self-sufficient)',
        spendTip: 'Actual est. API spend for this session: ¥{cny} (${usd})',
        savedTip: 'Est. savings from governor in this session: {tok} tok (¥{cny} / ${usd})',
        badgeGov: 'Governed',
        badgeBase: 'Baseline',
        badgeSub: 'Subagent',
        badgeRoot: 'Root',
        emptyRows: 'No matching session rows.',
        pageInfo: 'Page {page} of {pages} · {total} sessions (showing {from}–{to})',
        first: 'First',
        prev: 'Prev',
        next: 'Next',
        last: 'Last',
        pricingNote: 'Ref. pricing: ${uncached}/M uncached · ${cache}/M cache read · ${out}/M output (1 USD = ¥{rate}). Green "Save" = est. governor savings; Neutral "Spend" = actual est. session API cost.',
      },
    }

    function fmt(template, vars) {
      return String(template).replace(/\{(\w+)\}/g, (_, k) => (vars && vars[k] !== undefined ? String(vars[k]) : ''))
    }

    function fmtCompact(n) {
      const v = Number(n) || 0
      if (v >= 1e9) return `${(v / 1e9).toFixed(2)}B`
      if (v >= 1e6) return `${(v / 1e6).toFixed(2)}M`
      if (v >= 1e3) return `${(v / 1e3).toFixed(1)}K`
      return String(Math.round(v))
    }

    function fmtLocalDateTime(ms) {
      if (!Number.isFinite(ms) || ms <= 0) return ''
      const d = new Date(ms)
      const p = (v) => String(v).padStart(2, '0')
      return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
    }

    function DailyTrendChart({ daily, dict }) {
      const recent = Array.isArray(daily) ? daily.slice(-30) : []
      if (recent.length === 0) {
        return h('div', { style: { padding: '18px 0', textAlign: 'center', fontSize: 12, color: TEXT_MUT } }, dict.trendEmpty)
      }
      const W = 560, H = 160, padL = 46, padR = 38, padT = 14, padB = 24
      const plotW = W - padL - padR, plotH = H - padT - padB
      const maxAvg = Math.max(10_000, ...recent.map((d) => d.avgTokensPerCall || 0))
      const xAt = (i) => padL + (recent.length === 1 ? plotW / 2 : (i / (recent.length - 1)) * plotW)
      const yAvg = (v) => padT + plotH - (Math.min(maxAvg, v || 0) / maxAvg) * plotH
      const yPct = (v) => padT + plotH - (Math.min(100, Math.max(0, v || 0)) / 100) * plotH
      const avgPts = recent.map((d, i) => `${xAt(i).toFixed(1)},${yAvg(d.avgTokensPerCall).toFixed(1)}`).join(' ')
      const cachePts = recent.map((d, i) => `${xAt(i).toFixed(1)},${yPct(d.cacheHitRate).toFixed(1)}`).join(' ')
      const xStep = Math.max(1, Math.ceil(recent.length / 6))
      return h('div', null,
        h('svg', { viewBox: `0 0 ${W} ${H}`, style: { width: '100%', height: 'auto', display: 'block' }, role: 'img', 'aria-label': dict.trendTitle },
          [0, 0.5, 1].map((t) => {
            const y = (padT + plotH * (1 - t)).toFixed(1)
            return h('g', { key: t },
              h('line', { x1: padL, y1: y, x2: W - padR, y2: y, stroke: STROKE, strokeWidth: 1 }),
              h('text', { x: padL - 6, y: Number(y) + 3, textAnchor: 'end', fill: TEXT_MUT, fontSize: 10 }, fmtCompact(maxAvg * t)),
              h('text', { x: W - padR + 5, y: Number(y) + 3, textAnchor: 'start', fill: TEXT_MUT, fontSize: 10 }, `${Math.round(t * 100)}%`),
            )
          }),
          h('polyline', { fill: 'none', stroke: ACCENT_INFO, strokeWidth: 2, points: avgPts }),
          h('polyline', { fill: 'none', stroke: ACCENT_WARN, strokeWidth: 1.6, strokeDasharray: '4 3', points: cachePts }),
          recent.map((d, i) =>
            h('circle', {
              key: d.date,
              cx: xAt(i).toFixed(1),
              cy: yAvg(d.avgTokensPerCall).toFixed(1),
              r: 3.2,
              fill: d.governedSessions > 0 ? ACCENT_GOOD : ACCENT_INFO,
            }, h('title', null, `${d.date} · Avg ${fmtCompact(d.avgTokensPerCall)} · Cache ${d.cacheHitRate}% · Calls ${d.calls}`)),
          ),
          recent.map((d, i) => (i % xStep === 0 || i === recent.length - 1)
            ? h('text', { key: `x-${d.date}`, x: xAt(i).toFixed(1), y: H - 6, textAnchor: 'middle', fill: TEXT_MUT, fontSize: 10 }, d.date.slice(5))
            : null),
        ),
        h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 12, fontSize: 11, color: TEXT_MUT, marginTop: 6 } },
          h('span', null, h('i', { style: { display: 'inline-block', width: 8, height: 8, borderRadius: '50%', background: ACCENT_INFO, marginRight: 4 } }), dict.legBase),
          h('span', null, h('i', { style: { display: 'inline-block', width: 8, height: 8, borderRadius: '50%', background: ACCENT_GOOD, marginRight: 4 } }), dict.legGov),
          h('span', null, h('i', { style: { display: 'inline-block', width: 8, height: 8, borderRadius: '50%', background: ACCENT_WARN, marginRight: 4 } }), dict.legCache),
        ),
      )
    }

    function resolveInitialLang(defaultLocale) {
      try {
        const saved = window.localStorage?.getItem(STORAGE_LANG_KEY)
        if (saved === 'zh' || saved === 'en') return saved
      } catch {
        // Ignore restricted storage.
      }
      if (defaultLocale === 'zh' || defaultLocale === 'en') return defaultLocale
      const nav = (typeof navigator !== 'undefined' && navigator.language) ? navigator.language.toLowerCase() : 'en'
      return nav.startsWith('zh') ? 'zh' : 'en'
    }

    const endpoint = (rel) => {
      try {
        return new URL(rel, document.baseURI).toString()
      } catch {
        return `/${rel.replace(/^\/+/, '')}`
      }
    }

    function downloadBlob(filename, mime, text) {
      const a = document.createElement('a')
      a.href = URL.createObjectURL(new Blob([text], { type: mime }))
      a.download = filename
      a.click()
      setTimeout(() => URL.revokeObjectURL(a.href), 1000)
    }

    async function exportReportCsv(report) {
      try {
        const res = await fetch(endpoint('api/dsh-token-governor?format=csv'), { credentials: 'same-origin', cache: 'no-store' })
        if (res.ok) {
          const text = await res.text()
          downloadBlob('dsh-token-governor-bi.csv', 'text/csv;charset=utf-8', text.startsWith('\uFEFF') ? text : `\uFEFF${text}`)
          return
        }
      } catch {
        // Fall back to client-side CSV serialization if offline.
      }
      const cols = [
        'sessionId', 'sessionTitle', 'date', 'governed', 'isSubagent', 'workspace', 'calls', 'totalTokens',
        'avgTokensPerCall', 'peakPromptTokens', 'cacheHitRate', 'spilledResults',
        'spillReReads', 'adaptiveRelaxations', 'imagesOffloaded', 'llmRetries', 'compoundedTokensSaved', 'estSavedUsd', 'estSavedCny', 'estCostUsd', 'estCostCny',
      ]
      const rows = Array.isArray(report?.topSessions) ? report.topSessions : []
      const csv = `\uFEFF${[cols.join(',')]
        .concat(
          rows.map((r) =>
            cols
              .map((c) => {
                let s = String(r[c] ?? '')
                if (/^[\t\r\n]|^\s*[=+\-@]/.test(s)) s = `'${s}`
                return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
              })
              .join(','),
          ),
        )
        .join('\r\n')}\r\n`
      downloadBlob('dsh-token-governor-bi.csv', 'text/csv;charset=utf-8', csv)
    }

    // Real DSH Desktop light/dark theme tokens (--dsw-alias-* verified from shipped DSH 0.3 themes)
    const BG_BASE = 'var(--dsw-alias-bg-base, var(--dsw-alias-bg-layer-1, transparent))'
    const BG_CARD = 'var(--dsw-alias-bg-layer-2, var(--dsw-alias-settings-card-fill, var(--dsw-alias-bg-secondary, rgba(127,127,127,0.06))))'
    const BG_ELEVATED = 'var(--dsw-alias-bg-layer-3, var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-secondary, rgba(127,127,127,0.09))))'
    const STROKE = 'var(--dsw-alias-border-l2, var(--dsw-alias-border-l1, rgba(148,163,184,0.24)))'
    const TEXT_PRI = 'var(--dsw-alias-label-primary, inherit)'
    const TEXT_SEC = 'var(--dsw-alias-label-secondary, var(--dsw-alias-text-secondary, inherit))'
    const TEXT_MUT = 'var(--dsw-alias-label-tertiary, #64748b)'
    const ACCENT_GOOD = 'var(--dsw-alias-state-success-primary, #10b981)'
    const ACCENT_INFO = 'var(--dsw-alias-state-business-primary, var(--dsw-alias-brand-primary, #3b82f6))'
    const ACCENT_WARN = 'var(--dsw-alias-state-warn-primary, #f59e0b)'
    const RADIUS = 'var(--dsw-radius-lg, 10px)'

    const SCOPED_CSS = `
.dsh-tg-root{color:${TEXT_PRI};width:100%;min-width:0;box-sizing:border-box;display:flex;flex-direction:column;gap:14px;padding:16px;border-radius:${RADIUS};border:1px solid ${STROKE};background:${BG_CARD};font-family:inherit}
.dsh-tg-root *{box-sizing:border-box}
.dsh-tg-btn{background:${BG_ELEVATED};color:${TEXT_PRI};border:1px solid ${STROKE};border-radius:7px;padding:5px 10px;font-size:12px;cursor:pointer;font-weight:500;transition:border-color 150ms ease,background-color 150ms ease,opacity 150ms ease}
.dsh-tg-btn:hover:not(:disabled){border-color:${ACCENT_GOOD};background:var(--dsw-alias-interactive-bg-hover,${BG_ELEVATED})}
.dsh-tg-btn:focus-visible,.dsh-tg-input:focus-visible{outline:2px solid ${ACCENT_INFO};outline-offset:1px}
.dsh-tg-btn:disabled{opacity:.42;cursor:not-allowed}
.dsh-tg-btn-accent{border-color:${ACCENT_GOOD};color:${ACCENT_GOOD}}
.dsh-tg-input{background:${BG_BASE};color:${TEXT_PRI};border:1px solid ${STROKE};border-radius:7px;padding:6px 9px;font-size:12px}
.dsh-tg-input option{background:${BG_CARD};color:${TEXT_PRI}}
.dsh-tg-kpi{padding:12px 14px;border-radius:9px;border:1px solid ${STROKE};background:${BG_ELEVATED};transition:border-color 150ms ease}
.dsh-tg-kpi:hover{border-color:${ACCENT_INFO}}
.dsh-tg-table-wrap{max-height:360px;overflow:auto;border-radius:8px;border:1px solid ${STROKE};background:${BG_BASE}}
.dsh-tg-table{width:100%;border-collapse:collapse}
.dsh-tg-table thead th{position:sticky;top:0;z-index:2;background:${BG_ELEVATED};color:${TEXT_SEC};padding:8px 9px;border-bottom:1px solid ${STROKE};font-size:11.5px;font-weight:600;cursor:pointer;white-space:nowrap;user-select:none}
.dsh-tg-table tbody td{padding:7px 9px;border-bottom:1px solid ${STROKE};font-size:12px;white-space:nowrap;font-variant-numeric:tabular-nums;color:${TEXT_PRI}}
.dsh-tg-sess-title{font-weight:600;color:${TEXT_PRI};max-width:220px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dsh-tg-sess-meta{font-size:10.5px;color:${TEXT_MUT};max-width:220px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;margin-top:1px}
.dsh-tg-table tbody tr:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(148,163,184,0.08))}
@media (prefers-reduced-motion:reduce){.dsh-tg-btn,.dsh-tg-kpi{transition:none}}
`

    function EmbeddedBiDashboard() {
      const [report, setReport] = useState(null)
      const [loading, setLoading] = useState(true)
      const [error, setError] = useState(null)
      const [lang, setLang] = useState(() => resolveInitialLang('auto'))
      const [query, setQuery] = useState('')
      const [statusFilter, setStatusFilter] = useState('all')
      const [roleFilter, setRoleFilter] = useState('all')
      const [sortKey, setSortKey] = useState('totalTokens')
      const [sortAsc, setSortAsc] = useState(false)
      const [pageSize, setPageSize] = useState(20)
      const [page, setPage] = useState(1)
      const initializedFromConfig = useRef(false)

      const loadReport = useCallback(async () => {
        setLoading(true)
        setError(null)
        try {
          // Prefer official DSH 0.3 authenticated Fetch route (resolved via document.baseURI for subpath proxies & Desktop IPC),
          // falling back cleanly to direct webServer summary route on older hosts.
          let res
          try {
            res = await fetch(endpoint('api/dsh-token-governor'), {
              credentials: 'same-origin',
              headers: { accept: 'application/json' },
              cache: 'no-store',
            })
          } catch {
            res = undefined
          }
          if (!res || (!res.ok && res.status === 404)) {
            res = await fetch(endpoint('token-governor/api/summary'), {
              credentials: 'same-origin',
              headers: { accept: 'application/json' },
              cache: 'no-store',
            })
          }
          if (!res.ok) throw new Error(`HTTP ${res.status}`)
          const data = await res.json()
          setReport(data)
          if (data && data.uiConfig && !initializedFromConfig.current) {
            initializedFromConfig.current = true
            if (typeof data.uiConfig.pageSize === 'number' && data.uiConfig.pageSize >= 5) {
              setPageSize(data.uiConfig.pageSize)
            }
            setLang(() => resolveInitialLang(data.uiConfig.defaultLocale))
          }
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err))
        } finally {
          setLoading(false)
        }
      }, [])

      useEffect(() => {
        void loadReport()
      }, [loadReport])

      const toggleLang = () => {
        const next = lang === 'zh' ? 'en' : 'zh'
        setLang(next)
        try { window.localStorage?.setItem(STORAGE_LANG_KEY, next) } catch { /* ignore */ }
      }

      const dict = I18N[lang] || I18N.en

      const filteredRows = useMemo(() => {
        const rows = Array.isArray(report?.topSessions) ? report.topSessions : []
        const q = query.trim().toLowerCase()
        return rows
          .filter((r) => {
            if (statusFilter === 'governed' && !r.governed) return false
            if (statusFilter === 'baseline' && r.governed) return false
            if (roleFilter === 'subagent' && !r.isSubagent) return false
            if (roleFilter === 'root' && r.isSubagent) return false
            if (q && !`${r.sessionTitle || ''} ${r.sessionId} ${r.workspace || ''}`.toLowerCase().includes(q)) return false
            return true
          })
          .sort((a, b) => {
            const va = a[sortKey]
            const vb = b[sortKey]
            const cmp = typeof va === 'string' ? va.localeCompare(String(vb)) : (Number(va) || 0) - (Number(vb) || 0)
            return sortAsc ? cmp : -cmp
          })
      }, [report, query, statusFilter, roleFilter, sortKey, sortAsc])

      const totalPages = Math.max(1, Math.ceil(filteredRows.length / pageSize))
      const safePage = Math.min(page, totalPages)
      const startIdx = (safePage - 1) * pageSize
      const pageRows = filteredRows.slice(startIdx, startIdx + pageSize)

      const onSort = (key) => {
        if (sortKey === key) setSortAsc((a) => !a)
        else { setSortKey(key); setSortAsc(false) }
        setPage(1)
      }

      const btnStyle = undefined
      const inputStyle = undefined
      const wrapStyle = undefined

      const styleEl = h('style', { key: 'dsh-tg-style' }, SCOPED_CSS)

      const openFullHtml = async () => {
        const isHttp = typeof window !== 'undefined' && /^https?:$/i.test(window.location?.protocol || '')
        if (isHttp) {
          window.open(endpoint('api/dsh-token-governor?format=html'), '_blank', 'noopener,noreferrer')
          return
        }
        // In Electron Desktop (dsh-app: / file:), download the self-contained HTML so shell CSP & popup blockers never break it.
        try {
          const res = await fetch(endpoint('api/dsh-token-governor?format=html'), { credentials: 'same-origin', cache: 'no-store' })
          if (res.ok) {
            downloadBlob('dsh-token-governor-bi.html', 'text/html;charset=utf-8', await res.text())
          }
        } catch {
          // Ignore transient fetch failure.
        }
      }

      const header = h('div', { style: { display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', gap: 10 } },
        h('div', null,
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, fontSize: 15, fontWeight: 700, letterSpacing: '-0.01em' } },
            h('span', null, dict.title),
            report?.pluginVersion ? h('span', { style: { display: 'inline-block', padding: '1px 7px', borderRadius: 999, fontSize: 11, fontWeight: 600, background: 'rgba(59,130,246,0.16)', color: ACCENT_INFO } }, `v${report.pluginVersion}`) : null,
          ),
          report ? h('div', { style: { fontSize: 12, color: TEXT_MUT, marginTop: 2 } }, fmt(dict.subtitle, {
            files: (report.scannedFiles || 0).toLocaleString(),
            sessions: (report.overall?.sessions || 0).toLocaleString(),
            calls: (report.overall?.calls || 0).toLocaleString(),
            ledger: (report.ledgerSessions || 0).toLocaleString(),
          })) : null,
        ),
        h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 6 } },
          h('button', { type: 'button', className: 'dsh-tg-btn dsh-tg-btn-accent', onClick: toggleLang }, dict.langSwitch),
          h('button', { type: 'button', className: 'dsh-tg-btn', onClick: () => void loadReport(), disabled: loading }, loading ? dict.refreshing : dict.refresh),
          h('button', { type: 'button', className: 'dsh-tg-btn', onClick: () => void openFullHtml(), disabled: !report }, dict.openFull),
          h('button', { type: 'button', className: 'dsh-tg-btn', onClick: () => report && void exportReportCsv(report), disabled: !report }, dict.exportCsv),
          h('button', { type: 'button', className: 'dsh-tg-btn', onClick: () => report && downloadBlob('dsh-token-governor-bi.json', 'application/json;charset=utf-8', JSON.stringify(report, null, 2)), disabled: !report }, dict.exportJson),
        ),
      )

      if (loading && !report) {
        return h('section', { className: 'dsh-tg-root', style: wrapStyle }, styleEl, header, h('div', { style: { padding: '24px 0', textAlign: 'center', fontSize: 13, color: TEXT_MUT } }, dict.loading))
      }

      if (error && !report) {
        return h('section', { className: 'dsh-tg-root', style: wrapStyle },
          styleEl,
          header,
          h('div', { style: { padding: '16px', borderRadius: 8, border: '1px solid rgba(239,68,68,0.35)', color: 'var(--dsw-alias-state-error-primary, #ef4444)', fontSize: 13, display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', gap: 10 } },
            h('span', { style: { minWidth: 0, flex: '1 1 200px', overflowWrap: 'anywhere', wordBreak: 'break-word' } }, fmt(dict.loadError, { error })),
            h('button', { type: 'button', className: 'dsh-tg-btn', onClick: () => void loadReport() }, dict.retry),
          ),
        )
      }

      if (!report) {
        return h('section', { className: 'dsh-tg-root', style: wrapStyle }, styleEl, header, h('div', { style: { padding: '24px 0', textAlign: 'center', fontSize: 13, color: TEXT_MUT } }, dict.loading))
      }

      const overall = report.overall || {}
      const before = report.before || {}
      const after = report.after || {}
      const comp = report.comparison || {}
      const sb = report.savingsBreakdown || {}
      const hasAfter = (after.calls || 0) > 0

      const fmtDelta = (v, unit) => (v === null || v === undefined ? 'n/a' : `${v > 0 ? '+' : ''}${v}${unit}`)
      const avgVal = fmtCompact(hasAfter ? after.avgTokensPerCall : overall.avgTokensPerCall)
      const p90Val = fmtCompact(hasAfter ? after.p90PeakPrompt : overall.p90PeakPrompt)
      const cacheVal = `${Number(hasAfter ? after.cacheHitRate : overall.cacheHitRate || 0).toFixed(1)}%`
      const savedVal = fmtCompact(sb.totalCompoundedTokens || 0)
      const subShare = overall.sessions > 0 ? ((overall.subagentSessions / overall.sessions) * 100).toFixed(1) : '0.0'
      const spillRate = Number(after.spillReReadRate || 0)
      const spillHealthy = spillRate <= 30

      const kpiCard = (key, label, value, sub, accent) =>
        h('div', { key, className: 'dsh-tg-kpi' },
          h('div', { style: { fontSize: 11, color: TEXT_MUT, textTransform: 'uppercase', letterSpacing: '0.04em', fontWeight: 600 } }, label),
          h('div', { style: { fontSize: 22, fontWeight: 700, margin: '4px 0 3px', fontVariantNumeric: 'tabular-nums', color: accent || TEXT_PRI } }, value),
          h('div', { style: { fontSize: 11.5, color: TEXT_MUT } }, sub),
        )

      const kpiGrid = h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 10 } },
        kpiCard('avg', dict.kpiAvg, avgVal, `${dict.baseline}: ${fmtCompact(before.avgTokensPerCall)} · ${dict.delta}: ${fmtDelta(comp.avgTokensPerCallDeltaPct, '%')}`, ACCENT_GOOD),
        kpiCard('p90', dict.kpiP90, p90Val, `${dict.baseline}: ${fmtCompact(before.p90PeakPrompt)} · ${dict.delta}: ${fmtDelta(comp.p90PeakPromptDeltaPct, '%')}`, ACCENT_INFO),
        kpiCard('cache', dict.kpiCache, cacheVal, `${dict.baseline}: ${Number(before.cacheHitRate || 0).toFixed(1)}% · ${dict.shift}: ${fmtDelta(comp.cacheHitRateDeltaPp, 'pp')}`, ACCENT_WARN),
        kpiCard('saved', dict.kpiSaved, savedVal, h('span', null,
          h('strong', { style: { color: ACCENT_GOOD } }, `${dict.estSaved} ¥${Number(after.estSavedCny || 0).toFixed(2)} ($${Number(after.estSavedUsd || 0).toFixed(4)})`),
          ` · ${dict.totalSpend}: ¥${Number(overall.estCostCny || 0).toFixed(2)}`,
        ), '#8b5cf6'),
      )

      const pill = (text, bg, fg) => h('span', { style: { display: 'inline-block', padding: '2px 7px', borderRadius: 999, fontSize: 11, fontWeight: 600, background: bg, color: fg } }, text)

      const coop = report.runtimeDiagnostics?.coopMode
      const healthStrip = h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 14, alignItems: 'center', padding: '9px 12px', borderRadius: 8, border: `1px solid ${STROKE}`, fontSize: 12 } },
        h('span', null, `${dict.healthSpill}: `, h('strong', null, `${spillRate.toFixed(1)}% `), pill(spillHealthy ? dict.healthHealthy : dict.healthRelaxed, spillHealthy ? 'rgba(16,185,129,0.16)' : 'rgba(245,158,11,0.18)', spillHealthy ? '#10b981' : '#f59e0b'), ` · ${fmt(dict.healthRelaxCount, { n: after.adaptiveRelaxations || 0 })}`),
        h('span', { style: { color: TEXT_MUT } }, '|'),
        h('span', null, `${dict.healthSubagent}: `, h('strong', null, `${subShare}%`), ` (${overall.subagentSessions || 0}/${overall.sessions || 0})`),
        h('span', { style: { color: TEXT_MUT } }, '|'),
        h('span', null, `${dict.healthDays}: `, h('strong', null, fmt(dict.healthDaysVal, { n: (report.daily || []).length }))),
        coop ? h('span', { style: { color: TEXT_MUT } }, '|') : null,
        coop ? h('span', null, `${dict.healthCoop}: `, pill(coop.tokenStride ? dict.coopStride : dict.coopStandalone, coop.tokenStride ? 'rgba(59,130,246,0.16)' : 'rgba(16,185,129,0.16)', coop.tokenStride ? ACCENT_INFO : ACCENT_GOOD)) : null,
      )

      const totalBreak = Math.max(1, sb.totalCompoundedTokens || 0)
      const bars = [
        [dict.mechInline, sb.inlineSlicingTokens || 0, '#10b981'],
        [dict.mechPrune, sb.pruneTokens || 0, '#3b82f6'],
        [dict.mechCompact, sb.compactionTokens || 0, '#8b5cf6'],
        [dict.mechReason, sb.reasoningTieringEstTokens || 0, '#f59e0b'],
      ]
      const trendCard = h('div', { style: { padding: '12px 14px', borderRadius: 9, border: `1px solid ${STROKE}`, background: BG_ELEVATED } },
        h('div', { style: { fontSize: 13, fontWeight: 600, marginBottom: 8 } }, dict.trendTitle),
        h(DailyTrendChart, { daily: report.daily, dict }),
      )

      const breakdown = h('div', { style: { padding: '12px 14px', borderRadius: 9, border: `1px solid ${STROKE}` } },
        h('div', { style: { fontSize: 13, fontWeight: 600, marginBottom: 10 } }, dict.breakdownTitle),
        h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 10 } },
          bars.map(([label, val, color]) => {
            const pct = Math.min(100, (val / totalBreak) * 100)
            return h('div', { key: label },
              h('div', { style: { display: 'flex', justifyContent: 'space-between', fontSize: 12, marginBottom: 4 } },
                h('span', null, label),
                h('span', { style: { fontVariantNumeric: 'tabular-nums', color: TEXT_MUT } }, `${fmtCompact(val)} (${pct.toFixed(1)}%)`),
              ),
              h('div', { style: { height: 7, borderRadius: 999, background: STROKE, overflow: 'hidden' } },
                h('div', { style: { height: '100%', width: `${pct.toFixed(1)}%`, borderRadius: 999, background: color } }),
              ),
            )
          }),
        ),
        report.pricing ? h('div', { style: { fontSize: 11, color: TEXT_MUT, marginTop: 10 } }, fmt(dict.pricingNote, {
          uncached: report.pricing.uncachedInputPerM,
          cache: report.pricing.cacheReadPerM,
          out: report.pricing.outputPerM,
          rate: report.pricing.usdToCnyRate,
        })) : null,
      )

      const thStyle = (align) => ({ textAlign: align || 'left' })
      const tdStyle = (align) => ({ textAlign: align || 'left' })

      const cols = [
        ['sessionTitle', dict.colSession, 'left'],
        ['date', dict.colDate, 'left'],
        ['governed', dict.colStatus, 'left'],
        ['isSubagent', dict.colRole, 'left'],
        ['calls', dict.colCalls, 'right'],
        ['totalTokens', dict.colTotal, 'right'],
        ['avgTokensPerCall', dict.colAvg, 'right'],
        ['peakPromptTokens', dict.colPeak, 'right'],
        ['cacheHitRate', dict.colCache, 'right'],
        ['spillReReads', dict.colReread, 'right'],
        ['compoundedTokensSaved', dict.colSaved, 'right'],
        ['estCostCny', dict.colCost, 'right'],
      ]

      const tableSection = h('div', { style: { padding: '12px 14px', borderRadius: 9, border: `1px solid ${STROKE}` } },
        h('div', { style: { fontSize: 13, fontWeight: 600, marginBottom: 10 } }, dict.tableTitle),
        h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 8, marginBottom: 10, alignItems: 'center' } },
          h('input', {
            type: 'search',
            className: 'dsh-tg-input',
            value: query,
            placeholder: dict.searchPlaceholder,
            onChange: (e) => { setQuery(e.target.value); setPage(1) },
            style: { ...inputStyle, minWidth: 200, flex: '1 1 200px' },
          }),
          h('select', { className: 'dsh-tg-input', value: statusFilter, onChange: (e) => { setStatusFilter(e.target.value); setPage(1) } },
            h('option', { value: 'all' }, dict.filterAll),
            h('option', { value: 'governed' }, dict.filterGov),
            h('option', { value: 'baseline' }, dict.filterBase),
          ),
          h('select', { className: 'dsh-tg-input', value: roleFilter, onChange: (e) => { setRoleFilter(e.target.value); setPage(1) } },
            h('option', { value: 'all' }, dict.roleAll),
            h('option', { value: 'root' }, dict.roleRoot),
            h('option', { value: 'subagent' }, dict.roleSub),
          ),
          h('select', { className: 'dsh-tg-input', value: String(pageSize), onChange: (e) => { setPageSize(Number(e.target.value) || 20); setPage(1) } },
            Array.from(new Set([10, 20, 50, 100, pageSize])).sort((a, b) => a - b).map((n) => h('option', { key: n, value: String(n) }, fmt(dict.perPage, { n }))),
          ),
        ),
        h('div', { className: 'dsh-tg-table-wrap' },
          h('table', { className: 'dsh-tg-table' },
            h('thead', null,
              h('tr', null, cols.map(([k, label, align]) =>
                h('th', { key: k, style: thStyle(align), onClick: () => onSort(k) }, `${label}${sortKey === k ? (sortAsc ? ' ▲' : ' ▼') : ''}`),
              )),
            ),
            h('tbody', null,
              pageRows.length === 0
                ? h('tr', null, h('td', { colSpan: cols.length, style: { padding: 20, textAlign: 'center', color: TEXT_MUT, fontSize: 12 } }, dict.emptyRows))
                : pageRows.map((r) => {
                    const wsParts = String(r.workspace || '').split(/[\\/]+/).filter(Boolean)
                    const wsName = wsParts.length > 0 ? wsParts[wsParts.length - 1] : ''
                    const shortSid = String(r.sessionId || '').replace(/^session-/, '').slice(0, 8)
                    const sessTitle = r.sessionTitle || r.sessionId
                    const sessMeta = [wsName, shortSid].filter(Boolean).join(' · ')
                    const fullTip = [sessTitle, r.workspace, r.sessionId].filter(Boolean).join(' · ')
                    const savedTok = Number(r.compoundedTokensSaved || 0)
                    const savedCnyVal = Number(r.estSavedCny || 0)
                    const savedCny = savedCnyVal.toFixed(2)
                    const savedCnyDisp = savedCnyVal > 0 ? `¥${savedCny}` : '<¥0.01'
                    const savedUsd = Number(r.estSavedUsd || 0).toFixed(4)
                    const costCny = Number(r.estCostCny || 0).toFixed(2)
                    const costUsd = Number(r.estCostUsd || 0).toFixed(4)
                    return h('tr', { key: r.sessionId },
                      h('td', { style: { ...tdStyle('left'), whiteSpace: 'normal' }, title: fullTip },
                        h('div', { className: 'dsh-tg-sess-title' }, sessTitle),
                        h('div', { className: 'dsh-tg-sess-meta' }, sessMeta),
                      ),
                      h('td', { style: tdStyle('left'), title: fmtLocalDateTime(r.timestampMs) || r.date }, fmtLocalDateTime(r.timestampMs) || r.date),
                      h('td', { style: tdStyle('left') }, r.governed ? pill(dict.badgeGov, 'rgba(16,185,129,0.16)', '#10b981') : pill(dict.badgeBase, 'rgba(59,130,246,0.16)', '#3b82f6')),
                      h('td', { style: tdStyle('left') }, r.isSubagent ? dict.badgeSub : dict.badgeRoot),
                      h('td', { style: tdStyle('right') }, (r.calls || 0).toLocaleString()),
                      h('td', { style: tdStyle('right') }, fmtCompact(r.totalTokens)),
                      h('td', { style: tdStyle('right') }, fmtCompact(r.avgTokensPerCall)),
                      h('td', { style: tdStyle('right') }, fmtCompact(r.peakPromptTokens)),
                      h('td', { style: tdStyle('right') }, `${Number(r.cacheHitRate || 0).toFixed(1)}%`),
                      h('td', { style: tdStyle('right'), title: dict.rereadTip }, `${r.spillReReads || 0}/${r.spilledResults || 0}`),
                      savedTok > 0
                        ? h('td', { style: tdStyle('right'), title: fmt(dict.savedTip, { tok: savedTok.toLocaleString(), cny: savedCny, usd: savedUsd }) },
                            h('div', { style: { color: ACCENT_GOOD, fontWeight: 600 } }, `${dict.savePrefix} ${fmtCompact(savedTok)}`),
                            h('div', { style: { fontSize: 10.5, color: ACCENT_GOOD, opacity: 0.85 } }, `${dict.savePrefix} ${savedCnyDisp}`),
                          )
                        : h('td', { style: { ...tdStyle('right'), color: TEXT_MUT } }, '—'),
                      h('td', { style: { ...tdStyle('right'), color: TEXT_MUT }, title: fmt(dict.spendTip, { cny: costCny, usd: costUsd }) }, `${dict.spendPrefix} ¥${costCny}`),
                    )
                  }),
            ),
          ),
        ),
        h('div', { style: { display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', gap: 8, marginTop: 10, fontSize: 12, color: TEXT_MUT } },
          h('span', null, fmt(dict.pageInfo, {
            page: safePage,
            pages: totalPages,
            total: filteredRows.length,
            from: filteredRows.length === 0 ? 0 : startIdx + 1,
            to: Math.min(filteredRows.length, startIdx + pageSize),
          })),
          h('div', { style: { display: 'flex', gap: 6 } },
            h('button', { type: 'button', className: 'dsh-tg-btn', disabled: safePage <= 1, onClick: () => setPage(1) }, dict.first),
            h('button', { type: 'button', className: 'dsh-tg-btn', disabled: safePage <= 1, onClick: () => setPage((p) => Math.max(1, p - 1)) }, dict.prev),
            h('button', { type: 'button', className: 'dsh-tg-btn', disabled: safePage >= totalPages, onClick: () => setPage((p) => Math.min(totalPages, p + 1)) }, dict.next),
            h('button', { type: 'button', className: 'dsh-tg-btn', disabled: safePage >= totalPages, onClick: () => setPage(totalPages) }, dict.last),
          ),
        ),
      )

      return h('section', { className: 'dsh-tg-root', style: wrapStyle, 'data-dsh-token-governor-bi': '1' }, styleEl, header, kpiGrid, healthStrip, trendCard, breakdown, tableSection)
    }

    function NavIcon({ size, active }) {
      const edge = typeof size === 'number' ? size : 16
      return h('svg', {
        width: edge,
        height: edge,
        viewBox: '0 0 24 24',
        fill: 'none',
        'aria-hidden': true,
        style: { display: 'block', opacity: active === false ? 0.75 : 1 },
      },
        h('rect', { x: 3, y: 12, width: 4, height: 9, rx: 1, fill: 'currentColor' }),
        h('rect', { x: 10, y: 7, width: 4, height: 14, rx: 1, fill: 'currentColor' }),
        h('rect', { x: 17, y: 3, width: 4, height: 18, rx: 1, fill: 'currentColor' }),
      )
    }

    function matchesSubject(subject) {
      if (!subject || typeof subject !== 'object') return false
      return subject.pkg === PACKAGE || subject.id === PLUGIN_ID || subject.row?.name === PACKAGE
    }

    module.exports.name = PACKAGE
    module.exports.inject = ['slots', 'locale']
    module.exports.apply = function apply(ctx) {
      ctx.effect(() => ctx.locale.register(NS, { zh: I18N.zh, en: I18N.en }), 'dsh-token-governor: locale')
      const t = ctx.locale.bind(NS)

      // 1. Top-level built-in Settings sidebar tab ("Token 治理看板" / "Token Governor") + icon
      ctx.slots.inject('settings.section', () => {
        const disposers = [
          ctx.slots.register(
            {
              name: 'settings.section',
              id: PACKAGE,
              order: 40,
              label: () => t('navLabel'),
              locale: NS,
            },
            () => h(EmbeddedBiDashboard, null),
          ),
        ]
        try {
          const iconInject = ctx.slots.inject('settings.section.icon', () =>
            ctx.slots.register(
              { name: 'settings.section.icon', id: PACKAGE, locale: NS },
              (iconProps) => h(NavIcon, iconProps),
            ),
          )
          if (typeof iconInject === 'function') disposers.push(iconInject)
        } catch {
          // Older hosts without settings.section.icon still render the section label cleanly.
        }
        return () => {
          for (const d of disposers) {
            if (typeof d === 'function') d()
          }
        }
      })

      // 2. Also mount on the plugin's own detail page inside Settings -> Plugins
      ctx.slots.inject('plugins.detail.section', () =>
        ctx.slots.register(
          { name: 'plugins.detail.section', id: 'token-governor-bi-dashboard', locale: NS },
          ({ subject }) => (matchesSubject(subject) ? h(EmbeddedBiDashboard, null) : null),
        ),
      )
    }
    return module.exports
  },
})
