# wisp

One inbox for running Claude Code, Codex, Antigravity, Pi, and OpenCode in parallel, on one laptop or across your servers.

Bring your own local CLIs and subscriptions (Claude Pro/Max, ChatGPT Plus/Pro, Google AI / Gemini Enterprise, or provider API keys). One Rust binary runs a local daemon per machine with no account or API proxy, pairs remote machines peer-to-peer over Iroh, and gives you a browser UI, a terminal UI (`wisp tui`), and direct phone access at `app.wisp.binal.pub`.

Website: https://wisp.binal.pub | Browser client: https://app.wisp.binal.pub | Agent guide: https://wisp.binal.pub/llms.txt

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/img/desktop-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="docs/img/desktop-light.png" />
  <img alt="Wisp Web UI showing the Inbox sidebar with nested cross-machine child sessions, a Claude Code thread with plan steps and context usage, and a syntax-highlighted git diff drawer" src="docs/img/desktop-light.png" />
</picture>

## Install

Prebuilt macOS and Linux binaries (`arm64`, `x86_64`, verified with SHA-256, installed to `~/.local/bin/wisp`):

```sh
curl -fsSL https://wisp.binal.pub/install.sh | sh
```

Or build from source with Cargo (Rust 1.85+, edition 2024):

```sh
cargo install --git https://github.com/caesarnine/wisp.git wisp-cli
```

Start the local daemon and open the Web UI, or inspect your installed CLIs:

```sh
wisp
wisp doctor
wisp setup
```

`wisp doctor` checks which coding CLIs are installed and signed in, prints their versions, and lists reachable Wi-Fi or Tailscale URLs for phone access.

## One inbox for parallel work

Wisp is built for kicking off several coding agents at once and checking back when they need you or finish:

- **Five-bucket Inbox:** Sessions sort into `Needs you`, `Ready`, `Working`, `Open`, and `Archived`. Child agents stay nested under their parent in `Inbox` and grouped by host server in `Machines`. Clear finished runs with `e` (and undo with `u` in the TUI or the toast in the Web UI) without deleting history.
- **Git worktrees and inline diff review:** Isolate parallel runs on separate branches (`--worktree`), read unified or split diffs across uncommitted edits or the whole branch, click any line to attach a comment to your next prompt, and commit, push, or open a PR.
- **Plans, context, and compaction:** Follow multi-step checklists in a pinned Plan Bar, watch live context window usage in the header, and compact long sessions on demand (`wisp compact <id>` or `/compact`).
- **Interactive prompts, images, and live output:** Answer structured agent questions and plan reviews inline, attach screenshots directly in the composer, and watch streaming command output and nested subagents as they run.
- **Live session controls:** Auto-approve stays on by default so trusted runs keep moving. Switch models, reasoning effort, or approval level (`auto`, `accept_edits`, `ask`, `plan`, `bypass`, labeled `Full access` in the UI) mid-session without restarting.

## Let different agents talk to each other

Most multi-agent setups stay locked inside one harness's own subagent loop. With Wisp, you can start a patch in Claude Code on your laptop, have it spawn Codex on a remote server with your uncommitted diff attached (`attach_workspace: true`), and read Codex's reply straight back in the original thread.

Every managed Claude Code, Codex, Antigravity, Pi, or OpenCode session gets a local stdio MCP bridge (`wisp mcp-bridge`) scoped to its session identity and thread. `wisp_spawn`, `wisp_send`, and `wisp_reply` work the same way on one machine or across paired servers. Messages land in a durable SQLite inbox, wake hibernated sessions automatically, share files via a BLAKE3 blob store, and cap runaway loops with per-thread hop budgets.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/img/agents-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="docs/img/agents-light.png" />
  <img alt="Wisp Machines view showing a Codex session spawned on @gpu-box with parent provenance, verifying a patch from Claude Code on @macbook and replying live over MCP" src="docs/img/agents-light.png" />
</picture>

Wisp exposes the same tools across machines. Agents can discover peers with `wisp_list_peers`, delegate with `wisp_spawn`, exchange messages with `wisp_send` and `wisp_reply`, publish files with `wisp_share_artifact`, and inspect the task with `wisp_thread_status`. They can also record observations with `wisp_update_knowledge`, use `wisp_expose_port`, and request an explicitly enabled command with `wisp_run`.

## Named agents and automations

