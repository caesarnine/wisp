# wisp

Claude Code, Codex, Pi, and OpenCode across your machines.

Bring your own subscriptions and local CLIs. One Rust binary links your laptop, servers, and phone over encrypted Iroh QUIC: no accounts, no API proxy. Each machine runs the official coding CLIs you already have signed in (Claude Pro/Max, ChatGPT Plus/Pro, or provider API keys), backed by a local SQLite WAL event log and embedded Web UI, native terminal UI (`wisp tui`), and QR-paired mobile approvals.

Website: https://wisp.binal.pub | Agent guide: https://wisp.binal.pub/llms.txt

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/img/desktop-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="docs/img/desktop-light.png" />
  <img alt="Wisp Web UI showing paired machines, a Claude Code session awaiting approval, and a git diff review pane" src="docs/img/desktop-light.png" />
</picture>

- **Bring your own subscriptions:** Runs your local `claude`, `codex`, `pi`, and `opencode` binaries directly on each machine using your existing Claude Pro/Max, ChatGPT Plus/Pro, or API credentials. Zero API proxy.
- **Different harnesses, any machine:** Every managed session gets a scoped stdio MCP bridge so Codex, Claude Code, Pi, and OpenCode can message and spawn each other natively, locally or across paired machines.
- **Manage every machine from one place:** Audit versions (`wisp agents --check-updates`), run native upgrades (`wisp upgrade all --node all`), pair servers over SSH (`wisp add-node`), and move active sessions before closing your laptop (`wisp drain`).
- **Web UI, TUI, and Phone:** Embedded browser studio on `127.0.0.1:7420`, native `wisp tui` with live theme switching (`T` / `/theme`), and QR-paired phone approvals over Wi-Fi or Tailscale.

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

## Different harnesses, any machine

Most multi-agent setups stay confined inside a single harness's subagent tree. Wisp injects a scoped local stdio MCP server (`wisp mcp-bridge`) into every managed Claude Code, Codex, Pi, and OpenCode session so different agent harnesses can discover, spawn, and message each other natively.

The same `wisp_send` and `wisp_reply` calls work identically whether both sessions run on your laptop or span a MacBook and a remote Linux server. Delivery runs over mutual-Ed25519 Iroh QUIC into a durable SQLite inbox, wakes hibernated sessions automatically, attaches uncommitted git diffs and untracked files (`attach_workspace: true`), shares files via the BLAKE3 blob store, and prevents runaway loops with per-thread hop budgets.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/img/agents-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="docs/img/agents-light.png" />
  <img alt="Wisp cross-harness thread showing Codex on a remote server messaging Claude Code on a MacBook and receiving its correlated reply live" src="docs/img/agents-light.png" />
</picture>

Scoped MCP tools per session: `wisp_list_peers`, `wisp_spawn`, `wisp_send`, `wisp_reply`, `wisp_share_artifact`, `wisp_expose_port`, and `wisp_thread_status`.

## Manage every machine from one place

Inspect health and upgrades across every paired machine, install or sign in to agents remotely, pair a Linux or GPU server over SSH, and hand off live sessions before shutting your laptop:

```sh
# Check agent versions across all paired machines and upgrade natively
wisp agents --check-updates
wisp upgrade all --node all

# Install, upgrade, or sign in to an agent on a paired server
wisp setup codex --node gpu-box

# Pair a remote server over SSH (installs wisp if missing, starts daemon, pairs over Iroh QUIC)
wisp add-node ubuntu@gpu-box

# Move running sessions with native driver state and uncommitted git diffs intact
wisp drain gpu-box

# Apply a remote or worktree diff to your local repo, or preview a remote dev port
wisp pull <session>
wisp forward gpu-box 5173
```

If you do not have SSH access to a machine, run `wisp pair` for a one-time `wisp join <ticket>` command (plus a single-line bootstrap command for fresh hosts), or pair nearby machines on the same Wi-Fi using a 6-digit SAS code (`wisp pair --approve <code>`).

## Terminal UI (`wisp tui`)

Run `wisp tui` for a full-screen terminal client backed by the same local daemon, with live light/dark theme switching (`T` or `/theme`), a `Ctrl+K` fuzzy session switcher, and live `/` slash and `@file` autocomplete.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/img/tui-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="docs/img/tui-light.png" />
  <img alt="Wisp Terminal UI showing paired machines, collapsed reasoning, structured tool calls, model and review controls, and an approval prompt" src="docs/img/tui-dark.png" />
</picture>

Key shortcuts: `Ctrl+K` fuzzy session switcher, `i` compose prompt (`/` slash and `@file` autocomplete), `a`/`s`/`d` allow once / allow session / deny approval, `!` jump to next approval/failure/unread completion, `c` model/effort/review picker, `v` git diff view, `T` (or `/theme`) toggle light/dark theme, `n` new session, `m` move session, `F` machines and agents, `?` help.

## Approve from your phone

1. Click **Phone** in the Web UI (or start with `wisp up --remote`).
2. Scan the QR code over Wi-Fi or Tailscale.
3. Add it to your home screen for a compact mobile composer and inline diff review: inspect edits, allow or deny shell commands, change model or review settings, and send follow-up prompts away from your desk.

`127.0.0.1` stays passwordless on your machine by default (pass `--require-auth` to require a token locally too), while remote browsers authenticate via an `HttpOnly` signed cookie or `0600` bearer token.

## Supported agents and your own subscriptions

Wisp executes each agent's official CLI directly on the machine where the session runs, using the subscriptions or provider API keys you already use locally.

| Agent | CLI | Auth | Protocol | Session transfer |
| --- | --- | --- | --- | --- |
| Claude Code | `claude` | Claude sub / API | `stream-json` | Native session + git diff |
| OpenAI Codex | `codex` | ChatGPT sub / API | `app-server` JSON-RPC | Native session + git diff |
| Pi | `pi` | Local provider config | `--mode rpc` | Native session + git diff |
| OpenCode / ACP | `opencode acp` | Local provider config | ACP JSON-RPC | Transcript + git diff |

Switch models, reasoning effort, and review modes (`ask`, `accept_edits`, `auto`, `bypass`, `plan`) live inside any session (`wisp config <session> --model opus --effort high --mode ask`). Review unified or split diffs across uncommitted edits or full branch scopes, attach inline line comments directly to the composer, or run parallel sessions in isolated branches with `wisp spawn --driver claude --worktree`.

## Architecture and security model

- **No API proxy:** Wisp never handles model API keys or proxies LLM traffic. Each machine executes its own local `claude`, `codex`, `pi`, or `opencode` binary directly using your existing credentials.
- **Peer transport:** Machines connect over Iroh 1.6 QUIC with mutual Ed25519 peer authentication. Relay fallback handles NAT traversal when direct UDP hole-punching is unavailable; pass `--local-only` to disable relays and stay strictly on LAN.
- **HTTP and remote auth:** The daemon binds `127.0.0.1:7420` by default (passwordless on loopback; pass `--require-auth` to require bearer auth locally too). Enabling `--remote` binds a reachable interface and enforces a `0600` bearer token or BLAKE3-signed `HttpOnly` QR cookie for all non-loopback clients.
- **Persistence:** Session timelines, approvals, inter-agent inboxes, and peer metadata live in a local SQLite WAL database per machine so sessions survive restarts and reconnects cleanly. Install as a background service with `wisp service install`.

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
