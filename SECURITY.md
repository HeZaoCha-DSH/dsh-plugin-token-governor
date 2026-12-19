# Security Policy

## Scope and Trust Model

`dsh-context-governor` runs inside the DeepSeek Harness (DSH) Host process as an installed Cordis plugin bundle:

- **Zero external network access**: The plugin opens no sockets, performs no telemetry uploads, and makes no HTTP calls.
- **Delegated spill storage**: Oversized tool outputs are persisted exclusively through the host-owned `ctx.spillStore` service (`@deepseek-ai/dsh-spill`), which enforces session-scoped private permissions (`0700`/`0600`) and collision-safe filenames. When `ctx.spillStore` is absent or rejects, the plugin degrades in memory without writing to the filesystem directly.
- **Bounded memory**: Per-session telemetry state is evicted immediately on `agent/disposed` and plugin unload, with a hard LRU cap (`maxTrackedSessions`) preventing unbounded growth in long-running daemon hosts.
- **No model-facing tool surface**: The plugin registers zero `ToolDefinition`s, adding no attack surface to autonomous tool execution. Human diagnostics run strictly through `@deepseek-ai/dsh-commands` (`/token-guard`).

## Reporting a Vulnerability

Please report security issues privately via the repository issue tracker on CNB (`https://cnb.cool/he.zaocha/Harness-Agent/context-governor`) with the `invisible` (private issue) option enabled, including reproduction steps and affected DSH / Node versions.