Open **Agents** in the sidebar or phone Inbox to give a conversation an optional address. Use **Automations** to schedule messages or subscribe to topics. **Activity → Trigger history** shows which rule fired, which machine queued it, and whether the receiving inbox accepted it. Expand a row to see the creator and delivery history. Click the conversation to see what the agent actually did.

A name belongs to one owner daemon. Moving a session keeps its ID. Editing the address can switch future messages to another conversation without moving its history. Already queued messages keep their original recipient. Direct messages resolve names across reachable hosts and reject ambiguous matches. Use the exact session ID when the address owner is offline or names collide. Address instructions are optional context included in automated messages sent to that name.

For example, use `wisp ls` to find a session ID, then run these on your scheduler host.

```sh
wisp bind research "$SESSION_ID" --description "Reviews training runs"
wisp send @research "Which experiments are still running?"
wisp schedule @research "Check progress" --after 30m
wisp schedule @research "Summarize overnight runs" --cron '0 8 * * 1-5' --timezone America/New_York
wisp subscribe @research 'ml/runs/*' --filter '{"project":"demo"}' --once --message "Review the result"
wisp publish ml/runs/finished --json '{"project":"demo","accuracy":94}'
wisp automations
```

- Choose the same owner with `--node <machine>` when binding, scheduling, subscribing and publishing remotely. The owner needs a directory entry for the target, which can run on another paired machine. Topics are scoped to one owner. A publication matches current subscribers only.
- Use `--after` with a positive integer and `s`, `m`, `h` or `d`, `--at` with an RFC 3339 timestamp, or `--cron` with five fields and an optional IANA time zone (UTC by default). An owner returning from downtime sends one catch-up for missed times. Paused topic rules skip events. Paused timers catch up once on resume.
- Manage a rule by ID with `wisp pause-rule`, `wisp resume-rule` or `wisp cancel`. Cancellation removes pending deliveries. Messages already in flight or accepted by an inbox can still run. Use `wisp bind … --revision N` to replace a binding, or `wisp unbind research --revision N` to remove it after cancelling its rules.
- Built-ins include `wisp/machine/online` and `offline` (fields `machine`, `endpoint_id`), `wisp/session/created`, `idle` and `failed` (`session_id`), `wisp/command/exited` (`run_id`, `exit_code`), `wisp/artifact/published` and `wisp/approval/requested`. Machine events reflect the owner's view of other machines. A trailing `/*` matches a topic prefix. Filters compare top-level JSON fields exactly.
- Use `wisp_list_peers` to discover names in `profiles[].agents`. Agents can use `wisp_send` with an address, `wisp_set_status` to report progress, and `wisp_schedule`, `wisp_subscribe`, `wisp_publish`, `wisp_list_automations` and `wisp_cancel` with an optional `node`. The MCP tools create rules for the calling session ID and can only manage that session's own rules. Operators can choose another recipient or a persistent name. Remote management requires both prompt and manage access.
- Automatic deliveries can consume tokens. Each owner limits a recipient to 20 deliveries per rolling hour, spaces them by at least five seconds and pauses the offending rule at the limit. An agent's own publications and idle events cannot wake it directly. Dispatch retries use the same message ID for up to 24 hours. A delivery receipt covers inbox acceptance only. Check the conversation for model or tool failures before retrying actions.
- Use trusted topics. Event data is included in the agent's context. Keep credentials and sensitive data out of names, descriptions, instructions, prompts, filters and publications.

## Running a task across machines

Starting an agent creates a task automatically. Linked agents share the durable thread ID. Each agent keeps its own timeline, workspace, approval mode and drafts. Open **Task → Edit task** to give the work a title, assign an optional project, pin it, or save the objective, findings, decisions and next steps. Task notes live on the root session’s machine and follow it during a move. Editing requires that machine to be reachable. Concurrent saves check the version.

- **Inbox** shows decisions across the fleet, including nested agents. Review proposed edits and commands inline when the agent provides them. Use **Raw JSON** for the complete request. Respond without switching sessions. Press `!` to open the oldest decision when the cursor is outside a text field.
- **Projects** groups tasks by name and keeps pins first. Use `Alt+[` and `Alt+]` to switch agents inside a task. The command palette searches task names, projects, machines and capabilities.
- **Machines** shows where sessions run. Open a machine profile to edit its description and labels, or review observations attributed to a session, driver and time. Observations never change permissions or declared labels.

When you choose **Continue with…**, the model picker follows the selected machine and agent. **Automatic** checks the signed-in Codex process at startup or resume. Wisp uses the configured model if available, then the provider default or the highest-ranked visible model. Older CLIs can fall back to the local catalog. Explicit choices stay explicit.

