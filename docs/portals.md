# From a private database to a phone preview

Use a Wisp daemon in the cluster, one on the laptop and a Wisp client on the phone. The local app keeps its database driver, credentials and permissions. The phone opens an interactive view of the **app**.

```text
Kubernetes                              MacBook                         Phone
PostgreSQL ← cluster daemon ◀── Iroh ── 127.0.0.1:15432
                                               ↑
                                       app on port 5173 ◀── Iroh ── Wisp preview
```

The ports and service names below are examples. Use matching builds on both daemons and the web client. The embedded UI works over Wisp HTTP. For the standalone browser, serve a matching `site/app/dist` with the rules from `web/public-app/_headers`, including the separate policy for `/portal/`.

## 1. Choose a lead

In **Main chat**, choose the agent name at the top. Pick an existing top-level session or start a new chat on the laptop. If the local dev server uses uncommitted files, choose its folder and turn off **Use an isolated Git worktree**. A worktree starts at the last commit. If the default folder has no Git commit, **Choose folder** lets you pick another repository. **Send here** lets the agent edit the original files for this session. It leaves your default isolation setting in place.

The lead is a durable session. Each host remembers its selection. Clients open the most recently chosen lead among hosts they can see. Changing leads keeps existing sessions, drafts and portals on their owners. Use **Jump to** (⌘K or Ctrl+K) to find a session, app, terminal or service by name, project or host. Opening a worker lets you message it directly. **Open full session** shows detailed activity and the workspace tools. **Bring session to lead** opens a separate message with that worker’s identity. Cancel to keep working, or send it to the selected lead.

Jump to starts with a short list. Press Enter on **Resume** to return to the last destination, including an app with its logs side by side in this tab. Type to search all sessions and actions. Choose **More actions** for the command list. Back and Forward retrace the current tab’s route through chat, workers, apps and terminals. A closed resource drops out of navigation. Reopening a terminal from history never starts a new process.

The lead can use `wisp_spawn` with a different machine, working folder or driver. Its initial brief asks the worker to send a short result or blocker back via `wisp_send`. Use `report_back: false` for independent work. A reply can wake the lead. If the chosen lead supports steering, a direct worker’s text reply in the same thread can reach it while it is still working. Reports with workspaces or attachments and messages received during a blocking approval stay queued. Reporting depends on the worker following the brief. The lead can check `wisp_thread_status` and send follow-ups. The Demo driver exercises the UI without using agent tools.

### Keep working while the lead delegates

Codex can ask a question while it keeps working. For a single question with suggested answers, tap an answer or write your own. Tapping sends that text to the chat and leaves your draft intact. The buttons disappear on your other devices when the reply arrives. A chat reply does not change machine access or approve a pending tool request.

Drop a file anywhere in the conversation, paste an image or use **+ → Attach files**. You can also use the paperclip on the first message. Each session keeps its own draft, recipient and files in this tab. Reloading the tab discards unsent files. Type `@` at the start of a message to pick a session or start one on another machine. **Open** in the confirmation takes you to the recipient’s conversation. Pick **Direct** to send a file to a worker. Envelopes carry text and an optional workspace diff.

Each file can be up to 15 MiB. Upload starts when you send. The HTTP client uploads to its daemon, which forwards remote files to the session owner. The paired client uploads to the destination. An interrupted upload keeps the draft for retry. Files that already uploaded can remain on the host. Compatible agents get native images. Other files appear as references to stored files on the agent’s machine, subject to its filesystem access.

When a worker needs permission, a compact notice names the session, machine and action. You can review it from a preview or terminal without leaving your work. **Open session** gives you the full conversation. For multiple requests, open **Jump to**.

## 2. Share one named service

Pair the laptop and the cluster daemon using Wisp’s machine pairing flow. On the laptop, open **+ → Open a portal → How do I share a cluster service?** and copy the example. It includes the full endpoint ID of the machine that will run the app.

On the **cluster daemon**, add `portal-services.json` to the Wisp data directory. With the default paths this is `~/.wisp/portal-services.json`. With `--db /data/cluster.db` it is `/data/cluster_data/portal-services.json`. Keep the file under the operator’s control. The daemon needs read access.

