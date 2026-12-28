# Changelog

All notable changes to `dsh-token-governor` will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.10.2] - 2026-12-28

### Fixed
- **Prepend Stop-Retry Listeners & Exact DSH `0.4.x` Prerelease SemVer**: Registered `agent/request-error` and `agent/request-finish` listeners with `{ global: true, prepend: true }` so `dsh-token-governor` intercepts content refusals ahead of already-registered retry policies (with regression test); updated `engines.dsh` and `@deepseek-ai/dsh-*` `peerDependencies` to `>=0.3.0-rc.1 <0.4 || >=0.4.0-rc.1 <0.5` for strict npm SemVer prerelease matching, and normalized `repository.url` to `git+https://...`.

## [1.10.1] - 2026-12-28

### Fixed
- **Content-Guard Linear-Time Regex Prefiltering (ARM64 CI Performance Fix)**: Added mandatory literal anchor prefilters (`sk-`, `AKIA`, `gh`, `Bearer `, `@`, `1`) and bounded `[at-64, at+146]` local windows around `@` for the built-in PII email matcher in `src/content-guard-rules.ts`, eliminating NFA backtracking on long alphanumeric runs that tripped the 100 ms scan budget on `ci-arm64-node24` (`cnb-ka0-1katopp30-002`).

## [1.10.0] - 2026-12-28

### Added
- **Content Safety Pre-Flight Guard, Tool-Output Redaction & Outbound Stream Check (REQ-401)**: Added opt-in `contentGuard` config subtree (default `enabled: false`), pure bounded-regex rule engine (`src/content-guard-rules.ts` with ReDoS rejection, window overlap & UTF-16 surrogate safety, built-in credential patterns, optional `pii`, and single-pass `[REDACTED]` rewriting), `agent/pre-step` pre-flight blocking without mutating user prompts, `tools/post-execute` redaction/blocking strictly before `deduplicateReads`, `sliceToolResultContent`, and `spillStore.saveText` (preserving non-text `image`/`file` blocks), and read-only deep-frozen `llm/stream` short-circuit termination.
- **Upstream Sensitive-Word Stop-Retry & Non-Echo Diagnostics (REQ-402)**: Added dual DSH `0.3.x` (`agent/request-error`) and `0.4.x` (`agent/request-finish`) refusal classification stopping downstream `mode: 'always'` retries for `CONTENT_REFUSED` or HTTP `400` with exact `sensitive_words_detected` token without swallowing ordinary errors; added zero-text `GuardSummaryStore` (LRU bounded, max 16 summaries/session), `/token-guard guard [status|rules|test]`, `runtimeDiagnostics.contentGuard`, `reportEpoch` cache-invalidation guard, and BI/ledger accounting for zero-call blocked sessions plus prompt-title redaction (`redactSessionTitles`).
- **Safe History Sanitization & Local-Only Bisect (REQ-403)**: Added `src/session-sanitizer.ts` (type-only `@deepseek-ai/dsh-session` import, zero runtime peer dependency) and `/token-guard sanitize [list|last [n]|apply <seq...> [confirm]|bisect confirm]` with generation-bound 60s previews, atomic single-batch `Session.append` `surfaceOp: replace` strictly for owned visible `tool/result` nodes (keeping raw append log and non-text blocks intact, checking `error`/`meta` safety), read-only guidance for non-replaceable roles (`user`/`assistant`/`developer`/`system`), and default-disabled local bounded bisection.
- **DSH `0.4.x` Compatibility**: Widened `engines.dsh` and `peerDependencies` (`@deepseek-ai/dsh-{agent,llm,session,tools}`) to `>=0.3.0-rc.1 <0.5` and added dual `agent/request-error` + `agent/request-finish` support verified against `@deepseek-ai/dsh-*@0.4.0-rc.1`.

### Fixed
- **Atomic Whole-File Sync & Route Error Redaction**: Added `FileHandle.sync()` before rename in `writeFileSafeAtomic()` (`src/ledger-store.ts`), sanitized HTTP route error logs when `contentGuard` is active, and surfaced `event-unavailable` holes in sanitize previews.

