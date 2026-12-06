# wisp

An event-sourced, peer-to-peer durable agent harness built in Rust + **Iroh 1.6**.

`wisp` supervises coding agents (**Claude Code**, **Codex**, **Pi**, and a built-in **Mock** simulator) as durable actors backed by SQLite WAL event logs, connected directly peer-to-peer over Iroh QUIC—with an embedded **Web UI** (`wisp ui`) and an interactive **TUI** (`wisp tui`).

## Quickstart (Multi-Node Iroh Mesh)

```bash
# Node 1 (e.g., your laptop)
cargo run -p wisp-cli -- daemon --bind 127.0.0.1:7420 --node-name laptop

# Node 2 (e.g., a remote server, or a second terminal locally)
cargo run -p wisp-cli -- daemon --bind 127.0.0.1:7421 --db ~/.wisp/server-1.db --node-name server-1

# Pair Node 2 with Node 1 over Iroh (zero accounts, mutual TLS by EndpointId)
TICKET=$(cargo run -p wisp-cli -- pair | awk '/wisp join/{print $3}')
cargo run -p wisp-cli -- --daemon http://127.0.0.1:7421 join "$TICKET"

# Inspect paired fleet & spawn an agent remotely on server-1
cargo run -p wisp-cli -- peers
cargo run -p wisp-cli -- spawn --node server-1 --driver mock --title "Staging Check" --prompt "Run bash deploy check"
cargo run -p wisp-cli -- ls

# Live-migrate a session from laptop -> server-1 (bumps generation, tombstones source)
cargo run -p wisp-cli -- move <session_id> --to server-1

# Open the interactive TUI (or open http://127.0.0.1:7420/ for the embedded Web UI)
cargo run -p wisp-cli -- tui
```

## Workspace Crates

- `wisp-proto` — Canonical commands, events, envelopes, pairing tickets, migration bundles, and Iroh RPC frames.
- `wisp-store` — SQLite WAL event log, atomic approvals, inbox/outbox, peer ACLs, session directory, forking, and migration.
- `wisp-net` — Iroh 1.6 `Endpoint` + `Router` (`ALPN: /wisp/rpc/1`), persistent Ed25519 keys, framed QUIC bi-streams, and live subscriptions.
- `wisp-drivers` — `AgentDriver` trait + `mock`, `claude` (`stream-json`), `codex` (`app-server`), and `pi` (`--mode rpc`) adapters.
- `wisp-daemon` — Durable actor supervisor, transparent multi-node RPC routing, outbox retries, `axum` HTTP/WS API, and embedded `web/` UI.
- `wisp-tui` — `ratatui` interactive terminal client.
- `wisp-cli` — Single `wisp` binary entrypoint.
