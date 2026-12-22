import { useEffect, useState } from "react";
import { api, isLocalhostOrigin } from "../api";
import { IS_IROH_MODE } from "../transport";

// Only the local daemon knows which folder the CLI was invoked in.
// The fragment never supplies a path, a host or permission to start an agent.
let offer: string | undefined;
export function captureLaunch() {
  if (IS_IROH_MODE || !isLocalhostOrigin()) return;
  if (location.hash === "#new") offer = "";
  if (!location.hash.startsWith("#launch=")) return;
  offer = location.hash.slice("#launch=".length);
  history.replaceState(history.state, "", location.pathname + location.search + "#new");
}

export function finishLaunchContext() {
  // The next objective can start without the CLI's initial checkout.
  if (offer) offer = "";
}

export function useLaunchContext(enabled: boolean) {
  const [context, settle] = useState<{ path?: string; error?: string }>();
  const id = enabled ? offer : undefined;
  useEffect(() => {
    if (!id) return;
    const c = new AbortController();
    let active = true;
    const timer = setTimeout(() => c.abort(), 4000);
    api<{ path: string }>("/api/launch-context", {
      method: "POST",
      body: JSON.stringify({ op: "lookup", id }),
      signal: c.signal,
    })
      .then((result) => {
        if (active) settle(result);
      })
      .catch(() => {
        if (active)
          settle({
            error: "Couldn’t open the checkout from your terminal. Choose Add workspace or start without a folder.",
          });
      })
      .finally(() => clearTimeout(timer));
    return () => {
      active = false;
      clearTimeout(timer);
      c.abort();
    };
  }, [id]);
  return { local: !!id, pending: !!id && !context, explicit: id !== undefined, ...context };
}