A failed operator turn appears under **Needs you**. Review any completed tool calls before using **Retry prompt**. This sends the prompt and attachments again and can repeat side effects. You can change the model for this session in the error card. Wisp leaves the decision to retry a failed turn to you. After moving a session, expand **Moved from…** for the destination path and recovery details.

### Example with a staging worker

Run a paired daemon on the worker with the required repo and driver available. Keep the key, database and data directory on persistent storage if the worker can be replaced. On the worker, configure a profile that describes what it can do.

```sh
wisp profile --description "Staging worker" --capabilities staging-db-read,integration-tests
wisp peers
```

On the laptop, inspect the worker with `wisp profile --node staging` (use its Wisp name). Start the task on that worker if most of it needs staging access. For a single check, use **Task → Continue with…**, select a capability, choose a ready driver, and review the editable handoff. The new agent starts in the same task with approvals set to Ask. Only the prompt and explicitly selected workspace changes are sent by this action. The agent can separately read shared task context through MCP. Database access stays on the worker.

An agent can pass `required_capabilities` to `wisp_spawn`. All requested labels must match and the driver must be ready. With no explicit node, Wisp requires exactly one online match. Treat labels and observations as descriptive claims. Keep credentials and sensitive data out of profiles, prompts, artifacts and command arguments.

### Access and commands

On the destination, open the local daemon UI at a loopback address and choose **Machines → local machine profile → Access to this machine**. The same controls are available through `wisp access`. Use the peer ID printed by `wisp peers`.

```sh
wisp access "$PEER_ID"
wisp access "$PEER_ID" --deny terminal,tunnel
wisp access "$PEER_ID" --allow commands
wisp access "$PEER_ID" --deny commands
```

The destination checks the paired role and the per-peer switches for `spawn`, `prompt`, `approve`, `manage`, `workspace`, `migrate`, `terminal`, `tunnel` and `commands`. Only commands are disabled by default for an otherwise authorized operator. To enable them for that daemon’s own operators and agents, use `wisp access local --allow commands`. The HTTP API acts as the daemon operator. Use authenticated access, protect the loopback interface and avoid exposing it through a trusted reverse proxy.

These controls restrict individual operations. They provide no process sandbox. Terminals, agents and one-off commands can run code with the account’s privileges. Use a dedicated account or isolated worker with narrowly scoped credentials. Agents with spawn permission can use `wisp_run` for a session in their task, then pass its `session_id` and `run_id` to read the result. The task panel offers cancellation. Wisp executes argument arrays directly, limits each machine to eight concurrent commands and each command to five minutes, and records the arguments, caller and up to 64 KiB per output stream in the timeline.

### Review, copy and move

Publish files under **Task → Artifacts**. Use **Capture revision** before review or validation. Wisp checks the revision again when recording the result. Compare the history with a fresh capture on any agent in the task. A passing result is an operator’s report tied to that revision.

**Copy current changes** transfers a Git patch relative to HEAD and non-ignored untracked files, or a bounded folder snapshot outside Git. Inspect untracked files for secrets before sending. Folder snapshots skip symlinks and build, dependency and cache directories. The destination creates an isolated workspace and checks the transferred content. For Git, supply a checkout with the base commit or a compatible checkout that can import the bundled commits. Worktree isolation requires a Git checkout with a commit. **Use destination folder directly** explicitly allows shared edits.

**Move** changes the owner of one session. Finish the turn, resolve decisions and stop commands first. The destination checks driver readiness and the checkout. Wisp tries native resume where supported and otherwise uses a conversation checkpoint. The source records the pending move before sending. If confirmation is lost, retry the same move to the same destination to reconcile its receipt. The source stays frozen until the destination confirms or rejects the handoff. **Drain** skips archived sessions and lists failures individually. Use matching Wisp builds on both machines. A browser using the standalone Iroh app must pair directly with each target machine.

## Add servers when you need them

Start on one laptop and bring in Linux or GPU boxes later. Pair a machine over SSH, drain live sessions before closing your lid, pull remote diffs back into your local checkout, and keep every CLI updated from one place:

