// Restore this window's unsent work before the UI first reads sessionStorage.
// Keep data in WebKit's origin store, out of NSUserDefaults and native logs.
// File contents stay in Wisp's IndexedDB. Only its per-tab handle is needed.
(windowID => {
  const prefix = "wisp.mac.window.";
  const key = prefix + windowID;
  const week = 7 * 24 * 60 * 60 * 1000;
  const allowed = name => /^(wisp\.(new-prompt|new-context|local-files)$|wisp\.(draft|pending\.agent|launch|pending-git|discuss|brief|file|reading|editor|editor-scroll|editor-line|overview)\.|wisp-question:)/.test(name);
  try {
    for (const entry of Object.keys(localStorage).filter(k => k.startsWith(prefix))) {
      try {
        const saved = JSON.parse(localStorage.getItem(entry));
        if (!saved?.at || Date.now() - saved.at > week) localStorage.removeItem(entry);
        else if (entry === key) {
          for (const [name, value] of saved.items) {
            if (allowed(name) && typeof value === "string" && sessionStorage.getItem(name) == null)
              sessionStorage.setItem(name, value);
          }
          localStorage.removeItem(entry);
        }
      } catch { /* Leave malformed or oversized entries alone. */ }
    }
  } catch { /* A disabled store shouldn't prevent connecting. */ }

  window.saveWispWindow = () => {
    try {
      const items = Object.keys(sessionStorage).filter(allowed).map(k => [k, sessionStorage.getItem(k)]);
      if (items.length) localStorage.setItem(key, JSON.stringify({ at: Date.now(), items }));
      else localStorage.removeItem(key);
      return true;
    } catch { return false; }
  };
  window.addEventListener("pagehide", window.saveWispWindow);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") window.saveWispWindow();
  });
})(windowID);
