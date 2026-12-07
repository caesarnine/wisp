# wisp

Run Claude Code, Codex, Pi, and OpenCode across your laptop, remote servers, and phone from one browser tab or terminal.

Bring your own subscriptions and local CLIs. Wisp is a single Rust binary backed by a local SQLite WAL event log and direct encrypted Iroh QUIC connections, with no account to create and no API proxy. Each machine runs the coding CLIs you already have installed using your own subscriptions or API keys, and every session gets a scoped stdio MCP bridge so agents can message, spawn, and pass uncommitted diffs across machines.

Website: https://wisp.binal.pub | Agent guide: https://wisp.binal.pub/llms.txt

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/img/desktop-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="docs/img/desktop-light.png" />
  <img alt="Wisp Web UI showing paired machines, a Claude Code session awaiting approval, and a git diff review pane" src="docs/img/desktop-light.png" />
</picture>

- **Bring your own subscriptions:** Drives the local `claude`, `codex`, `pi`, and `opencode` binaries already signed in on each machine (Claude Pro/Max, ChatGPT Plus/Pro, or provider API keys). Zero API proxy.
- **Zero accounts, direct P2P:** Pair machines over SSH, one-time tickets, or 6-digit LAN SAS codes over mutual-Ed25519 Iroh QUIC, with no port forwarding (`--local-only` for strict LAN).
- **Agents talk across machines:** Every session receives a scoped stdio MCP bridge to spawn peers on remote nodes, attach uncommitted git diffs, and share BLAKE3 artifacts.
- **Web UI, TUI, and Phone:** Embedded browser studio, native `wisp tui`, and QR-paired mobile approvals over Wi-Fi or Tailscale.

## Install

Prebuilt macOS and Linux binaries (`arm64`, `x86_64`, verified with SHA-256, installed to `~/.local/bin/wisp`):

```sh
curl -fsSL https://wisp.binal.pub/install.sh | sh
```

Or install from source with Cargo (Rust 1.85+, edition 2024):

```sh
cargo install --git https://github.com/caesarnine/wisp.git wisp-cli
```

Start the local daemon and open the Web UI (or use `wisp tui` for the terminal client):

```sh
wisp
wisp doctor
wisp setup
```

`wisp doctor` checks which coding CLIs are installed, authenticated, and up to date, and prints reachable Wi-Fi or Tailscale URLs for phone access.

## Supported agents

Wisp executes each agent's official CLI on the machine where the session runs, using the subscriptions or API keys you already use locally.

| Agent | CLI | Auth | Protocol | Session transfer |
| --- | --- | --- | --- | --- |
| Claude Code | `claude` | Claude sub / API | `stream-json` | Native session + git diff |
| OpenAI Codex | `codex` | ChatGPT sub / API | `app-server` JSON-RPC | Native session + git diff |
| Pi | `pi` | Local provider config | `--mode rpc` | Native session + git diff |
| OpenCode / ACP | `opencode acp` | Local provider config | ACP JSON-RPC | Transcript + git diff |

You can switch models, reasoning effort, and review modes (`ask`, `accept_edits`, `auto`, `bypass`, `plan`) live inside any session, and run native agent upgrades across paired machines with `wisp upgrade all --node all`.

## Connecting machines and phones

### Remote server over SSH

Install `wisp` on the server (if missing), start the daemon, and pair it over Iroh QUIC:

```sh
wisp add-node ubuntu@gpu-box
```

If you do not have direct SSH access, run `wisp pair` to print a one-time `wisp join <ticket>` command (plus a single-line install-and-join command for fresh hosts).

### Another computer on the same Wi-Fi

Start `wisp` on both machines. They discover each other on the local network automatically:

1. Open **+ Connect -> Machines** in the Web UI.
2. Click **Pair** next to the other machine.
3. Confirm the matching 6-digit SAS code on the second screen (or run `wisp pair --approve <code>`).

### Your phone

1. Click **Phone** in the bottom-left of the Web UI (or start with `wisp up --remote`).
2. Turn on phone access and scan the QR code over Wi-Fi or Tailscale.
3. Add the page to your home screen for a compact mobile view to inspect diffs, approve or deny tool calls, switch review modes, and send follow-ups away from your desk.

## Workflows

### Agent-to-agent messaging across machines

Every managed Claude, Codex, Pi, or ACP session automatically receives a scoped local stdio MCP server (`wisp mcp-bridge`). One agent can spawn or message another session on any paired machine, attach its uncommitted git diff and untracked files (`attach_workspace: true`), publish files into the BLAKE3 blob store, or expose a loopback dev port over Iroh.

