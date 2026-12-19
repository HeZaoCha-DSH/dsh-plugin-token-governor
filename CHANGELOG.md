# Changelog

All notable changes to `dsh-token-governor` will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.1.1] - 2026-12-19

### Changed

- Enabled `api_trigger_publish` on `v*` tags and triggered official dual-registry release of `dsh-token-governor` to global `npmjs.org` and CNB public npm registry.

## [1.1.0] - 2026-12-19

### Changed

- Renamed published npm package from `dsh-context-governor` to globally collision-free `dsh-token-governor` for worldwide open-source distribution on `npmjs.org`, CNB public npm registry, and DSH Plugin Market.
- Added idempotent dual-registry release publishing (`npm.cnb.cool` + `registry.npmjs.org` via private CNB secret repo `NPM_TOKEN`) in `.cnb.yml`.

## [1.0.0] - 2026-12-19

### Added

- Discrete watermark compaction controller (`agent/pre-step`) enforcing configurable absolute token ceilings for root sessions (`180,000`) and subagents (`110,000`), prioritizing `ctx.toolResultPruner` before balanced `ctx.compaction.compactRegion` while preserving KV prefix cache stability below the watermark.
- Real-time oversized tool-result slicer (`tools/post-execute`) with $O(K)$ Unicode code-point-safe head/tail extraction, multimodal block order preservation, `read`/nested-PTC exemption, and best-effort `ctx.spillStore` persistence.
- Adaptive `reasoningEffort` tiering via official DSH 0.3 `agent.model.select()` (`agent/created` subagent capping validated against `ctx.llm.resolveModelInfo`, plus opt-in `stepDownAfterSteps` turn step-down with automatic turn-end restoration).
- Cache-safe turn step convergence nudge, runaway circuit breaker, KV cache-drop (>30%) detector, bounded LRU session ledger, and zero-prompt-token `/token-guard` human slash command (`status`, `prune`, `compact`, `reset`).
