// Wisp never caches conversations, commands, keys, API data or previews.
// An offline navigation preserves the exact local URL for an explicit retry.
self.addEventListener("install", (event) => event.waitUntil(self.skipWaiting()));
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.mode !== "navigate" || req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin || url.pathname !== "/") return;
  event.respondWith(
    fetch(req).catch(
      () =>
        new Response(
          '<!doctype html><html lang="en"><head><title>Wisp offline</title>' +
            '<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">' +
            "<style>body{margin:0;display:grid;min-height:100dvh;place-items:center;background:#f5f7f6;color:#19221f;font:16px/1.55 system-ui}" +
            "main{max-width:25rem;padding:28px}strong{color:#086953}h1{font-size:1.6rem;line-height:1.2;letter-spacing:-.035em}" +
            "button{background:#086953;color:white;padding:12px 20px;border:0;border-radius:10px;font:inherit;font-weight:600;cursor:pointer}" +
            "@media(prefers-color-scheme:dark){body{background:#111416;color:#edf2f0}strong{color:#73dfc2}button{background:#73dfc2;color:#0b2720}}</style></head>" +
            "<body><main><strong>Wisp</strong><h1>Unable to reach Wisp</h1><p>Check your connection. Agents, checks and terminals may still be running on your machines.</p>" +
            "<p>Reconnecting won’t resend any actions.</p><button>Try again</button></main>" +
            '<script>document.querySelector("button").onclick=()=>location.reload()</script></body></html>',
          {
            status: 503,
            headers: {
              "Content-Type": "text/html; charset=utf-8",
              "Cache-Control": "no-store",
              "Content-Security-Policy":
                "default-src 'none'; style-src 'unsafe-inline'; script-src 'sha256-dBI327SHgiLVSSizie2A3VFyWzA8efs9rp6RK5wgGeY='; frame-ancestors 'none'; base-uri 'none'",
            },
          }
        )
    )
  );
});

const safe = (id) => (typeof id === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(id) ? id : null);

self.addEventListener("push", (event) => {
  let payload = {};
  try {
    payload = event.data?.json() || {};
  } catch {
    /* Generic notification */
  }
  const sid = safe(payload.session_id);
  const assignment=safe(payload.assignment_id),approval=safe(payload.approval_id);
  event.waitUntil(
    self.registration.showNotification(payload.title || "Wisp", {
      body: payload.body || "Open Wisp to review the update.",
      icon: "/assets/wisp-192.png",
      tag: approval?"appr:"+approval:assignment?"report:"+assignment:sid ? "wisp-" + sid : "wisp-alert",
      data: { session_id: sid, thread_id: safe(payload.thread_id), assignment_id:assignment,approval_id:approval },
    })
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const data = event.notification.data || {};
  const sid = safe(data.session_id || data.sessionId);
  const thread = safe(data.thread_id);
  const assignment=safe(data.assignment_id),approval=safe(data.approval_id);
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      for (const client of windows) {
        const url = new URL(client.url);
        if (url.origin !== self.location.origin || url.pathname !== "/" || url.hash.includes("join=")) continue;
        await client.focus();
        if (sid || assignment) client.postMessage({ type: "focus_session", session_id: sid, thread_id: thread,assignment_id:assignment, approval_id:approval });
        return;
      }
      const query = new URLSearchParams();
      if(assignment)query.set("assignment",assignment);
      else {
        if(approval)query.set("approval",approval);
        if (thread) query.set("task", thread);
        if (sid) query.set("agent", sid);
      }
      if (self.clients.openWindow) await self.clients.openWindow("/" + (query.size ? "#" + query : ""));
    })()
  );
});
