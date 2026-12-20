# wisp

**One chat for coding agents across your machines.** Pick a lead, like Codex on your Mac. Tell it what you want to try. It can ask another agent to work on a server and bring back a running app, its logs and the answer in the same conversation.

[Website](https://wisp.binal.pub) · [Watch the 62-second demo](https://wisp.binal.pub/checkout.mp4) · [Install](#install) · [Connect a private service](docs/portals.md) · [Browser client](https://app.wisp.binal.pub) · [Agent guide](https://wisp.binal.pub/llms.txt)

<p>
  <img width="76%" src="docs/img/main-chat.png" alt="Codex on the Mac compares the Linux worker’s published fares with the staging quote and links to checkout with live logs" />
  <img width="22.4%" src="docs/img/phone-checkout.png" alt="The running checkout in Wisp’s phone view with two adults and two children selected" />
</p>

> A customer says Harbor charges the booking fee per ticket. Can I try checkout on my phone with the live logs? Run it on this Mac with staging prices and check whether the quote for two adults and two children follows the published fare rules.

In this sample project, Codex connected the Mac to a private PostgreSQL service on Linux, started checkout and asked before delegating the fare check. A second Codex session on Linux read the published rules. The fee applied once, but staging charged $4 for a $6 fee. **The checkout showed $120. The correct total was $122.** The demo uses real agents, sample data and a phone-sized browser. Waits are shortened.

Wisp uses your existing [coding CLIs and subscriptions](#supported-agents). One Rust binary runs on each machine. Start on a laptop with no Wisp account or API proxy. Pair other machines when you need them.

## Install

The [installer](install.sh) downloads a macOS or Linux binary for arm64 or x86_64 to `~/.local/bin/wisp`.

```sh
curl -fsSL https://wisp.binal.pub/install.sh | sh
```

Add `~/.local/bin` to your `PATH` if needed. Run `wisp doctor` to check which agents are ready. Use `wisp setup` if you need to install or sign in to one. Run **`wisp`** to start the daemon and open [Main chat](http://127.0.0.1:7420) in your browser. Choose an agent, machine and project folder in the header, or pick an existing top-level session.

To build from source, use Git and current stable Rust.

```sh
cargo install --locked --git https://github.com/caesarnine/wisp.git wisp-cli
```

**Upgrading to [v0.2.0](https://github.com/caesarnine/wisp/releases/tag/v0.2.0)?** Finish active work, rerun the installer on each host, restart the daemons and reload the web client. Use matching versions for portals and terminals.

## One conversation across projects

- **Stay in Main chat.** Ask the lead to delegate a check. Workers can report back while the lead is working. Answer questions and review tool requests in place. Drop a file, paste an image or use **+ → Attach files**. [Uploads start when you send](docs/portals.md#keep-working-while-the-lead-delegates).
- **Jump into any session.** Open **Jump to** (⌘K or Ctrl+K) and search by project, machine or name. Talk to a worker directly, inspect a service or reopen a terminal. Each conversation keeps its own draft. Back and Forward retrace your route, including split views. **Main chat** returns to the lead.
- **Keep a shell running.** Choose **New shell** in Jump to, then pick a project and machine. The process stays on that host when you close the tab or switch devices. Another device can watch or **Take control**. Stopping it ends the process for everyone. A daemon restart ends live shells.

### Portals in both directions

A portal can make a private service available to your local app on `127.0.0.1`. It can also bring a running app to a paired phone. Use either direction on its own or combine them. Portals expire after two hours.

```text
Private PostgreSQL  ←  laptop loopback port  ←  local checkout  ←  paired phone
     Linux                  127.0.0.1                Mac              Wisp
```

Ask the lead to “show me the app and its logs side by side” or choose **+ → Open a portal**. Use the link in chat to reopen the same app. On a phone, switch between **App** and **Logs**. Each device keeps its own form. With **Ask**, you can point to an element, include a screenshot or review selected terminal output before sending it to the lead. Your original chat draft stays put.

![Wisp shows Harbor checkout beside the server terminal with the four-guest quote](docs/img/app-logs.png)

The host sharing a named service must explicitly allow the laptop. Database credentials and permissions still apply. To start a server in a Wisp terminal, the lead needs terminal and command access on the destination. **Commands are off by default.** You can also start the app yourself and open its HTTP localhost link. To open that private preview on another device, choose **Preview details → Share with paired devices**.

[Connect a Kubernetes database and test from a phone](docs/portals.md) · [Link a worker’s app and logs](docs/portals.md#let-the-lead-present-a-workers-app) · [Preview limits](docs/portals.md#boundaries-and-troubleshooting)

## Full workspace

Choose **Open workspace** in **Jump to** to manage parallel work, review changes and move sessions between machines.

- **Inbox** groups sessions into `Needs you`, `Ready`, `Working`, `Open`, and `Archived`. Child agents stay nested under their parent in `Inbox` and grouped by host server in `Machines`. Clear finished runs with `e` (and undo with `u` in the TUI or the toast in the Web UI) without deleting history.
- **Git worktrees and inline diffs.** Isolate parallel runs on separate branches (`--worktree`), read unified or split diffs across uncommitted edits or the whole branch, click any line to attach a comment to your next prompt, and commit, push, or open a PR.
- **Plans and context.** Follow multi-step checklists in a pinned Plan Bar, watch live context window usage in the header, and compact long sessions on demand (`wisp compact <id>` or `/compact`).
- **Agent questions and output.** Answer structured agent questions and plan reviews inline, attach screenshots directly in the composer, and watch streaming command output and nested subagents as they run.
- **Session controls.** Auto-approve stays on by default so trusted runs keep moving. Switch models, reasoning effort, or approval level (`auto`, `accept_edits`, `ask`, `plan`, `bypass`, labeled `Full access` in the UI) mid-session without restarting.

## Let different agents talk to each other

For a second opinion, ask Claude Code on your laptop to send a patch to Codex on a server. A worker can start with a copy of your uncommitted changes (`attach_workspace: true`) and return a report to the original chat.

Each managed session gets a local stdio MCP bridge (`wisp mcp-bridge`) scoped to its identity and thread. Wisp stores messages in SQLite, wakes hibernated sessions on delivery and limits the number of hops per thread.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/img/agents-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="docs/img/agents-light.png" />
  <img alt="Wisp Machines view showing a Codex session spawned on @gpu-box with parent provenance, verifying a patch from Claude Code on @macbook and replying live over MCP" src="docs/img/agents-light.png" />
</picture>

| Goal | Tools available to the agent |
| --- | --- |
| Find machines, capabilities and access | `wisp_list_peers` for a summary, `details: true` for full records |
| Delegate and follow up | `wisp_spawn`, `wisp_send`, `wisp_reply`, `wisp_thread_status` |
| Publish files and observations | `wisp_share_artifact`, `wisp_update_knowledge` |
| Run a one-off command or expose a port | `wisp_run`, `wisp_expose_port` |
| Start a persistent command or present an app and logs | `wisp_terminal`, `wisp_portal` for the selected lead |

Tools respect [the destination’s access settings](#access-and-commands). A chat reply leaves those settings unchanged.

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

These controls restrict individual operations. They provide no process sandbox. Terminals, agents and one-off commands can run code with the account’s privileges. Use a dedicated account or isolated worker with narrowly scoped credentials.

Agents with spawn permission can use `wisp_run` for a one-off command in a session in their task, then pass its `session_id` and `run_id` to read the result. The task panel offers cancellation. Wisp executes argument arrays directly, limits `wisp_run` to eight concurrent commands per machine and five minutes per command, and records the arguments, caller and up to 64 KiB per output stream in the timeline.

Granting both `commands` and `terminal` also allows a selected lead with spawn permission to start [persistent command terminals](docs/portals.md#terminals-and-linked-logs) with `wisp_terminal`. These can continue beyond five minutes and survive a client disconnect. Use **Jump to** to inspect or stop one.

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

On the machine hosting the app, create a one-time pairing link for a trusted browser.

```sh
wisp pair --web                 # client access, including portals
wisp pair --web --role viewer   # read-only access, no portals
wisp peers --revoke <id>        # disconnect and revoke a pairing
```

Open the generated link on your phone. [The browser client](https://app.wisp.binal.pub) removes the ticket from the address bar and runs an Iroh WebAssembly client in a Web Worker. Pair directly with each host you want to reach. A client pairing grants control beyond the preview, so keep the link private.

For Wi-Fi or Tailscale, start with `wisp up --remote` and scan the local QR code instead. Remote HTTP requests require a signed `HttpOnly` cookie or bearer token.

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

Use current stable Rust and Git.

```sh
git clone https://github.com/caesarnine/wisp.git
cd wisp
cargo install --locked --path crates/wisp-cli --force
cargo test --workspace --locked
```

For desktop and phone browser regressions, run `npm --prefix web ci`, `npm --prefix web run build` and `cargo build -p wisp-cli`. Run `node --test web/tests/portal-links.test.mjs` for link handling. Run `node web/tests/workflows.cjs` and `node web/tests/portals.cjs` with Playwright and Chromium available. Set `CHROME_BIN` to use an installed Chrome executable. Run `WISP_WEBKIT=1 node web/tests/portals.cjs` with Playwright WebKit installed for a second browser engine. The tests use temporary loopback daemons, a mock driver and a scripted Codex app-server fixture. They require no model account.

Set `WISP_TEST_HANDOFF=1` on the portal test to exercise worker app and terminal links, approvals across projects, file delivery and retry, localhost routing and long-running terminal replay.

Set `WISP_TEST_CONTINUITY=1` on the portal test to exercise multi-project navigation, preview evidence, protected form edits, localhost links and shell targets. Add `WISP_TEST_POSTGRES=1` with `initdb`, `postgres` and `psql` on PATH to run the checkout against a fresh loopback PostgreSQL cluster. The phone talks to the app, which queries the database through the Wisp forward. The test cleans up the temporary cluster on exit.

To exercise the standalone phone app, first run `npm --prefix web run build:wasm`. Set `WISP_TEST_RELAY_BIN` to the absolute path of an `iroh-relay` 1.6 binary when running `web/tests/portals.cjs`. This builds a temporary static app, starts a relay on loopback and pairs the browser with the two test hosts. The test browser policy blocks external DNS lookups.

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
