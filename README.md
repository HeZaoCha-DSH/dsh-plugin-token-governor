# dsh-token-governor

[![npm version](https://img.shields.io/npm/v/dsh-token-governor.svg)](https://www.npmjs.com/package/dsh-token-governor)
[![GitHub Repo](https://img.shields.io/badge/GitHub-HeZaoCha--DSH%2Fdsh--plugin--token--governor-181717?logo=github)](https://github.com/HeZaoCha-DSH/dsh-plugin-token-governor)
[![CNB Mirror](https://img.shields.io/badge/CNB%20%E5%9B%BD%E5%86%85%E9%AB%98%E9%80%9F%E4%BB%93-context--governor-0052D9)](https://cnb.cool/he.zaocha/Harness-Agent/context-governor)
[![License: MIT](https://img.shields.io/badge/License-MIT-10b981.svg)](./LICENSE)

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

1. **Discrete Watermark Compaction (`agent/pre-step`)**: Keeps **0 prefix mutations** below the ceiling (`180,000` tokens for root sessions, `110,000` for subagents) to preserve 98%+ KV cache hits, then runs `ctx.toolResultPruner` first and balanced `ctx.compaction.compactRegion` only if needed.
2. **Oversized Tool-Result Spill & Cap (`tools/post-execute`)**: Spills top-level non-exempt tool outputs above `20,000` code points to `ctx.spillStore` (best-effort, skipping `read` and nested `run_code` calls) and keeps a surrogate-safe head (`12,000`) + locator hint + tail (`4,000`) inline while preserving multimodal block order.
3. **Adaptive Reasoning Tiering (`agent.model.select`)**: Caps subagents from `max`/`xhigh` to `medium` (validated against `ctx.llm.resolveModelInfo`) on `agent/created`, and supports opt-in root turn step-down via `stepDownAfterSteps` (default `0` to preserve `request/header` cache stability, restoring prior effort on `turn/end`).
4. **KV Cache-Drop Telemetry, Runaway Guard & `/token-guard` Command**: Tracks cache hit rates, >30% KV cache drops, mid-session `system/message` rewrites, and inline savings; nudges convergence at 40 steps; halts runaway loops at 120 steps (preserving queued inbox items); exposes `/token-guard [status|prune|compact|reset]`.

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

- `/token-guard` or `/token-guard status` — Show current session token pressure, KV cache hit rate, cache-drop count, compounded token savings, and compaction count.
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
| `exemptTools` | `['read', 'todowrite', 'todoread', 'task', 'skill', 'ask_user']` | Tool names exempted from `post-execute` slicing |
| `subagentReasoningEffort` | `'medium'` | Cap applied when a subagent requests `max`/`xhigh` (`'inherit'` disables) |
| `stepDownAfterSteps` | `0` | Consecutive steps in one root turn before stepping down `max` (`0` disables by default to preserve `request/header` cache stability) |
| `stepDownReasoningEffort` | `'high'` | Target effort after `stepDownAfterSteps` |
| `warnTurnSteps` | `40` | Step count in one turn that triggers a one-time tail convergence nudge (`0` disables) |
| `maxTurnSteps` | `120` | Hard per-turn step circuit breaker preserving queued inbox (`0` disables) |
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
