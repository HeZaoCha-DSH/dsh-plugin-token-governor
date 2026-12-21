# Security Policy

## Scope and Trust Model

`dsh-token-governor` runs inside the DeepSeek Harness (DSH) Host process as an installed Cordis plugin bundle:

- **Zero external network access**: The plugin opens no sockets, performs no telemetry uploads, and makes no HTTP calls.
- **Delegated spill storage**: Oversized tool outputs are persisted exclusively through the host-owned `ctx.spillStore` service (`@deepseek-ai/dsh-spill`), which enforces session-scoped private permissions (`0700`/`0600`) and collision-safe filenames. When `ctx.spillStore` is absent or rejects, the plugin degrades in memory without writing to the filesystem directly.
- **Bounded memory**: Per-session telemetry state is evicted immediately on `agent/disposed` and plugin unload, with a hard LRU cap (`maxTrackedSessions`) preventing unbounded growth in long-running daemon hosts.
- **Symlink-safe atomic persistence**: Ledger appends, disk scan cache (`scan-cache.json`), and report exports (`writeFileSafeAtomic`) reject symlinks via `lstat`, enforce private permissions (`0700`/`0600`), and write atomically via `wx` temp files + `rename`. `ledgerPath` is strictly confined within `$DSH_HOME`.
- **ZSTD & Web/IPC hardening**: Multi-frame ZSTD scanning enforces 128 MiB read cap, 256 MiB cumulative decompressed cap, and 200x expansion-ratio guard. Live BI routes prefer authenticated DSH Fetch IPC (`/api/dsh-token-governor`), with loopback-only + DNS-rebinding/proxy-header/CSP-nonce hardened `ctx.webServer` fallback.
- **No model-facing tool surface**: The plugin registers zero `ToolDefinition`s, adding no attack surface to autonomous tool execution. Human diagnostics run strictly through `@deepseek-ai/dsh-commands` (`/token-guard`).

## Reporting a Vulnerability

Please report security issues privately via either:
- **GitHub Security Advisories**: https://github.com/HeZaoCha-DSH/dsh-plugin-token-governor/security/advisories/new
- **CNB Private Issue**: https://cnb.cool/he.zaocha/Harness-Agent/context-governor (enable the `invisible` / private issue option)

Please include reproduction steps and affected DSH / Node.js versions.
