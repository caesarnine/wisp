// wisp Service Worker — lightweight PWA shell & notification click-to-focus routing
self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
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
        return self.clients.openWindow(sessionId ? `/?session=${encodeURIComponent(sessionId)}` : "/");
      }
    })
  );
});
