# Changelog

All notable changes to `dsh-token-governor` will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.4.0] - 2026-12-20

### Added

- **Built-in DSH Plugin Settings Embedded BI Dashboard** (`client/index.js`, `package.json#dsh.client`, `exports["./client"]`): mounts the live bilingual BI analytics dashboard directly inside DeepSeek Harness Desktop/Web's built-in Plugin Settings page (`plugins.detail.section` & `plugins.bundle.config`), alongside configurable `dashboardDefaultLocale` (`auto` / `zh` / `en`) and `dashboardPageSize` (`5`–`100`).
- **Sticky-Header Scrollable & Paginated Session Table**: fixed-height scrollable container (`max-height: 460px` standalone / `360px` embedded) with full client-side pagination (`10 / 20 / 50 / 100` rows per page, First/Prev/Next/Last navigation, live page/range indicator) preventing overly long pages.
- **Full Bilingual (中文 / English) UI & Visual Redesign**: one-click `中文 / EN` real-time switcher (persisted in `localStorage`) covering 100% of titles, KPI cards, Before/After deltas, Quality Health strip (Spill Re-read Rate + Subagent Share + Active Days), charts, filters, pagination, and session badges, with refined Dark/Light visual hierarchy.

## [1.3.0] - 2026-12-20

### Added

- **Persistent Disk Scan Cache + Off-Main-Thread `worker_threads` BI Scanner** (`src/bi-scanner.ts`, `src/bi.ts`, `src/cli.ts`): atomic `$DSH_HOME/data/token-governor/scan-cache.json` incremental index (strict schema validation + prototype-pollution protection), byte-level `Buffer.includes` pre-filter, LPT size-balanced `worker_threads` pool on POSIX / dedicated non-blocking background worker on Windows, and CLI `--no-cache` flag.
- **ZSTD Decompression Bomb & O(N²) CPU DoS Guard** (`src/bi-scanner.ts`): enforces native `maxOutputLength` cumulative decompressed byte cap (256 MiB), expansion ratio cap (200x above 4 MiB floor), and bounded magic-byte coalescing lookahead/attempts.
- **Structure-Aware Semantic Slicer** (`src/slicer.ts`): preserves high-signal diagnostic anchors (`FAIL`, `ERROR`, `AssertionError`, named JS/TS stack frames `at fn (file:line:col)`, `diff --git`, `@@` hunks) with 1-based line numbers from omitted middles while preserving strict shrink and spill-backup invariants.
- **Spill Re-read Tracking & Adaptive Threshold Relaxation** (`src/plugin.ts`, `src/telemetry.ts`, `src/ledger-store.ts`, `src/config.ts`): detects spilled file re-reads via `exec.arguments` (Windows & POSIX paths), automatically relaxes per-tool inline cap in 0.5x steps (up to 2x) when re-read rate exceeds `adaptiveSpillReReadRate` (default `0.3`), and surfaces spill re-read quality health in `/token-guard status` and BI reports.

## [1.2.0] - 2026-12-20

### Added

- Cross-session persistent JSONL savings ledger (`src/ledger-store.ts`, auto-rotating at 20 MiB) with compounded per-step prompt-token savings attribution (`compoundedTokensSaved`).
- Full DSH session-log BI analytics engine (`src/bi.ts`) streaming native Node `zstd` `.jsonl.zstd` logs for ground-truth Before/After comparison (`avgTokensPerCall`, `P50/P90 peakPrompt`, `KV cache hit %`, dual USD/CNY cost estimates, daily trends, and per-mechanism savings breakdown).
- Self-contained offline interactive HTML BI dashboard (inline SVG charts, search/filter/sort table, Dark/Light theme, built-in CSV/JSON download) with RFC-4180 formula-injection-safe CSV export.
- New `/token-guard report [html|json|csv]` slash command, standalone `dsh-token-governor report` CLI binary, and authenticated DSH Web UI live panel routes (`/token-governor`, `/token-governor/api/summary`, `/token-governor/api/export.csv`) respecting `ctx.connection.requestRejection`.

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
