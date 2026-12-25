# dsh-token-governor

[![npm version](https://img.shields.io/npm/v/dsh-token-governor.svg)](https://www.npmjs.com/package/dsh-token-governor)
[![GitHub Repo](https://img.shields.io/badge/GitHub-HeZaoCha--DSH%2Fdsh--plugin--token--governor-181717?logo=github)](https://github.com/HeZaoCha-DSH/dsh-plugin-token-governor)
[![CNB Mirror](https://img.shields.io/badge/CNB%20%E5%9B%BD%E5%86%85%E9%AB%98%E9%80%9F%E4%BB%93-context--governor-0052D9)](https://cnb.cool/he.zaocha/Harness-Agent/context-governor)
[![License: MIT](https://img.shields.io/badge/License-MIT-10b981.svg)](https://github.com/HeZaoCha-DSH/dsh-plugin-token-governor/blob/main/LICENSE)

> **双仓同步开源 / Dual-Repository Open Source**
> - **GitHub (Global)**: https://github.com/HeZaoCha-DSH/dsh-plugin-token-governor
> - **CNB (国内高速镜像 & CI/CD)**: https://cnb.cool/he.zaocha/Harness-Agent/context-governor
> - **npm Package**: https://www.npmjs.com/package/dsh-token-governor
> - **DSH Plugin Market**: https://cnb.cool/he.zaocha/Harness-Agent/dsh-plugin-market

Open-source session context ceiling, semantic tool-result slicing & `read` deduplication, zero-LLM pruning, adaptive reasoning tiering, and built-in bilingual BI savings dashboard for **DeepSeek Harness (DSH) 0.3**.

面向 **DeepSeek Harness (DSH) 0.3** 的开源会话上下文与省 Token 治理插件：**零额外模型工具 Schema 开销（0 Prompt Token 膨胀）**，内置中英双语设置面板 BI 看板，跨平台纯 TypeScript ESM 实现。

## Why `dsh-token-governor`?

On 1M-context models, default compaction waits until ~800K tokens (`contextWindow × 0.8`), turning multi-step coding sessions into an $O(N^2)$ token snowball while large `run_code` / shell outputs sit permanently in history and `reasoningEffort: max` burns hidden CoT tokens on subagents and mechanical tail loops.

`dsh-token-governor` solves all four without registering a single model-facing tool:

1. **Discrete Watermark Compaction, Zero-LLM Pruning & Stale Image Offloading (`agent/pre-step`)**: Keeps **0 prefix mutations** below the ceiling (`180,000` tokens for root sessions, `110,000` for subagents) to preserve 98%+ KV cache hits. Once exceeded (evaluated via `Math.max(tokenMeter, lastPromptTokens)` so it works even without `tokenMeter`), runs built-in zero-LLM `compaction/prune` old-tool-result pruning + stale multimodal `image` offloading (`retainImageSteps: 4`) before invoking balanced `ctx.compaction.compactRegion` / `compactIfNeeded`.
2. **Tiered Tool-Result Slicing, `read` Deduplication & Adaptive Re-read Relaxation (`tools/post-execute`)**: Applies structure-aware head/tail slicing with diagnostic anchor preservation (`20,000` chars general / `24,000` chars for `read`), spills full output to `ctx.spillStore`, collapses identical unmodified `read` re-reads via SHA-256 (auto-invalidated on `edit`/`write`/`apply_patch`/compaction), and automatically relaxes per-tool inline caps if spill re-read rate exceeds `30%`.
3. **Adaptive Reasoning Tiering & Subagent Loop Guardrails (`agent.model.select`)**: Caps subagents from `max`/`xhigh` to `medium`, enforces dedicated subagent step budgets (`25` warn / `60` hard cap vs root `40` / `120`), and injects a one-time correction nudge after `>= 2` consecutive identical tool errors.
4. **Built-in Bilingual Desktop BI Dashboard & Zero-Conflict Co-op Mode**: Mounts a live ZH/EN Settings sidebar dashboard (KPI deltas, 30-day SVG trend chart, human-readable session titles, unambiguous Save/Spend labels, CSV/JSON export, `v1.x.x` badge) via authenticated DSH Fetch IPC (`/api/dsh-token-governor`). Automatically detects `dsh-token-stride` / `dsh-anchored-preset` and defers overlapping Tool-Plane dedup/slicing for zero-conflict three-layer cooperation.

## Installation

### From DSH Plugin Market (Recommended)

1. Enable **Custom plugin markets** under **Plugins → Experimental plugins**.
2. Open **Discover → Add index source** and add:
   ```text
   https://cnb.cool/he.zaocha/Harness-Agent/dsh-plugin-market/-/git/raw/main/index.json
   ```
3. Search **`dsh-token-governor`** (or **会话上下文与 Token 治理守卫**) and click **Install**.

### Via `dsh` CLI

```sh
# Option A: Install directly from global npmjs.org (once published with NPM_TOKEN)
dsh plugin --profile <profile-name> add dsh-token-governor

# Option B: Install from the CNB public npm registry (or immutable release tarball)
dsh plugin --profile <profile-name> add dsh-token-governor --registry=https://npm.cnb.cool/he.zaocha/Harness-Agent/Plugins/plugins/-/packages/
```

## Slash Commands (0 Prompt Token Cost)

- `/token-guard` or `/token-guard status` — Show current session token pressure, governance mode (Full-Power vs Standard), team status, KV cache hit rate, compounded token savings, and compaction count.
- `/token-guard turbo [on | off | auto | status]` — Toggle Full-Power ("满血模式") for the current session across all companion plugins (also auto-triggered by prompt intent when `fullPowerMode = 'auto'`).
- `/token-guard team [on | off | status]` — Inspect or toggle Agent Team Mode for the current session via DSH `agentTeams` (warns about 3x–5x higher token usage).
- `/token-guard report [html|json|csv]` — Generate an offline interactive BI dashboard (or JSON/CSV export) comparing Before vs After sessions across `$DSH_HOME/sessions` and the persistent savings ledger.
- `/token-guard prune` — Arm a deterministic open-turn tool-result prune (`ctx.toolResultPruner`) for the next turn step without writing out-of-turn replacement events.
- `/token-guard compact` — Trigger immediate idle-session compaction via `ctx.compaction.compactNow`.
- `/token-guard reset` — Reset telemetry counters for the current session.

### Standalone BI CLI & Web UI Live Panel

```sh
# Generate an offline interactive HTML BI dashboard (or --format csv / json)
npx dsh-token-governor report --format html --out ./token-bi-report.html
```

When running DSH in Web UI mode (`dsh web`), `dsh-token-governor` also mounts an authenticated live BI panel at `/token-governor` (plus `/token-governor/api/summary` and `/token-governor/api/export.csv`).

## Configuration (`cordis.patch.yml`)

All thresholds are configurable in `cordis.patch.yml` or the DSH Plugins UI (hot-reload supported):

| Key | Default | Description |
| :--- | ---: | :--- |
| `enabled` | `true` | Master enable switch |
| `maxContextTokens` | `180000` | Root session token ceiling (`0` disables proactive compaction) |
| `retainRecentTokens` | `48000` | Recent surface tokens preserved on root compaction |
| `subagentMaxContextTokens` | `110000` | Subagent session token ceiling (`0` disables) |
| `subagentRetainRecentTokens` | `32000` | Recent surface tokens preserved on subagent compaction |
| `maxToolResultChars` | `20000` | Max inline Unicode code points per tool result (`0` disables slicing) |
| `toolResultHeadChars` | `12000` | Leading code points retained when slicing |
| `toolResultTailChars` | `4000` | Trailing code points retained when slicing |
| `maxReadToolResultChars` | `24000` | Dedicated inline char ceiling for `read` tool results (`0` disables) |
| `deduplicateReads` | `true` | Collapse identical unmodified `read` re-reads (`>= 4K` chars, auto-invalidated on edits) |
| `exemptTools` | `['todowrite', 'todoread', 'task', 'skill', 'ask_user']` | Tool names exempted from `post-execute` slicing |
| `subagentReasoningEffort` | `'medium'` | Cap applied when a subagent requests `max`/`xhigh` (`'inherit'` disables) |
| `stepDownAfterSteps` | `0` | Consecutive steps in one root turn before stepping down `max` (`0` disables by default to preserve `request/header` cache stability) |
| `stepDownReasoningEffort` | `'high'` | Target effort after `stepDownAfterSteps` |
| `warnTurnSteps` | `40` | Root turn step count that triggers a one-time tail convergence nudge (`0` disables) |
| `maxTurnSteps` | `120` | Root hard per-turn step circuit breaker preserving queued inbox (`0` disables) |
| `subagentWarnTurnSteps` | `25` | Subagent turn step count that triggers convergence nudge (`0` disables) |
| `subagentMaxTurnSteps` | `60` | Subagent hard per-turn step ceiling (`0` disables) |
| `retainImageSteps` | `4` | Recent assistant steps whose `tool/result` images stay inline before older images offload (`0` disables) |
| `cooperateWithTokenStride` | `true` | Auto-detect `dsh-token-stride` and defer overlapping Tool-Plane dedup/slicing (40K safety net) |
| `adaptiveSpillReReadRate` | `0.3` | Auto-relax per-tool inline cap when spill re-read rate exceeds this threshold (`0` disables) |
| `dashboardDefaultLocale` | `'auto'` | Built-in BI dashboard locale (`'auto'`, `'zh'`, or `'en'`) |
| `dashboardPageSize` | `20` | Default rows per page in the BI session table (`5`–`100`) |
| `fullPowerMode` | `'auto'` | Full-Power ("满血模式") policy: `'auto'` (intent + `/token-guard turbo`), `'on'`, or `'off'` |
| `autoPromptTeamMode` | `true` | Request user permission via native DSH card before enabling Agent Team Mode on complex multi-module prompts |
| `cacheDropRatioThreshold` | `0.3` | Relative drop in `cacheReadTokens` counted as a KV cache drop |
| `cacheDropMinBaselineTokens` | `16384` | Minimum prior `cacheReadTokens` before evaluating cache drops |
| `maxTrackedSessions` | `256` | Hard LRU bound on in-memory session telemetry entries |
| `ledgerPath` | `''` | Persistent JSONL savings ledger path (`''` = `$DSH_HOME/data/token-governor/ledger.jsonl`, `'off'` disables) |
| `pricingUncachedInputPerM` | `0.28` | Reference USD price per 1M uncached input tokens for BI cost estimation |
| `pricingCacheReadPerM` | `0.028` | Reference USD price per 1M cached input read tokens for BI cost estimation |
| `pricingOutputPerM` | `0.42` | Reference USD price per 1M output tokens for BI cost estimation |
| `usdToCnyRate` | `7.2` | USD → CNY exchange rate for dual-currency BI reports |

## Development & Verification

```sh
pnpm install
pnpm run typecheck
pnpm run lint
pnpm run test:coverage
pnpm run build
pnpm run package:check
```

## License

MIT © 2026 HeZaoCha
