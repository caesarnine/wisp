// wisp Service Worker — lightweight PWA shell, notification routing & Web Push listener
self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("push", (event) => {
  let payload = { title: "wisp", body: "Session update", session_id: null };
  try {
    if (event.data) {
      payload = { ...payload, ...event.data.json() };
    }
  } catch {
    if (event.data) payload.body = event.data.text();
  }
  event.waitUntil(
    self.registration.showNotification(payload.title || "wisp", {
      body: payload.body || "",
      tag: payload.session_id ? `wisp-${payload.session_id}` : "wisp-alert",
      icon: "/icon.svg",
      data: { session_id: payload.session_id || null },
    })
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const data = event.notification.data || {};
  const sessionId = data.session_id || data.sessionId || null;
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((clients) => {
      for (const client of clients) {
        if ("focus" in client) {
          client.focus();
          if (sessionId) {
            client.postMessage({ type: "focus_session", session_id: sessionId });
          }
          return;
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(
          sessionId ? `/?session=${encodeURIComponent(sessionId)}` : "/"
        );
      }
    })
  );
});
