# wisp

An event-sourced, peer-to-peer durable AI coding agent harness built in Rust + **Iroh 1.6**.

`wisp` supervises coding agents (**Claude Code**, **Codex**, **Pi**, generic **ACP** stdio agents, and a built-in **Mock** simulator) as durable actors backed by SQLite WAL event logs, connected directly peer-to-peer over encrypted Iroh QUIC—with an embedded neutral Zed/Linear-style **Web UI** (`wisp ui`), installable **Phone PWA**, and an interactive **TUI** (`wisp tui`).

## Features

- **Durable Event-Sourced Actors:** Monotonic SQLite WAL event logs, atomic first-writer-wins approvals (`a` / `A` / `d`), cold-wake crash recovery, and branching (`wisp fork` across drivers).
- **Zero-Account Iroh 1.6 P2P Mesh:** Mutual-TLS pairing by Ed25519 `EndpointId` (`wisp pair` / `wisp join`), direct NAT traversal + relay fallback across laptops and remote servers.
- **Per-Session Git Worktrees + Live Changes Drawer:** Spawn isolated parallel worktrees (`--worktree [--branch]`), inspect live git diffs across local or remote machines, revert individual files, commit remotely, or pull uncommitted changes back into your local checkout (`wisp pull` / `↓ Pull Local`).
- **Live Session Hand Off & Laptop Drain:** Migrate a running session (`wisp move`) or your entire local machine (`wisp drain`) to a remote server with Tier-1 native driver state teleport (`claude`, `codex`, `pi`) and BLAKE3 git-delta transfer.
- **Embedded Interactive Shell / Remote PTY (`/wisp/pty/1`):** Open a real POSIX interactive shell inside any local or remote session's workspace straight from the Studio Workbench drawer.
- **Encrypted Remote Web Previews (`/wisp/tunnel/1`):** Tunnel any remote loopback dev server (Vite, Next.js, etc.) with live WebSocket/HMR proxying, root-absolute SPA rewriting, and a `Proxy | Direct` mode switch.
- **Phone / Remote Access + PWA Push Alerts:** Zero-friction local loopback trust, Bearer token + BLAKE3-signed `HttpOnly` cookies for LAN/Tailscale/reverse-proxy clients, single-use ISO-18004 QR pairing links, installable PWA (`/manifest.webmanifest`), and OS approval notifications.
- **Scoped Per-Session MCP Bridge (`wisp mcp-bridge`):** Auto-injected stdio MCP server giving agents peer messaging, workspace delta handoff, artifact sharing, and port exposure tools.

## Install / Build from Source

Requires **Rust 1.85+** (edition 2024) and `git`.

```bash
git clone https://github.com/caesarnine/wisp.git
cd wisp
cargo install --path crates/wisp-cli
```

Or run directly with `cargo build --release -p wisp-cli` (binary at `target/release/wisp`).

## Testing on Your Laptop, Server & Phone

### 1. Run on Your Laptop

```bash
# Start the local daemon + embedded Web UI
wisp daemon --bind 127.0.0.1:7420 --node-name laptop
```

Open `http://127.0.0.1:7420/` in your browser (or run `wisp tui` in another terminal).
Any installed agent CLIs (`claude`, `codex`, `pi`, or ACP agents like `opencode acp` / `WISP_ACP_CMD`) are detected automatically.

### 2. Pair a Remote Server (Zero Port-Forwarding Needed)

On your **remote server** (Linux/macOS, behind NAT or firewall):

```bash
wisp daemon --bind 127.0.0.1:7420 --node-name server-1
```

Generate a 5-minute Iroh pairing ticket on your **laptop** (or click **`+ Pair`** in the Web UI):

```bash
wisp pair
# Prints: wisp join wisp1_...
```

Run that `wisp join wisp1_...` command on your **server**. Both machines connect directly over encrypted Iroh QUIC—no accounts, no open inbound ports, no SSH tunnels required.

From your laptop UI (or CLI), you can now:

```bash
# Spawn an isolated worktree session on server-1
wisp spawn --node server-1 --driver claude --workspace ~/myrepo --worktree --title "API Refactor"

# Inspect live git diff, commit remotely, or pull changes back to your laptop checkout
wisp diff <session_id>
wisp commit <session_id> -m "Implement auth middleware"
wisp pull <session_id> --to ~/myrepo

# Hand off all laptop sessions to server-1 before shutting your laptop
wisp drain server-1

# Preview a Vite/Next.js dev server running on server-1:5173
wisp forward server-1 5173
```

### 3. Connect Your Phone (LAN or Tailscale)

Bind `wisp` on your LAN/Tailscale interface (remote connections automatically require authentication while local loopback stays zero-friction):

```bash
# Option A: Over Tailscale (recommended for access from anywhere)
wisp daemon --bind 0.0.0.0:7420 --node-name laptop --public-url http://$(tailscale ip -4):7420

# Option B: On your home/office Wi-Fi LAN
wisp daemon --bind 0.0.0.0:7420 --node-name laptop --public-url http://<your-lan-ip>:7420
```

Then:
1. Open the Web UI on your laptop and click **`Phone`** in the bottom-left sidebar footer.
2. Scan the single-use **QR code** with your phone camera—it sets a BLAKE3-signed `HttpOnly` cookie and lands directly in your fleet UI.
3. Use **Add to Home Screen** (iOS Safari / Android Chrome) to install **wisp** as a standalone PWA, and enable **Approval & Push Alerts** inside the `Phone` modal.

> **Tip:** For iOS/Android OS push notifications over HTTPS, put Tailscale Serve (`tailscale serve https / http://127.0.0.1:7420`) or Caddy in front and pass `--public-url https://<your-host>.ts.net`.

## Auto-Injected MCP Tools (`wisp mcp-bridge`)

When spawning native CLI drivers (`claude`, `codex`, `pi`, `acp`), `wisp` automatically injects a per-session scoped stdio MCP server (`wisp mcp-bridge`) authenticated by an ephemeral session token and governed by `SessionPolicy`:

- `wisp_list_peers` — inspect paired Iroh nodes and fleet sessions
- `wisp_spawn` — spawn a local or remote peer agent (with optional `attach_workspace: true`)
- `wisp_send` / `wisp_reply` — send durable, auto-waking inter-agent envelopes (with optional `attach_workspace: true`)
- `wisp_share_artifact` — publish a file into the BLAKE3 blob store
- `wisp_expose_port` — announce a local dev preview port so clients can open it via Iroh `/wisp/tunnel/1`
- `wisp_thread_status` — inspect thread membership and remaining hop/turn budgets

## Workspace Crates

- `wisp-proto` — Canonical commands, events, envelopes, pairing tickets, migration bundles, workspace diff/pull types, and Iroh RPC/blob/tunnel/PTY frames.
- `wisp-store` — SQLite WAL event log, atomic approvals, inbox/outbox, peer ACLs, session directory, forking, and migration.
- `wisp-workspace` — Content-addressed BLAKE3 `BlobStore`, git-aware workspace delta packing (`git diff HEAD --binary`, unpushed `commits.bundle`, untracked files), per-session `git worktree` isolation, live diff/commit/revert, and pull-back patching.
- `wisp-net` — Iroh 1.6 `Endpoint` + `Router` (`ALPN: /wisp/rpc/1`, `/wisp/blob/1`, `/wisp/tunnel/1`, `/wisp/pty/1`), persistent Ed25519 keys, framed QUIC bi-streams, and live subscriptions.
- `wisp-mcp` — Spec-compliant MCP JSON-RPC 2.0 stdio bridge (`wisp mcp-bridge`) exposing the `wisp_*` toolset.
- `wisp-drivers` — `AgentDriver` trait + `mock`, `claude`, `codex`, `pi`, and generic `acp` adapters with Tier-1 native state teleport & JSONL path remapping.
- `wisp-daemon` — Durable actor supervisor, transparent multi-node RPC/blob/tunnel/PTY routing, dual-trust remote auth & QR encoder, WebSocket/HMR preview proxy, scoped MCP execution, `axum` HTTP/WS API, and embedded `web/` UI + PWA.
- `wisp-tui` — `ratatui` interactive terminal client.
- `wisp-cli` — Single `wisp` binary entrypoint.