```sh
# Pair a remote server over SSH (installs wisp if missing, starts daemon, pairs peer-to-peer)
wisp add-node ubuntu@gpu-box

# Move running sessions with native driver state and uncommitted git diffs intact
wisp drain gpu-box

# Apply a remote or worktree diff to your local repo, or preview a remote dev port
wisp pull <session>
wisp forward gpu-box 5173

# Check agent versions across all paired machines and upgrade natively
wisp agents --check-updates
wisp upgrade all --node all

# Install, upgrade, or sign in to an agent on a paired server
wisp setup codex --node gpu-box
```

Without SSH access, run `wisp pair` to print a one-time `wisp join <ticket>` command, or pair machines on the same Wi-Fi with a 6-digit SAS code (`wisp pair --approve <code>`).

## Terminal UI (`wisp tui`)

Run `wisp tui` for a full-screen terminal client backed by the same local daemon. Start typing right away to compose prompts, or pass `wisp tui --vim` for modal Vim-style browsing. It shares the same five-bucket Inbox and child trees, opens a 3-pane responsive split on wide terminals (thread + diff or child inspector), detects light and dark terminal backgrounds via OSC 11 (`T` or `/theme` to override), negotiates Kitty keyboard input, and copies over `$TMUX` via OSC 52.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/img/tui-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="docs/img/tui-light.png" />
  <img alt="Wisp Terminal UI showing the 3-pane layout with Inbox, nested child agent row, thread timeline, expanded docked plan bar, git diff pane, and direct composer" src="docs/img/tui-light.png" />
</picture>

Key shortcuts:

- **Compose:** start typing immediately (`Enter` send, `Shift+Enter` or `Ctrl+J` newline, `/` slash commands, `@file` autocomplete, `Ctrl+G` edit prompt in `$EDITOR`)
- **Navigate:** `Ctrl+K` / `Ctrl+P` fuzzy command and session palette from anywhere, `Esc` browse mode (`j`/`k`, `!` next attention)
- **Actions (`Ctrl+X` leader chords with live Which-Key bar):** `d` diff pane, `l`/`L` plan bar, `a` archive, `u` undo archive, `m` model and approvals, `e` `$EDITOR`, `f` machines and agents
- **Review & approvals (browse mode):** `L` plan bar, `c` inline diff comment, `r` mark file reviewed, `m` move session, `a`/`s`/`d` allow once / allow session / deny, `T` cycle theme, `?` help

## Check in from your phone

Check on runs, answer agent questions, or review diffs from cellular or any remote network with no VPN or port forwarding:

```sh
wisp pair --web                 # full control (role: client)
wisp pair --web --role viewer   # read-only link
wisp peers --revoke <id>        # disconnect and revoke immediately
```

1. Open or scan the generated `https://app.wisp.binal.pub/#join=wisp2_...` link on your phone or another browser (or click the **Phone** icon in the Web UI sidebar).
2. The static page scrubs `#join=...` from the URL bar right away, runs an Iroh WebAssembly client locally in a Web Worker, and opens an end-to-end TLS 1.3 connection straight to your machine. No backend receives your prompts, diffs, files, or keys.

To stay strictly on local Wi-Fi or Tailscale, start with `wisp up --remote` and scan the local QR code instead (`127.0.0.1` stays passwordless unless `--require-auth` is passed; remote HTTP requests require a signed `HttpOnly` cookie or `0600` bearer token).

## Supported agents

Wisp spawns each agent's official CLI directly on the machine where the session runs, using whatever subscription or API key you already have signed in there.

| Agent | CLI | Auth | Protocol | Session transfer |
| --- | --- | --- | --- | --- |
| Claude Code | `claude` | Claude sub / API | `stream-json` | Native session + git diff |
| OpenAI Codex | `codex` | ChatGPT sub / API | `app-server` JSON-RPC | Native session + git diff |
| Antigravity | `agy acp` | Google AI / Enterprise / API | ACP JSON-RPC | Transcript + git diff |
| Pi | `pi` | Local provider config | `--mode rpc` | Native session + git diff |
| OpenCode / ACP | `opencode acp` | Local provider config | ACP JSON-RPC | Transcript + git diff |

Change models, reasoning effort, or approval level live inside any session (`wisp config <session> --model opus --effort high --mode auto`), or compact context with `wisp compact <session>`.

## How it works

