# dsh-context-governor

Open-source session context ceiling, oversized tool-result spill, adaptive reasoning tiering, and KV cache-drop governance plugin for **DeepSeek Harness (DSH) 0.3**.

面向 **DeepSeek Harness (DSH) 0.3** 的开源会话上下文与省 Token 治理插件：**零额外模型工具 Schema 开销（0 Prompt Token 膨胀）**，跨平台纯 TypeScript ESM 实现。

## Why `dsh-context-governor`?

On 1M-context models, default compaction waits until ~800K tokens (`contextWindow × 0.8`), turning multi-step coding sessions into an $O(N^2)$ token snowball while large `run_code` / shell outputs sit permanently in history and `reasoningEffort: max` burns hidden CoT tokens on subagents and mechanical tail loops.

`dsh-context-governor` solves all four without registering a single model-facing tool:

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
3. Search **`dsh-context-governor`** (or **会话上下文与 Token 治理守卫**) and click **Install**.

### Via `dsh` CLI

```sh
# Option A: Pin directly to the immutable CNB release tarball (coexists seamlessly with npmjs.org plugins)
dsh plugin --profile <profile-name> add "https://npm.cnb.cool/he.zaocha/Harness-Agent/Plugins/plugins/-/packages/dsh-context-governor/-/dsh-context-governor-1.0.0.tgz"

# Option B: Install via the CNB public npm registry
dsh plugin --profile <profile-name> add dsh-context-governor@1.0.0 --registry=https://npm.cnb.cool/he.zaocha/Harness-Agent/Plugins/plugins/-/packages/
```

## Slash Commands (0 Prompt Token Cost)

- `/token-guard` or `/token-guard status` — Show current session token pressure, KV cache hit rate, cache-drop count, inline characters saved, and compaction count.
- `/token-guard prune` — Arm a deterministic open-turn tool-result prune (`ctx.toolResultPruner`) for the next turn step without writing out-of-turn replacement events.
- `/token-guard compact` — Trigger immediate idle-session compaction via `ctx.compaction.compactNow`.
- `/token-guard reset` — Reset telemetry counters for the current session.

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
