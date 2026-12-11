import React from "react";
import { createRoot } from "react-dom/client";
import "./styles.css";
import { IS_IROH_MODE } from "./transport";
import { captureInitialJoinHash } from "./transport/joinFragment";
import { App } from "./App";

// Apply saved/system theme before first paint without using an inline HTML script (strict CSP safe)
try {
  const saved = localStorage.getItem("wisp-theme");
  const theme =
    saved === "light" || saved === "dark"
      ? saved
      : window.matchMedia && window.matchMedia("(prefers-color-scheme: light)").matches
        ? "light"
        : "dark";
  document.documentElement.setAttribute("data-theme", theme);
} catch {
  // ignore
}

// Synchronously capture & scrub `#join=wisp2_...` before React mounts in standalone Browser Iroh builds
if (IS_IROH_MODE) {
  captureInitialJoinHash();
}

// Register PWA service worker when supported
if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("/sw.js").catch(() => {});
  });
}

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(
    <React.StrictMode>
      <App />
    </React.StrictMode>
  );
}
