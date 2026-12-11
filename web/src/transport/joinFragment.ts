/**
 * Synchronously captures and immediately scrubs `#join=wisp2_...` (or `wisp1_...`)
 * from `window.location.hash` BEFORE React mounts, so:
 * 1. The single-use pairing secret never lingers in browser history or logs.
 * 2. React Suspense / StrictMode / concurrent renders cannot lose the ticket after scrubbing.
 */
let capturedHash: string | null = null;
let didInitialCapture = false;

export function captureInitialJoinHash(): void {
  if (didInitialCapture || typeof window === "undefined") return;
  didInitialCapture = true;
  const hash = window.location.hash || "";
  if (!hash.includes("join=")) return;
  capturedHash = hash;
  try {
    window.history.replaceState(null, "", window.location.pathname + window.location.search);
  } catch {
    // ignore restricted history environments
  }
}

export function peekCapturedJoinHash(): string | null {
  captureInitialJoinHash();
  return capturedHash;
}

export function clearCapturedJoinHash(): void {
  capturedHash = null;
}

export function captureJoinHashOnChange(): string | null {
  if (typeof window === "undefined") return null;
  const hash = window.location.hash || "";
  if (!hash.includes("join=")) return null;
  capturedHash = hash;
  try {
    window.history.replaceState(null, "", window.location.pathname + window.location.search);
  } catch {
    // ignore
  }
  return hash;
}
