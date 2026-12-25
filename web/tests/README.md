# Exercising Wisp locally

Run from the repository root. Use a recent stable Rust toolchain, Node 22.18 or newer, Git, Python 3 and a Unix shell. The browser runner is separate from the shipped application. These commands install Playwright and axe in a temporary directory and leave the project manifest alone.

```sh
npm --prefix web ci
npm --prefix web run build
npm --prefix web run test:unit
npm --prefix site run build
cargo build --locked -p wisp-cli
cargo test --locked --workspace

QA=$(mktemp -d)
npm --prefix "$QA" install --no-save playwright axe-core
export NODE_PATH="$QA/node_modules"
export PLAYWRIGHT_BROWSERS_PATH="$QA/browsers"
"$QA/node_modules/.bin/playwright" install chromium webkit
export CHROME_BIN=$(node -p "require('playwright').chromium.executablePath()")
export WISP_SHOTS="$PWD/output/wisp-ui/local"
npm --prefix web run test:ui
```

You can also set `CHROME_BIN` to the absolute path of an installed Chrome or Chromium executable. It is used for host screenshot capture as well as browser automation. Set `WISP_PREVIOUS_BIN` to an absolute path to a pre-change v0.3.0 binary for the actual upgrade test. Without it the runner tests a restart of the current binary. `WISP_BIN` overrides `target/debug/wisp`.

## Suites

```sh
npm --prefix web run test:ui -- core
npm --prefix web run test:ui -- daily delivery
npm --prefix web run test:ui -- refinement
```

| Group | Scope |
| --- | --- |
| `core` | Upgrade, a live mixed-version mesh when a previous binary is supplied, CLI and TUI in a real pseudo-terminal, launch from two checkout paths, optional projects, scratch, recovery after losing a launch response, filtered approvals and original workflow regressions |
| `daily` | File editing and conflicts, driver folder grants, suggestions, message search, cross-host questions, two-way line discussions, scoped replies, patch verification, multi-device drafts and in-flight attachments, limited storage, host terminals, preview, scroll anchors and long streams |
| `delivery` | Partial transfer recovery, recovery of offline drafts after a move, Git staging, conflict resolution, branches, PRs, single and multi-input checks, interrupted receipts and billing |
| `refinement` | Mobile back and focus restoration, pairing, agent setup, installability, long diffs, 24 agents, indexed conversation history, accessibility, website, performance and screenshot capture |
| `direct` | Chromium, standalone WebAssembly, local Iroh relay, pairing and storage failures, viewer restrictions, reconnect, screenshot, merge, billing and cross-host collaboration |
| `webkit` | Temporary direct pairing, re-pair after reload, terminal takeover, viewer, billing and cross-host collaboration. Message search, discussions, delegation and the site run separately. The harness uses touch on phones and keyboard activation on desktop |

The default runs the first four groups. An individual test can run directly, for example `node web/tests/billing.cjs`. Each run creates disposable hosts, test credentials, temporary files and loopback listeners. Allow local sockets. `WISP_SHOTS` is optional. The runner separates outputs by suite and test. A failure can save screenshots and a short diagnostic from the test page. Keep test data synthetic.

## Agent-to-agent example