## [1.9.1] - 2026-12-25

### Fixed
- **Atomic Ledger & BI Cache Persistence, Windows Lock Tolerance & Health Probes (REQ-103)**: Added coalescing flush/`drain()`, `MAX_PENDING_SESSIONS = 512` bounding, `LedgerHealth` storage diagnostics (`runtimeDiagnostics.storage`), and Windows `EPERM`/`EBUSY`/`EACCES` rotation tolerance under a `2 * maxBytes` hard cap in `src/ledger-store.ts`; switched `saveDiskScanCache()` (`src/bi.ts`) to `writeFileSafeAtomic`; switched `lastScopedAgent` to `WeakRef` with sticky `observedScopedServices` and unified `connection.fetch` + `webServer` `HttpResponseSpec` with CRLF-safe `x-request-id` correlation and JSON `500` responses (`src/plugin.ts`).
- **Multimodal Tool-Result Preservation & Idempotent Two-Phase Pruning (REQ-201)**: Split `textAlreadyPruned` and `imageAlreadyOffloaded` detection in `src/compactor.ts` and rebuilt `tool/result` `content` block-by-block so protected `image`, short `text`, and extension blocks survive unrelated text pruning or stale-image offloading across single-pass and two-phase runs without rewrite loops or net char miscounting.
- **Full-Power Contract Alignment & Cleanup (REQ-202)**: Exported `resolveEffectiveConfig()` (`220K` root / `160K` subagent independent gating), added `syncFullPowerState()` across `agent/created`, `agent/pre-step`, and `/token-guard turbo auto` fallback writes (`{ enabled, source: 'config' }`), aligned Chinese/English Full-Power exit/entry vocabulary (`省流模式`, `standard mode`, `fullpower`, `turbo mode`), and cleared `toolSpillHealth` on plugin disposal.

## [1.9.0] - 2026-12-25

### Added
- **Full-Power Mode ("满血模式") Dual-Channel Controller**: Added `fullPowerMode` (`auto` | `on` | `off`, default `auto`), `/token-guard turbo [on | off | auto | status]`, shared session state on `Symbol.for('dsh.harness.fullPowerSessions')` across `dsh-token-governor`, `dsh-anchored-preset`, and `dsh-token-stride`, and automatic child subagent inheritance via `session.header.parentSession`. When active, disables root reasoning step-down, skips `read` deduplication, relaxes tool result caps to `>=80,000` chars (`4x`), and raises proactive compaction thresholds (`220K` ceiling / `80K` retain).
- **Agent Team Mode Auto-Detection & Native Permission Card**: Added `autoPromptTeamMode` (`true` by default) and `/token-guard team [on | off | status]`. On complex multi-module Step-1 prompts when `agentTeams.isEnabled(agent) === false`, opens a native DSH `userQuestions.ask` confirmation card warning about `3x–5x` Token consumption before calling `agentTeams.setEnabled(agent, true)` (silently skips when non-interactive or declined).
- **Defensive `tools/pre-execute` Subagent Override Guard**: Validates `subagent` / `subagent_fork` arguments cleanly against frozen DSH 0.3 inputs and blocks malformed `reasoning_effort` / `model` calls without `provider + model` early with actionable recovery guidance instead of letting loops fail repeatedly.

### Fixed
- **Scoped Isolated Compaction & Pruner Resolution**: Resolved `compaction`, `toolResultPruner`, `tokenMeter`, `spillStore`, `llm`, `agentTeams`, and `userQuestions` via `(agent.ctx?.get ?? ctx.get)` so preset `cordis:group` isolation never masks compaction/pruning services in live DSH sessions.
- **Subagent `@undefined` Effort Capping & Sync `pre-step` Fallback**: Extended `resolveCappedEffort(..., capUndefined)` + synchronous Step-1 `agent/pre-step` enforcement so subagents spawned on providers without `defaultEffort` (`undefined`) or racing `agent/created` are deterministically capped (`medium`, or `high` under Full-Power).
- **DSH v4 `user/message` Source Parsing**: Checked `event.data.source ?? event.data.message?.source` before classifying Full-Power intent in `session/event`.

