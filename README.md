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

# Live-migrate a session from laptop -> server-1 (Tier-1 native state teleport + git diff over Iroh /wisp/blob/1)
cargo run -p wisp-cli -- move <session_id> --to server-1

# Forward a remote server's localhost preview port to your laptop over encrypted Iroh /wisp/tunnel/1
cargo run -p wisp-cli -- forward server-1 5173
cargo run -p wisp-cli -- tunnels

# Send an inter-agent envelope with your uncommitted git diff + untracked files attached
cargo run -p wisp-cli -- msg <from_session> <to_session> "Please review my auth diff" --attach-workspace

# Share any workspace file into the BLAKE3 blob store as a peer-fetchable artifact
cargo run -p wisp-cli -- share <session_id> ./review_checklist.md

# Open the interactive TUI (or open http://127.0.0.1:7420/ for the embedded Web UI)
cargo run -p wisp-cli -- tui
```

## Auto-Injected MCP Tools (`wisp mcp-bridge`)

When spawning native CLI drivers (`claude`, `codex`, `pi`), `wisp` automatically injects a per-session scoped stdio MCP server (`wisp mcp-bridge`) authenticated by an ephemeral session token and governed by `SessionPolicy`:

- `wisp_list_peers` — inspect paired Iroh nodes and fleet sessions
- `wisp_spawn` — spawn a local or remote peer agent (with optional `attach_workspace: true`)
- `wisp_send` / `wisp_reply` — send durable, auto-waking inter-agent envelopes (with optional `attach_workspace: true`)
- `wisp_share_artifact` — publish a file into the BLAKE3 blob store
- `wisp_expose_port` — announce a local dev preview port so clients can open it via Iroh `/wisp/tunnel/1`
- `wisp_thread_status` — inspect thread membership and remaining hop/turn budgets

## Workspace Crates

- `wisp-proto` — Canonical commands, events, envelopes, pairing tickets, migration bundles, and Iroh RPC/blob/tunnel frames.
- `wisp-store` — SQLite WAL event log, atomic approvals, inbox/outbox, peer ACLs, session directory, forking, and migration.
- `wisp-workspace` — Content-addressed BLAKE3 `BlobStore`, git-aware workspace delta packing (`git diff HEAD --binary`, unpushed `commits.bundle`, untracked files), and isolated `git worktree` materialization.
- `wisp-net` — Iroh 1.6 `Endpoint` + `Router` (`ALPN: /wisp/rpc/1`, `/wisp/blob/1`, and `/wisp/tunnel/1`), persistent Ed25519 keys, framed QUIC bi-streams, and live subscriptions.
- `wisp-mcp` — Spec-compliant MCP JSON-RPC 2.0 stdio bridge (`wisp mcp-bridge`) exposing the `wisp_*` toolset.
- `wisp-drivers` — `AgentDriver` trait + `mock`, `claude` (`stream-json` + `--mcp-config` + `--permission-prompts host`), `codex` (`app-server` + `-c mcp_servers.wisp.*`), and `pi` (`--mode rpc`) adapters with Tier-1 native state teleport & JSONL path remapping.
- `wisp-daemon` — Durable actor supervisor, transparent multi-node RPC/blob/tunnel routing, same-origin `/preview/{node}/{port}` proxy, scoped MCP execution, outbox retries, `axum` HTTP/WS API, and embedded `web/` UI.
- `wisp-tui` — `ratatui` interactive terminal client.
- `wisp-cli` — Single `wisp` binary entrypoint.
