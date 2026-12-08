import React, { useEffect, useState } from "react";
import { formatTime } from "../api";
import { useStore } from "../store";
import { IS_IROH_MODE } from "../transport";
import { parseTicketPreview, type DecodedTicketPreview } from "../transport/iroh";
import { Globe, Lock, Shield, WispLogo, X } from "./Icons";

/**
 * Synchronously capture & immediately scrub `#join=wisp2_...` (or `wisp1_...`) from the URL bar
 * BEFORE any async work so the single-use pairing secret never sits in browser history or logs.
 */
function captureAndScrubJoinFragment(): DecodedTicketPreview | null {
  if (typeof window === "undefined") return null;
  const hash = window.location.hash || "";
  if (!hash.includes("join=")) return null;

  const preview = parseTicketPreview(hash);
  try {
    window.history.replaceState(null, "", window.location.pathname + window.location.search);
  } catch {
    // ignore restricted history environments
  }
  return preview;
}

export function IrohConnectGate() {
  const { transport, transportReady, irohPairedNodes, reloadControlPlane, showToast } = useStore();

  const [pendingTicket, setPendingTicket] = useState<DecodedTicketPreview | null>(() =>
    IS_IROH_MODE ? captureAndScrubJoinFragment() : null
  );
  const [manualInput, setManualInput] = useState("");
  const [deviceLabel, setDeviceLabel] = useState("");
  const [ephemeral, setEphemeral] = useState<boolean>(() =>
    Boolean(transport.iroh?.isEphemeralKey())
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!IS_IROH_MODE) return;
    const onHash = () => {
      const next = captureAndScrubJoinFragment();
      if (next) {
        setPendingTicket(next);
        setError(null);
      }
    };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  useEffect(() => {
    if (transport.iroh) {
      setEphemeral(transport.iroh.isEphemeralKey());
    }
  }, [transport, transportReady]);

  if (!IS_IROH_MODE) return null;

  const confirmPair = async (ticket: DecodedTicketPreview) => {
    if (!transport.iroh || busy) return;
    setBusy(true);
    setError(null);
    try {
      await transport.iroh.setEphemeralKey(ephemeral);
      const paired = await transport.iroh.pairWithTicket(ticket.raw, deviceLabel.trim() || undefined);
      setPendingTicket(null);
      setManualInput("");
      await reloadControlPlane();
      showToast(`Connected end-to-end to @${paired.node_name}`);
    } catch (err) {
      setError((err as Error).message || "Pairing failed — check that your machine is online and ticket is unused.");
    } finally {
      setBusy(false);
    }
  };

  const handleManualSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const preview = parseTicketPreview(manualInput);
    if (!preview) {
      setError("Paste a valid wisp2_… or wisp1_… pairing ticket (or full #join= link).");
      return;
    }
    setError(null);
    setPendingTicket(preview);
  };

  // 1. Explicit Pairing Confirmation Modal (triggered by `#join=` URL or pasted ticket)
  if (pendingTicket) {
    const expired = pendingTicket.expires_at_ms > 0 && Date.now() > pendingTicket.expires_at_ms;
    return (
      <div className="fixed inset-0 z-50 flex items-center justify-center p-4 w-backdrop">
        <div
          className="w-full max-w-md rounded-xl border p-5 space-y-4"
          style={{
            background: "var(--w-bg-panel)",
            borderColor: "var(--w-border-strong)",
            boxShadow: "var(--w-card-highlight), var(--w-shadow)",
          }}
        >
          <div className="flex items-start justify-between gap-3">
            <div className="flex items-center gap-2.5">
              <WispLogo size={24} />
              <div>
                <div className="text-sm font-semibold">Pair with @{pendingTicket.node_name}</div>
                <div className="text-xs w-muted">Direct browser-to-machine Iroh link</div>
              </div>
            </div>
            <button
              type="button"
              onClick={() => {
                setPendingTicket(null);
                setError(null);
              }}
              className="w-btn w-btn-ghost w-btn-icon"
              aria-label="Cancel pairing"
            >
              <X size={15} />
            </button>
          </div>

          <div
            className="rounded-lg border p-3 space-y-1.5 text-xs"
            style={{ background: "var(--w-bg-elev)", borderColor: "var(--w-border)" }}
          >
            <div className="flex items-center justify-between gap-2">
              <span className="w-muted">Machine</span>
              <span className="font-semibold">@{pendingTicket.node_name}</span>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="w-muted">Permission</span>
              <span className="w-mono font-medium">
                {pendingTicket.role === "viewer" ? "Read-only (viewer)" : "Full control (client)"}
              </span>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="w-muted">Endpoint ID</span>
              <span className="w-mono text-[11px] w-muted">
                {pendingTicket.endpoint_id.slice(0, 12)}…{pendingTicket.endpoint_id.slice(-6)}
              </span>
            </div>
            {pendingTicket.expires_at_ms > 0 && (
              <div className="flex items-center justify-between gap-2">
                <span className="w-muted">Ticket expires</span>
                <span className="w-mono" style={{ color: expired ? "var(--w-red)" : undefined }}>
                  {expired ? "Expired" : formatTime(pendingTicket.expires_at_ms)}
                </span>
              </div>
            )}
          </div>

          <div
            className="rounded-lg border p-3 flex items-start gap-2.5 text-[11.5px] leading-relaxed"
            style={{ background: "var(--w-bg-input)", borderColor: "var(--w-border)" }}
          >
            <Lock size={14} className="shrink-0 mt-0.5 w-muted" />
            <div className="w-muted space-y-1">
              <p>
                Traffic is end-to-end TLS 1.3 encrypted directly between this browser and{" "}
                <strong className="text-[var(--w-text)]">@{pendingTicket.node_name}</strong> over
                Iroh relays. This static page has no backend and never sees your code or keys.
              </p>
              <p>
                Trust model: like any static web app, verify the open-source build or self-host on
                your own domain.
              </p>
            </div>
          </div>

          <div className="space-y-2">
            <input
              type="text"
              value={deviceLabel}
              onChange={(e) => setDeviceLabel(e.target.value)}
              placeholder="Device label (optional, e.g. iPhone or Work Mac)"
              className="w-input h-8 text-xs"
            />
            <label className="flex items-center gap-2 text-xs w-muted cursor-pointer">
              <input
                type="checkbox"
                checked={ephemeral}
                onChange={(e) => setEphemeral(e.target.checked)}
                className="accent-[var(--w-accent)]"
              />
              <span>Ephemeral RAM-only key (don&apos;t save key in this browser)</span>
            </label>
          </div>

          {error && (
            <div
              className="text-xs rounded-md px-2.5 py-2"
              style={{ background: "var(--w-red-soft)", color: "var(--w-red)" }}
            >
              {error}
            </div>
          )}

          <div className="flex items-center justify-end gap-2 pt-1">
            <button
              type="button"
              onClick={() => {
                setPendingTicket(null);
                setError(null);
              }}
              className="w-btn w-btn-sm"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={busy || !transportReady || expired}
              onClick={() => confirmPair(pendingTicket)}
              className="w-btn w-btn-primary w-btn-sm"
            >
              <Shield size={13} />
              <span>{busy ? "Connecting over Iroh…" : `Connect to @${pendingTicket.node_name}`}</span>
            </button>
          </div>
        </div>
      </div>
    );
  }

  // 2. Full-Screen Zero-Knowledge Connect Gate when no machines are paired yet
  if (!transportReady) {
    return (
      <div
        className="fixed inset-0 z-40 flex items-center justify-center p-4"
        style={{ background: "var(--w-bg)" }}
      >
        <div className="flex items-center gap-2.5 text-xs w-muted">
          <WispLogo size={22} />
          <span>Starting browser Iroh engine…</span>
        </div>
      </div>
    );
  }

  if (irohPairedNodes.length > 0) return null;

  return (
    <div
      className="fixed inset-0 z-40 flex items-center justify-center p-4"
      style={{ background: "var(--w-bg)" }}
    >
      <form
        onSubmit={handleManualSubmit}
        className="w-full max-w-md rounded-xl border p-6 space-y-5"
        style={{
          background: "var(--w-bg-panel)",
          borderColor: "var(--w-border)",
          boxShadow: "var(--w-card-highlight), var(--w-shadow)",
        }}
      >
        <div className="flex items-center gap-3">
          <WispLogo size={28} />
          <div>
            <div className="text-base font-semibold tracking-tight">Wisp · Direct Iroh Web</div>
            <div className="text-xs w-muted">
              Steer your coding agents directly from any browser — zero server hosting
            </div>
          </div>
        </div>

        <div
          className="rounded-lg border p-3.5 space-y-2 text-xs"
          style={{ background: "var(--w-bg-elev)", borderColor: "var(--w-border)" }}
        >
          <div className="font-medium flex items-center gap-1.5">
            <Globe size={13} />
            <span>How to pair your machine</span>
          </div>
          <ol className="list-decimal list-inside space-y-1 w-muted">
            <li>
              Run <code className="w-mono text-[var(--w-text)]">wisp pair --web</code> on your
              computer (or open <strong>Phone &amp; Alerts</strong> in Wisp Desktop).
            </li>
            <li>Scan the QR code with your phone or paste the pairing link / ticket below.</li>
          </ol>
        </div>

        <div className="space-y-2">
          <label className="text-xs w-muted block" htmlFor="wisp-iroh-ticket">
            Pairing link or ticket
          </label>
          <input
            id="wisp-iroh-ticket"
            type="text"
            value={manualInput}
            onChange={(e) => {
              setManualInput(e.target.value);
              setError(null);
            }}
            placeholder="Paste wisp2_… ticket or #join=… link"
            className="w-input text-[16px] md:text-[12.5px] w-mono"
            autoFocus
          />
          <label className="flex items-center gap-2 text-xs w-muted cursor-pointer pt-0.5">
            <input
              type="checkbox"
              checked={ephemeral}
              onChange={(e) => setEphemeral(e.target.checked)}
              className="accent-[var(--w-accent)]"
            />
            <span>Use ephemeral RAM-only key on this device</span>
          </label>
        </div>

        {error && (
          <div
            className="text-xs rounded-md px-2.5 py-2"
            style={{ background: "var(--w-red-soft)", color: "var(--w-red)" }}
          >
            {error}
          </div>
        )}

        <button
          type="submit"
          disabled={!manualInput.trim()}
          className="w-btn w-btn-primary w-full h-9"
        >
          <Lock size={13} />
          <span>Review &amp; Connect</span>
        </button>

        <p className="text-[11px] w-muted leading-relaxed text-center">
          End-to-end TLS 1.3 encrypted over Iroh. Static HTML + WebAssembly only — no backend
          receives your prompts, diffs, or Ed25519 keys.
        </p>
      </form>
    </div>
  );
}