## [1.8.2] - 2026-12-24

### Fixed
- **Cumulative Mixed-Tool & Team-Aware Delegation Nudge**: Upgraded the parallel delegation reminder so mixed `read` + `pwsh` + `write` solo root sessions (reaching `>= 12` steps and `>= 15` tool calls without calling `subagent`, `subagent_fork`, `team_task_*`, or `workflow`) receive a cache-safe tail nudge instead of resetting to zero on non-read tools; automatically tailors guidance to `team_task_create` + `subagent` when `team/mode` is enabled.

## [1.8.1] - 2026-12-22

### Fixed
- **Critical (Real DSH 0.3 High-Watermark Pruning & Image Offloading)**: Fixed `pruneOldToolResultsBuiltIn` in `src/compactor.ts` to call `session.append` with the official DSH 0.3 `SessionEventInput` positional tuple (`['tool/result', data, { surfaceOp: { op: 'replace', startSeq, endSeq }, sourceEventSeqs }]`) instead of an object literal, resolving silent 100% rejection on real DSH 0.3 hosts that previously left 30–37 stale screenshots and 400K–495K contexts unpruned.

## [1.8.0] - 2026-12-22

### Added
- **Root Reasoning Step-Down Enabled by Default**: Enabled gentle single-transition root reasoning step-down (`stepDownAfterSteps: 18`, `stepDownReasoningEffort: "high"`) to prevent runaway `max`-effort overthinking in long root turns while preserving KV prefix cache stability.
- **Parallel Subagent Delegation Nudge**: Added a one-time cache-safe tail notice when a root session performs 8+ consecutive read-only exploration steps without delegating to subagents, guiding small, bounded parallel subagent tasks (5-15 steps each).
- **Stale Plan / Todo Checkpoint Reminder**: Enhanced `createConvergenceNotice` to remind updating `todo_write` / `update_goal` when 15+ steps have elapsed since the last `todo/write` or `goal/change` event.

### Fixed
- **Built-in Prune Diagnostics**: Logged host `session.append` rejections via `deps.warn` in `pruneOldToolResultsBuiltIn` instead of silently swallowing errors.

## [1.7.4] - 2026-12-21

### Fixed
- **Windows Excel CSV UTF-8 BOM & CRLF**: Prepended UTF-8 BOM (`\uFEFF`) and switched to RFC 4180 CRLF (`\r\n`) in `renderBiCsv`, standalone HTML CSV export, and Desktop BI panel CSV export so Chinese session titles and workspace paths open without GBK mojibake in Windows Excel; added explicit `charset=utf-8` to JSON Blob exports.
- **Windows CP936/GBK Console Safety**: Replaced non-ASCII symbols (`¥`, `·`, `…`, `—`) with pure ASCII (`CNY`, `|`, `...`, `-`) in CLI summaries, `/token-guard report` output, duplicate-read notices, and tool-output slice markers so legacy Windows terminals never render garbled characters.
- **Line / CRLF / ANSI-Safe Tool Output Slicing**: Added `O(1)` boundary alignment in `slicer.ts` so head/tail cuts never split `\r\n` pairs, ANSI CSI escape sequences, or mid-line text when a nearby newline exists.
- **Cross-Frame ZSTD UTF-8 & Surrogate-Pair Integrity**: Switched `parseMultiFrameZstd` to Node's `StringDecoder('utf8')` so multi-byte UTF-8 characters spanning ZSTD frame boundaries decode cleanly without `\uFFFD`, and made `cleanTitleText`, `sanitizeInlineLabel`, and `sanitizeDisplayId` surrogate-pair-safe.
- **Desktop BI Error Banner Wrapping**: Enabled flex wrapping and `overflow-wrap: anywhere` on the embedded BI dashboard error banner so long Windows paths never push the Retry button out of view.

## [1.7.3] - 2026-12-21

### Changed

- **Public Release Documentation & Security Policy**: Updated `README.md`, `CHANGELOG.md`, and `SECURITY.md` with complete `v1.5`–`v1.7` configuration tables, companion plugin co-op architecture (`dsh-anchored-preset` + `dsh-token-stride` + `dsh-token-governor`), absolute HTTPS URLs for npmjs.org rendering, and GitHub Security Advisories reporting channel.