```json
{
  "staging-db": {
    "label": "Staging DB",
    "host": "postgres.staging.svc.cluster.local",
    "port": 5432,
    "allow": ["REPLACE_WITH_FULL_LAPTOP_ENDPOINT_ID"]
  }
}
```

The cluster daemon resolves the name and connects to the destination. It advertises just the alias and label to the listed peers. Use a short alias containing letters, numbers, `_`, `-` or `.`. Missing files and empty grants share nothing. A catalog refresh or new connection reads the file again. Removing a grant stops future service dials. Close the portal or revoke the peer to end open streams.

For Kubernetes, create a ConfigMap from this file and mount it read-only in the daemon container. For example, merge these fields into the pod spec when the daemon uses `--db /data/cluster.db`. Keep the rest of its data directory writable and persist its Wisp identity across restarts.

```yaml
volumes:
  - name: portal-services
    configMap:
      name: wisp-portal-services
containers:
  - name: wisp
    volumeMounts:
      - name: portal-services
        mountPath: /data/cluster_data/portal-services.json
        subPath: portal-services.json
        readOnly: true
```

Include the `portal-services.json` key in the ConfigMap. Roll the pod after edits to a [ConfigMap mounted with subPath](https://kubernetes.io/docs/concepts/configuration/configmap/). Keep database passwords and keys out of the file, app reports and chat.

## 3. Connect from the laptop

Try asking the selected lead to run the whole setup.

> Connect staging-db from the cluster to local port 15432. Start the app in this folder using that port and the existing database credentials. Open the app on port 5173 for my paired phone.

Or choose **+ → Open a portal**, select **Staging DB** and enter the laptop port. Leaving the port blank lets Wisp assign one. Find the database in **Jump to** to copy the address, or open **Manage portal** from the chat card. If the app needs the database to boot, add the service first, start the app, then choose **Share app** on that same card.

Wisp binds `127.0.0.1`. Other local processes can reach that listener. Use the database’s own access controls, including a read-only role when needed. Keep TLS verification enabled. For libpq, [hostaddr selects the network address](https://www.postgresql.org/docs/current/libpq-connect.html) and [verify-full checks the certificate and hostname](https://www.postgresql.org/docs/current/libpq-ssl.html). With the example port and an appropriate CA, a test might look like this.

```sh
PGHOSTADDR=127.0.0.1 PGHOST=postgres.staging.svc.cluster.local PGPORT=15432 \
PGSSLMODE=verify-full PGSSLROOTCERT=/path/to/cluster-ca.pem \
psql -U app_reader -d staging -c 'select 1'
```

## 4. Test from the phone

Pair a trusted phone with the **laptop** using **Pair a phone**. Tap the app link in chat or select its name in **Jump to**. The phone only needs a pairing with the app host. The preview can reach the app. It does not receive the laptop’s database connection.

On desktop, **Keep beside** pins an app or terminal while you jump between conversations. You can also press Shift+Enter on an app or terminal in Jump to. Use **Expand** for more room. On the phone, **Logs** and **App** let you switch between a linked terminal and the preview.

**Ask** and **Ask to fix** open their own message to the selected lead. Review the summary and expand **Details** to inspect the text that will be sent. **Point to element** selects a label without activating the control. **Screenshot** adds a reviewable rendering of the visible app. Password inputs and elements marked `data-wisp-private` are excluded from the built-in capture. Check the result for sensitive data before sending. If capture is unavailable, you can attach your own image. No image is uploaded until you send. Cancel leaves your main draft and its attachment untouched. **Attach** explicitly adds the selected context to that draft and asks before replacing a different attachment.

**Hide preview** and Back leave the app mounted in this tab. Follow an earlier link or choose the app in **Jump to** to resume it. Hidden views keep their state and stop advertising themselves as active interaction targets. A Wisp reload while a form has edits offers an update. You can keep the visible page and copy your work before discarding edits. Requests against the previous version may no longer work. The app’s own scripts and development tools can still change the page.

If you return to a preview after a new chat request, **Previous view** means Wisp kept the existing page. Its numbers may predate the latest answer. Use the app’s own controls to request fresh data, or choose **Reload** to start the page again. Reloading can reset selections on that device.

**Preview details → Dismiss preview** releases the browser view. A browser reload, closing the tab, a host revocation, a port change, stopping the preview or portal expiry can release it too. This is in-memory state. Save important work in the app.

Try “Show me the app and its logs side by side.” If the lead links the app and a server terminal it started in its own session or in a delegated session, Wisp shows the pair on the requesting device. Tap **Logs** and **App** to switch on a phone. Automatic presentation uses a small set of English phrases, including “Show me”. It stops when you navigate away or start typing. Background responses, an existing split view and instructions to open on a different device leave the screen alone. You can always follow a link yourself.

Your sent message keeps the observation you shared, even when the app updates. The latest reply about the app carries its live result. **Updated on phone** means the same phone view sent an app report for a newer preview version. Compare the values to check the fix. Use the device picker when more than one view is reporting.

**Trace tap** shows the last tap, latest app request and service connection counts independently. A database pool can serve many requests over one TCP connection. Wisp doesn’t infer queries from taps. The portal stores no HTTP bodies, URLs or SQL in the trace. Text an app explicitly reports can be seen by permitted operators. The lead gets that text only if you include it when sending a message.

**Stop sharing** ends the preview and keeps the database listener. **Disconnect** closes the listener and its active streams. **Close portal** ends both. The app keeps running. Portals expire two hours after creation and are cleared on daemon restart or when the owning session is archived, deleted or moved.

## Terminals and linked logs

Search **Jump to** for **New shell** and select the named project and host. When an app and a different chat are visible, you can choose either location. The chat composer’s **+** menu targets the lead’s workspace. Opening **Terminal** in the full workspace resumes a running user shell when available. **New shell** creates a separate process.

Click an HTTP link such as `http://localhost:5173/checkout` in chat or in a persistent terminal, or tap the terminal’s port button. The session host resolves the port. A matching preview is reused, including its current page if you open the root link again. Wisp never restarts paused sharing on a click. A new link preview is scoped to the Wisp operator who opened it. Browsers using the same daemon’s local HTTP identity share that operator. Use **Preview details → Share with paired devices** to make it available to other authorized operators and the owning lead. Only the app port is shared. Each device opens its own page and form state.

- **Hide terminal** detaches the view. Use **Jump to** to return from any authorized client. The daemon keeps up to 256 KiB of recent output and folds older output into a screen snapshot. During a reconnect the last screen stays visible and read-only. One client can type and resize at a time. **Take control** makes the previous writer view-only. For an agent-owned terminal, confirming **Take over** permanently ends the agent’s access to read or stop it.
- **Stop terminal** asks for confirmation and ends the process for all clients. Ended terminals open as history. Reopening one never reruns its command. A host allows 16 running terminals, eight attached clients per terminal and up to 32 records including recent exits.
- The process and history live in the host daemon’s memory. Archiving, deleting or moving its session, revoking the creator’s access or shutting down the host daemon ends it. Setup and sign-in terminals are temporary.
- To connect a running server to its app, open **Manage portal → Server terminal** and select a terminal in the same session. **Logs** opens that terminal beside the app. Closing or disconnecting the portal leaves the process running.

Use **Ask** in a terminal to send a separate question to the lead without taking control. Select text first to preview that selection, or choose **Include visible lines** to add up to ten lines from the displayed screen. Excerpts are limited to 4,000 characters. Review and edit the text to remove secrets before sending. The sent excerpt becomes part of the conversation.

User shells require terminal access. Authorized operators on paired devices can see the output, so avoid printing secrets. The selected lead can use the `wisp_terminal` MCP tool with `can_spawn` and explicit command and terminal permissions on the destination. Commands are off by default. An operator who wants to grant command execution to the local daemon can run `wisp access local --allow commands`. For a paired caller, review that caller’s grant on the destination. This permission also covers other Wisp command tools.

The lead can start a named command with an argument array in its own session or a worker session in the same task. Repeating the same running name and command reuses it. The tool can read recent output from its own commands and stop them until a person takes control. It cannot read or stop your interactive shell. Starting a command through a coding agent’s own shell tool does not automatically register it in Wisp.

### Let the lead present a worker’s app

A worker can include `app_port` in `wisp_send` or `wisp_reply` to its parent. The resulting link opens a private preview when you click it. If the lead repeats a bare localhost address, Wisp can label it with the worker’s host using that handoff. When several hosts could match, choose one before Wisp requests the page.

For a linked view, the lead starts the server with `wisp_terminal` and passes its returned ID to `wisp_portal` with `action: "open"`, `name`, `app_port` and `terminal_id`. To use a direct worker in the same task, pass the worker’s `session_id` to both tools. The destination checks the delegation and the caller’s access. Delegated previews cover the app and its logs only. Service connections remain on the lead’s own host.

If the lead connected a service first, it can add the app and logs to that portal in one call. Use `action: "preview"` with `portal_id`, `app_port` and `terminal_id`. Relinking the same app port preserves the open page. The terminal must belong to that session.

The lead can also link an existing app with `action: "link_terminal"`, `portal_id` and `terminal_id`. Use the returned `pair_link` in Markdown, for example `[Checkout and logs](wisp://portal/portal_…/logs)`. Individual app, terminal and session links still work. Opening these links never starts a command.

## Optional app components

A regular web app can open without a Wisp integration. To surface a result in chat, send a small text card from the preview. Wisp renders it with native controls. When several devices are open, use the device selector on the result to inspect one view. Only that view receives its chosen option ID. A warning on one device takes precedence over a successful result from another until you select a view.

```js
async function showQuote(quantity, quote, buttonTotal) {
  if (!window.wisp) return
  await window.wisp.saveState({ quantity })
  const match = quote === buttonTotal
  await window.wisp.report({
    title: match ? "Totals match" : "Check the total",
    detail: `Quote $${quote} · Button $${buttonTotal}`,
    tone: match ? "success" : "warning",
    options: [{ id: "three", label: "Try three tickets" }]
  })
}

const initialQuantity = window.wisp?.state?.quantity ?? 1
window.addEventListener("wisp:choose", event => {
  if (event.detail.id === "three") setQuantity(3)
})
```

Replace `setQuantity` with your app’s handler. Saved JSON state stays with that browser view across reloads. Use small, non-sensitive values. A warning on the lead’s portal offers **Ask to fix**, which opens a separate request for review. The selected lead can also use `wisp_portal` with `action: "component"` to show a card. Options need an app handler. They cannot run shell commands. Cards allow up to eight distinct options and use `info`, `success` or `warning` tones.

## Boundaries and troubleshooting

- **No services listed** — check the endpoint ID, daemon data directory, cluster DNS and peer’s `tunnel` permission. Refresh the service list. The peer must be paired and authorized independently of the file.
- **Permissions** — viewer pairings cannot use portals. Opening and changing portals requires `manage` and `tunnel`. Selecting a lead requires `manage` and `prompt`. The lead can manage its own portals through MCP if it has `can_spawn`. HTTP uses the daemon operator’s authority. A Wisp client pairing grants broader operator access than a single preview. Pair only trusted devices. Service grants supplement Wisp’s existing shell, command and loopback tunnel permissions. Review them with `wisp access <peer-id>`.
- **Preview unavailable** — start a local HTTP app on the specified port. Wisp checks loopback and blocks its own API and forwarded service ports. Close sharing before reusing the app port for an unrelated process. A portal follows whichever process listens on that port.
- **App compatibility** — the sandbox handles HTML, CSS, local assets, ES modules, same-app `fetch` calls, basic navigation and WebSockets, including Vite updates on the app port. It doesn’t reproduce a full browser origin. Apps relying on external hosts, cookies, persistent browser storage, service workers, native XHR, streamed responses or origin-sensitive routing may need a local development mode. Use same-app paths for API requests and assets. Only `Accept` and `Content-Type` are forwarded from app requests. The daemon buffers HTTP requests up to 1 MiB and responses up to 8 MiB. WebSocket messages are limited to 1 MiB.
