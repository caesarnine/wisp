# wisp

Run Claude Code, Codex, and Pi across your laptop, remote servers, and phone from one browser tab or terminal.

No accounts, no cloud relay to sign up for, and no port forwarding. Sessions keep running in the background on your machines, let you review diffs and preview dev servers, and can move between your laptop and a server whenever you want.

## Install

```bash
curl -fsSL https://raw.githubusercontent.com/caesarnine/wisp/main/install.sh | sh
```

Start Wisp and open the web UI:

```bash
wisp
```

Check which coding agents are installed and signed in on your machine:

```bash
wisp doctor
wisp setup
```

`wisp` uses the Claude Code, Codex, Pi, or OpenCode CLI already on your machine (and your own subscriptions or API keys). You can also install or sign in to agents from the **Agents** panel inside the web UI.

## What you can do

- **Run agents anywhere.** Start sessions on your laptop or on a paired Linux/GPU server from the same sidebar.
- **Move work when you close your laptop.** Hand off a single session (`wisp move`) or everything running locally (`wisp drain my-server`) so agents keep working while your laptop sleeps.
- **Review changes, run shell commands, and preview apps.** Each session has a built-in git diff viewer (with file revert, commit, and pull-to-laptop), an interactive terminal, optional isolated git worktrees, and live previews for dev servers running on a remote machine.
- **Check in from your phone.** Turn on phone access in one click, scan a QR code over Wi-Fi or Tailscale, and approve tool calls or send follow-ups from your phone.
- **Let agents hand off work to each other.** Sessions can message each other, pass along uncommitted changes, or share files.

## Connect your devices

Click **+ Connect** in the web UI, or use the CLI:

### Another computer on the same Wi-Fi

Start `wisp` on both computers. They find each other on your local network automatically:

1. Open **+ Connect → Machines**.
2. Click **Pair** next to the other computer.
3. Confirm the matching 6-digit code on the other screen (or run `wisp pair --approve <code>`).

### A remote server over SSH

Install `wisp` on the server (if needed), start it, and pair it in one command:

```bash
wisp add-node ubuntu@gpu-box
```

If you don't have SSH access from this machine, run `wisp pair` to print a one-time `wisp join ...` command (and a single-line install+join command for a fresh server).

### Your phone

1. Click **Phone** in the bottom-left of the web UI (or start with `wisp up --remote`).
2. Click **Turn On Phone Access**.
3. Scan the QR code with your phone camera. Wisp automatically picks your Tailscale or Wi-Fi address and keeps `localhost` passwordless while requiring QR/token auth for remote devices.
4. Add the page to your home screen for a standalone app with approval notifications.

## Everyday commands

```bash
wisp                                        # start (or attach) and open the web UI
wisp tui                                    # terminal UI
wisp doctor                                 # check agents, auth, and reachable phone URLs
wisp setup [claude|codex|pi|acp]            # install or sign in to an agent
wisp service install                        # run wisp automatically in the background

wisp spawn --driver claude --worktree       # start a session in its own git worktree
wisp spawn --node gpu-box --driver codex    # start a session on a paired server
wisp diff <session>                         # view uncommitted changes
wisp commit <session> -m "Fix auth"         # commit changes in a session's workspace
wisp pull <session>                         # pull a remote/worktree session's diff locally
wisp drain gpu-box                          # move all local sessions to gpu-box
wisp forward gpu-box 5173                   # preview gpu-box:5173 in your local browser
```

<details>
<summary>Building from source &amp; how it works</summary>

### Build from source

Requires Rust 1.85+ (edition 2024) and `git`:

```bash
git clone https://github.com/caesarnine/wisp.git
cd wisp
cargo install --path crates/wisp-cli --force
```

### Architecture

Wisp is a single Rust binary (`wisp-cli`) backed by a local SQLite WAL event store and direct peer-to-peer encrypted connections via Iroh 1.6 QUIC.

- **Peers** authenticate mutually with Ed25519 keys (no central server or user accounts).
- **Sessions** persist their full event history locally so they survive crashes and can migrate between machines with native driver state (Claude, Codex, Pi) plus uncommitted git diffs.
- **Agent tools** are exposed to native CLIs via a per-session stdio MCP bridge (`wisp mcp-bridge`), giving agents `wisp_list_peers`, `wisp_spawn`, `wisp_send`, `wisp_reply`, `wisp_share_artifact`, `wisp_expose_port`, and `wisp_thread_status`.

Workspace layout:

- `crates/wisp-proto` — wire types, pairing tickets, and RPC/WS messages
- `crates/wisp-store` — SQLite event log, approvals, and peer store
- `crates/wisp-workspace` — git worktrees, diff/commit/revert, and blob storage
- `crates/wisp-net` — Iroh QUIC transport (RPC, blobs, port tunnels, PTY)
- `crates/wisp-drivers` — adapters and diagnostics for Claude Code, Codex, Pi, ACP, and Mock
- `crates/wisp-mcp` — stdio MCP bridge injected into native agents
- `crates/wisp-daemon` — session supervisor, LAN discovery, remote auth, HTTP/WS API, and embedded `web/` UI
- `crates/wisp-tui` — ratatui terminal client
- `crates/wisp-cli` — CLI entrypoint

</details>
