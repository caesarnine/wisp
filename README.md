# wisp

Run Claude Code, Codex, Pi, and OpenCode in parallel, on one machine or across all of them.

Bring your own subscriptions and local CLIs (Claude Pro/Max, ChatGPT Plus/Pro, or provider API keys). One Rust binary runs a local daemon per machine with no accounts or API proxy, pairs remote servers peer-to-peer, and gives you a browser UI, a terminal UI (`wisp tui`), and a QR-paired phone companion.

Website: https://wisp.binal.pub | Agent guide: https://wisp.binal.pub/llms.txt

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/img/desktop-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="docs/img/desktop-light.png" />
  <img alt="Wisp Web UI showing the Inbox sidebar with nested cross-machine child sessions, a Claude Code thread, and a syntax-highlighted git diff drawer" src="docs/img/desktop-light.png" />
</picture>

- **One inbox for parallel agents:** Launch multiple sessions in isolated git worktrees with auto-approve on by default. Sessions sort into `Needs you`, `Ready`, `Working`, and `Open`, with child agents nested under their parent in `Inbox` and listed under their host server in `Machines`.
- **Cross-harness, cross-machine MCP:** Every session receives a local MCP bridge (`wisp mcp-bridge`) scoped to its session and thread, so Claude Code, Codex, Pi, and OpenCode can spawn and message each other natively on one laptop or across paired servers.
- **Bring your own subscriptions:** Runs your local `claude`, `codex`, `pi`, and `opencode` binaries directly on each machine. No accounts, no API proxy.
- **Browser, terminal, and phone:** Embedded Web UI on `127.0.0.1:7420`, `wisp tui` (with opt-in `--vim`), and a mobile PWA paired via QR code over Wi-Fi or Tailscale.

## Install

Prebuilt macOS and Linux binaries (`arm64`, `x86_64`, verified with SHA-256, installed to `~/.local/bin/wisp`):

```sh
curl -fsSL https://wisp.binal.pub/install.sh | sh
```

Or install from source with Cargo (Rust 1.85+, edition 2024):

```sh
cargo install --git https://github.com/caesarnine/wisp.git wisp-cli
```

Start the local daemon and open the Web UI (or run `wisp tui` in your terminal):

```sh
wisp
wisp doctor
wisp setup
```

`wisp doctor` checks which coding CLIs are installed, signed in, and up to date, and prints reachable Wi-Fi or Tailscale URLs for phone access.

## One inbox for parallel work

Wisp is built for kicking off several coding agents at once and checking back when they finish:

- **Git worktrees and inline diff review:** Isolate parallel runs on separate branches (`--worktree`), read unified or split diffs across uncommitted edits or the whole branch, click any line to attach a comment chip to your next prompt, and commit, push, or open a PR.
- **Archive and undo:** Clear finished sessions with `e` (undo with `u` in the TUI or the toast in the Web UI) without deleting history.
- **Auto-approve by default:** Let trusted sessions keep running without babysitting prompts, or switch any session live between `auto`, `accept_edits`, `ask`, `plan`, and `bypass` (`Full access` in the UI).

## Let different agents talk to each other

Most multi-agent tools stay locked inside a single harness's subagent loop. Wisp injects a local stdio MCP server (`wisp mcp-bridge`) scoped to each session's identity and thread into every managed Claude Code, Codex, Pi, and OpenCode run so different harnesses can discover, spawn, and message each other directly.

`wisp_spawn`, `wisp_send`, and `wisp_reply` work identically whether both sessions run on your laptop or span a MacBook and a remote Linux server. Build in Claude Code on your laptop, spawn Codex on a remote box with your uncommitted diff and untracked files attached (`attach_workspace: true`), wake hibernated sessions automatically, share files via the BLAKE3 blob store, and cap runaway loops with per-thread hop budgets.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/img/agents-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="docs/img/agents-light.png" />
  <img alt="Wisp Machines view showing a Codex session spawned on @gpu-box with parent provenance, verifying a patch from Claude Code on @macbook and replying live over MCP" src="docs/img/agents-light.png" />
</picture>

Scoped MCP tools per session: `wisp_list_peers`, `wisp_spawn`, `wisp_send`, `wisp_reply`, `wisp_share_artifact`, `wisp_expose_port`, and `wisp_thread_status`.

## Manage every machine from one place

Start on one laptop and add servers whenever you want them. Pair a remote Linux or GPU box over SSH, keep CLIs updated across every paired machine, hand off live sessions before shutting your laptop, and pull remote diffs back into your local checkout:

```sh
# Check agent versions across all paired machines and upgrade natively
wisp agents --check-updates
wisp upgrade all --node all

# Install, upgrade, or sign in to an agent on a paired server
wisp setup codex --node gpu-box

# Pair a remote server over SSH (installs wisp if missing, starts daemon, pairs peer-to-peer)
wisp add-node ubuntu@gpu-box

# Move running sessions with native driver state and uncommitted git diffs intact
wisp drain gpu-box

# Apply a remote or worktree diff to your local repo, or preview a remote dev port
wisp pull <session>
wisp forward gpu-box 5173
```

Without SSH access, run `wisp pair` to print a one-time `wisp join <ticket>` command, or pair machines on the same Wi-Fi with a 6-digit SAS code (`wisp pair --approve <code>`).

## Terminal UI (`wisp tui`)

