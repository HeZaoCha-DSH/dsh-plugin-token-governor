# Changelog

All notable changes to `dsh-context-governor` will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.0.0] - 2026-12-19

### Added

- Discrete watermark compaction controller (`agent/pre-step`) enforcing configurable absolute token ceilings for root sessions (`180,000`) and subagents (`110,000`), prioritizing `ctx.toolResultPruner` before balanced `ctx.compaction.compactRegion` while preserving KV prefix cache stability below the watermark.
- Real-time oversized tool-result slicer (`tools/post-execute`) with $O(K)$ Unicode code-point-safe head/tail extraction, multimodal block order preservation, `read`/nested-PTC exemption, and best-effort `ctx.spillStore` persistence.
- Adaptive `reasoningEffort` tiering via official DSH 0.3 `agent.model.select()` (`agent/created` subagent capping validated against `ctx.llm.resolveModelInfo`, plus opt-in `stepDownAfterSteps` turn step-down with automatic turn-end restoration).
- Cache-safe turn step convergence nudge, runaway circuit breaker, KV cache-drop (>30%) detector, bounded LRU session ledger, and zero-prompt-token `/token-guard` human slash command (`status`, `prune`, `compact`, `reset`).