## [1.7.2] - 2026-12-21

### Fixed

- **Ledger Reload Parity**: `parseLedgerLine()` now restores `imagesOffloaded` and `llmRetries` across daemon restarts.
- **`/token-guard prune` Built-in Support**: Allows arming deterministic zero-LLM pruning on DSH Desktop profiles via `session.append` even when external `toolResultPruner` is not mounted.
- **Symlink-Safe Atomic Report Writes**: Shared `writeFileSafeAtomic()` (`lstat` symlink rejection + `0o600` temp `wx` + atomic `rename`) applied across `/token-guard report` and CLI `--out`.
- **Unified CSV Exports & Anchored `<path>` Dedup**: Aligned all CSV exports (`renderBiCsv`, standalone HTML, client fallback) with `images_offloaded` / `llm_retries` and formula-injection neutralization; anchored `<path>` fallback extraction to start of text.

## [1.7.1] - 2026-12-21

### Changed

- Migrated GitHub repository metadata (`package.json`, `README.md`, `.cnb.yml`) to the dedicated [`HeZaoCha-DSH`](https://github.com/HeZaoCha-DSH) organization (`HeZaoCha-DSH/dsh-plugin-token-governor`).

## [1.7.0] - 2026-12-21

### Added

- **Multimodal Stale Image Offloading (`retainImageSteps: 4`)**: Automatically offloads stale `read_image` blocks outside the recent 4 assistant steps via DSH's official `compaction/prune` + `tool/result` surface replace protocol while preserving original file paths.
- **Zero-`tokenMeter` High-Watermark Fallback**: Evaluates pressure via `Math.max(meterTokens, stats.lastPromptTokens)` and synthesizes surface nodes directly from `session.surface.nodes` when `tokenMeter` is absent.
- **Subagent Independent Step Guardrails & Loop Anti-Thrash**: Added `subagentWarnTurnSteps` (`25`) and `subagentMaxTurnSteps` (`60`), plus a one-time tail correction nudge after `>= 2` consecutive identical tool failures.
- **Zero-Conflict Companion Plugin Co-op (`cooperateWithTokenStride: true`)**: Automatically detects `dsh-token-stride` / `dsh-anchored-preset`, defers overlapping `read` dedup to Stride, elevates inline slicing to a 40K safety-net ceiling, and displays Standalone vs Co-op mode in the BI dashboard.
- **Retry Telemetry**: Tracks `llm/retry` events in telemetry and persistent ledger.

## [1.6.0] - 2026-12-20

### Added

- **Tiered `read` Tool Slicing (`maxReadToolResultChars: 24000`)**: Removed `'read'` from full exemption in favor of a generous 24K head/tail semantic slicer with spill backup and adaptive re-read relaxation.
- **Same-Session Duplicate `read` Deduplication (`deduplicateReads: true`)**: Collapses identical re-reads (`>= 4K` chars, SHA-256 verified) with automatic invalidation on `edit`/`write`/`apply_patch` and surface compaction/pruning.
- **Built-in Zero-LLM Old-Tool-Result Pruner & `compactIfNeeded` Fallback**: Official `compaction/prune` surface replacement fallback when external `toolResultPruner` is unavailable, plus dashboard version badge (`v1.x.x`) and runtime service diagnostics.

## [1.5.0] - 2026-12-20

### Changed

- **Human-Readable Session Titles & Unambiguous Money Labels**: Enriches BI session rows from DSH `session_projcache` (`title.val` / `subagent.identity.label`) and clearly separates green **Saved** (`省 ¥x.xx`) from neutral **Actual Spend** (`耗 ¥x.xx`) across Desktop Settings, standalone HTML, and CSV exports.
- **Local Timezone & Resumed-Session Activity Parity (`v1.4.4`)**: Fixed UTC date shifts and stale creation headers on resumed sessions, upgraded persistent `scan-cache.json` to schema `v2`, and added the 30-day SVG trend chart to the embedded Desktop Settings panel.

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
