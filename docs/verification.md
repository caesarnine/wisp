# Wisp verification

## Managers build for Mac

27 December 2026 UTC · [Local ZIP workflow](../desktop/macos/README.md#sign-and-notarize-a-zip-on-your-mac) · Wisp 0.5.0 · macOS 26.5.1

Apple notarized the universal app. Both the app and its bundled host have timestamped Developer ID Application signatures with the hardened runtime. A fresh extraction marked as downloaded passed ticket validation, uncached Gatekeeper assessment and `syspolicy_check distribution`. The installed bundle matched the extracted files. The signed [Managers build](https://github.com/caesarnine/wisp/releases/tag/v0.5.0+managers.1) has the same version number as the earlier v0.5.0 preview, which retains its original disk image and source.

SHA-256 for `Wisp-0.5.0-macOS.zip` is `a1d35acd7a9818ee99448a9ca00af3f9dcc62d5d861290a6f83087833ea7dbb2`.

All 11 native checks passed on Apple silicon and again with the Intel test runner and host under Rosetta. The suite now checks that Back from Inbox returns to the original task, including after Forward. The initial build skipped that task in two runs. The corrected menu and toolbar navigate to adjacent WebKit history entries.

### Release checks

- The [GitHub Actions test build](https://github.com/caesarnine/wisp/actions/runs/52076250860) compiled and ran the CLI on macOS and Linux, each on ARM64 and x86-64. Apple silicon and Intel runners installed and tested the same universal preview disk image. The public Mac download uses the separately notarized ZIP.
- The final 0.5.0 workspace passed 142 Rust tests. The optional catalog comparison passed separately for Claude Code, a restricted Claude configuration and Codex. With the host from the signed app, all 86 browser scenarios passed, including the earlier v0.5.0 peer. An additional run with Pi 0.55.3 completed three tool calls, a restart and a transfer with a synchronized draft. Its model endpoint was scripted.
- The host extracted from the signed ZIP served all 38 files in `web/dist` byte for byte. Both upgrade orders passed a browser pairing test over a local relay, using the original v0.5.0 host with the new browser and the new host with the earlier browser. The test interrupted a key save and recovered the initial device identity.
- The [three-host walkthrough](../web/tests/project-journey.cjs) now waits until the phone has read the saved decision before reloading. WebKit had reported interrupted requests when the test reloaded during startup. Six repeat runs passed, including three browser-direct WebKit runs. The test holds the decision owner’s response and checks that no second reply is offered.
- All 25 client unit tests and three [installer tests](../web/tests/installer.test.mjs) passed. The installer checks the archive against its SHA-256 file and stops if a requested tag is unavailable. The [product page test](../web/tests/site.cjs) downloaded the actual release ZIP from a local server in Chromium and WebKit and verified its checksum.
- Chromium and WebKit loaded [the hosted browser app](https://app.wisp.binal.pub/) at 390 and 1280 pixels, started WebAssembly and rejected a malformed pairing link. Chromium also recovered after an offline reload. The pairing page uses `no-transform` so the hosting proxy leaves the HTML unchanged. These checks used fresh profiles and never paired a real machine.

### Published files

The [Managers release](https://github.com/caesarnine/wisp/releases/tag/v0.5.0+managers.1) points to [d396682](https://github.com/caesarnine/wisp/tree/d3966820d9ba7d6007e90a407967c5d93ee5adf6). All ten files were downloaded from GitHub and checked against their SHA-256 digests. The ZIP matched the locally notarized copy. All 11 native checks passed on a fresh extraction in GitHub Actions. Gatekeeper accepted the downloaded app with quarantine set and its assessment cache disabled. The four CLI archives matched the [release build](https://github.com/caesarnine/wisp/actions/runs/52079968856). Each CLI and both architectures in the signed app contained all 38 files in `web/dist`.

- Chromium and WebKit each downloaded the same ZIP from [the product page](https://wisp.binal.pub/). The live installer passed both latest and version-pinned installs in separate temporary homes on Apple silicon and under Rosetta.
- The Apple silicon CLI from Actions passed 86 browser scenarios. The 119 layout checks found no page overflow, offscreen primary controls or axe violations. The keyboard tests now wait for the selected model to appear and verify that a draft survives a model change. Earlier WebKit runs could send input during the transition.
- The browser build remaps local source and Cargo paths in Rust diagnostics. The live browser client matched the 42 current files. The deployment also retained 39 earlier files for open tabs.

## Managers, environments and Inbox

[Follow the phone and desktop walkthrough](evidence/management/README.md) · [Full run list and timings](evidence/management/results.json) · [Run the tests](../web/tests/README.md) · [Upgrade notes](overhaul.md#upgrade-an-existing-host)

26 December 2026 UTC · Pre-release testing for the Managers build based on `9af8298`. All tests used disposable profiles.

| Coverage | Outcome |
| --- | --- |
| Rust workspace | 142 passed, 1 ignored in the default run. The optional installed-catalog comparison passed separately. |
| Web client | Typecheck, embedded and browser-direct builds passed. 25 client unit tests passed. |
| Chromium | 59 scenarios, including the v0.5.0 peer and installed Pi CLI, plus 10 browser-direct scenarios over a loopback relay. |
| WebKit | 12 daemon-backed scenarios and 6 browser-direct runs with temporary identities. Desktop actions used the keyboard and phones used touch. |
| Native Mac app | 11 AppKit and WebKit checks passed in a temporary bundle, including host restart, command routing, task recovery, attention counts and terminal reattachment. |
| Layout and accessibility | The layout suite exercised 119 views. It reported zero page overflows, offscreen primary controls or axe violations. Additional scans checked 70 captured views, including the six-Manager walkthrough. |

The three-host test found one decision after two forwards. A phone reply reached the original worker once. A fresh Atlas conversation retained its assignment tree, notes and policy. The delivery fixture used a local bare Git remote and a scripted GitHub CLI for CI, feedback and merge status. It exercised an interrupted monitor and a repair without publishing externally.

Both frontend builds reproduced byte for byte. After removing the compiler cache, a fresh local daemon with an empty session list served all 38 files in `web/dist` unchanged. The [isolated trial instructions](../web/tests/README.md#managers-and-execution) use a temporary home and no inherited provider credentials.

`git diff --check` passed. With Rust 1.100.1, `cargo fmt --all -- --check` reports differences in 40 files on this build and 38 on the original v0.5.0 tag. The two additional files are `wisp-daemon/src/supervisor/mod.rs` and `wisp-workspace/src/changes.rs`. `cargo clippy --locked --workspace --all-targets` completed with 193 distinct warnings, compared with 202 on v0.5.0. Two are new, a collapsible conditional in the Antigravity driver and a large enum variant in the terminal UI. The comparison groups warnings by rule, file, source text and message.

The [earlier gallery](https://github.com/caesarnine/wisp/tree/v0.5.0/docs/img) shows the original v0.5.0 preview. To reproduce the Managers views in a disposable profile, run the [management and fleet tests](../web/tests/README.md#managers-and-execution).

The [measurements](evidence/management/README.md#measurements) cover automated interactions. A human five-minute management visit, physical phone behavior, live inference, OS push delivery and Wisp managing a real GitHub pull request remain unmeasured.


## Project leads and cross-machine decisions

[Run the project and provider checks](../web/tests/README.md#projects-and-models). The [three-host scenario](../web/tests/project-journey.cjs) includes a real command in a temporary checkout, a phone reply to a nested worker, a rejected second reply and a coordinator checking the outcome across three hosts. The agents are scripted.

## v0.5.0 · Coordination and follow-ups

The [gallery fixtures](../web/tests/README.md#gallery-screenshots) use two local Wisp hosts, real Git worktrees, shell commands and the agent drivers’ MCP bridges. Claude Code and Codex responses are scripted. The [Mac window](img/mac-light.png) is AppKit with WKWebView. Phone screenshots use browser emulation.

| Exercise | Observed result |
| --- | --- |
| [Address a project lead](img/lead-phone-light.png) | `@Web` reached Kei in an earlier task. The answer returned to the sender. Both task IDs stayed distinct. |
| [Correct a shared note](img/memory-phone-light.png) | Both revisions retained their authors and source. A second edit from a stale client kept its draft for review. |
| [Delegate across hosts](img/reviewers-light.png) | The reviewer delegated a contrast check. A blocked report returned through the reviewer to the lead. Opening the worker and returning to the requester preserved the task. |
| [Wait for two checks](img/followups-light.png) | Finishing the first command triggered no turn. The second completed one follow-up containing both results. |
| [Reattach a shell](img/terminal-light.png) | The phone ran the date regression test. The desktop reattached to the same terminal and recovered its output. |

The installed Pi 0.55.3 CLI also made three tool calls with a scripted loopback model. It wrote and tested a file while the browser was closed, resumed its native session after a host restart and ran the file again after a move. The draft followed the session. [Reproduce the Pi test](../web/tests/README.md#installed-agent)

The Mac tests use isolated WebKit storage and a temporary host. A cold-start test discards the first search shortcut before it reaches the app and checks that Dock search still opens. The browser regression test delays the team controls until the phone’s inbox is open and verifies the permission controls stay inside the visible panel.

## v0.4.0 · Original overhaul

21–22 December 2026 · Local builds for Wisp v0.4.0 compared with Wisp v0.3.0 at `4a243ec`. Both were built from source. The two hosts and all delivery fixtures ran locally. The environment used macOS 26.5.1, Rust 1.100.1, Node 24.13.0 and Git 2.39.2.

[How to reproduce the runs](../web/tests/README.md) · [Architecture and upgrades](overhaul.md) · [Phone walkthrough](phone.md) · [Measurement samples](evidence/benchmark.json) · [Initial run](evidence/results.json) · [Collaboration and website results](evidence/collaboration.json)

## Same workload, before and after

The original 21 December measurements below predate cross-host message search and line discussions. The screenshots show the embedded UI with a fresh host profile. The busy host has 24 sessions, eight pending decisions, two pins and two explicitly named projects. No agent account was connected to the benchmark profile.

| View | v0.3.0 | v0.4.0 development builds |
| --- | --- | --- |
| Desktop, 1440 × 900 | [Before](evidence/desktop-before.png) | [After](evidence/desktop-after.png) |
| Phone, 390 × 844 | [Before](evidence/phone-before.png) | [After](evidence/phone-after.png) |
| First desktop visit | [Before](evidence/desktop-empty-before.png) | [After](evidence/desktop-empty-after.png) |
| First phone visit | [Before](evidence/phone-empty-before.png) | [After](evidence/phone-empty-after.png) |

<p>
  <a href="evidence/desktop-before.png"><img src="evidence/desktop-before.png" width="48%" alt="Desktop before, a tall decisions list and launch settings in the center" /></a>
  <a href="evidence/desktop-after.png"><img src="evidence/desktop-after.png" width="48%" alt="Desktop after, one task list and the focused objective composer" /></a>
</p>

<p>
  <img src="evidence/phone-before.png" width="310" alt="Before, eight decisions fill most of the phone" />
  <img src="evidence/phone-after.png" width="310" alt="After, one Needs attention control leaves pinned and recent tasks in view" />
</p>

| Median of 15 navigations per layout per build | Desktop before | Desktop after | Phone before | Phone after |
| --- | ---: | ---: | ---: | ---: |
| Search, attention and task controls ready | 70.6 ms | 56.7 ms | 68.1 ms | 70.3 ms |
| All eight decisions counted | 74.0 ms | 60.3 ms | 70.5 ms | 72.1 ms |
| Filter edit through two animation frames | 24.0 ms | 27.2 ms | 26.5 ms | 26.5 ms |
| Retained JS heap | 4.63 MiB | 4.19 MiB | 4.44 MiB | 3.97 MiB |
| Height occupied by decisions | 408 px | 34 px | 468 px | 44 px |
| Correct `!` target after filtering to “invoices” | 0/15 | 15/15 | 0/15 | 15/15 |

[Benchmark](../web/tests/benchmark.cjs) used headless Chromium 159.0.8154.113 on the same Mac, with the earlier binary first. Timings include automation overhead and navigation against a running loopback daemon. They exclude daemon startup, agent authentication and inference. The heap measurement follows a forced collection and excludes native, host and graphics memory. Desktop controls appeared about 20% sooner. Phone readiness took 2.2 ms longer and desktop filtering took 3.2 ms longer. The phone retained 424 more CSS pixels for task navigation. Small timing differences varied between runs. In the [samples](evidence/benchmark.json), `ready`, `allDecisions` and `latency` are milliseconds, `heap` is bytes, `height` is CSS pixels and `matches` records shortcut correctness.

A [separate restart measurement](evidence/restarts.json) launched each binary 15 times against its 24 stored sessions after the browser workload. Median time from spawning the process to reading all sessions was **83.3 ms before and 83.7 ms after**. Idle resident memory rose from **35.94 to 36.56 MiB**. The test used 10 ms readiness polling and sampled process RSS after another 400 ms. The filesystem cache was warm. Pending approvals expire on daemon restart.

### Work under load

These are individual Chromium runs with automated input. The UI and rendering code are the production build. Run times can vary with system load.

| Fixture | Observed |
| --- | --- |
| [24 agents, five workspaces](../web/tests/scale.cjs) | Nine keyboard switches took 7–12 ms, with a median of 8 ms. |
| [480 turns and 8,541 synthetic events](../web/tests/reading.cjs) | The newest result appeared in 108–164 ms across 320, 390 and 1366 px. Up to 80 blocks were mounted. All 180 new chunks arrived in order. The first visible message and offset stayed fixed. Jumping to the end took 38–41 ms. The longest measured animation frame interval was 17 ms. |
| [12,500-line Git edit](../web/tests/large.cjs) | The 977,788-byte diff matched Git across seven sections. With 100 ms of extra request latency the first section opened in 487–492 ms. Jumping to the final section took 318–321 ms. Only those two sections were requested by the jump, with at most 359 rendered rows in the sample. |

## Phone acceptance

[Billing](../web/tests/billing.cjs) drove the touch UI from the first prompt through both PRs. Two daemons on the same Mac represented `studio` and `staging` with separate homes, identities, databases and checkouts. The fixture used a scripted Claude-compatible CLI behind the real driver. Python, Node, Git worktrees, local bare remotes and the host commands were real. A local `gh` stand-in provided pull requests and hosted CI. The test inspected host state and files for assertions. No public remote, hosted model account or production PR was involved.

| Phone step and evidence | Daemon | Direct |
| --- | ---: | ---: |
| 1. [Start with a screenshot](img/billing-prompt.png), no folder or project, then plan | 5 | 8 |
| 2. Attach the API in an isolated worktree, [review a file edit](evidence/phone-edit.png) and delegate | 15 | 15 |
| 3. Add the frontend, steer, [answer a question](evidence/phone-question.png) and return to the backend draft | 16 | 16 |
| 4. [Send the API patch alone](evidence/phone-transfer.png), check excluded files and the untouched frontend, then send the frontend | 24 | 24 |
| 5. Start a check, disconnect, [resume](evidence/phone-restored.png) and verify one execution and the artifact | 9 | 9 |
| 6. Inspect [API pass and frontend failure](img/billing-checks.png), route the [failure log](img/billing-log.png), [review the fix](img/billing-fix.png), [comment](img/billing-comment.png) and rerun | 22 | 22 |
| 7. Run both inputs, edit only the frontend, [keep the API pass](evidence/phone-stale.png) and rerun affected checks | 16 | 16 |
| 8. Switch staged selections and drafts, branch, [commit](evidence/phone-commit.png), push locally and open [both PRs](img/billing-pulls.png) | 33 | 33 |
| Recheck the committed revisions | 3 | 3 |
| **Total** | **143** | **146** |

Each tap, field fill, file choice or selection counts once. Pairing, fixture setup, scrolling, waiting, verification and later desktop actions are excluded. Direct access needed an explicit host choice in this fixture. The first complete daemon-backed implementation took 169 interactions. Grouping affected reruns and improving Git defaults removed 26, or 15%. The old release lacked this full path, so that comparison is between iterations of this change.

The same task had **five agents, four checkouts, three current command results and two linked PRs**. The API, frontend and integration checks ran on staging. The original two checkouts stayed unchecked. The [desktop overview](img/desktop-light.png) and [review](img/agents-light.png) reflect that distinction. The test opened the task in a fresh desktop client, checked its conversations, files, results and PRs, then [returned a draft to the phone](evidence/phone-return.png). Presentation screenshots include additional synthetic neighboring tasks created after this check.

## Coverage

The [original run](evidence/results.json) covers 44 Chromium scenarios. The [expanded suites](evidence/collaboration.json) cover 57 scenarios across Chromium and WebKit, including legacy compatibility. The Mac paused for extended periods during the combined run, which passed 45 of 57. All 12 remaining scenarios passed individually with fresh fixtures and unchanged timeouts. Both direct clients completed the eight phone steps, continued on desktop and returned to the phone. The isolated relay also logged disconnects during offline and teardown tests. Clients recovered without replaying actions.

- **Rust and clients.** 102 workspace tests passed, zero ignored. All 13 web unit tests passed. The TypeScript build and no-unused checks passed. The embedded web bundle, Wisp CLI, browser-direct WebAssembly client and website built locally. [CLI and TUI](../web/tests/cli.cjs) ran in a pseudo-terminal with search, help, resize, sending and a phone follow-up.
- **Task model.** [Upgrade and restart](../web/tests/navigation.cjs) used the old binary and its actual database. It checked fork links, old decisions and assignments, research with no checkout, two objectives in worktrees of one repository and project reassignment. [Legacy](../web/tests/legacy.cjs) used old and new peers together. [Projects](../web/tests/projects.cjs), [locations](../web/tests/locations.cjs) and [decisions](../web/tests/decisions.cjs) checked name collisions, saved paths and filtered attention.
- **Continuity.** [Files](../web/tests/files.cjs), [drafts](../web/tests/continuity.cjs), [terminal](../web/tests/terminal.cjs), [reconnect](../web/tests/reconnect.cjs), [receipts](../web/tests/receipts.cjs) and [moves](../web/tests/moved-draft.cjs) exercised concurrent clients, stale saves, reattachment, explicit control, lost replies and interrupted work. Delaying file, stage and check responses reproduced three races. The regression tests reopen a file and reload its newer draft, recover a newer Git receipt after an older reply and confirm that a late check response leaves Files open. Chromium froze the billing page while offline. WebKit used an offline interval.
- **Delivery.** [Transfer](../web/tests/transfer.cjs), [Git](../web/tests/git.cjs), [merge](../web/tests/merge.cjs), [branches](../web/tests/branches.cjs), [checks](../web/tests/checks.cjs) and [reruns](../web/tests/reruns.cjs) covered partial handoff and retry, partial staging, file-specific Viewed invalidation, remote previews, check revision mismatches and selective revalidation.
- **Real CLIs.** [Driver tests](../crates/wisp-drivers/tests/harness_contracts.rs) checked the installed Claude version, a Codex app-server thread with MCP and Pi RPC state. [Pi 0.55.3](../web/tests/real-pi.cjs) ran its real tool loop against a scripted local model endpoint. It wrote a file, ran Node, [resumed after a daemon restart](evidence/pi-resumed.png), [moved to another host](evidence/pi-moved.png) with a draft and ran Node there. The driver tests distinguish operator shutdown from a process crash. One automated launch reached a new session in 291 ms with the daemon already running. The timing excludes human typing, setup and inference.
- **Scale and accessibility.** [Layout checks](../web/tests/accessibility.cjs) included 320 × 668, 390 × 844, 844 × 390 landscape, 768 × 1024, 1024 × 740, 1280 × 720 and 1600 × 960, both themes, keyboard focus, touch, reduced motion, enlarged text and a reduced viewport for the keyboard. The scan found no page overflow or offscreen primary controls across 107 surfaces. The sampled axe scans returned zero violations.

### When one agent asks another

The [agent example](../web/tests/README.md#agent-to-agent-example) passed in Chromium and WebKit. It uses two local daemons with different time zones and [scripted CLI processes](../web/tests/peer-agent.cjs) in place of Claude Code and Codex. The daemons, agent drivers, stdio MCP bridges, Iroh connection, Git worktrees and Node executions are real. No model provider or physical second host was used.

One prompt started the [exchange](img/exchange-light.png). The first agent found a host with the required capability, started a linked session there and sent a new regression test. The second session reported the failing date. A second transfer carried the formatter fix to a fresh worktree. Both timelines contained the same four messages and the reply IDs matched. The original remained uncommitted and the destination’s base checkout stayed clean. The [phone view](img/exchange-phone-light.png) shows the same task.

| `node renewal.test.cjs` | First run | After the patch |
| --- | --- | --- |
| `laptop` in UTC | March 1, exit 0 | March 1, exit 0 |
| `builder` in America/Los_Angeles | February 28, exit 1 | March 1, exit 0 |

After Wisp hibernated the first agent, a session on `builder` asked it a question from another task. The original agent woke and [replied](img/follow-up-light.png). Both tasks kept their IDs. The test also [selected a recipient with @](evidence/mention-phone.png), cancelled once, sent a question from the current agent without files and checked the reply ID.

A phone paired separately to both hosts [found an earlier answer](evidence/direct-ask.png), asked a follow-up from the other task and [received a single text reply](evidence/direct-answer.png). The composer draft survived. The [exchange](evidence/receipt-phone.png) links the earlier patch to a [host command that exited 0](evidence/received-check.png). A fresh desktop view replayed the log. Editing the sender changed the source warning. Editing the received worktree marked the [recorded check stale](evidence/stale.png).

### Finding and reviewing earlier work

- [Search](../web/tests/messages.cjs) populated two host databases with 24 sessions and found 22 matching conversations, including an archived task. It opened an exact result, returned to the list, preserved both drafts and [found an agent message](evidence/search-phone.png). The test interrupted the host overview, search request, history fetch and send acknowledgment independently. It verified recovery and exactly one prompt. Separate searches into one long answer kept the quoted passage with the draft until explicitly changed. One [Chromium sample](evidence/collaboration.json) took 219 ms for the first desktop query and 302 ms for a subsequent phone query, including the input delay.
- [Long history](../web/tests/archive.cjs) seeded 110,658 events from 6,144 synthetic turns while the daemon was stopped. The host built its own search index, paged through 60 distinct matches and restarted again. Both 320 px and 1366 px views found the [exact phrase inside a longer formatted answer](evidence/history-320.png). One local run took 1.79 s to build the index and return the first result. The median of seven repeat lookups was 2.4 ms, measured via the daemon API without browser input delay.
- [Delegation](../web/tests/delegation.cjs) checked [one reply per question](evidence/inbox-phone.png), [partial staging and untracked files](evidence/share-phone.png), a last-minute file change, a lost receipt and a second device submitting the same version. The receiver had the reviewed index and working contents in a separate checkout.
- [Discussions](../web/tests/discussions.cjs) exercised remote agent replies through the MCP bridge, a concurrent edit, resolve, reopen, moved lines, an ambiguous range and a [post-commit comparison with current checks](evidence/resolved-after-commit-phone.png). The original quote stayed intact. Reduced viewport tests covered [asking](evidence/ask-keyboard.png) and [replying](evidence/discussion-keyboard.png) with limited vertical space. Both browser engines showed the reply, recipient and send button together and submitted the reply at 320 × 355.

### Product page and README

The previous version here is the local page immediately before the presentation refresh. Both versions used the same Chromium settings. The count includes all text in the initial document, including below the fold. Closed disclosures and inactive gallery views are excluded.

| View | Previous | Revised |
| --- | ---: | ---: |
| Website, desktop 1440 × 960 | [1,001 words](evidence/home-before-desktop.png) | [162 words](evidence/home-after-desktop.png) |
| Website, phone 390 × 844 | [979 words](evidence/home-before-phone.png) | [149 words](evidence/home-after-phone.png) |
| README, desktop | [1,017 words](evidence/readme-before-desktop.png) | [276 words](evidence/readme-after-desktop.png) |
| README, phone | [1,017 words](evidence/readme-before-phone.png) | [276 words](evidence/readme-after-phone.png) |

The [website test](../web/tests/site.cjs) covers 320, 360, 375, 390, 768, 844, 932, 1024, 1280 and 1440 CSS pixels. It checks five image pairs, keyboard and touch interaction, theme changes, zoom, resizing, setup and pairing, a clipboard stub accepting and rejecting writes, 130% and 200% text and a 320 px view without JavaScript. The sampled axe scans at 320, 390, 1280 and 1440 px found no violations. External navigation was blocked.

A local Markdown preview checked the README, [guide](guide.md), [phone walkthrough](phone.md) and this report at 320, 390, 1280 and 1440 px. The README loaded a phone screenshot on narrow screens and the conversation with its diff on wide screens. The preview used Marked with local styles. GitHub’s hosted rendering was not tested.

### Closing the desktop tab

A separate [Pi run](../web/tests/real-pi.cjs) began on [desktop](evidence/pi-desk.png) with the local model endpoint holding its first response. The only Wisp tab closed before the fixture returned any tool calls. With no browser connected, the installed Pi CLI wrote `price.cjs`, ran it with Node and returned `WISP_PRICE_OK 19`. A fresh [390 px phone view](evidence/pi-away.png) opened the original session and displayed the change and result. The host stayed awake. After a daemon restart, a [phone search](evidence/actual-cli-search.png) found the earlier message without waking the model. [Asking the original agent](evidence/actual-cli-ask.png) continued the existing native session. The session and its draft then moved to the second host.

## Connections and hardware limits

| Path | Exercised | Limits |
| --- | --- | --- |
| Daemon-backed Chromium | Local operator, paired peer, UI and CLI pairing codes, previews, PTY, billing and upgrade | Same computer and loopback network |
| Browser-direct Chromium | Production WASM worker through a private local Iroh relay, persistent key and reload, interrupted storage, viewer, reconnect, terminal, screenshot, merge, billing, discussions and two-host search | No live iframe on this transport. No public relay or mobile radio test |
| WebKit 27.2 | Daemon-backed billing plus direct pairing, read-only access and billing using a temporary key. Phone taps and desktop keyboard activation | Temporary identity needs a fresh link after reload. Persistent writes of a non-extractable key stalled in the test engine |
| macOS WKWebView | Temporary direct pairing and a prompt at phone dimensions | Separate smoke run using a desktop web view |

No physical iPhone or Android device was available. Desktop emulation cannot certify camera scanning, OS suspension, lock-screen recovery, an actual software keyboard, installed-app storage, push delivery, VoiceOver or TalkBack. For physical device verification, repeat the [walkthrough](phone.md) on a private test network with two physical machines. Pair in both the browser and installed app. Lock and unlock the phone during a check, use the software keyboard at large text sizes and confirm focus order with VoiceOver and TalkBack. Keep the remotes disposable. Hosted provider behavior, public relay conditions, real model responses, SSH provisioning and real Antigravity and OpenCode sessions remain unverified. These measurements used local builds of the site and browser client.