Run this after [building Wisp and setting up Playwright](#exercising-wisp-locally). It needs no agent login, model endpoint or external Git remote.

```sh
node web/tests/collaboration.cjs
```

The [example](collaboration.cjs) starts two local Wisp daemons named `laptop` and `builder` with disposable homes. [Scripted CLI processes](peer-agent.cjs) implement the Claude Code stream and Codex app-server protocols. Both use the real `wisp mcp-bridge` injected by their driver. Wisp finds the peer by its `pacific-time` label, starts a linked session, transfers the uncommitted test, then sends the revised patch in a second worktree. Both replies reference the requests that triggered them.

The first run of `node renewal.test.cjs` reports March 1 in UTC and February 28 in Los Angeles. After the patch, both report March 1. The test checks the exit codes, conversation IDs, both copies of all four messages, the unchanged destination checkout and the uncommitted source diff. With `WISP_SHOTS` set, the browser saves the actual task and phone conversation in both themes.

After hibernation, an independent Codex session asks a follow-up from another task. Wisp wakes the original session and routes its reply. Both tasks keep their IDs. The test selects the same recipient with `@` on a phone, cancels once, sends from the current agent and checks the reply ID and absence of an attachment. No live model or physical second computer is involved.

The phone also runs a host command against the received worktree. A new desktop view reopens its log. Editing the sender and receiver independently checks the different warnings for each. Both the phone’s Back button and browser navigation return to the original exchange.

After [preparing the browser-direct build](#browser-direct), run the same test with a phone paired separately to both hosts. This adds a search across both machines, a question from the second task with **Replies only** enabled and verification that the first agent answered without replacing the draft.

```sh
WISP_DIRECT=1 node web/tests/collaboration.cjs
WISP_DIRECT=1 WISP_ENGINE=webkit WISP_TEMPORARY=1 WISP_KEYBOARD=1 node web/tests/collaboration.cjs
```

The other collaboration fixtures run independently with the same build.

- [Assignments and notes](team.cjs) uses two local daemons and scripted providers to name a project lead, delegate across hosts, withdraw a pending message and resolve conflicting edits to notes and standing instructions. The fixture checks that steering and interruption target the same Codex turn. A phone creates a follow-up that the desktop cancels. The phone also groups two running checks and verifies one follow-up after both commands exit. A question addressed to a project name reaches its lead. A nested review uses `wisp_watch` to return a blocker through two levels, without duplicating the reply. The phone then opens the final worker and jumps back to the lead one requester at a time. Set `WISP_AXE_PATH` to the local `axe-core/axe.min.js` for scoped audits. Run `cargo test --locked -p wisp-daemon --test coordination` for delegation limits, evidence, restart, identity and migration cases. Filter with `watch_tests` for command receipts, real working-tree changes, grouped reports, approvals, cancellation, stale recipients and restart recovery.
  Set `WISP_PRE_TEAM_BIN` to a Wisp 0.4.0 binary to also verify safe refusal when a paired host lacks assignment support.
- [Message search](messages.cjs) checks opening the source, restoring search position and drafts, an unavailable host, restricted inboxes and a lost prompt acknowledgment. [Reading](reading.cjs) also checks older pages in a long conversation. [Archive](archive.cjs) uses Node’s built-in SQLite module to seed a stopped, disposable host with 6,144 synthetic turns. A fresh daemon builds the index and pages common results. After a second restart, both phone and desktop open a precise match deep in a formatted answer.
- [Delegation](delegation.cjs) checks confirmation after a file changes, a shared draft submitted through two hosts, partial staging, one text reply and a return patch.
- [Discussions](discussions.cjs) checks published line ranges, stale quotes, concurrent edits, restricted access, remote replies, resolve and reopen, plus inspecting the current code and validation after a commit. [Direct](direct.cjs) repeats browser-direct actions with a read-only peer.

## Gallery screenshots

The gallery uses real Wisp screens and scripted provider responses. The collaboration fixture opens a shell on the phone and reattaches on desktop. The team fixture addresses a project lead, corrects a shared note, follows a blocked review and watches two real commands. These captures use disposable profiles and paired local daemons. Phone layouts are emulated.

Use the Playwright setup above. On macOS, build the app and run its tests to compile the AppKit capture helper. Other systems can omit the Mac commands and `WISP_MAC_GALLERY` to capture just the browser views.

```sh
export WISP_SHOTS="$(mktemp -d)"
./desktop/macos/build.sh
./desktop/macos/test.sh
WISP_GALLERY=1 WISP_MAC_GALLERY=1 node web/tests/collaboration.cjs
WISP_GALLERY=1 node web/tests/team.cjs
WISP_GALLERY=1 node web/tests/discussions.cjs  # Review guide
```

Inspect both themes of `mac`, `lead-phone`, `memory`, `reviewers`, `followups` and `terminal`, including their phone variants. Copy only the chosen PNGs to `docs/img`. Then sync the page and test the gallery.

```sh
npm --prefix site run build
node web/tests/site.cjs
```

The site test checks that the Mac guides, README and page agree on the download and checksum links. It serves a local attachment for touch and keyboard tests. Set `WISP_MAC_DMG` to the absolute path of a built `Wisp-macOS.dmg` with its adjacent `.sha256` file to download and verify the actual image over loopback.

## Installed agent

To exercise the real Pi tool loop with no hosted inference, install Pi on the machine, then run the following from the root.

```sh
WISP_TEST_PI="$(command -v pi)" node web/tests/real-pi.cjs
```

The test points the CLI at a temporary agent directory and a loopback [custom provider](https://docs.pi.dev/latest/models). Responses are scripted. The fixture holds its first response until the desktop tab closes. Pi writes a file and executes Node with no browser connected. A fresh phone view opens the same session to inspect the result. The test restarts Wisp, finds a message without waking the model, sends a follow-up from the result at phone width, and checks Pi's native session ID and the original messages received by the provider. It then moves the session and its draft from the phone to a second host and verifies that the resumed CLI runs a command there. Pi 0.55.3 was used during development. No account or API token is needed.

## Browser-direct

Build the WebAssembly client and an Iroh relay with the server feature. The relay binds only to loopback in the fixture. The Rust target, matching `wasm-bindgen` and a WebAssembly-capable Clang must be installed. See the [build notes](../../README.md#build-and-test).

```sh
npm --prefix web run build:app
cargo install --locked --root "$QA" --version 1.6.0 --features server --bin iroh-relay iroh-relay
export IROH_RELAY_BIN="$QA/bin/iroh-relay"
npm --prefix web run test:ui -- direct webkit
```

To decode QR codes from the rendered browser pixels and from CLI output on a pseudo-terminal, include `jsqr pngjs` in the temporary npm install and set `WISP_SCAN_QR=1` for the direct or WebKit suite.

`direct-server.cjs` builds a static application for a fresh, private relay URL, serves its production content security policy and fails if the client attempts a daemon HTTP API call on that origin. Rebuild WebAssembly after changing Rust protocol types. `all` includes both direct groups.

The WebKit group explicitly chooses a temporary identity. Some Playwright WebKit builds block synchronously while serializing a non-extractable key to IndexedDB. Chromium exercises durable identity, an interrupted transaction, inaccessible storage and recovery. To test daemon-backed WebKit separately, run `WISP_ENGINE=webkit WISP_KEYBOARD=1 node web/tests/billing.cjs`. To exercise durable WebKit pairing where storage works, run `WISP_ENGINE=webkit node web/tests/direct.cjs`. These are browser engines in desktop emulation. They do not exercise physical iOS or Android devices.

## Phone acceptance

`billing.cjs` performs the [eight-step flow](../../docs/phone.md) through the touch UI. It provisions two real Wisp daemons and uses a scripted Claude-compatible process through the normal driver. Python and Node execute tests, Git writes real worktrees and pushes to disposable filesystem remotes, and a local `gh` fixture supplies PR and CI responses. The fixture never publishes to a hosted provider. API and filesystem assertions inspect the results. Desktop continuation starts only after the two PRs and final checks.

```sh
node web/tests/billing.cjs
WISP_DIRECT=1 node web/tests/billing.cjs
WISP_SHOWCASE=1 node web/tests/billing.cjs
WISP_SHOWCASE=dark node web/tests/billing.cjs
```

Both showcase runs use a 2× phone viewport for the walkthrough. Use `1` for light mode and `dark` for dark mode. After the acceptance run, each adds neighboring objectives and captures the completed task in both themes. The test counts each tap, field fill, selection or file choice once. It excludes setup, scrolling, assertions and the later desktop pass. Chromium also freezes and thaws the page with the DevTools protocol. WebKit uses an offline interval. Neither simulates power management by a real phone OS.

## Measuring changes

Use the same Chromium executable, machine and workload for each binary. `benchmark.cjs` creates 24 sessions, two explicit projects and eight decisions. It measures the time from navigation to usable task/search controls and to all eight decisions, the height of the decision area, retained JS heap after collection, and a filter edit through two animation frames. It checks the actual decision opened by `!`. Timings include browser automation overhead. The heap sample excludes native, graphics and host memory.

```sh
WISP_BIN="$WISP_PREVIOUS_BIN" WISP_SHOTS="$QA/before" node web/tests/benchmark.cjs
WISP_SHOTS="$QA/after" node web/tests/benchmark.cjs
```

The default is seven samples per width. Set `WISP_SAMPLES` to vary the count. To repeat the measurements in the report, first export `WISP_SAMPLES=15 WISP_MEASURE_HOST=1`. After the browser test, the extra phase restarts the disposable daemon for each sample. It polls for host readiness every 10 ms, reads back all 24 sessions and measures the test process with `ps` after 400 ms. Pending requests expire during restart. `reading.cjs` uses recorded-shape synthetic history and streaming events against the real UI. `large.cjs` exercises a real Git diff with added network delay. `accessibility.cjs` includes text enlargement, reduced motion, touch and narrow screens. Set `WISP_AXE_PATH` to an absolute path to `axe.min.js` when running that file directly. Browser automation cannot substitute for a screen-reader and hardware keyboard pass.