```json
// Claude on @macbook hands uncommitted changes to Codex on @gpu-box
wisp_send({
  "target_session": "ses_gpu_codex",
  "message": "Run the test suite against this patch and send back results.json.",
  "attach_workspace": true
})

// Codex wakes on @gpu-box, applies the diff, and replies with a content-addressed artifact
wisp_share_artifact({ "path": "bench/results.json" })
wisp_reply({
  "target_session": "ses_mac_claude",
  "correlation_id": "msg_01jq8f",
  "message": "Suite passed on @gpu-box. Attached bench/results.json."
})
```

Delivery runs over mutual-Ed25519 Iroh QUIC into a durable SQLite inbox and wakes hibernated sessions automatically. Per-thread hop budgets prevent runaway loops, a live participants strip shows active peers in each thread, and you can jump into any session yourself with `@machine/session` from the Web UI or `wisp tui`.

Injected MCP tools: `wisp_list_peers`, `wisp_thread_status`, `wisp_spawn`, `wisp_send`, `wisp_reply`, `wisp_share_artifact`, and `wisp_expose_port`.

### Move sessions before closing your laptop

Hand off a single session or every local session to a paired server with native driver state and uncommitted git diffs attached:

```sh
wisp move <session> --to gpu-box
wisp drain gpu-box
```

### Diff review, worktrees, commits, and local pull

Start isolated sessions on separate git branches with `--worktree`. In the Web UI, switch between uncommitted edits and full branch diffs in unified or split view, click any line to attach an inline comment chip straight to the composer, revert single files, commit, push, or open a PR. Across machines, a 4-state attention inbox surfaces sessions needing approval, failed runs, and finished unread completions (`Alt+A` in Web UI, `!` in `wisp tui`).

```sh
wisp spawn --driver claude --worktree
wisp spawn --node gpu-box --driver codex --mode auto
wisp diff <session>
wisp commit <session> -m "Fix framing length check"
wisp pull <session>
```

### Live config, port previews, upgrades, and background service

```sh
wisp config <session> --model opus --effort high --mode ask
wisp forward gpu-box 5173
wisp agents --check-updates
wisp upgrade all --node all
wisp service install
```

### Terminal UI (`wisp tui`)

Run `wisp tui` for a full-screen terminal client backed by the same daemon, using adaptive ANSI colors that follow your terminal theme.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/img/tui-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="docs/img/tui-light.png" />
  <img alt="Wisp Terminal UI showing paired machines, collapsed reasoning, tool calls, model and review controls, and an approval prompt" src="docs/img/tui-dark.png" />
</picture>

Key shortcuts: `Ctrl+K` fuzzy session switcher, `i` compose prompt (with live `/` slash and `@file` autocomplete), `a`/`s`/`d` allow once / allow session / deny approval, `!` jump to next approval/failure/unread completion, `c` model/effort/review picker, `v` git diff view, `n` new session, `m` move session, `F` machines and agents, `?` help.

## Architecture and security model

- **No API proxy:** Wisp never handles model API keys or proxies LLM requests. Each machine executes its own local `claude`, `codex`, `pi`, or `opencode` binary directly using your existing credentials.
- **Peer transport:** Machines connect over Iroh 1.6 QUIC with mutual Ed25519 peer authentication. Iroh uses a relay fallback for NAT traversal when direct UDP hole-punching is unavailable; pass `--local-only` to disable relays and restrict traffic to your LAN.
- **HTTP and remote auth:** The daemon binds `127.0.0.1:7420` by default (passwordless on loopback; pass `--require-auth` to require bearer auth locally too). Enabling `--remote` binds a reachable interface and enforces a `0600` bearer token or BLAKE3-signed `HttpOnly` QR cookie for all non-loopback clients.
- **Persistence:** Session timelines, approvals, inter-agent inboxes, and peer records live in a local SQLite WAL database per machine so sessions survive restarts and reconnects cleanly.

<details>
<summary>Building from source and workspace layout</summary>

Requires Rust 1.85+ (edition 2024) and `git`:

```sh
git clone https://github.com/caesarnine/wisp.git
cd wisp
cargo install --path crates/wisp-cli --force
cargo test --workspace
```

Workspace crates:

- `crates/wisp-proto`: wire types, pairing tickets, and HTTP/WS/RPC messages
- `crates/wisp-store`: SQLite WAL event log, approvals, and peer store
- `crates/wisp-workspace`: git worktrees, diff/commit/revert, and blob storage
- `crates/wisp-net`: Iroh QUIC transport (RPC, blobs, port tunnels, PTY)
- `crates/wisp-drivers`: adapters and diagnostics for Claude Code, Codex, Pi, ACP, and Mock
- `crates/wisp-mcp`: per-session stdio MCP bridge (`wisp mcp-bridge`)
- `crates/wisp-daemon`: session supervisor, LAN discovery, remote auth, HTTP/WS API, and embedded `web/` UI
- `crates/wisp-tui`: `ratatui` terminal client
- `crates/wisp-cli`: CLI entrypoint

</details>

## License

Dual-licensed under MIT or Apache-2.0. See `Cargo.toml`.
