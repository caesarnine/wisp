import { onStorageLimit, storageLimited } from "../utils/storage";
import React, { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useStore } from "../store";
import { Shield, WifiOff, WispLogo, X } from "./Icons";

export function AuthGate() {
  const { authRequired, loginWithToken } = useStore();
  const [token, setToken] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  if (!authRequired) return null;

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!token.trim()) return;
    setBusy(true);
    setError(null);
    try {
      await loginWithToken(token.trim());
      setToken("");
    } catch (err) {
      setError((err as Error).message || "Sign in failed");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4"
      style={{ background: "var(--w-bg)" }}
    >
      <form
        onSubmit={submit}
        className="w-full max-w-sm rounded-xl border p-6 space-y-4"
        style={{
          background: "var(--w-bg-panel)",
          borderColor: "var(--w-border)",
          boxShadow: "var(--w-card-highlight), var(--w-shadow)",
        }}
      >
        <div className="flex items-center gap-2.5">
          <WispLogo size={24} />
          <div>
            <div className="text-sm font-semibold">Sign in to Wisp</div>
            <div className="text-xs w-muted">Enter your access token or scan a pairing QR on desktop</div>
          </div>
        </div>
        <div className="space-y-1.5">
          <label className="text-xs w-muted block" htmlFor="wisp-auth-token">
            Access token
          </label>
          <input
            id="wisp-auth-token"
            type="password"
            value={token}
            onChange={(e) => setToken(e.target.value)}
            placeholder="Paste token from wisp up…"
            className="w-input text-[16px] md:text-[13px]"
            autoFocus
          />
        </div>
        {error && (
          <div
            className="text-xs rounded-md px-2.5 py-2"
            style={{ background: "var(--w-red-soft)", color: "var(--w-red)" }}
          >
            {error}
          </div>
        )}
        <button type="submit" disabled={busy || !token.trim()} className="w-btn w-btn-primary w-full h-9">
          <Shield size={14} />
          {busy ? "Signing in…" : "Sign in"}
        </button>
      </form>
    </div>
  );
}

export function TopBanners() {
  const {
    wsConnected,
    wsEverOpened,
    lanPendingRequests,
    approveLanPair,
    declineLanPair,
    transport,
    irohPairedNodes,
    activeSession,
    peers,
  } = useStore();
  const limited = useSyncExternalStore(onStorageLimit, storageLimited);
  const [acknowledged, acknowledge] = useState(false);
  const direct = transport.mode === "iroh";
  const owner = activeSession && peers.get(activeSession.owner_node);
  const offlineHost = direct
    ? irohPairedNodes.find((n) => n.endpoint_id === activeSession?.owner_node && !n.connected && n.last_error)
        ?.node_name
    : owner && !owner.online && !owner.is_local && owner.label;
  const lost = wsEverOpened && !wsConnected;
  const incomingLan = lanPendingRequests.filter((r) => r.direction === "incoming");

  return (
    <>
      {limited && !acknowledged && (
        <div
          className="flex items-center justify-center gap-2 pl-3 pr-1 text-xs border-b shrink-0"
          style={{ background: "var(--w-amber-soft)", color: "var(--w-amber)", borderColor: "var(--w-border)" }}
          role="status"
        >
          <span>Browser storage is limited. Keep this tab open until drafts sync and actions finish.</span>
          <button className="nav-icon" aria-label="Dismiss storage warning" onClick={() => acknowledge(true)}>
            <X size={16} />
          </button>
        </div>
      )}
      {(lost || offlineHost) && (
        <div
          className="flex items-center justify-center gap-2 px-3 py-1.5 text-xs border-b shrink-0"
          style={{
            background: "var(--w-amber-soft)",
            color: "var(--w-amber)",
            borderColor: "rgba(245, 158, 11, 0.25)",
          }}
          role="status"
        >
          <WifiOff size={13} />
          <span>
            {offlineHost
              ? "Reconnecting to " + offlineHost + "…"
              : direct
                ? "Reconnecting to your machines…"
                : "Reconnecting to Wisp…"}{" "}
            Showing the last known state.
          </span>
        </div>
      )}
      {incomingLan.length > 0 && (
        <div
          className="flex items-center justify-between gap-3 flex-wrap px-3.5 py-2 text-xs border-b shrink-0"
          style={{
            background: "var(--w-accent-soft)",
            borderColor: "var(--w-border)",
          }}
        >
          <div className="flex items-center gap-2 flex-wrap">
            <span>
              <strong>@{incomingLan[0].remote_name}</strong> on your Wi-Fi wants to pair · Verify code:
            </span>
            <span
              className="w-mono font-semibold px-2 py-0.5 rounded"
              style={{ background: "var(--w-bg-panel)", border: "1px solid var(--w-border-strong)" }}
            >
              {incomingLan[0].sas_code}
            </span>
          </div>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              className="w-btn w-btn-primary w-btn-xs"
              onClick={() => approveLanPair(incomingLan[0].request_id)}
            >
              Approve
            </button>
            <button
              type="button"
              className="w-btn w-btn-danger w-btn-xs"
              onClick={() => declineLanPair(incomingLan[0].request_id)}
            >
              Decline
            </button>
          </div>
        </div>
      )}
    </>
  );
}

export function ToastHost() {
  const { toast, dismissToast } = useStore();
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // A passive confirmation should leave as soon as the next interaction
    // starts. Keep actionable messages (for example Undo) available.
    if (!toast || toast.action) return;
    const clear = (event: Event) => {
      if (!ref.current?.contains(event.target as Node)) dismissToast();
    };
    document.addEventListener("pointerdown", clear, true);
    document.addEventListener("keydown", clear, true);
    return () => {
      document.removeEventListener("pointerdown", clear, true);
      document.removeEventListener("keydown", clear, true);
    };
  }, [toast, dismissToast]);
  if (!toast) return null;

  return (
    <div
      ref={ref}
      className="w-notification fixed left-1/2 -translate-x-1/2 md:left-auto md:translate-x-0 md:right-4 z-50 flex items-center gap-2.5 px-3.5 py-2 rounded-lg text-xs border max-w-[92vw] md:max-w-sm"
      style={{
        background: "var(--w-bg-panel)",
        borderColor: "var(--w-border-strong)",
        boxShadow: "var(--w-card-highlight), var(--w-shadow)",
      }}
      role="status"
      aria-live="polite"
    >
      <span>{toast.message}</span>
      {toast.action && (
        <button
          type="button"
          className="w-btn w-btn-primary w-btn-xs"
          onClick={() => {
            const act = toast.action;
            dismissToast();
            act?.onClick();
          }}
        >
          {toast.action.label}
        </button>
      )}
      <button
        type="button"
        className="w-btn w-btn-ghost w-btn-xs px-1"
        onClick={dismissToast}
        aria-label="Dismiss notification"
      >
        <X size={12} />
      </button>
    </div>
  );
}
