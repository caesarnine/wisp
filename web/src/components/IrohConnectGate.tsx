import React, { useEffect, useState, useRef } from "react";
import { formatTime } from "../api";
import { useStore } from "../store";
import { IS_IROH_MODE } from "../transport";
import { parseTicketPreview, type DecodedTicketPreview } from "../transport/iroh";
import { captureJoinHashOnChange, clearCapturedJoinHash, peekCapturedJoinHash } from "../transport/joinFragment";
import { Lock, Shield, WispLogo, X } from "./Icons";

function readInitialJoinTicket(): DecodedTicketPreview | null {
  const hash = peekCapturedJoinHash();
  return hash ? parseTicketPreview(hash) : null;
}

export function IrohConnectGate() {
  const {
    transport,
    transportReady,
    transportError,
    retryTransport,
    irohPairedNodes,
    reloadControlPlane,
    showToast,
  } = useStore();

  const [pendingTicket, setPendingTicket] = useState<DecodedTicketPreview | null>(() =>
    IS_IROH_MODE ? readInitialJoinTicket() : null
  );
  const [manualInput, setManualInput] = useState("");
  const [deviceLabel, setDeviceLabel] = useState("");
  const [ephemeral, setEphemeral] = useState<boolean>(() => Boolean(transport.iroh?.isEphemeralKey()));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!IS_IROH_MODE) return;
    const onHash = () => {
      const hash = captureJoinHashOnChange();
      const next = hash ? parseTicketPreview(hash) : null;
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

  const confirmPair = async (ticket: DecodedTicketPreview) => {
    if (!transport.iroh || busy) return;
    setBusy(true);
    setError(null);
    try {
      await transport.iroh.setEphemeralKey(ephemeral);
      const paired = await transport.iroh.pairWithTicket(ticket.raw, deviceLabel.trim() || undefined);
      // A second pairing link can arrive while the first host is replying.
      // Leave its independent consent screen in place.
      if (readInitialJoinTicket()?.raw === ticket.raw) clearCapturedJoinHash();
      setPendingTicket((previous) => (previous?.raw === ticket.raw ? null : previous));
      setManualInput("");
      await reloadControlPlane();
      showToast((!ephemeral && transport.iroh.getKeyStorageIssue()) || `Connected to @${paired.node_name}`);
    } catch (err) {
      setError(
        (err as Error).message || "Pairing failed — check that your machine is online and ticket is unused."
      );
    } finally {
      setBusy(false);
    }
  };

  const handleManualSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const preview = parseTicketPreview(manualInput);
    if (!preview) {
      setError("Paste the full pairing link or ticket from your machine.");
      return;
    }
    setError(null);
    setPendingTicket(preview);
  };

  const gate = useRef<HTMLDialogElement>(null);
  const visible = IS_IROH_MODE && (!!pendingTicket || !irohPairedNodes.length);
  useEffect(() => {
    const element = gate.current;
    if (!visible || !element) return;
    element.showModal();
    return () => element.close();
  }, [visible]);
  const cancel = () => {
    if (busy) return;
    clearCapturedJoinHash();
    setPendingTicket(null);
    setManualInput("");
    setError(null);
  };
  if (!visible) return null;
  const t = pendingTicket;
  const expired = !!t && t.expires_at_ms > 0 && Date.now() > t.expires_at_ms;
  return (
    <dialog
      ref={gate}
      aria-label="Pair a machine"
      className="pair-gate"
      onCancel={(e) => {
        e.preventDefault();
        cancel();
      }}
    >
      <div className="pair-inner">
        <header className="flex items-center gap-2">
          <WispLogo size={32} />
          <strong className="flex-1">Wisp</strong>
          {t && (
            <button className="nav-icon" disabled={busy} aria-label="Cancel pairing" onClick={cancel}>
              <X size={17} />
            </button>
          )}
        </header>
        {transportError ? (
          <div>
            <h1>Couldn’t start the connection</h1>
            <p role="alert">{transportError}</p>
            <p>Check that this site is available over HTTPS or localhost and that WebAssembly is enabled.</p>
            <button className="w-btn w-btn-primary" onClick={retryTransport}>
              Try again
            </button>
          </div>
        ) : !transportReady ? (
          <p role="status">Starting the secure connection…</p>
        ) : t ? (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void confirmPair(t);
            }}
          >
            <div>
              <h1>Pair with {t.node_name}?</h1>
              <p>
                {t.role === "viewer"
                  ? "Read only. You can follow work and view files."
                  : "This device can control agents and work with files, subject to the machine’s permissions."}
              </p>
            </div>
            <dl>
              <dt>Machine ID</dt>
              <dd className="w-mono" title={t.endpoint_id}>
                {t.endpoint_id.slice(0, 10)}…{t.endpoint_id.slice(-6)}
              </dd>
              {t.expires_at_ms > 0 && (
                <>
                  <dt>Link expires</dt>
                  <dd>{expired ? "Expired" : formatTime(t.expires_at_ms)}</dd>
                </>
              )}
            </dl>
            <label>
              Device name <small>Optional</small>
              <input
                type="text"
                className="w-input"
                placeholder="My phone"
                value={deviceLabel}
                onChange={(e) => setDeviceLabel(e.target.value)}
              />
            </label>
            {!irohPairedNodes.length && transport.iroh?.getKeyStorageIssue() && (
              <p role="alert">{transport.iroh.getKeyStorageIssue()}</p>
            )}
            {!irohPairedNodes.length && (
              <label className="pair-temporary">
                <input
                  type="checkbox"
                  checked={ephemeral}
                  disabled={busy || !!transport.iroh?.getKeyStorageIssue()}
                  onChange={(e) => setEphemeral(e.target.checked)}
                />
                <span>
                  Forget the key on reload{" "}
                  <small>
                    You’ll need a new link to reconnect.
                    {ephemeral ? " Open in a full browser to save connections." : ""}
                  </small>
                </span>
              </label>
            )}
            {(error || expired) && (
              <p role="alert">{expired ? "This link expired. Get another link from your machine." : error}</p>
            )}
            <button className="w-btn w-btn-primary" disabled={busy || expired}>
              <Shield size={16} />
              {busy ? "Connecting…" : "Connect to @" + t.node_name}
            </button>
            <p className="pair-caption">Check the machine ID and only pair on a site you trust.</p>
          </form>
        ) : (
          <form onSubmit={handleManualSubmit}>
            <div>
              <h1>Pair a machine</h1>
              <p>Keep your tools and code on your computer. Start and review work from this browser.</p>
            </div>
            <div className="pair-guide">
              <strong>On your computer</strong>
              <p>Choose Pair phone → Create pairing code in Wisp, or run</p>
              <code className="w-mono">wisp pair --web</code>
              <p>Scan the QR code with your phone or paste the link here.</p>
            </div>
            <label htmlFor="wisp-iroh-ticket">
              Pairing link or ticket
              <input
                id="wisp-iroh-ticket"
                type="text"
                placeholder="Paste link…"
                className="w-input"
                value={manualInput}
                spellCheck={false}
                autoComplete="off"
                autoCapitalize="off"
                onChange={(e) => {
                  setManualInput(e.target.value);
                  setError(null);
                }}
              />
            </label>
            {error && <p role="alert">{error}</p>}
            <button className="w-btn w-btn-primary" disabled={!manualInput.trim()}>
              Review &amp; Connect
            </button>
            <p className="pair-caption">
              <Lock size={13} />
              End-to-end encrypted with Iroh
            </p>
          </form>
        )}
      </div>
    </dialog>
  );
}
