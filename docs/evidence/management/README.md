# Managing a release from a phone

[Set up a Manager](../../guide.md#create-your-first-manager) · [Reproduce the tests](../../../web/tests/README.md#managers-and-execution) · [Run details and measurements](results.json)

This walkthrough uses a local development build. Each machine is a separate Wisp daemon with its own database, permissions, checkouts and agent processes. The hosts all ran on one Mac. Scripted provider responses let the tests check the recipient, exact prompt count, driver settings and recovery behavior. The screenshots show the application using those records.

## A daily visit

The [fleet test](../../../web/tests/fleet.cjs) starts by [creating Sentinel](first-manager.png), choosing an existing repository, a new worktree and a model. It sends the first prompt and checks the recorded model, approval mode and isolated checkout. It then builds out six Managers, including Atlas, with 21 conversations across Studio, Builder and Runner. Home shows two decisions and two reviews. The six Managers retain their places while the workers stay inside the assignments.

![Home with the project summary, pending decisions and review queue](../../img/home-light.png)

[Dark desktop](../../img/home-dark.png) · [Small phone](home-320.png) · [Light phone](../../img/home-phone-light.png) · [Dark phone](../../img/home-phone-dark.png)

1. Tap a suggested response on Home. The fixture waits for the specific worker to receive it and for the question to disappear on the desktop.
2. Open a report, mark it reviewed and check that the desktop agrees. An agent’s [completion report](review-report.png) labels missing evidence explicitly.
3. Open Sentinel with one tap. A draft typed on the desktop follows the same conversation. Return to the Managers list, reopen Sentinel and verify the draft again.
4. Send one prompt from Home to Atlas. The scripted Manager calls the Wisp delegation tool. Inspect the resulting report and open the worker’s conversation.

### Measurements

Each row is one automated pass on a phone-sized viewport. The first number starts at the response tap and ends when the originating process has received the answer and the desktop has updated. The full path includes that response, review, draft checks, assignment, report, workspace, screenshots and accessibility scans. Home loads before the timer starts.

| Browser | Width | Answer and desktop update | Full path |
| --- | ---: | ---: | ---: |
| Chromium | 320 px | 95 ms | 1.31 s |
| Chromium | 390 px | 89 ms | 1.30 s |
| WebKit | 320 px | 82 ms | 1.04 s |
| WebKit | 390 px | 73 ms | 1.03 s |

Home took 179–308 ms from creating a browser page to locating both choices, the reviews and the Atlas composer in the DOM. At 320 × 568 and 390 × 844, the first 44-pixel answer fit above the composer. Other layouts included 320 × 640, 1280 × 800, 1440 × 900 and 1600 × 940. The separate [24-session benchmark](../../../web/tests/benchmark.cjs) found the count of eight approvals in a median 72.2 ms on desktop and 74.1 ms at 390 pixels over seven samples each.

These measurements cover local browser and host behavior. They exclude human reading and typing time, remote network conditions and live inference. The 30-second comprehension and five-minute daily visit goals need human testing.

### Larger projects

- Across [24 agents and five workspaces](../../../web/tests/scale.cjs), nine keyboard switches took 7–12 ms each to reach the intended conversation and show its composer.
- In [110,658 stored events](../../../web/tests/archive.cjs), a host search found a specific phrase in 1575 ms on the first lookup and a median 2 ms over seven repeats. Two pages of a common query returned 60 distinct hits.
- Opening a [977,788-byte diff](../../../web/tests/large.cjs) took 487–489 ms to expose the first line’s comment control at 320, 390 and 1380 pixels, with 100 ms of simulated delay. The test jumped to the final section and checked the line number.

## One question through three levels

[Atlas](../../img/manager-overview.png) on Studio reused the existing Payments conversation on Builder. Payments assigned the invoice check to Runner. That worker sent the rounding investigation back to Builder. The [management test](../../../web/tests/management.cjs) checks four conversations, three assignment IDs and both parent links before opening a new Atlas conversation. Atlas retains its standing instructions, notes and assignment history. The investigator received zero further delegation slots.

<p>
  <img src="phone-nested-tree.png" width="265" alt="Atlas on a phone with Payments, invoice totals and the rounding check expanded" />
  <img src="phone-nested-report.png" width="265" alt="The original worker’s question and the assignment report" />
  <img src="../../img/inbox-phone.png" width="265" alt="One unresolved rounding question with two suggested replies" />
</p>

From Home, **Atlas → Overview → Check half cents** reached the original report in three taps after the handoff. Opening the [full workspace](nested-workspace.png) on [the phone](phone-nested-worker.png) left the question unresolved. The phone answered once in Inbox. Both forwarded reports retained their links to the original. The [earlier journey regression](../../../web/tests/project-journey.cjs) also submits a stale answer and checks rejection, reopening and restricted visibility.

- [Assignment notes](assignment-notes.png) retain their author and scope. The [phone search](phone-assignment-notes.png) found the same entry. The briefing retrieved the relevant note. After Runner stopped, Home showed two of three hosts online. The [partial briefing](partial-briefing.png) marked Runner offline and kept the results for both available Managers. Read-only access blocks commands and worker creation.
- [Notification checks](../../../web/tests/notifications.cjs) exercise two tabs, a missed event, reload and two independent requests with identical wording. The simulated browser notification carries an opaque reference. Native OS delivery and push while the browser is closed were outside this test.
- A desktop review acknowledgment reached a second device in 208 ms in daemon-backed Chromium, 193 ms in direct Chromium and 186 ms in direct WebKit. Latency depends on connection state and host load.

## Environment, permissions and delivery

| Exercise | Observed behavior |
| --- | --- |
| [Save an environment](environment-recipe.png) | The host created two worktrees and ran setup before accepting a prompt. Stale edits and a stale launch failed. The secret test inspected both output streams and the stored receipt. |
| [Review folder access](grant-review.png) | A scratch conversation gained a specific directory only after confirmation. Removing a required grant paused new prompts in a configured conversation. Restoring it preserved the draft. An unrelated directory was refused. |
| [Recover a follow-up](follow-up-restored.png) | In a task with 13 agents, the phone jumped to Follow-ups and restored unfinished instructions after returning to Overview. |
| [Inspect checks](phone-checks.png) | The host recorded the input revision, command and exit status. An interrupted check required an explicit retry. A missing acceptance claim returned work for review. |
| [Watch a draft pull request](draft-pr.png) | The fixture used a real local bare Git remote and a scripted GitHub CLI. The daemon resumed a monitor after restart, used one repair, checked the remote head again and refused to push to a closed request. A verified merge archived an eligible worker and retained its files. |
| [Work while disconnected](pi-away.png) | An [installed Pi 0.55.3 CLI](../../../web/tests/real-pi.cjs) with a scripted loopback model made three tool calls, wrote and ran a file with the tab closed, resumed after restart and continued after transfer. |

## Provider evidence

The [catalog fixture](../../../web/tests/catalogs.cjs) exercises live, cached, empty, restricted and private inventories. The [provider fixture](../../../web/tests/providers.cjs) inspects what the subprocess received after a rejected model, a running permission change, retry, fork and a [phone handoff from Claude to Codex](manager-provider-switch.png). The old conversation kept its draft and the new one kept the Manager’s identity. The new provider received its own settings.

An [independent CLI comparison](../../../web/tests/README.md#projects-and-models) used disposable homes and no inference. Claude Code 2.1.337 returned four model aliases and two under a restricted profile. Codex 0.174.0 returned 11 IDs and marked `gpt-6.2-sol` as default. A separate 0.180.0-alpha.5.1 executable returned 12 and marked `gpt-6.3-astra`. Antigravity 1.5.27 required sign-in. The [Google menu test](google-live.png) used a scripted response. These results describe the tested profiles and versions. They cannot establish what another account can run.

The test run used temporary profiles and local peers, including a v0.5.0 peer. The browser-direct runs used an isolated Iroh relay. WebKit used keyboard activation on desktop, touch on phone layouts and temporary direct identities. Chromium also exercised durable pairing and recovery. The native Mac wrapper ran from a private staging directory. [New Manager on Mac](mac-manager.png) opened from the app menu. A host restart delivered the test prompt once and a separate reload reattached the shell. Physical phones, live provider billing and external publication were outside the test.
