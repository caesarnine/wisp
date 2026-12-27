# Wisp architecture and upgrades

[Try the Manager workflow](guide.md#create-your-first-manager) · [Upgrade a host](#upgrade-an-existing-host) · [Verification and measurements](evidence/management/README.md)

## Managers across machines

In the original v0.5.0 release a project's owner was hard to find among short-lived workers, and one report could look like several decisions after passing through multiple agents. The [three-host walkthrough](evidence/management/README.md) shows how the Managers build separates a Manager's identity from conversations, assignments and the evidence needed for review.

| Object | Authoritative state | Recovery rule |
| --- | --- | --- |
| Manager | The owning machine’s directory binds a stable identity to conversations and selects a default. The personal role and project roles reuse existing lead records. | [Start a new conversation](../crates/wisp-daemon/src/supervisor/managers.rs) with the same identity. A transaction updates directory, project catalog and task brief together. Old messages, drafts, tool requests and assignments keep their original owners. |
| Worker | A normal Wisp session can accept work. A new isolated worker gets its own launch receipt. | Reconcile the original request ID before trying again. A native subagent or trace reported by a harness has no Wisp launch authority. |
| Environment | The [catalog on the execution machine](../crates/wisp-daemon/src/supervisor/environments.rs) holds versioned folder choices, model, permissions, instructions and commands. | An execution captures the approved revision. Starting another turn rechecks the revision, actor, workspace and grants. Secret values stay out of the catalog and command output is withheld when references are present. |
| Assignment | The relationship includes requester, worker, parent, objective, acceptance criteria, budget and versioned reports. | Follow parent IDs and participant generations, including workers with an existing conversation. Keep original reports and reconcile peer copies against the owner. |
| Machine | Paired identity determines the host. Labels and groups help users find it. | Retain known work while disconnected. Fetch an authoritative overview and pending decisions on reconnect. Do not infer project identity from a checkout name or Git URL. |

### Protocol and migration

The work overview advertises version 14 and separate environment, delegation and lifecycle capabilities. The old launch operation remains available. The configured launch uses its own operation so a host that does not understand the request cannot ignore initialization or grants. Existing explicit model and approval settings survive startup. New supported conversations default to Auto unless the operator chose another default. A change to the next turn and the configuration already sent for a running turn can differ.

The [driver registry](../crates/wisp-drivers/src/lib.rs) probes installed tools on the selected host. The UI distinguishes a live response, an older cache, a configured default and fallback suggestions. A valid empty response supersedes older suggestions. An unmarked list leaves Automatic to the harness. A model-specific effort list takes precedence, including an explicitly empty list. A private model ID inherits no aggregate effort list. See the [catalog tests](../web/tests/README.md#projects-and-models).

### Routing and authority

[Home](../web/src/work/Home.tsx) groups recent results deterministically and maintains a separate visit marker per machine on each device. The sidebar lists stable Managers before one-off tasks. The Manager overview inspects an assignment without switching the central conversation. Full workspace opens the underlying session with a trail back to the requester. The phone shares the same session, recipient and draft logic.

[Decision receipts](../crates/wisp-daemon/src/supervisor/decisions.rs) bind the operator’s action to the original report version. Forwarding links to the source. Identical wording alone never suppresses a decision. Tool approvals keep their own IDs. A failure acknowledgment covers a specific occurrence. A later check, turn or execution revision can request attention again. Host changes invalidate the relevant overview. Tabs with storage coordinate local notification delivery. An OS alert is a link, and only the host can confirm an answer.

[Briefings](../crates/wisp-daemon/src/supervisor/briefing.rs) read bounded local slices over the existing agent protocol. Hosts that cannot answer are reported separately. The operator grants cross-project reading separately from messaging, assigning, creating workers and control. New delegations check the inherited capacity, remaining depth and machine and environment allowlists. Discovery alone grants no command, publication or credential access. The Manager can read relevant notes and a bounded handoff through `wisp_context` without replaying complete histories into each prompt.

### Background work

The [execution record](../crates/wisp-daemon/src/supervisor/lifecycle.rs) connects setup, accepted prompts, verification, recovery attempts, operator review and [delivery](../crates/wisp-daemon/src/supervisor/publication.rs). The daemon holds a completion claim until required checks finish. It checks the recorded inputs again before publishing. A green command alone cannot establish an unreported acceptance criterion. A repair turn consumes the shared local and CI budget. A restart can resume a read-only monitor. Inspect interrupted commands and unconfirmed writes before retrying.

Publication requires an explicit opt-in, verified committed work and a matching origin, base and isolated branch. Wisp checks the remote head and review state again before a repair push. It never merges automatically. Optional archive after merge preserves history and files and skips workers with pending work. See [delivery controls and limits](guide.md#verify-and-deliver-work).

### Product references

The [Replicas demo](https://replicas.dev/), [Managers](https://docs.replicas.dev/features/workspaces/managers), [workspaces](https://docs.replicas.dev/features/workspaces/overview) and [mobile screens](https://apps.apple.com/us/app/replicas/id6795788812) informed the stable conversation, separate workbench and short phone path. Wisp keeps the daemon and its paired machines in charge of execution. The [Capy Captain workflow](https://docs.capy.ai/captains) and [crew view](https://docs.capy.ai/images/ui/captains-crew-light.webp) informed inline questions and explicit delegation. The [Orca documentation](https://orca.dev/docs) and [Needs you screen](https://orca.dev/docs/bots/needs-you.webp) informed the attention list and contextual developer tools. [Linear](https://linear.app/) informed spacing and hierarchy. Wisp retains its own green accent, existing controls and host-owned data model.

For provider behavior, compare the host’s CLI with the vendor’s current documentation. Claude aliases and restrictions are described in [Claude Code model configuration](https://code.claude.com/docs/en/model-config). CLI availability and version requirements vary across [Codex models](https://developers.openai.com/codex/models/). Google documents model-specific thinking options in [Antigravity model selection](https://antigravity.google/docs/models/). These references inform the labels and controls. They do not establish access on a particular account.

## Earlier task and workspace overhaul

### Starting point

Wisp 0.3.0 at `4a243ec` already kept spawned and moved agents on one thread. The overhaul retains the versioned brief on the root machine, approval previews, streaming tools, Git worktrees and bounded command runner. The original desktop and phone shells rebuilt different lists and launch forms. A blank folder used the daemon directory. Eight decisions occupied 408 desktop pixels and 468 phone pixels even when only one task matched. Closing the terminal view ended its shell.

The [Orca demo](https://orca.dev/), [mobile workflow](https://orca.dev/docs/mobile), [multi-repository model](https://orca.dev/docs/model/multi-repo-projects), [repository](https://github.com/stablyai/orca) and [1.4.316 release notes](https://github.com/stablyai/orca/releases/tag/v1.4.316) set a useful bar for persistent tools, review and finishing from a phone. Wisp should keep project membership independent of storage and let a developer see exactly which code ran on each machine.

## Delivery plan

1. Keep thread identity and versioned task notes, add explicit projects and checkout attachments, then use one filtered task and attention model with a prompt-first launcher. Exercise empty, busy, read-only and interrupted flows on desktop and phone.
2. Give tasks a shared overview, focused file tools, durable session drafts, a resizable workbench and a host-owned terminal. Reuse the bounded replay and single-writer behavior from v0.2.0. Check navigation, conflicts and reattachment on both devices.
3. Connect selected patches, checkout-specific Git actions and operator reports, command exits and hosted checks. Run the billing scenario with isolated daemons, temporary repositories and local provider fixtures.
4. Stress long and interrupted work, check keyboard, touch and screen sizes, refine visuals, measure costs and update the website and guide. Keep release and deployment out of scope.

### Invariants

- The root session anchors the brief. Existing thread IDs and explicit assignments remain authoritative. A project has no effect on access, running sessions or directories.
- A checkout belongs to a host and has a canonical path. Two clones with identical names are separate. Attach and detach manage references only. Creating an isolated checkout must never fall back to sharing files.
- The host validates actions and determines their outcome. Changing device or reconnecting never repeats an uncertain command, transfer, approval or Git operation.
- Device layout is local. Durable collaboration data uses the existing authenticated work channel. An older peer must never silently reinterpret an unsupported operation.

## Design review

The final review compared Wisp with Orca’s [mobile workflow](https://orca.dev/docs/mobile), [coordinated worktrees](https://orca.dev/docs/model/multi-repo-projects), [session restore](https://orca.dev/docs/model/session-restore) and [jump palette](https://orca.dev/docs/model/quick-open). Mobile file editing, terminal interaction and multi-host switching were already part of the benchmark. The comparison used the current public documentation and release notes to check the older reports in `output/pdf`.

| Walkthrough | Friction addressed in Wisp | Evidence |
| --- | --- | --- |
| First visit | A single composer, an optional checkout and a readiness hint. Pair by scanning a private link from the desktop or a large terminal. | [First desktop](evidence/desktop-empty-after.png), [phone prompt](img/billing-prompt.png) |
| Many agents | The search result and decision shortcut share the same filters. Attention uses one row until opened. Agent order stays fixed while messages stream. | [24-session measurements](verification.md#same-workload-before-and-after), [agent switching](../web/tests/scale.cjs) |
| Phone all day | Tap from a failed check into its logs and draft feedback. Keep each checkout’s index and drafts separate. Rerun just the stale inputs and return to the original task on desktop. | [Billing walkthrough](phone.md), [acceptance results](verification.md#phone-acceptance) |

The visual system uses neutral work surfaces, deep green for primary actions, teal for active controls in dark mode and paired icons and text for state. Shared surface and touch styles live in [surfaces.css](../web/src/work/surfaces.css). [Overlay](../web/src/components/Overlay.tsx) and the [back stack](../web/src/work/back.ts) coordinate keyboard dismissal, mobile back and focus restoration. The conversation stays visible beside desktop tools. The same tools fill the phone viewport.

## Implementation map

| Concept | Identity and authority | Code to review |
| --- | --- | --- |
| Task | The original `thread_id`. The host owning the anchor session stores its versioned brief, title, decisions, project reference, pinned and archived state. | [Store](../crates/wisp-store/src/lib.rs), [work protocol](../crates/wisp-proto/src/work.rs), [dispatcher](../crates/wisp-daemon/src/supervisor/work.rs) |
| Project | A user-created catalog entry with an ID and order. Its host stores defaults. The task stores the chosen reference. Catalog edits and task edits are separate writes. | [Catalog and checkout links](../crates/wisp-daemon/src/supervisor/checkouts.rs), [project editor](../web/src/work/Projects.tsx) |
| Agent | The existing session, its parent, driver, generation, owner and permissions. A linked agent shares the thread. A move changes the owner of one session. | [Launch](../crates/wisp-daemon/src/supervisor/launch.rs), [migration](../crates/wisp-daemon/src/supervisor/migration.rs), [drafts](../crates/wisp-daemon/src/supervisor/drafts.rs) |
| Workspace | A host, thread and canonical checkout path identify a link. Its source directory can differ from its isolated worktree. Two clones, two worktrees and two machines are all distinct. Scratch is omitted from the attached checkout list. | [Checkout links](../crates/wisp-daemon/src/supervisor/checkouts.rs), [attachments](../crates/wisp-daemon/src/supervisor/attachments.rs), [file operations](../crates/wisp-daemon/src/supervisor/files.rs) |

[Task grouping](../web/src/work/model.ts) joins host snapshots by thread ID and keeps the anchor first. Search, project membership, agent labels, file references and attention filters share this model. [WorkProvider](../web/src/work/context.tsx) owns that projection, [DeliveryProvider](../web/src/work/delivery.tsx) loads checkout data and [TaskRoute](../web/src/work/TaskRoute.tsx) handles navigation. Desktop and mobile use the same actions and evidence. Mobile back, focus and panel history live on the device.

### Conversations and review

Work protocol 12 adds the following operations to the existing authenticated channel. The client checks each host independently. Update both hosts to use all sharing and discussion features.

- [Conversation search](../crates/wisp-store/src/search.rs) builds a local SQLite FTS5 index from session events in batches of 512. A cursor per session preserves the first sequence number of a streaming answer. The [browser](../web/src/work/MessageSearch.tsx) combines excerpts, prefers the received copy of a matching message and keeps search position in memory while the user inspects a result.
- [Delivery](../crates/wisp-store/src/exchanges.rs) records a message and its timeline event in one transaction. A shared draft version has a single outgoing receipt. An independent question uses a separate request ID. The receiving host verifies the authenticated source and consumes a restricted inbox’s reply allowance atomically.
- [An exchange](../crates/wisp-daemon/src/supervisor/exchange.rs) joins the message with its source manifest, independently materialized checkout and related checks. Each side enforces its own access policy. A command receipt belongs to the checkout and input revisions it actually ran against.
- [Discussions](../crates/wisp-daemon/src/supervisor/discussions.rs) are stored on the checkout host, separately from review drafts. It reconstructs quoted text from the versioned Git diff. Updates require the current thread version. Remote agents can respond only through their paired host to threads assigned to their session on that host. [Inline placement](../web/src/work/reviewAnchors.ts) preserves the original quote if it cannot identify one unchanged range.

### Agent coordination

Hosts advertise `agent_protocol: 1` separately from the work protocol. The [MCP bridge](../crates/wisp-mcp/src/collaboration.rs) authenticates a session with its local daemon. Only a paired host can call the [agent RPCs](../crates/wisp-proto/src/collaboration.rs). The recipient checks its own grants. A browser uses the narrower `WorkOp::Team` surface. Older hosts still support ordinary messages. A missing capability stops tracked delegation before a reservation is made.

- [Discovery](../crates/wisp-daemon/src/supervisor/collaboration.rs) reads each host independently. Visible messages use the same search projection as the browser. Each host owns its pagination cursor. An agent without spawn permission reads conversation content only within its task.
- [Assignments](../crates/wisp-daemon/src/supervisor/assignments.rs) connect a requester, a worker and their recorded generations. An existing collaborator keeps its thread. A fresh worker receives no general spawn grant. A parent can divide its reserved capacity among further assignments. The [store](../crates/wisp-store/src/assignments.rs) checks capacity and parentage in a write transaction. Role names have no special behavior.
- The normal inbox carries a single dispatch and a correlated final result. Progress updates are quiet. The worker records the transition into the driver before handing over a prompt. Restart can resume pending messages. Uncertain execution stays unknown. A command receipt comes from the host runner. An agent report alone cannot establish a passing check.
- [Identity bindings and leads](../crates/wisp-daemon/src/supervisor/team.rs) point to profiles on a host. The task anchor owns task and project records. [Shared notes](../crates/wisp-store/src/records.rs) keep attributed revisions, reply links, scoped cursors and explicit corrections. The [move snapshot](../crates/wisp-store/src/continuity.rs) checks for changes at confirmation and rejects conflicting imports.

Run the [coordination tests](../crates/wisp-daemon/tests/coordination.rs) for the host boundaries and the [browser fixture](../web/tests/team.cjs) for switching conversations, cross-device edits and stopping a worker.

### Upgrade an existing host

1. Let running operations finish before stopping the daemon. Save terminal work. A host process cannot survive a daemon restart. Back up the existing database, host identity, data directory and any external worktrees using a consistent snapshot.
2. Install [Wisp’s Managers build](../README.md#get-started) and start the new host with the same data directory and database. The app and CLI embed the new UI. Reload the [hosted browser client](https://app.wisp.binal.pub/) or [rebuild a self-hosted client](guide.md#host-the-browser-client).
3. Startup preserves the sessions, events and existing work records. The one-time `migration:fork-parents-v1` transaction recovers a missing parent only from a first `session_created` event with an explicit `forked_from` inside the same thread. Existing parents win. Workspace links remain independent of projects.
4. Check one old conversation, fork, brief and project. Legacy assignments by name remain visible. When several projects have the same name, the UI distinguishes their owners and an ambiguous old assignment stays separate as **Name only**. Assign it explicitly to resolve ambiguity.
5. Upgrade peers as needed. The work overview advertises `work_version` and access. A legacy peer can still contribute its existing sessions. The UI restricts operations that depend on a newer host. Retrieve a fresh snapshot after upgrading.

To revert a test upgrade, restore the matching backup and binary with the daemon stopped. A restored snapshot omits later writes. Keep a copy of the newer database and files before reverting.

### Data ownership and failure recovery

- **Permissions.** The HTTP transport acts for the daemon operator. The direct WebAssembly client acts as its own paired peer. The receiving host checks role, capabilities and the requested workspace. A project default, suggested folder or remembered location is only a starting value for a picker. A worktree protects against accidental overlapping edits. Drivers still run under the host account.
- **Drafts.** Session text and attachments and checkout-specific delivery drafts use version checks. Keep the local copy when another client changes the same draft. Inspect both before replacing one. An unsent new objective is local to the tab. Device storage also remembers pane sizes, focus, scroll and file selections. Limited storage reduces recovery after reload.
- **Actions.** An operation with a lost response can already have taken effect. [Transfers](../web/src/work/Transfer.tsx), [Git](../web/src/work/delivery.tsx) and [prompts](../crates/wisp-daemon/src/supervisor/drafts.rs) check outcomes using IDs. For an unresolved action, inspect the host. Retrying a multi-workspace handoff skips the completed destinations. Recovery of a move checks ownership before releasing the source.
- **Review.** A file’s Viewed mark is tied to the diff content in that checkout and comparison. A staged commit uses the index. A [selective handoff](../crates/wisp-workspace/src/transfer.rs) checks the revision and builds separate staged and working patches for the chosen files. The target needs a compatible base. Provision or fetch it there before retrying.
- **Validation.** [Checks](../crates/wisp-daemon/src/supervisor/checks.rs) record ordered inputs on one host. Each input includes the Git revision and working changes where verifiable. [Summary logic](../web/src/work/validation.ts) compares those inputs with current snapshots. A human report, actual command result and hosted status have distinct sources. An unavailable revision cannot establish a current pass. Hosted status is a snapshot refreshed on demand.
- **Shells.** The [terminal registry](../crates/wisp-daemon/src/supervisor/terminals.rs) owns PTYs on the daemon. There are up to 16 live shells, 32 records and eight attached views per shell. The writer controls input and dimensions. [Replay](../crates/wisp-daemon/src/supervisor/terminals/replay.rs) uses a 256 KiB suffix and a terminal screen snapshot for older output. It cannot recover unlimited scrollback or a process after host shutdown.
- **Files and previews.** The focused editor reads text up to 1 MiB and edits up to 256 KiB with a version check. Daemon-backed preview uses the existing tunnel. Browser-direct can request a [host capture](../crates/wisp-daemon/src/supervisor/preview.rs) of the loopback service or inspect logs. It does not publish a port.

See [the verification report](verification.md), [reproduction instructions](../web/tests/README.md) and [phone walkthrough](phone.md).