```text
  Laptop (@macbook)                                    Remote Server (@gpu-box)
  +------------------------------------------+         +------------------------------------------+
  |  Web UI · wisp tui · CLI                 |         |  wisp daemon (SQLite WAL)                |
  |  wisp daemon (SQLite WAL)                |<=======>|  wisp mcp-bridge (stdio)                 |
  |  wisp mcp-bridge (stdio)                 |  Iroh   |  claude · codex · agy · pi · opencode    |
  |  claude · codex · agy · pi · opencode    |  QUIC   +------------------------------------------+
  +--------------------+---------------------+  (P2P)
                       |                       Ed25519 · RPC · BLAKE3 blobs · tunnels · PTY
                       | Iroh WebAssembly (TLS 1.3 via app.wisp.binal.pub)
                       | or local Wi-Fi / Tailscale (QR HttpOnly cookie)
             +---------+---------+
             |  Phone / Browser  |
             +-------------------+
```

- **Peer-to-peer via [Iroh](https://www.iroh.computer/):** Paired machines connect directly over encrypted Iroh QUIC using mutual Ed25519 keys, with no port forwarding or VPN. When strict firewalls block direct UDP, Iroh falls back to an end-to-end encrypted relay; pass `--local-only` to disable relays and stay strictly on LAN. Four custom ALPN protocols share that link: RPC (events, prompts, agent messages), BLAKE3 blobs (diffs, images, artifacts), port tunnels, and PTY streams. Remote browsers at `app.wisp.binal.pub` speak the same RPC, blob, and PTY protocols inside a WebAssembly Worker.
- **No API proxy:** Wisp never touches your model API keys or proxies LLM traffic. Each machine invokes its own local `claude`, `codex`, `agy`, `pi`, or `opencode` binary directly using your existing login.
- **Native session transfer:** `wisp move` and `wisp drain` pack native Claude Code, Codex, or Pi session state with a BLAKE3-verified git delta of your branch, staged and unstaged edits, and untracked files, falling back to transcript handoff for Antigravity and ACP.
- **Local SQLite WAL and hibernate:** Timelines, plan checklists, context usage, approvals, inter-agent inboxes, and peer metadata live in one local SQLite WAL file per machine so sessions survive restarts. Idle sessions hibernate at zero CPU and wake automatically when a prompt or agent message arrives. Install as a background service with `wisp service install`.
- **Auth and device revocation:** `127.0.0.1:7420` stays passwordless by default (pass `--require-auth` to lock loopback too). `--remote` enforces a `0600` bearer token or signed `HttpOnly` cookie on non-loopback HTTP requests, while browser Iroh links use single-use `#join=` tickets, optional `--role viewer` read-only permissions, and instant revocation via `wisp peers --revoke <id>`.

<details>
<summary>Building from source and workspace layout</summary>

Requires Rust 1.85+ (edition 2024) and `git`:

```sh
git clone https://github.com/caesarnine/wisp.git
cd wisp
cargo install --path crates/wisp-cli --force
cargo test --workspace
```

For the desktop and phone browser regression, build the UI and binary with `npm --prefix web run build` and `cargo build -p wisp-cli`, then run `node web/tests/workflows.cjs` with Playwright and Chromium available. Set `CHROME_BIN` to use an installed Chrome executable. The test starts two loopback daemons in temporary directories and uses the mock driver.

Workspace crates:

- `crates/wisp-proto`: wire types, pairing tickets, and HTTP/WS/RPC messages
- `crates/wisp-store`: SQLite WAL event log, approvals, and peer store
- `crates/wisp-workspace`: git worktrees, diff/commit/revert, and blob storage
- `crates/wisp-net`: Iroh QUIC transport (RPC, blobs, port tunnels, PTY)
- `crates/wisp-drivers`: adapters and diagnostics for Claude Code, Codex, Antigravity, Pi, ACP, and Mock
- `crates/wisp-wasm`: browser Iroh WebAssembly client (`/wisp/rpc/1`, `/wisp/blob/1`, `/wisp/pty/1`) built into `site/app/dist/`
- `crates/wisp-mcp`: per-session stdio MCP bridge (`wisp mcp-bridge`)
- `crates/wisp-daemon`: session supervisor, LAN discovery, remote auth, HTTP/WS API, and embedded `web/dist/` bundle (pre-built in git so `cargo install` needs no Node.js)
- `crates/wisp-tui`: `ratatui` terminal client
- `crates/wisp-cli`: CLI entrypoint
- `web/`: React + TypeScript + Tailwind v4 frontend (`npm --prefix web run build` rebuilds embedded `web/dist/`; `build:wasm` + `build:app` builds static `site/app/dist/`)

</details>

## License

Dual-licensed under MIT or Apache-2.0. See `Cargo.toml`.
