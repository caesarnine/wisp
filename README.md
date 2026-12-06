# wisp

An event-sourced, peer-to-peer durable agent harness built in Rust.

`wisp` supervises coding agents (**Claude Code**, **Codex**, **Pi**, and a built-in **Mock** simulator) as durable actors backed by SQLite WAL event logs, exposing both an embedded **Web UI** (`wisp ui`) and an interactive **TUI** (`wisp tui`) over the same live event stream.

## Quickstart

```bash
# 1. Start the daemon (includes the embedded Web UI on http://127.0.0.1:7420)
cargo run -p wisp-cli -- daemon

# 2. In another terminal, open the interactive TUI connected to the same daemon
cargo run -p wisp-cli -- tui

# 3. Or use CLI subcommands directly
cargo run -p wisp-cli -- spawn --driver mock --title "Demo" --prompt "Run bash deploy check"
cargo run -p wisp-cli -- ls
cargo run -p wisp-cli -- logs <session_id> --follow
```

## Workspace Crates

- `wisp-proto` — Canonical commands, events, envelopes, policies, and WebSocket protocol.
- `wisp-store` — SQLite WAL event log, atomic approvals, inbox/outbox, crash reconciliation, and session forking.
- `wisp-drivers` — `AgentDriver` trait + `mock`, `claude` (`stream-json`), `codex` (`app-server`), and `pi` (`--mode rpc`) adapters.
- `wisp-daemon` — Durable actor supervisor + `axum` HTTP/WebSocket server + embedded `web/` UI.
- `wisp-tui` — `ratatui` interactive terminal client.
- `wisp-cli` — Single `wisp` binary entrypoint.