Run `wisp tui` for a full-screen terminal client backed by the same local daemon. Start typing immediately to compose prompts, or pass `wisp tui --vim` for modal Vim-style browsing. It shares the same 5-bucket Inbox and child trees, opens a 3-pane responsive split on wide terminals (thread + diff or child inspector), auto-detects terminal light/dark backgrounds via OSC 11 (`T` or `/theme` to override), negotiates Kitty keyboard input, and copies cleanly over `$TMUX` via OSC 52.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/img/tui-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="docs/img/tui-light.png" />
  <img alt="Wisp Terminal UI showing the 3-pane layout with Inbox, nested child agent row, thread timeline, inline approval dock, split git diff, and direct composer" src="docs/img/tui-dark.png" />
</picture>

Key shortcuts:

- **Compose:** start typing immediately (`Enter` send, `Shift+Enter` or `Ctrl+J` newline, `/` slash commands, `@file` autocomplete, `Ctrl+G` edit prompt in `$EDITOR`)
- **Navigate:** `Ctrl+K` / `Ctrl+P` fuzzy command and session palette from anywhere, `Esc` browse mode (`j`/`k`, `!` next attention)
- **Actions (`Ctrl+X` leader chords with live Which-Key bar):** `d` diff split, `i` inspect child, `e` archive, `u` undo archive, `m` move session, `f` machines and agents
- **Review & approvals (browse mode):** `c` inline diff comment, `r` mark file reviewed, `a`/`s`/`d` allow once / allow session / deny, `T` cycle theme, `?` help

## Check in from your phone

1. Click the **Phone** icon in the Web UI sidebar footer (or start with `wisp up --remote`).
2. Scan the QR code over Wi-Fi or Tailscale.
3. Add it to your home screen to check your Inbox, inspect nested child runs, swipe to archive, dictate a new task, review diffs, or steer a running agent away from your desk.

`127.0.0.1` stays passwordless on your machine by default (pass `--require-auth` to lock loopback too), while remote browsers authenticate with a signed `HttpOnly` cookie or `0600` bearer token.

## Supported agents

Wisp executes each agent's official CLI directly on the machine where the session runs, using the subscriptions or API keys you already use locally.

| Agent | CLI | Auth | Protocol | Session transfer |
| --- | --- | --- | --- | --- |
| Claude Code | `claude` | Claude sub / API | `stream-json` | Native session + git diff |
| OpenAI Codex | `codex` | ChatGPT sub / API | `app-server` JSON-RPC | Native session + git diff |
| Pi | `pi` | Local provider config | `--mode rpc` | Native session + git diff |
| OpenCode / ACP | `opencode acp` | Local provider config | ACP JSON-RPC | Transcript + git diff |

Switch models, reasoning effort, and approval modes (`auto`, `accept_edits`, `ask`, `plan`, `bypass`) live inside any session (`wisp config <session> --model opus --effort high --mode auto`).

## How it works

```text
  Laptop (@macbook)                               Remote Server (@gpu-box)
  +-------------------------------------+         +-------------------------------------+
  |  Web UI · wisp tui · CLI            |         |  wisp daemon (SQLite WAL)           |
  |  wisp daemon (SQLite WAL)           |<=======>|  wisp mcp-bridge (stdio)            |
  |  wisp mcp-bridge (stdio)            |  Iroh   |  claude · codex · pi · opencode     |
  |  claude · codex · pi · opencode     |  QUIC   +-------------------------------------+
  +------------------+------------------+  (P2P)
                     |                    Ed25519 · RPC · BLAKE3 blobs · tunnels · PTY
                     | Wi-Fi or Tailscale (any daemon)
                     | (QR HttpOnly cookie)
            +--------+--------+
            | Phone (Web PWA) |
            +-----------------+
```

- **Peer-to-peer via [Iroh](https://www.iroh.computer/):** Paired machines connect directly over encrypted Iroh QUIC using mutual Ed25519 keys, with no port forwarding or VPN required. When strict firewalls block direct UDP, Iroh falls back to an end-to-end encrypted relay; pass `--local-only` to disable relays and stay strictly on LAN. Four custom ALPN protocols share that connection: RPC (events, prompts, MCP envelopes), BLAKE3 blobs (diffs and artifacts), port tunnels, and PTY streams.
- **No API proxy:** Wisp never handles model API keys or proxies LLM traffic. Each machine invokes its own local `claude`, `codex`, `pi`, or `opencode` binary directly using your existing login.
- **Native session transfer:** `wisp move` and `wisp drain` pack native Claude Code, Codex, or Pi session state with a BLAKE3-verified git delta of your branch, staged/unstaged edits, and untracked files, falling back to transcript handoff for ACP.
- **Local SQLite WAL and hibernate:** Timelines, approvals, inter-agent inboxes, and peer metadata live in one local SQLite WAL database per machine so sessions survive restarts. Idle sessions hibernate at zero CPU and wake automatically when a prompt or envelope arrives. Install as a background service with `wisp service install`.
- **Loopback vs. remote auth:** The daemon binds `127.0.0.1:7420` passwordless by default (pass `--require-auth` to require bearer auth locally too). `--remote` binds a reachable interface and enforces a `0600` bearer token or BLAKE3-signed `HttpOnly` cookie for all non-loopback clients.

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
- `crates/wisp-daemon`: session supervisor, LAN discovery, remote auth, HTTP/WS API, and embedded `web/dist/` bundle (pre-built in git so `cargo install` needs no Node.js)
- `crates/wisp-tui`: `ratatui` terminal client
- `crates/wisp-cli`: CLI entrypoint
- `web/`: React + TypeScript + Tailwind v4 frontend (`npm --prefix web run build` rebuilds `web/dist/`)

</details>

## License

Dual-licensed under MIT or Apache-2.0. See `Cargo.toml`.
