# Using Wisp

[Install Wisp](../README.md#get-started) · [Pair a phone](../README.md#pair-a-phone) · [Try the phone walkthrough](phone.md)

## Start a task

If you already have a signed-in agent, choose **New task**, type a prompt and send it. Otherwise choose **Set up an agent** or run `wisp doctor` followed by `wisp setup`. The mock driver is a simulator.

Running `wisp` inside a Git checkout preselects that folder. Select it to change the branch or remove it for research. Wisp gives a folderless agent its own scratch directory. Choose **Use worktree** to keep parallel edits separate. **Add workspace** lets you bring code into an existing conversation. Detaching the workspace leaves the files on disk.

Rename a task, pin it or add it to a project whenever useful. **All tasks** includes unfiled work. Wisp only assigns a project when you choose one.

## Find and direct work

Search by task, project, checkout, agent or machine. Expand a task to see its agents. On a phone, tap the active agent’s name to switch conversations.

| In the browser | Shortcut |
| --- | --- |
| Start a task | `N` |
| Open the command palette | `⌘ K` or `Ctrl K` |
| Find a file or line, such as `src/price.ts:48` | `⌘ P` or `Ctrl P` |
| Search the current conversation | `⌘ F` or `Ctrl F` |
| Search messages on all connected hosts | `⌘ Shift F` or `Ctrl Shift F` |
| Switch agents within a task | `Alt+[` or `Alt+]` |
| Open the first matching attention item | `!` |
| Show keyboard shortcuts | `?` |

Use single-key shortcuts outside fields and terminals. **Needs attention** separates decisions, failures and results. Filters apply to the count and to `!`. Use **Show all** to restore the full list. Inspect the command or proposed edit before approving it.

**Overview** shows the brief, agents, workspaces, artifacts, checks and pull requests. Edit the task to set next steps or choose a project. Moving it leaves the agents, files and permissions intact. Project instructions and folders are suggestions.

Attach files, refer to code or queue a follow-up. Some agents let you steer a turn while it runs. Each conversation keeps its own draft. If two devices edit a draft at once, compare the versions before choosing which one to keep.

**Files**, **Changes**, **Terminal** and **Preview** open beside the conversation or fill the phone screen. You can watch a terminal on a second device. Choose **Take control** to type there. Closing the view leaves the shell running. Choose **Stop terminal** when you’re finished.

### Find a past conversation

Type a phrase in **Search tasks** and choose **Search messages**. Inside a conversation on a phone, open **More options → Search all messages**. Each available machine searches its own prompts, answers and messages between agents, including archived tasks. Drafts, tool output and reasoning are excluded. Narrow the results to a machine or choose **Retry** if a host was unavailable.

Select a result to [read the original message](img/find-light.png). Use the arrow keys and Enter on a keyboard. **Results** takes you back to the same list and restores the conversation you came from.

[**Ask this agent**](img/ask-light.png) opens a separate question. Check the recipient and optional excerpt. **Me** continues the recipient’s conversation. Choose the current agent to have the reply come back to your task. Only the question and the selected excerpt travel. Both composer drafts stay intact.

An unfinished question stays in this browser tab with its original excerpt. If another search finds a different part of the same message, choose **Use current excerpt** to switch. If you lose the connection after sending, choose **Check status** before trying again.

## Phone connections

On the computer, choose **Pair phone** in the sidebar footer. Select **Control** or **View only**, then **Create pairing code**. From a terminal, use the first command for control or the second for read-only access.

```sh
wisp pair --web
wisp pair --web --role viewer
```

Scan the QR code or open the complete link on your phone. Check the machine and access level before connecting. Keep the single-use link private. Use `wisp peers` to inspect devices and `wisp peers --revoke <id>` to revoke one.

### If you lose the connection

- **No QR code appears.** Enlarge the terminal or use the full pairing link.
- **The phone asks to pair again.** A temporary key expires on reload. Choose **Forget the key on reload** on a shared device. For a persistent pairing, open a new link in a full browser. If the installed web app uses separate storage, pair inside that window.
- **The host is offline.** Check that the computer is awake, Wisp is running and the network is available. Reopen the task to see new activity. Phone browsers can suspend in the background and notifications depend on permission and browser support.
- **An action has no reply.** Check the timeline and the actual state of the command, transfer or Git operation before trying again.

### Choosing a connection

- **Browser-direct** uses the static Wisp app and an Iroh WebAssembly worker. Pair the browser with each host you want to use. For transfers, pair the hosts with each other too. The machine must be reachable via a compatible relay. Live embedded previews require a daemon-backed browser. A direct client can inspect logs or request a screenshot from Chrome or Chromium on the host with command, workspace and tunnel access. Set `WISP_PREVIEW_BROWSER` to the executable’s absolute path if discovery misses it.
- **Daemon-backed** serves the UI, events, terminal and preview from a Wisp daemon. By default the UI listens on `127.0.0.1:7420`. For a trusted private network, enable phone access on the host and scan the local link. Use HTTPS or a trusted encrypted network for remote HTTP access. `wisp up --remote` enables remote access at startup.

[See a session continue after the desktop tab closes](verification.md#closing-the-desktop-tab).

## Add a server

Use the machine control in the footer to pair a peer, see which agents are ready and inspect access. To provision a trusted SSH host, run `wisp add-node user@staging`. This installs Wisp if needed, starts its daemon and pairs the hosts. Check readiness with `wisp agents`. Keep the host identity, database and data directory on persistent storage.

From a task or a diff, choose **Hand off work**.

| Intent | What happens |
| --- | --- |
| Start clean | Start a linked agent from the selected commit in an isolated checkout, or use scratch for a folderless task. |
| Send current changes | Review the files, destination and revision. Send only the selected patch. Keep working in the original session. |
| Move this session | Transfer one eligible conversation to a different owner. Check the resume plan first. The original checkout stays behind. |

Use compatible Wisp builds and provision the necessary checkouts on the destination. Inspect untracked files and secrets before sending. A shared destination allows direct writes. If a receipt is missing, check the recorded outcome before retrying. A move keeps its source frozen while ownership is uncertain. Wisp checks the session draft before moving. If another device has unsynced edits, reopen the moved session there and compare the drafts.

## Agent-to-agent messages

Agents can talk to existing sessions on another machine or in a different task. They keep their own histories, instructions and permissions. A hibernated agent can wake to answer. A busy one usually handles the request after its current turn.

### Pick the recipient yourself

Type `@` at the start of a message and choose a session under the right machine. Send from **Me** for a personal prompt or from the current agent for a [reply to this conversation](img/follow-up-light.png). The unsent message and recipient follow the session between devices on current hosts. Sharing changes needs a separate confirmation.

Choosing a machine instead of a session starts a linked agent in scratch space when you send. Use **Hand off work** to choose its checkout and driver.

### Limit incoming messages

In **Overview**, expand **Agent inbox** for the selected session. **Replies only** allows one text answer to each outgoing message, from the addressed agent on the addressed machine, for up to 24 hours. It blocks new agent requests, attachments and interrupts. Personal prompts, pending work and CLI permissions stay the same. This setting requires management access.

### Trying a patch on another machine

1. [Pair the hosts](#add-a-server). Check the destination has a compatible checkout, the base commit, test dependencies and a ready agent.
2. Address the other agent from your current session and select **Include changes**. Review the sender, recipient, branch and files before sending. Wisp checks the contents again at send time. **Hand off work → Send current changes** lets you select individual files for a new agent.
3. Open **Patch & checks** on the message. Check the delivery status and the receiving checkout. Each patch can create a separate worktree. A reply carrying changes has its own checkout and evidence.
4. Choose **Run a check** on the receiving machine. Inspect the working directory, inputs and command first. Open a result for its exit status and output. An **Agent reply** is a report. Wisp shows recorded commands separately and flags changed or unverifiable inputs.

A received checkout appears as **Patch** followed by a short revision. Expand **Checkout location** for the exact path. **Source changed** means the sender has moved on since the transfer. **Stale** means an input on the machine running the check has changed. **Exchange** takes you from a check back to its request and replies.

A full workspace attachment can include staged and unstaged changes, untracked files and unpushed commits. A non-Git folder travels as a snapshot. Keep secrets out of the files you send. If Wisp cannot reproduce the revision on the other machine, check the destination and base commit before testing.

[Run the local example](../web/tests/README.md#agent-to-agent-example) with a pair of disposable hosts and scripted agent CLIs. It needs no provider account.

### How Wisp routes the work

Each session gets its own identity for the [MCP bridge](../crates/wisp-mcp/src/lib.rs). Wisp configures it for Claude Code and Codex, supplies it to ACP clients and passes `WISP_MCP_CONFIG` to Pi. An agent needs support for these tools in its current configuration. You can also send a message yourself with `wisp msg "$FROM" "$TO" "Which test failed?"` using session IDs from `wisp ls`.

| Tool | What it does |
| --- | --- |
| `wisp_list_peers` | Lists machines, sessions, capabilities, inbox policies and unanswered messages addressed to this session. |
| `wisp_spawn` | Starts a linked agent in the same task. The parent needs permission to spawn. A new child cannot start more agents by default. |
| `wisp_send` and `wisp_reply` | Address a session by ID. A reply cites the original message ID. Either can include the current workspace with `attach_workspace`. |
| `wisp_review` | Lists assigned discussions, starts one on an authorized local diff, replies, resolves or reopens a thread. |
| `wisp_thread_status` | Returns the linked sessions, shared task context when available and the remaining constraints on the exchange. |
| `wisp_share_artifact` | Publishes a file from the session workspace for the task. |
| `wisp_run` | Runs an argument list in a session in this task, or reads a previous run. Requires spawn permission in the session and command access at the destination. |

A machine profile can advertise labels such as `gpu` or `integration-tests`. Inspect it with `wisp profile`. The `--capabilities` option replaces the label list. When an agent uses `required_capabilities` without naming a host, exactly one online machine must have all the labels and a ready driver. Labels and agent observations convey information only. They grant no access.

Claude Code and Codex can use additional approved local folders with supported configurations. An agent can suggest a workspace by name and explain why it matters. You decide whether to attach it.

## Review discussions

In **Changes**, open a file and tap a line number or select a range. **Add note** saves your feedback as a draft. In **Notes**, pick an agent from the task. **Prepare feedback** makes an editable message. **Discuss with** publishes a [thread for each note](img/review-light.png) and sends one prompt. Check the filename, machine and quoted lines before sharing.

The host verifies up to 32 notes at a time against the selected diff. Each range can cover up to 80 consecutive lines on one side. An invited agent with Wisp tools can reply inline, suggest a fix in Markdown, resolve or reopen its threads. A remote invitation shares the quoted code and discussion. It grants no access to the checkout. Drivers without the tools can answer in the conversation.

Open **Discussions** or tap a thread beside the code. **Reply & ask** sends a follow-up. Uncheck **Ask** to post only. An unfinished reply stays on this device. If another reply arrives first, refresh and read it before posting. After a disconnect, **Check status** distinguishes a saved comment from delivery of the agent prompt.

Wisp keeps the original quote. It can follow a unique, unchanged range in a complete diff. If the match is missing or ambiguous, find the thread in **Discussions** with its earlier code. Open **Compare code & checks** to see the original and current revisions, look for the quoted lines in the current file and inspect checks for that checkout. If the code has moved or changed, confirm the match before resolving the thread.

## Permissions and checks

Run these on the machine that should execute the work. Grant only what you intend. Substitute a caller ID from `wisp peers` for `$PEER_ID`.

```sh
wisp access local
wisp access local --allow commands
wisp access "$PEER_ID" --allow commands
wisp access "$PEER_ID" --deny terminal,tunnel
```

Remote callers are subject to their paired role and the destination’s per-peer permissions for spawning, prompting, approval, management, workspace, migration, terminal, tunnel and command operations. Browser-direct devices have their own peer IDs. The daemon HTTP UI acts as the daemon operator. Protect that interface. Use `--require-auth` to require authentication on loopback too.

Command execution is opt-in. The **Run check** form shows the machine, checkout, shell command and inputs. Inspect suggested commands before running them. A human report, a host command exit and hosted CI are separate evidence. A changed input makes its checks stale. Opening a PR and reading hosted checks require a configured Git remote and the GitHub CLI (`gh`) on that host.

Permissions control Wisp operations. Agent CLIs, terminals and commands run with the host account’s privileges. A worktree separates edits but shares the host account’s access to files. Use a dedicated account or a suitably isolated host for untrusted code.

## Terminal and CLI

With Wisp running, use `wisp tui` to attach the full-screen client. To start without opening the browser, leave `wisp up --no-open` running in one terminal and run `wisp tui` in a second terminal.

Type to compose, use `Esc` to browse or start with `wisp tui --vim`. The terminal client keeps its session inbox and nested agents. Use `Ctrl K` for search, `Ctrl X` for actions, `!` for attention, `T` for theme and `?` for help in browse mode.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="img/tui-dark.png" />
  <img src="img/tui-light.png" alt="Wisp terminal UI with nested agents, plan, timeline, composer and Git diff" />
</picture>

```sh
wisp spawn --worktree --mode ask -p "Find the slowest path in the checkout flow"
wisp ls
wisp logs "$SESSION"
wisp diff "$SESSION"
wisp send "$SESSION" "Add a regression test"
wisp forward staging 5173
```

Use the session ID from `wisp ls` for `$SESSION`. Run `wisp --help` for pairing, configuration, forks, moves, local port forwarding and service management.

| Agent | Local interface | Resume during a move |
| --- | --- | --- |
| Claude Code | `claude` stream JSON | Native when available |
| OpenAI Codex | `codex app-server` | Native when available |
| Pi | `pi --mode rpc` | Native when available |
| Antigravity | `agy acp` | Conversation checkpoint |
| OpenCode or other ACP | `opencode acp` or configured executable | Conversation checkpoint |

## Host the browser client

To build the standalone client, first install the web dependencies with `npm --prefix web ci`. You also need the Rust `wasm32-unknown-unknown` target, a matching `wasm-bindgen` CLI and a compiler with WebAssembly support. On macOS the build script looks for Homebrew LLVM.

```sh
npm --prefix web run build:app
```

Serve `site/app/dist` over HTTPS with the generated headers and the WebAssembly MIME type. Point `wisp pair --web --web-app-url https://your-app.example` at that origin. For a private relay, build the client with `VITE_WISP_RELAY_URL` and start the hosts with `--private-relay-url` set to the same relay. For daemon-only LAN operation, `--local-only` disables WAN lookup and relays.

See [build and test](../README.md#build-and-test) for local development and the [test guide](../web/tests/README.md#browser-direct) for a loopback relay example.
