# Using Wisp

[Install Wisp](../README.md#get-started) · [Pair a phone](../README.md#pair-a-phone) · [Try the phone walkthrough](phone.md)

This guide covers [Wisp’s Managers build](https://github.com/caesarnine/wisp/releases/tag/v0.5.0+managers.1). For Managers, environments and Inbox, use the new client and [upgrade each participating host](overhaul.md#upgrade-an-existing-host) when its work can pause. Existing conversations remain available on older hosts.

## Create your first Manager

1. Start Wisp on the computer that holds the repository. On **Home**, choose **Check installed agents**. Sign in through the provider’s CLI if needed. Mock is a simulator.
2. Choose **Create Manager**. Later, use **+** beside **Managers**. Enter a name such as Payments, choose the machine and leave **Project** at **New** or pick an existing project. The machine owns the project and the Manager’s default conversation.
3. Open **Choose folder**, browse to the repository and select **Use worktree** for an isolated copy at the current commit. Choose direct access only when the agent should edit that actual folder. Leave it empty for scratch work or [select a saved environment](#save-an-environment).
4. Pick an installed agent and [choose the model](#choose-a-model-and-approval-mode). **Avatar, instructions & access** holds standing instructions and delegation limits. Choose **Create Manager**. An environment can run setup now, before any prompt.
5. Send a first instruction, such as “Check the invoice calculation and show me how to reproduce the rounding discrepancy.” Use **Overview** to follow questions and assignments. Open **Direct work** to inspect another agent, ask a question or assign an objective.

![A Manager’s conversation, the nested workers handling a release review and the original question](img/manager-overview.png)

**Overview → New conversation** keeps the Manager’s name, instructions, knowledge and outstanding work. Leave the handoff selected to bring a short result, objective, decisions and next steps into the next conversation. The old turn, messages, draft and pending permissions stay in the original chat. For a different provider, choose a one-off workspace or an environment for that provider. A saved environment prepares its folders again. Review any revised environment before selecting it.

## Make a daily pass

**Home** summarizes recent work by Manager. The visit marker belongs to this device and advances separately for connected hosts. Check the machine count for missing coverage. Select a Manager to open its conversation. On a phone, swipe through the shortcuts or open **Managers**.

- Under **Needs you**, choose a suggested answer or **Reply**. An answer goes to the original worker, even if several Managers forwarded the question. A tool permission is a separate decision.
- Under **Ready for review**, open the report. Distinguish the agent’s summary from command exits and current inputs. **Mark reviewed** records your decision without sending another prompt.
- In **Inbox**, investigate a failure or acknowledge this occurrence. **Resolved & reviewed** retains the original receipts and lets you reopen decisions. A new failure appears again. Reading a conversation does not resolve its questions.
- Check work in progress, direct another assignment or send a prompt from Home. Without a personal Manager, start a task or open an available project directly.

On a phone the composer follows the current destination. Check its recipient before sending. A draft conflict offers a choice between edits. If the launch reply disappears, check the saved launch outcome before starting a separate request. Keep the original request when retrying an uncertain launch.

## Start a task

If you already have a signed-in agent, choose **New task**, type a prompt and send it. Otherwise choose **Set up an agent** or run `wisp doctor` followed by `wisp setup`. The mock driver is a simulator.

Running `wisp` inside a Git checkout preselects that folder. Select it to change the branch or remove it for research. Wisp gives a folderless agent its own scratch directory. Choose **Use worktree** to keep parallel edits separate. **Add workspace** lets you bring code into an existing conversation. Detaching the workspace leaves the files on disk.

- **Attach only** adds files to the task for browsing. Existing agent access stays the same.
- **Attach & review access** on supported Claude Code and Codex conversations lets you review the actual local checkout before granting shared edits. Check the folders and choose **Save workspaces**. Closing leaves the folder attached without changing permissions.
- **Start agent** creates another worker. Once you enter a name or instructions, the attachment-only actions stay disabled so the text cannot be discarded by mistake.

Rename a task, pin it or add it to a project whenever useful. **All tasks** includes unfiled work. Wisp only assigns a project when you choose one.

## Set up a coordinator and project leads

A **personal Manager** coordinates work across authorized projects. Use **New Manager → Personal Manager** and keep Atlas or choose another name. Start with **Inspect only across projects** for read access without Wisp messages, assignment, spawning or control. Change those grants separately in **Agent permissions**. Provider tools and host permissions remain independent.

Try “What changed overnight in Payments and Mobile? Which decisions need me? Name any machines you couldn’t check.” With a driver supporting the Wisp tools, the Manager can retrieve a bounded briefing, inspect history and notes, ask the existing project Manager for an update or reserve worker slots. You can continue using the other Managers while Atlas is offline.

- Pair machines that need to collaborate using [Machines](#add-a-server). A browser pairing does not pair the hosts with one another.
- To promote an existing conversation, select an existing project or the personal role and choose **Use existing agent**. Select the named identity and default conversation. Existing project leads and coordinators retain their bindings. An identity serving multiple roles has one default conversation.
- In **Overview → Instructions & identity**, set the purpose, standing instructions and related environments. **Delegation & resources** limits concurrent slots, depth, machines and environments. Each assignment uses one slot plus the slots reserved for its children. Depth one allows direct workers. Zero workers or zero depth disables new assignments. The maximum is four for each. These limits govern Wisp assignments. Provider-native subagents follow the harness’s own controls.
- Use **Knowledge** to search and correct personal, project and Manager notes. An assignment’s **Assignment notes** stay tied to that objective. A correction records the author and previous revision. Agents can retrieve relevant notes without copying a full transcript.
- Use **Automations** for event-based [follow-ups](#follow-ups). An eligible follow-up can start another provider turn even when the browser is closed.

[Follow an assignment through three machines](evidence/management/README.md)

## Save an environment

Open **Environments → New environment**, then choose the execution machine. For example, use *Billing tests* on a machine with the API and shared library checked out.

1. Add the API folder first, then the library. **Make primary** changes the working directory. Select worktrees for independent edits. Direct access uses the original files. Additional writable folders require a supported harness and an explicit grant.
2. Choose a provider, model, effort and approvals. In **Tools, variables and instructions**, list required executable names such as `node, npm`. The host checks for them when launching.
3. For a trusted Node project with a lockfile and a test script, enter `npm ci` under **Setup commands** and `npm test` under **Verification commands**. Each line runs in its own shell in the primary directory. Commands can use `"$WISP_INPUT_2"` for the second checkout. [Allow commands on that host](#permissions-and-checks) first.
4. Save and choose **Use** to start work. The environment is also available when creating a Manager or assigning a new worker on that machine. To let an agent select it, opt into **Allow authorized agents to choose this environment**. This can start real commands. Agent-selected repositories require isolation and cannot use Full access.

Use ordinary variables for non-sensitive settings such as `REGION=west`. Commands receive `REGION` and the harness receives `WISP_VAR_REGION`. For a secret, store a private file on the execution host in its Wisp data directory under `secrets/`, normally `~/.wisp/secrets/`. On Unix, use a regular file owned by the daemon account, mode `0600`, up to 8 KiB. A custom database uses a sibling `<database-stem>_data` directory. Enter a reference such as `API_TOKEN=billing_token` in **Secret references**. Keep the value out of the form, commands and prompts.

The host supplies referenced values to setup and verification processes and withholds their output. Their exit codes remain available. Only grant this access to trusted commands and repositories. A command can still write a secret into a file or send it elsewhere. A Git worktree shares the host account’s privileges.

A launch pins the saved revision. Editing or removing it keeps past records. The composer keeps your draft and disables sending when the revision changes. Start a new conversation with the reviewed settings to continue. Acknowledge an outdated result in Inbox to clear it without claiming the new configuration passed. Scratch environments can carry model and instruction defaults. Commands require a folder.

Use **Overview → Agent workspaces** to revoke extra folders. For a saved environment, Wisp checks the authorized folders against its pinned configuration. Removing one pauses new turns. Restore access to the approved folder or select another environment for a new conversation. Adding an unrelated checkout to the task does not give the worker permission to use it.

## Verify and deliver work

The execution strip opens the command history, exit codes and recorded inputs. Setup runs before the first prompt. If setup fails, inspect the receipt, fix the dependency and choose **Retry setup**. That repeats the setup sequence. Your original instruction stays in the composer until you send it.

- Verification runs after an eligible finished turn. A worker’s completion claim waits for required checks. Exit zero does not establish a prose acceptance criterion. If the worker made no completion claim for a criterion, inspect the returned work. A changed checkout or missing revision prevents verified completion.
- **Automatic repairs and delivery** defaults to asking on failure. Choose up to three additional agent turns shared between local failures and CI. These can use provider credits. They require isolated checkouts and verification commands. Changing settings, permissions or inputs can pause recovery.
- **Push verified commits and open a draft pull request** is a separate opt-in. It requires one isolated Git repository, one matching fetch and push destination at `origin`, the fetched base at the starting commit and a signed-in GitHub CLI on the host. Ask the agent to commit its change locally. Wisp’s publisher only pushes verified, existing commits on its clean, dedicated branch. It never stages, commits, force-pushes or merges.
- The host watches the linked commit’s CI and review status for up to 24 hours. A failed check can trigger a bounded repair. A changed head, closed pull request or change request requires inspection. An assigned worker stays reserved until positive CI, explicit approval with no reported checks, a matching merge, or a stop or failure. A skipped check alone cannot prove success.
- **Archive idle workers after merge** keeps history, files and branches. Named agents, outstanding messages, drafts and other pending work prevent automatic archive. Use **Archive** to find the conversation.

When the daemon restarts it can resume a monitor with a read. It leaves interrupted commands and uncertain writes for inspection. Check the recorded state before retrying. A manual verification runs commands again and can publish if that environment authorizes it. It does not replenish spent repairs.

## Choose a model and approval mode

Open **Agent settings** on a new task. Choose the machine first, then **Agent**, **Model**, **Effort** where available, and **Approvals**. In a conversation, use the controls beside the message box. On a phone, open **Agent settings**. Select **Refresh** after changing accounts, CLI versions or host settings.

| Agent | Where choices come from |
| --- | --- |
| Claude Code · Anthropic | Claude Code’s model menu and the host’s allowed models. Family names such as Opus and Sonnet follow the installed CLI’s aliases. |
| Codex · OpenAI | The host’s Codex app server. Wisp checks for newer working copies in the shell, the local bin directory and supported Mac app bundles. Set `WISP_CODEX_BIN` on the host to pin a particular executable. |
| Antigravity · Google | The host’s `agy models` list. A model such as Gemini 4 Carbon appears once with the effort choices reported for that model. |

**Live CLI** means the program on the selected machine returned the menu. A **Cached list** or **Fallback list** can help you choose when that fails. Availability still depends on the account, CLI version and settings. A desktop app can expose different options. **Automatic** follows the host default. **Last reported** shows what the agent returned, and **Last accepted** records an acknowledged choice. A selected ID by itself does not confirm execution.

From the model menu, choose **Change provider…** to continue with another installed provider. A Manager keeps its identity in a new conversation. Other sessions fork with a handoff. The source conversation remains available. If a restricted model disappears during drafting, select a replacement before sending. An unmarked list leaves Automatic up to the provider.

Switching models clears an incompatible effort. The next turn uses the new settings. A turn already underway keeps its existing permissions. Check the selected model before retrying a rejected request. Forking to another provider starts with that provider’s choices.

New conversations default to **Auto** on supported drivers unless the host or operator has chosen another mode. Claude uses its automatic review rules, Codex uses automatic review with a writable workspace, and Antigravity uses its Auto mode. A provider can still pause or deny a request. **Full access** is a separate explicit choice that can disable provider permission checks. Pi manages its own tools. Wisp does not offer Pi a read-only Plan mode. Host permissions for terminals, commands, pairing and managing other agents are independent.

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

Use single-key shortcuts outside fields and terminals. **Inbox** separates decisions, failures and results. Filters apply to the count and to `!`. Use **Show all** to restore the full list. Inspect the command or proposed edit before approving it.

For ordinary tasks, **Overview** shows the brief, agents, workspaces, artifacts, checks and pull requests. From a Manager’s Overview, choose **Task details**. Edit the task to set next steps or choose a project. Moving it leaves the agents, files and permissions intact. Project instructions and folders are suggestions.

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

Type `@` at the start of a message and choose a session under the right machine. Send from **Me** for a personal prompt or from the current agent for a [reply to this conversation](img/lead-phone-light.png). The unsent message and recipient follow the session between devices on current hosts. Sharing changes needs a separate confirmation.

Choosing a machine opens the settings for a new linked worker in scratch space. Confirm the machine, driver, model, effort and approvals before sending. If confirmation of the launch is lost, check the existing request before starting another worker. Use **Hand off work** to choose a checkout.

### Delegating work

Open **Direct work** in the requesting conversation. On a phone use **More options → Direct work**. Pick a project lead or another conversation on the right machine.

| Choose | Outcome |
| --- | --- |
| **Inspect** | Open authorized history without waking the agent. |
| **Ask** | Compose a question. Choose **Me** for an answer in the recipient’s conversation or the current agent to bring the answer back here. You review the draft before sending. |
| **Assign** | Give the recipient a tracked objective and an expected result. Select **Start a new worker** for a separate agent and pick its machine, workspace, model and approvals. |

Use **Additional workers** to allow another level of delegation. A requester with four slots can give one job to Mira and reserve two more for her branch. She can give a second agent one of those slots and pass along the last one. This leaves the original requester one free slot. Wisp tracks jobs given to existing agents too.

Ask your agent to handle the work itself or involve others as needed. It can consult an earlier conversation, assign a job to an available agent or start one on a paired machine. An existing agent keeps its own task. A new agent normally joins yours. A role such as reviewer is a description you can give any agent.

Use **Open worker** and **Open requester** on an assignment message to switch conversations. **Overview → Assignments** shows who asked, who took the work, the expected outcome and the latest report. Expand a job to see its exchange, review a pending decision or stop an eligible turn. Stop leaves edits and other agents alone.

**Reported done** is the agent's account. **Turn ended** means the driver finished without an explicit report. A command receipt records the actual exit status. Use **Checks** to verify the inputs still match. For an unknown outcome, inspect the conversation and receipts before starting more work.

### Answer a blocked worker

Open **Inbox** from any connected device, or select a question under **Needs you** on Home or in the Manager’s Overview. **Assignments** collects work across tasks. The report shows who asked, who owns the work and which assignments led to it. A question explicitly forwarded from a child appears once. Independent reports and tool approval requests stay separate.

**Reply & resolve** sends your answer as a follow-up to the reporting worker. It starts a turn and can use provider credits. **Mark resolved** records a decision without sending a prompt. **Reopen** returns it to the inbox. Opening a conversation does not resolve anything. If a second device acted first or delivery is uncertain, refresh the report and inspect the worker’s conversation before resending. Resolving a question leaves the original report and any outstanding approvals intact.

Choose **Report & checks** in the exchange to open the recorded checks. The exit status and inputs identify what ran. Reading the log requires workspace and command access on the machine that ran it. **Back to assignment report** returns to the original conversation.

Subagents that Claude or Codex runs internally appear inside the parent’s activity when the provider reports them. You can inspect their reported output and draft a message to the parent. Only Wisp assignments use the shared worker slots.

### Names, leads and shared notes

In **Overview → Agent identity**, give a recurring collaborator a name and purpose. You can link another session on that machine to the same profile. It shares standing instructions and identity notes. Each conversation retains its own history and permissions.

You can designate a lead for this task, an explicitly assigned project or personal work on this machine. Other agents can find it, and you can open its conversations from Overview. Choosing a lead grants no permissions and starts no work.

Type `@Kei` or a project name such as `@Payments` at the start of the composer. Pick the conversation and machine. With a named recipient, Wisp selects your current agent as the sender so the answer comes back here. Select **Me** to continue the recipient's conversation yourself. If someone changes the recipient before delivery, check the route and choose again.

When an identity has several linked conversations, you can mark one **Default conversation** under **Agent identity**. This is the destination when another agent asks for that name or lead. Leave it unset to keep the choice explicit. A lead can work on a different task without merging either conversation.

In **Shared notes**, choose the task, its project, a named agent or personal work on the host. A post or reply leaves a record without waking anyone. A decision, convention, observation or question can include a source. **Correct** saves a new revision with your reason. Retire outdated entries and use the revision count to read older wording. Unsent notes stay in the current browser tab.

Personal notes apply across this host. Agents with both the underlying host spawn permission and cross-project reading enabled can read them. Paired operators and viewers with workspace access can read shared notes, including personal notes. Keep secrets out of notes. Viewers cannot edit notes, change identities, see standing instructions in the directory or stop assignments.

Moving a session copies its profile, identity notes and past assignments. Task notes travel with the task's original session. Personal and project notes and lead selections stay on their host. Later edits to a copied profile or note remain local. Wisp stops a move if the histories conflict.

### Follow-ups

Open **Overview → Follow-ups → Add follow-up** on a phone or desktop. On a long overview, use **Follow-ups** above the roster to jump to the form. The current device retains an unfinished form when you leave Overview. Choose when the agent should return and what to do then. For example, choose **If a check fails**, select the checkout and enter “Find the smallest failing case and tell me what changed.” The check has to run separately. A follow-up starts a normal agent turn, which can use provider credits.

- **Worker reports** collects the selected assignments in a single turn. A blocker or failure brings the requester back early. Remaining reports arrive normally. A coordinator can do the same with its own workers within the slots it was given.
- **Checks** follows Wisp's recorded results for the selected checkout. A prior failure will not trigger a new watch. If Test and Build are running, choose **When a check finishes** and select both. Wisp returns once when both finish or sooner if one fails or stops. It checks the earlier result against the latest code again. The exit status and whether the code still matches are separate. Hosted CI and an agent saying it ran tests do not trigger this watch.
- **Code changes** compares the working tree against a verified starting revision. Choose a delay for a reminder that needs no checkout.

By default the agent returns once, when the condition is met or the deadline arrives. Repeating watches on checks or code changes end quietly at the deadline or after the selected number of turns. The host limits each conversation to eight active follow-ups and twelve follow-up turns per hour. No watch lasts longer than seven days. A one-time trigger can wait up to fifteen minutes beyond its deadline for a busy agent. It cannot answer an approval.

The host must be running. You can close the browser. Wisp samples checkout revisions and remote results about every 20 seconds, so brief edits between samples can go unnoticed. Set a workspace follow-up on an agent on that machine. Through the Wisp tools an agent can also watch an authorized remote checkout, a particular command or a reply to its own question.

Use **Cancel follow-up** to end a wait. Collected messages stay in the conversation and other agents keep working. Finish or cancel active follow-ups before moving the session. The host recovers pending watches after restart. If a delivery is marked **Delivery unknown**, inspect the conversation first. Wisp will not send that turn again automatically.

### Limit incoming messages

In **Overview**, expand **Agent inbox** for the selected session. **Replies only** allows one text answer to each outgoing message, from the addressed agent on the addressed machine, for up to 24 hours. It blocks new agent requests, attachments and interrupts. A child started by this agent inherits the restriction and can receive its specific opening prompt once. Personal prompts, pending work and CLI permissions stay the same. This setting requires management access.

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
| `wisp_context` | Reads the brief, leads, recent notes, assignments, active follow-ups, available delegation slots and unanswered messages. |
| `wisp_resolve` | Looks up an exact identity or project lead without waking anyone. Use `target` with `agent:Kei`, `project:Payments`, `lead:personal`, `lead:project` or `lead:task`. Set `node` for a particular host. |
| `wisp_watch` | Sets a follow-up with a unique `request_id`, a `purpose`, a `condition` and `timeout_seconds`. For two reports use `{"event":"assignments","assignment_ids":["asn_…","asn_…"]}`. For up to four checks on one checkout, use `{"event":"checks","checkout_id":"…","run_ids":["…","…"]}` with IDs from `wisp_checks`. Reuse the same request and ID to check an uncertain submission. |
| `wisp_watches`, `wisp_unwatch` | List recent and pending requests or cancel one by ID. An agent cannot cancel an operator's request. |
| `wisp_agents`, `wisp_search`, `wisp_history` | Find a session, search visible messages or read excerpts without waking anyone. Check `partial` for unavailable hosts. Without **Read across projects**, an agent can only search and read conversation content in its own task. |
| `wisp_delegate` | Assigns an objective to `target_session` or starts a worker in scratch. Choose a task `checkout_id` for an isolated Git worktree or `attach_workspace` to send a copy of the working changes. Use `new_task` for a separate objective. |
| `wisp_report`, `wisp_status` | Record quiet progress or return a completed, blocked or failed report to the requester. Use `forwarded_from` with the ID of a direct blocked child when escalating that question. When `check_decision` is true, inspect by `assignment_id` to see whether the decision is open, resolved, unconfirmed or unavailable. Forwarded questions follow the verified chain. This lookup returns the state without the operator’s answer. A host acknowledgment and delivery to a driver are separate receipts. |
| `wisp_steer`, `wisp_stop` | Let the requester redirect a supported live turn or stop its own assignment. Neither action grants approval or cascades to other workers. |
| `wisp_checks` | Reads recorded checks on a task checkout and compares each recorded input with the current revision. |
| `wisp_identify` | Registers a new name and purpose for an eligible unlinked session. Operators control lead choices, existing links and standing instructions. |
| `wisp_read`, `wisp_post`, `wisp_remember`, `wisp_follow` | Read, discuss, record or follow a shared scope. Pass the scope key from a read as `expected_scope` for project and agent writes. Follow tracks unread changes in context without sending prompts. |
| `wisp_list_peers` | Lists machines, sessions, capabilities, inbox policies and unanswered messages addressed to this session. |
| `wisp_spawn` | Starts a linked agent in the same task. The parent needs permission to spawn. A new child cannot start more agents by default. |
| `wisp_send` and `wisp_reply` | Send a question with a named `target` or an explicit `target_session`. Reply with its message ID as `correlation_id` and Wisp fills in the recipient. Either can include the current workspace with `attach_workspace`. |
| `wisp_withdraw` | Withdraw your own `wisp_send` request while the other host reports `driver: pending`. The message stays in history. The current turn and other messages are unaffected. |
| `wisp_review` | Lists assigned discussions, starts one on an authorized local diff, replies, resolves or reopens a thread. |
| `wisp_thread_status` | Returns the linked sessions, shared task context when available and the remaining constraints on the exchange. |
| `wisp_share_artifact` | Publishes a file from the session workspace for the task. |
| `wisp_run` | Runs an argument list in a session in this task, or reads a previous run. Requires spawn permission in the session and command access at the destination. |

Both `wisp_send` and `wisp_delegate` accept a named `target`. A missing host, ambiguous match, closed inbox or unsupported peer prevents automatic delivery. Check `wisp_resolve` before choosing a host or a specific session. A requested name never grants access. Use `identity_id` with a new worker only when you intend to create a conversation under that profile.

Tracked assignments share four concurrent slots per requesting task on a host. Each takes one. A requester can give an agent a share of the remaining budget with `slots`. That agent can divide its share again. An existing coordinator also needs spawn permission. Check `available` and `accepts_slots` in `wisp_agents` before delegating. Results return as messages. If a response is lost, reuse the same `request_id` and arguments to look up the original assignment. Wisp never retries an uncertain live steer or stop.

A coordinator can finish a turn while waiting for a worker and resume when an answer arrives. For a stop or steer based on a particular turn, pass `report.turn` from `wisp_status` as `expected_turn`. A delayed request cannot interrupt a later turn. Progress updates within one turn keep the same number.

Use `supports_steer` in `wisp_agents` for agent-to-agent steering. The Codex and Pi drivers have a dedicated steer operation. The Claude Code adapter writes streaming input as an ordinary prompt, so another agent must use an explicit follow-up there. The human composer keeps its existing controls. A delivery receipt confirms handoff to the driver. Only an answer can confirm what the agent did with the message.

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
