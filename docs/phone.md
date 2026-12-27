# Manage projects from your phone

[Open Wisp](https://app.wisp.binal.pub) · [Get a pairing link](../README.md#pair-a-phone) · [Reproduce this walkthrough locally](../web/tests/README.md)

Open the [browser client](https://app.wisp.binal.pub/) on your phone and pair it with a [host running the Managers build](../README.md#get-started). If a machine still runs an older version, [upgrade it](overhaul.md#upgrade-an-existing-host) when its work can pause.

## A short daily visit

Pair the phone with each machine for browser-direct use. With a daemon-backed client, pair the host with the other machines. [Connection details](guide.md#phone-connections)

<p>
  <img src="img/home-phone-dark.png" width="290" alt="Home on a phone with project shortcuts, a worker’s question and the Atlas composer" />
  <img src="img/inbox-phone.png" width="290" alt="The Inbox shows a single decision that was forwarded through three agents" />
</p>

1. **Start on Home.** Check the online machine count and **Needs you**. On narrow screens, the first question appears before the activity summary. Swipe the project shortcuts to reach another Manager.
2. **Answer the worker.** Tap a suggested response to send that text immediately. Choose **Reply** to write a different answer or **Details** to inspect the original assignment and its parents. A reply may start a paid provider turn. Permission prompts require their own approval.
3. **Review a result.** Choose the report under **Ready for review**. Check the command exit and whether the input revision is still current. Use **Mark reviewed** or **Assign follow-up**. The original report stays available under **Inbox → Resolved & reviewed**.
4. **Check one project.** Open its Manager, then **Overview**. Select a nested worker for its report and **Open full workspace** for the conversation, files and changes. Use the assignment path to return to the requester.
5. **Give the next instruction.** Message the project Manager, or return to Home and ask your personal Manager to coordinate the next check. Use **Managers** for the full list, **Inbox** for decisions and **More** for tools and settings.

When you switch devices, wait for a draft to reach the host. A device that goes offline keeps its local edits. Compare both versions if another device changed the draft. Reopening the app refreshes the Inbox. Browser notifications require permission and a browser that can run in the background. An operating system may suspend a tab. Tabs in one browser profile coordinate alerts by request ID when browser storage is available. Each device can alert independently. Wisp uses the host’s records to catch up when you return.

## From a screenshot to two pull requests

This [billing walkthrough](../web/tests/billing.cjs) uses the same host features as the Manager view. It starts with a one-off task and ends with a review on a second device. If you’re upgrading, [back up each host](overhaul.md#upgrade-an-existing-host) before restarting it.

This example uses two machines named `studio` and `staging`. Both have `payments-api` and `web-app` checked out and a ready agent. The hosts are paired with each other. A browser-direct phone has a client pairing with each host. For a daemon-backed phone, the first daemon talks to the second. Allow commands on the machine where tests will run.

The example uses Python, Node, disposable local remotes and a test PR provider. For your own code, review the actual commands, branch, push URL and provider account before acting.

On each host, choose **Pair phone**, select **Control** and choose **Create pairing code**. Scan and verify the host before connecting. Repeat on the second machine for direct access. If you see **Forget the key on reload** selected, use a full browser if you want a persistent connection.

## 1. Start with the idea

Tap **Managers**, then **+** beside **Workspaces** to create a task. Add the screenshot and send a prompt.

> Add subscription billing
>
> Plan the API and pricing page changes from this screenshot.

Leave the folder and project empty. The planning agent starts in a private scratch directory. The first line becomes the title. Use **Overview** to adjust the shared brief or save decisions.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="img/billing-prompt-dark.png" />
  <img src="img/billing-prompt.png" width="300" alt="The screenshot and two-line objective in the phone composer" />
</picture>

## 2. Give the backend agent a checkout

Choose **Add workspace**, browse to `payments-api` on `studio`, then choose **Use worktree**. Name the agent *Backend implementation*. To connect a folder without starting anyone there, choose **Attach only**.

In **Files**, open `plan.json`. Set the monthly price to 1900 cents, review the proposed edit and save. If the host file changed, inspect the latest version before continuing. Use **Reference** to put the workspace and line in the composer. Ask the agent to implement the endpoint.

## 3. Add the frontend

Add `web-app` to the same task and start *Frontend implementation*. Ask for a pricing page. If the driver supports it, choose **Steer** to clarify the current turn. A queued follow-up waits for a later turn.

When the frontend agent asks which button to show, tap the bell for **Needs attention**, pick **Subscribe** and tap **Submit answers**. **Switch agent** takes you back to the backend draft. Use the task overview to see both agents and the original plan.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="img/billing-question-dark.png" />
  <img src="img/billing-question.png" width="300" alt="The frontend agent asks which text to use on the pricing button" />
</picture>

## 4. Send only the intended files

From the backend, choose **Hand off work → Send current changes**. Pick `staging`, select the API checkout and inspect the file list. Keep local notes, secrets and the frontend out of this transfer. Review the source revision, destination, staging and exclusions. Name the receiving agent *API checks* and ask it to wait for tests.

Open the new agent, check its files, then repeat for the frontend. The two original worktrees remain available. The overview now has one objective, five agents and four checkouts. If a transfer is interrupted, check its receipt. Retry only unresolved work after confirming the host outcome.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="img/billing-transfer-dark.png" />
  <img src="img/billing-transfer.png" width="300" alt="A handoff includes billing.py and plan.json and leaves out one file" />
</picture>

To consult a previous session, open **More options → Search all messages**. [Ask this agent](guide.md#find-a-past-conversation) lets you quote an earlier answer without disturbing your current draft. For a patch sent by an agent, open **Patch & checks** to see the receiving checkout.

## 5. Run a test on the host

In **Changes**, select `payments-api` on `staging` and choose **Run check**. In the example, `python3 test.py` checks the API. Collect `report.log` by redirecting the test output to that file and entering its relative path in **Save command or collect a file**.

You can put the browser away. On return, inspect the run’s output, exit status, revision and artifact. An unknown result needs investigation before rerunning. Closing the view also leaves a host terminal running. A new device may need to take control explicitly.

## 6. Route a failure and review the fix

Run `node test.cjs` in the frontend checkout. The example shows the API passing while the pricing page displays cents as dollars. Open the failed check from **Overview**, confirm the receiving agent and choose **Draft failure report**. Review the logs in the draft and send it.

In **Changes**, open `pricing.cjs`. Tap a line number, add a note and choose **Prepare feedback** from the notes list. A range or several notes can go in one message. For an inline reply, choose **Discuss with** and the intended agent. Return to [Discussions](guide.md#review-discussions) to follow up or resolve the thread. Review the next diff and rerun the test. If a file changes after you mark it **Viewed**, its updated content needs review again.

<p>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="img/billing-checks-dark.png" />
    <img src="img/billing-checks.png" width="290" alt="The overview distinguishes one failing check and one passing check" />
  </picture>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="img/review-phone-dark.png" />
    <img src="img/review-phone-light.png" width="290" alt="In a separate pricing review, the agent replies to a line comment about rounding a discount" />
  </picture>
</p>

## 7. Verify both inputs

From the staging API, include the staging frontend under **Integration inputs**. Wisp starts the command in the first checkout. The example sends the backend response to the frontend test.

```sh
response=$(python3 test.py) && node "$WISP_INPUT_2/test.cjs" "$response"
```

`$WISP_INPUT_1` and `$WISP_INPUT_2` are host paths. Pick inputs on the same machine. To use code from another machine, first send it to a suitable isolated checkout.

Change just the frontend. Its own check and the integration result become **Stale**. The API-only result stays current. Choose **Rerun affected checks** in Overview. Review the commands and inputs, deselect any that should wait, then start the selected checks. They run in parallel. For commands that need to run in order, open one check at a time and choose **Rerun**. Review unverified inputs separately.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="img/billing-stale-dark.png" />
  <img src="img/billing-stale.png" width="300" alt="The API result still applies. The frontend and integration results need a rerun." />
</picture>

## 8. Deliver each checkout

Use the checkout picker to return to each repository. If the isolated checkout has a detached HEAD, create a branch. Stage the files you want, review the staged diff and draft a commit message. Switch checkouts and back. Each message follows its checkout. The Git index is shared by everyone writing there.

**Commit staged files** includes the reviewed index. Inspect partially staged files before changing their staging. Check the remote, branch and committed file list before pushing. Wisp can compare against a local or last fetched reference. If the comparison is missing or out of date, inspect the history and fetch in Terminal. Review earlier commits too. A net file list can hide changes that a later commit undid. Use **Open PR**, review the base branch, suggested title, changes and description, then create the PR. Use **Check PR and CI** to fetch provider status. Repeat for the other checkout.

A commit changes the recorded revision. Recheck affected inputs before relying on the final results. **Overview** shows both PRs on the original task. Open that task on desktop for the same conversations, files and evidence. A follow-up drafted there can be finished on the phone.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="img/billing-pulls-dark.png" />
  <img src="img/billing-pulls.png" width="300" alt="The two test pull requests in the same task overview" />
</picture>

## When something is unavailable

- **No machine**. Get a new link on the host. Check whether this browser window has its own installed-app storage.
- **Read only**. A viewer can follow work. An operator on the destination must grant any required access.
- **Missing checkout**. Provision the repository on the target, then browse to it. Check that the selected base is available before transferring.
- **No live preview**. Browser-direct users can request a host screenshot on a configured machine or inspect the server logs. Use the daemon UI for an interactive preview.
- **Interrupted action**. Inspect the host, receipt and timeline before doing anything again. Avoid duplicating an approval, command, commit, push or transfer.
