import { Overlay } from "./Overlay";
import React, { useEffect, useState } from "react";
import { DevicePairing, NetworkPairing } from "./DevicePairing";
import { useWork } from "../work/context";
import "./setup.css";
import { copyText, extractSemver, formatTime, isNewerVersion } from "../api";
import { useStore } from "../store";
import type { PeerRole } from "../types";
import { SetupTerminal } from "./Setup";
import { Bell, ClipboardCopy, Lock, RefreshCw, Server, Smartphone, Sparkles, X } from "./Icons";

function renderInlineCode(text: string): React.ReactNode {
  if (!text.includes("`")) return text;
  const parts = text.split(/(`[^`]+`)/g);
  return parts.map((part, i) =>
    part.startsWith("`") && part.endsWith("`") && part.length > 2 ? (
      <code
        key={i}
        className="w-mono text-[11px] px-1 py-0.2 rounded"
        style={{ background: "var(--w-bg-input)", color: "var(--w-text-secondary)" }}
      >
        {part.slice(1, -1)}
      </code>
    ) : (
      <React.Fragment key={i}>{part}</React.Fragment>
    )
  );
}

export function FleetConnectModal() {
  const {
    transport,
    irohPairedNodes,
    info,
    auth,
    hostPeers,
    clientPeers,
    lanPeers,
    lanPendingRequests,
    driverUpdates,
    driverUpdatesLoading,
    connectModal,
    setConnectModal,
    refreshPeers,
    revokePeer,
    refreshLanPeers,
    refreshAuth,
    refreshDrivers,
    checkDriverUpdates,
    approveLanPair,
    declineLanPair,
    reloadControlPlane,
    alertsEnabled,
    chimeEnabled,
    setAlertsEnabled,
    setChimeEnabled,
    playChime,
    setActiveModal,
    showToast,
  } = useStore();

  const { machines, readOnly } = useWork();
  const isIrohMode = transport.mode === "iroh";

  const [tab, setTab] = useState<"machines" | "agents" | "phone">(connectModal?.tab || "machines");
  const [selectedAgentNode, setSelectedAgentNode] = useState<string>("");
  const [running, startSetup] = useState(false);
  const [setupRun, setSetupRun] = useState<{
    key: number;
    driver: string;
    action: string;
    label: string;
    nodeId: string | null;
  } | null>(null);

  // Machines pairing states
  const [sshHost, setSshHost] = useState("");
  const [inviteData, setInviteData] = useState<{
    join_command: string;
    bootstrap_command: string;
    expires_at_ms: number;
  } | null>(null);
  const [joinTicket, setJoinTicket] = useState("");
  const [joining, setJoining] = useState(false);

  // Browser Iroh identity state (Iroh mode only)
  const [clientEndpointId, setClientEndpointId] = useState<string>("");
  const [ephemeralKey, setEphemeralKey] = useState<boolean>(() =>
    Boolean(transport.iroh?.isEphemeralKey())
  );

  useEffect(() => {
    if (!connectModal) {
      setSetupRun(null);
      return;
    }
    setTab(connectModal.tab);
    refreshPeers();
    refreshLanPeers();
    refreshAuth();
    if (transport.iroh) {
      setEphemeralKey(transport.iroh.isEphemeralKey());
      transport.iroh
        .getClientEndpointId()
        .then((id) => setClientEndpointId(id))
        .catch(() => {});
    }
  }, [connectModal, refreshAuth, refreshLanPeers, refreshPeers, transport]);

  useEffect(() => {
    if (!selectedAgentNode && hostPeers.length > 0) {
      const local = hostPeers.find((p) => p.is_local) || hostPeers[0];
      if (local) setSelectedAgentNode(local.endpoint_id);
    }
  }, [selectedAgentNode, hostPeers]);

  if (!connectModal) return null;

  const activeAgentPeer =
    hostPeers.find((p) => p.endpoint_id === selectedAgentNode) ||
    hostPeers.find((p) => p.is_local) ||
    hostPeers[0] ||
    null;

  const endpoint = activeAgentPeer?.endpoint_id || info?.node_id;
  const setupAllowed =
    !!endpoint &&
    !readOnly(endpoint) &&
    machines.get(endpoint)?.access?.terminal !== false &&
    (!activeAgentPeer || activeAgentPeer.is_local || activeAgentPeer.online);
  const agentDrivers = (activeAgentPeer?.drivers || info?.drivers || []).slice().sort((a, b) => {
    if (a.name === "mock") return 1;
    if (b.name === "mock") return -1;
    return 0;
  });

  if (setupRun) {
    const machine = setupRun.nodeId
      ? hostPeers.find((p) => p.endpoint_id === setupRun.nodeId)?.label || setupRun.nodeId
      : info?.node_name || "this machine";
    const back = () => {
      setSetupRun(null);
      startSetup(false);
    };
    return (
      <Overlay title="Agent setup" close={back}>
        <div className={"setup-dialog setup-command" + (running ? " setup-running" : "")}>
          <header>
            <strong>
              {setupRun.label} · {machine}
            </strong>
            <button className="w-btn w-btn-ghost w-btn-icon" aria-label="Close setup" onClick={back}>
              <X size={16} />
            </button>
          </header>
          {running ? (
            <SetupTerminal
              key={setupRun.key}
              openPty={(cols, rows, cb) =>
                transport.openSetupPty(
                  { driver: setupRun.driver, action: setupRun.action, nodeId: setupRun.nodeId, cols, rows },
                  cb
                )
              }
              onExit={() => refreshDrivers(setupRun.nodeId)}
            />
          ) : (
            <div className="setup-block p-4">
              <p>
                {setupRun.action === "login"
                  ? "Start interactive sign-in on " + machine + "."
                  : "This changes the installed software on " + machine + " using its configured installer."}{" "}
                Keep this setup window open until it finishes.
              </p>
              <div className="flex gap-2 justify-end flex-wrap">
                <button className="w-btn" onClick={back}>
                  Cancel
                </button>
                <button className="w-btn w-btn-primary" onClick={() => startSetup(true)}>
                  Start setup
                </button>
              </div>
            </div>
          )}
        </div>
      </Overlay>
    );
  }
  const createInvite = async (role: PeerRole = "server") => {
    try {
      const res = await transport.createPairTicket(role, 600);
      setInviteData(res);
    } catch (err) {
      showToast(`Invite failed: ${(err as Error).message}`);
    }
  };

  const handleJoin = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!joinTicket.trim() || joining) return;
    setJoining(true);
    try {
      if (transport.iroh) {
        const paired = await transport.iroh.pairWithTicket(joinTicket.trim());
        setJoinTicket("");
        await reloadControlPlane();
        showToast(transport.iroh.getKeyStorageIssue() || `Paired with @${paired.node_name}`);
      } else {
        const peer = await transport.joinTicket(joinTicket.trim());
        setJoinTicket("");
        await refreshPeers();
        showToast(`Paired with @${peer.label}`);
      }
    } catch (err) {
      showToast(`Join failed: ${(err as Error).message}`);
    } finally {
      setJoining(false);
    }
  };

  const proposeLan = async (endpointId: string) => {
    try {
      const req = await transport.proposeLanPair(endpointId);
      await refreshLanPeers();
      showToast(`Verify code ${req.sas_code} on @${req.remote_name}`);
    } catch (err) {
      showToast(`LAN pair failed: ${(err as Error).message}`);
    }
  };

  const revokeClient = async (clientId: string, label: string) => {
    try {
      await transport.revokeHttpClient(clientId);
      await refreshAuth();
      showToast(`Revoked ${label}`);
    } catch (err) {
      showToast(`Revoke failed: ${(err as Error).message}`);
    }
  };

  return (
    <Overlay title="Connections and setup" close={() => setConnectModal(null)}>
      <div
        className="setup-dialog w-full max-w-2xl max-h-[86vh] flex flex-col rounded-xl border overflow-hidden"
        style={{
          background: "var(--w-bg-panel)",
          borderColor: "var(--w-border-strong)",
          boxShadow: "var(--w-card-highlight), var(--w-shadow)",
        }}
      >
        {/* Header + 3 Tabs */}
        <div
          className="setup-tabs flex items-center justify-between px-4 border-b shrink-0"
          style={{ borderColor: "var(--w-border)" }}
        >
          <div className="inline-flex items-center w-segment text-xs">
            {(
              [
                { id: "machines", label: "Machines", icon: <Server size={12.5} /> },
                { id: "agents", label: "Agents", icon: <Sparkles size={12.5} /> },
                { id: "phone", label: isIrohMode ? "Alerts" : "Phone & Alerts", icon: <Smartphone size={12.5} /> },
              ] as const
            ).map((t) => (
              <button
                key={t.id}
                type="button"
                onClick={() => setTab(t.id)}
                aria-label={t.label}
                aria-pressed={tab === t.id}
                data-active={tab === t.id}
                className="w-segment-item inline-flex items-center gap-1.5 px-2.5 h-7"
              >
                {t.icon}
                <span>
                  {t.id === "phone" && !isIrohMode ? (
                    <>
                      Phone<span className="setup-wide"> &amp; Alerts</span>
                    </>
                  ) : (
                    t.label
                  )}
                </span>
              </button>
            ))}
          </div>
          <button
            type="button"
            onClick={() => setConnectModal(null)}
            className="w-btn w-btn-ghost w-btn-icon"
            aria-label="Close"
          >
            <X size={15} />
          </button>
        </div>

        {/* Body */}
        <div key={tab} className="setup-content flex-1 overflow-y-auto p-4 space-y-5">
          {/* TAB 1: MACHINES */}
          {tab === "machines" && (
            <>
              {isIrohMode && transport.iroh && (
                <section className="space-y-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="text-xs font-semibold uppercase tracking-wider w-muted">
                      Paired Machines (Direct Iroh)
                    </h3>
                    <button
                      type="button"
                      onClick={() => transport.iroh?.reconnectAll().then(() => reloadControlPlane())}
                      className="w-btn w-btn-ghost w-btn-xs"
                    >
                      <RefreshCw size={11} />
                      <span>Reconnect</span>
                    </button>
                  </div>

                  {irohPairedNodes.length === 0 ? (
                    <div
                      className="rounded-lg border p-3 text-xs w-muted"
                      style={{ borderColor: "var(--w-border)" }}
                    >
                      No machines paired yet. Paste a <code className="w-mono">wisp2_…</code> or{" "}
                      <code className="w-mono">wisp1_…</code> ticket below.
                    </div>
                  ) : (
                    <div className="space-y-2">
                      {irohPairedNodes.map((n) => (
                        <div
                          key={n.endpoint_id}
                          className="rounded-lg border p-3 flex items-center justify-between gap-2 flex-wrap"
                          style={{ background: "var(--w-bg-elev)", borderColor: "var(--w-border)" }}
                        >
                          <div className="space-y-0.5 min-w-0">
                            <div className="flex items-center gap-2">
                              <span
                                className="w-2 h-2 rounded-full shrink-0"
                                style={{ background: n.connected ? "var(--w-green)" : "var(--w-amber)" }}
                              />
                              <span className="text-xs font-semibold">@{n.node_name}</span>
                              <span
                                className="px-1.5 py-0.5 rounded text-[10px] w-mono border"
                                style={{ borderColor: "var(--w-border)", color: "var(--w-muted)" }}
                              >
                                {n.role}
                              </span>
                              <span className="text-[11px] w-muted">
                                {n.connected ? "connected" : "connecting…"}
                              </span>
                            </div>
                            <div className="text-[10.5px] w-mono w-muted truncate">
                              {n.endpoint_id.slice(0, 14)}…{n.endpoint_id.slice(-6)}
                              {n.last_error ? ` · ${n.last_error}` : ""}
                            </div>
                          </div>
                          <div className="flex items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => {
                                setSelectedAgentNode(n.endpoint_id);
                                setTab("agents");
                              }}
                              className="w-btn w-btn-xs"
                            >
                              Agents
                            </button>
                            <button
                              type="button"
                              onClick={async () => {
                                if (
                                  !window.confirm(
                                    "Forget " +
                                      n.node_name +
                                      " on this device? You will need a new pairing code to reconnect."
                                  )
                                )
                                  return;
                                try {
                                  await transport.iroh?.forgetPairedNode(n.endpoint_id);
                                } catch (err) {
                                  showToast((err as Error).message);
                                  return;
                                }
                                await reloadControlPlane();
                                showToast(`Removed @${n.node_name}`);
                              }}
                              className="w-btn w-btn-danger w-btn-xs"
                            >
                              Forget
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}

                  {/* Pair another machine */}
                  <div
                    className="rounded-lg border p-3 space-y-2"
                    style={{ background: "var(--w-bg-elev)", borderColor: "var(--w-border)" }}
                  >
                    <div className="text-xs font-semibold">Pair another machine</div>
                    <form onSubmit={handleJoin} className="flex items-center gap-1.5">
                      <input
                        type="text"
                        value={joinTicket}
                        onChange={(e) => setJoinTicket(e.target.value)}
                        aria-label="Pairing ticket"
                        autoCapitalize="none"
                        autoCorrect="off"
                        spellCheck={false}
                        placeholder="Paste wisp2_… ticket or pairing link"
                        className="w-input h-8 text-xs w-mono flex-1"
                      />
                      <button
                        type="submit"
                        disabled={joining || !joinTicket.trim()}
                        className="w-btn w-btn-primary w-btn-xs h-8"
                      >
                        {joining ? "Pairing…" : "Pair"}
                      </button>
                    </form>
                  </div>

                  {/* Browser Iroh Key Identity */}
                  <div
                    className="rounded-lg border p-3 space-y-2"
                    style={{ background: "var(--w-bg-elev)", borderColor: "var(--w-border)" }}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-semibold flex items-center gap-1.5">
                        <Lock size={12.5} /> Browser Iroh Identity
                      </span>
                      <button
                        type="button"
                        onClick={async () => {
                          if (!window.confirm("Rotate browser identity key? You will need to re-pair machines.")) {
                            return;
                          }
                          try {
                            await transport.iroh?.resetIdentity();
                          } catch (err) {
                            showToast((err as Error).message);
                            return;
                          }
                          const nextId = await transport.iroh?.getClientEndpointId();
                          if (nextId) setClientEndpointId(nextId);
                          await reloadControlPlane();
                          showToast("Browser Iroh identity rotated");
                        }}
                        className="w-btn w-btn-danger w-btn-xs"
                      >
                        Rotate key
                      </button>
                    </div>
                    {clientEndpointId && (
                      <div className="text-[11px] w-mono w-muted break-all">
                        {clientEndpointId}
                      </div>
                    )}
                    <label className="flex items-center justify-between text-xs cursor-pointer gap-2">
                      <span className="w-muted">Forget this browser’s key and saved machines on reload</span>
                      <input
                        type="checkbox"
                        checked={ephemeralKey}
                        onChange={async (e) => {
                          const next = e.target.checked;
                          if (
                            next &&
                            !window.confirm(
                              "Remove the saved key and machines from this browser? You can keep working until reload. You’ll need new pairing links to reconnect."
                            )
                          )
                            return;
                          try {
                            await transport.iroh?.setEphemeralKey(next);
                            setEphemeralKey(next);
                            showToast(next ? "Key available in this tab until reload." : "Saved this device.");
                          } catch (err) {
                            showToast((err as Error).message);
                          }
                        }}
                        className="accent-[var(--w-accent)] shrink-0"
                      />
                    </label>
                  </div>
                </section>
              )}

              {(!isIrohMode || hostPeers.length > 0) && (
                <section className="space-y-2">
                  <div className="flex items-center justify-between">
                    <h3 className="text-xs font-semibold uppercase tracking-wider w-muted">Machines</h3>
                    {hostPeers.length > 1 && !isIrohMode && (
                      <button
                        type="button"
                        onClick={() => {
                          setConnectModal(null);
                          setActiveModal({ kind: "drain" });
                        }}
                        className="w-btn w-btn-xs"
                      >
                        Drain local sessions…
                      </button>
                    )}
                  </div>
                  <div className="space-y-2">
                    {hostPeers.map((p) => {
                      const online = Boolean(p.is_local || p.online);
                      const real = (p.drivers || []).filter((d) => d.name !== "mock" && d.available);
                      return (
                        <div
                          key={p.endpoint_id}
                          className="rounded-lg border p-3 flex items-center justify-between gap-2 flex-wrap"
                          style={{ background: "var(--w-bg-elev)", borderColor: "var(--w-border)" }}
                        >
                          <div className="space-y-1 min-w-0">
                            <div className="flex items-center gap-2">
                              <span
                                className="w-2 h-2 rounded-full"
                                style={{ background: online ? "var(--w-green)" : "var(--w-muted)" }}
                              />
                              <span className="text-xs font-semibold">@{p.label}</span>
                              <span className="text-[11px] w-muted">
                                {p.is_local ? "this computer" : online ? "online" : "offline"}
                              </span>
                            </div>
                            <div className="flex items-center gap-1 flex-wrap">
                              <span className="w-muted text-xs">
                                {real.length ? real.map((d) => d.name).join(" · ") : "No agent detected"}
                              </span>
                            </div>
                          </div>
                          <button
                            type="button"
                            onClick={() => {
                              setSelectedAgentNode(p.endpoint_id);
                              setTab("agents");
                            }}
                            className="w-btn w-btn-xs"
                          >
                            Manage agents
                          </button>
                        </div>
                      );
                    })}
                  </div>
                </section>
              )}

              {!isIrohMode && (
                <>
                  {/* LAN Auto-Discovery */}
                  <section className="space-y-2">
                    <div className="flex items-center justify-between">
                      <h3 className="text-xs font-semibold uppercase tracking-wider w-muted">
                        Nearby on Wi-Fi (LAN)
                      </h3>
                      <button type="button" onClick={refreshLanPeers} className="w-btn w-btn-ghost w-btn-xs">
                        <RefreshCw size={11} />
                        <span>Scan</span>
                      </button>
                    </div>

                    {lanPendingRequests.map((r) => (
                      <div
                        key={r.request_id}
                        className="rounded-lg border p-3 flex items-center justify-between gap-2 flex-wrap"
                        style={{ background: "var(--w-accent-soft)", borderColor: "var(--w-accent-border)" }}
                      >
                        <div className="text-xs">
                          {r.direction === "incoming" ? (
                            <span>
                              <strong>@{r.remote_name}</strong> wants to pair · Code:{" "}
                              <strong className="w-mono">{r.sas_code}</strong>
                            </span>
                          ) : (
                            <span>
                              Waiting for <strong>@{r.remote_name}</strong> · Code:{" "}
                              <strong className="w-mono">{r.sas_code}</strong>
                            </span>
                          )}
                        </div>
                        <div className="flex items-center gap-1.5">
                          {r.direction === "incoming" && (
                            <button
                              type="button"
                              onClick={() => approveLanPair(r.request_id)}
                              className="w-btn w-btn-primary w-btn-xs"
                            >
                              Approve
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => declineLanPair(r.request_id)}
                            className="w-btn w-btn-danger w-btn-xs"
                          >
                            {r.direction === "incoming" ? "Decline" : "Cancel"}
                          </button>
                        </div>
                      </div>
                    ))}

                    {lanPeers.length === 0 ? (
                      <div className="rounded-lg border p-3 text-xs w-muted" style={{ borderColor: "var(--w-border)" }}>
                        Listening for other computers running Wisp on your local network…
                      </div>
                    ) : (
                      <div className="space-y-1.5">
                        {lanPeers.map((lp) => (
                          <div
                            key={lp.endpoint_id}
                            className="rounded-lg border p-2.5 flex items-center justify-between gap-2"
                            style={{ background: "var(--w-bg-elev)", borderColor: "var(--w-border)" }}
                          >
                            <div>
                              <div className="text-xs font-medium">@{lp.node_name}</div>
                              <div className="text-[11px] w-mono w-muted">
                                {lp.lan_ip}:{lp.http_port}
                                {lp.drivers_ready.length > 0 ? ` · ${lp.drivers_ready.join(", ")}` : ""}
                              </div>
                            </div>
                            {lp.already_paired ? (
                              <span className="text-xs w-muted">Paired</span>
                            ) : (
                              <button
                                type="button"
                                onClick={() => proposeLan(lp.endpoint_id)}
                                className="w-btn w-btn-primary w-btn-xs"
                              >
                                Pair
                              </button>
                            )}
                          </div>
                        ))}
                      </div>
                    )}
                  </section>

                  {/* SSH Add-Node + Invite Ticket */}
                  <section className="grid grid-cols-1 md:grid-cols-2 gap-3">
                    <div
                      className="rounded-lg border p-3 space-y-2"
                      style={{ background: "var(--w-bg-elev)", borderColor: "var(--w-border)" }}
                    >
                      <div className="text-xs font-semibold">Add server over SSH</div>
                      <input
                        type="text"
                        value={sshHost}
                        onChange={(e) => setSshHost(e.target.value)}
                        aria-label="SSH host"
                        placeholder="user@devbox.tailnet"
                        className="w-input h-8 text-xs w-mono"
                      />
                      <div className="flex items-center justify-between gap-2">
                        <code className="text-[11px] w-mono w-muted truncate">
                          wisp add-node {sshHost.trim() || "user@host"}
                        </code>
                        <button
                          type="button"
                          onClick={async () => {
                            await copyText(`wisp add-node ${sshHost.trim() || "user@host"}`);
                            showToast("Copied SSH command");
                          }}
                          className="w-btn w-btn-xs shrink-0"
                        >
                          <ClipboardCopy size={11} />
                          <span>Copy</span>
                        </button>
                      </div>
                    </div>

                    <div
                      className="rounded-lg border p-3 space-y-2"
                      style={{ background: "var(--w-bg-elev)", borderColor: "var(--w-border)" }}
                    >
                      <div className="flex items-center justify-between">
                        <div className="text-xs font-semibold">Invite ticket</div>
                        <button type="button" onClick={() => createInvite("server")} className="w-btn w-btn-xs">
                          Generate
                        </button>
                      </div>
                      {inviteData ? (
                        <div className="space-y-1.5">
                          <div className="flex items-center gap-1">
                            <input
                              type="text"
                              readOnly
                              aria-label="Join command"
                              value={inviteData.join_command}
                              className="w-input h-7 text-[11px] w-mono flex-1"
                            />
                            <button
                              type="button"
                              onClick={async () => {
                                await copyText(inviteData.join_command);
                                showToast("Copied join command");
                              }}
                              className="w-btn w-btn-xs"
                            >
                              Copy
                            </button>
                          </div>
                          <div className="text-[10.5px] w-muted">
                            Expires at {formatTime(inviteData.expires_at_ms)}
                          </div>
                        </div>
                      ) : (
                        <form onSubmit={handleJoin} className="flex items-center gap-1.5">
                          <input
                            type="text"
                            value={joinTicket}
                            onChange={(e) => setJoinTicket(e.target.value)}
                            aria-label="Pairing ticket"
                            autoCapitalize="none"
                            autoCorrect="off"
                            spellCheck={false}
                            placeholder="Paste wisp1_… ticket to join"
                            className="w-input h-8 text-xs w-mono flex-1"
                          />
                          <button
                            type="submit"
                            disabled={joining || !joinTicket.trim()}
                            className="w-btn w-btn-primary w-btn-xs h-8"
                          >
                            Join
                          </button>
                        </form>
                      )}
                    </div>
                  </section>
                </>
              )}
            </>
          )}

          {/* TAB 2: AGENTS + INTERACTIVE SETUP PTY */}
          {tab === "agents" && (
            <div className="space-y-4">
              {hostPeers.length > 1 && (
                <div className="flex items-center gap-1.5 flex-wrap">
                  {hostPeers.map((p) => (
                    <button
                      key={p.endpoint_id}
                      type="button"
                      onClick={() => setSelectedAgentNode(p.endpoint_id)}
                      className={`w-btn w-btn-xs ${
                        activeAgentPeer?.endpoint_id === p.endpoint_id ? "w-btn-primary" : ""
                      }`}
                    >
                      @{p.label}
                    </button>
                  ))}
                </div>
              )}

              <div className="flex items-center justify-between gap-2 flex-wrap">
                <div className="text-xs font-semibold">
                  Agents on @{activeAgentPeer?.label || info?.node_name || "local"}
                </div>
                <div className="flex items-center gap-1.5 flex-wrap">
                  <button
                    type="button"
                    disabled={driverUpdatesLoading}
                    onClick={() => checkDriverUpdates(true)}
                    className="w-btn w-btn-xs"
                  >
                    {driverUpdatesLoading ? "Checking…" : "Check updates"}
                  </button>
                  {setupAllowed && (
                    <button
                      type="button"
                      onClick={() =>
                        setSetupRun({
                          key: Date.now(),
                          driver: "all",
                          action: "upgrade",
                          label: "Upgrade all coding agents",
                          nodeId: activeAgentPeer?.is_local ? null : activeAgentPeer?.endpoint_id || null,
                        })
                      }
                      className="w-btn w-btn-xs"
                    >
                      Upgrade all
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() =>
                      refreshDrivers(activeAgentPeer?.is_local ? null : activeAgentPeer?.endpoint_id)
                    }
                    className="w-btn w-btn-ghost w-btn-xs"
                  >
                    <RefreshCw size={11} />
                    <span>Re-check</span>
                  </button>
                </div>
              </div>

              {!setupAllowed && (
                <p role="status" className="task-sub">
                  Setup needs a connected machine with terminal access.
                </p>
              )}
              <div className="space-y-2">
                {agentDrivers.map((d) => {
                  const health = d.health || (d.available ? "ready" : "not_installed");
                  const latest = d.name !== "mock" ? driverUpdates.get(d.name) : null;
                  const hasUpdate = Boolean(d.version && latest && isNewerVersion(d.version, latest));
                  const targetNode = activeAgentPeer?.is_local ? null : activeAgentPeer?.endpoint_id || null;
                  const badgeColor =
                    health === "ready"
                      ? "var(--w-green)"
                      : health === "needs_auth"
                        ? "var(--w-amber)"
                        : health === "broken"
                          ? "var(--w-red)"
                          : "var(--w-muted)";

                  return (
                    <div
                      key={d.name}
                      className="rounded-lg border p-3 space-y-1.5"
                      style={{ background: "var(--w-bg-elev)", borderColor: "var(--w-border)" }}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <span className="text-xs font-semibold">{d.name}</span>
                          {d.version && (
                            <span className="text-[11px] w-mono w-muted">
                              {extractSemver(d.version) || d.version}
                            </span>
                          )}
                          {hasUpdate && latest && (
                            <span
                              className="px-1.5 py-0.5 rounded text-[10.5px] w-mono"
                              style={{ background: "var(--w-accent-soft)", color: "var(--w-accent-text)" }}
                            >
                              ↑ {latest}
                            </span>
                          )}
                        </div>
                        <span className="text-[11px] font-medium" style={{ color: badgeColor }}>
                          {health === "ready"
                            ? "Ready"
                            : health === "needs_auth"
                              ? "Sign in needed"
                              : health === "broken"
                                ? "Broken"
                                : "Not installed"}
                        </span>
                      </div>
                      <div className="text-[11.5px] w-muted leading-relaxed">
                        {renderInlineCode(d.status_detail || d.description)}
                      </div>
                      {setupAllowed && d.name !== "mock" && (
                        <div className="flex items-center gap-1.5 pt-1 flex-wrap">
                          {d.install_command && (health === "not_installed" || health === "broken") && (
                            <button
                              type="button"
                              onClick={() =>
                                setSetupRun({
                                  key: Date.now(),
                                  driver: d.name,
                                  action: "install",
                                  label: `Install ${d.name}`,
                                  nodeId: targetNode,
                                })
                              }
                              className="w-btn w-btn-primary w-btn-xs"
                            >
                              Install
                            </button>
                          )}
                          {d.login_command && health !== "not_installed" && (
                            <button
                              type="button"
                              onClick={() =>
                                setSetupRun({
                                  key: Date.now(),
                                  driver: d.name,
                                  action: "login",
                                  label: `Sign in to ${d.name}`,
                                  nodeId: targetNode,
                                })
                              }
                              className={`w-btn w-btn-xs ${health === "needs_auth" ? "w-btn-primary" : ""}`}
                            >
                              Sign in
                            </button>
                          )}
                          {d.upgrade_command && health !== "not_installed" && (
                            <button
                              type="button"
                              onClick={() =>
                                setSetupRun({
                                  key: Date.now(),
                                  driver: d.name,
                                  action: "upgrade",
                                  label: `Upgrade ${d.name}`,
                                  nodeId: targetNode,
                                })
                              }
                              className={`w-btn w-btn-xs ${hasUpdate ? "w-btn-primary" : ""}`}
                            >
                              {hasUpdate ? `Update to ${latest}` : "Upgrade"}
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* TAB 3: PHONE, BROWSER IROH PAIRING & ALERTS */}
          {tab === "phone" && (
            <div className="space-y-4">
              {!isIrohMode && (
                <>
                  <DevicePairing />
                  <NetworkPairing />
                </>
              )}

              {/* Paired devices (both Iroh client/viewer peers and HTTP cookie clients) */}
              {!isIrohMode && (
                <div className="space-y-2">
                  <div className="text-xs font-semibold uppercase tracking-wider w-muted">
                    Paired Browsers &amp; Phones
                  </div>
                  {clientPeers.length === 0 && (auth?.paired_clients || []).length === 0 ? (
                    <div className="text-xs w-muted">No phones or remote browsers paired yet.</div>
                  ) : (
                    <div className="space-y-1.5">
                      {clientPeers.map((p) => (
                        <div
                          key={p.endpoint_id}
                          className="rounded-lg border p-2.5 flex items-center justify-between gap-2"
                          style={{ background: "var(--w-bg-elev)", borderColor: "var(--w-border)" }}
                        >
                          <div className="min-w-0">
                            <div className="flex items-center gap-1.5">
                              <span
                                className="w-1.5 h-1.5 rounded-full shrink-0"
                                style={{ background: p.online ? "var(--w-green)" : "var(--w-muted)" }}
                              />
                              <span className="text-xs font-medium truncate">{p.label || "Browser client"}</span>
                              <span
                                className="px-1.5 py-0.5 rounded text-[10px] w-mono border"
                                style={{ borderColor: "var(--w-border)", color: "var(--w-muted)" }}
                              >
                                iroh · {p.role}
                              </span>
                            </div>
                            <div className="text-[10.5px] w-mono w-muted truncate">
                              {p.endpoint_id.slice(0, 12)}…{p.endpoint_id.slice(-6)}
                            </div>
                          </div>
                          <button
                            type="button"
                            onClick={() => revokePeer(p.endpoint_id, p.label)}
                            className="w-btn w-btn-danger w-btn-xs shrink-0"
                          >
                            Revoke
                          </button>
                        </div>
                      ))}
                      {(auth?.paired_clients || []).map((c) => (
                        <div
                          key={c.client_id}
                          className="rounded-lg border p-2.5 flex items-center justify-between gap-2"
                          style={{ background: "var(--w-bg-elev)", borderColor: "var(--w-border)" }}
                        >
                          <div className="min-w-0">
                            <div className="flex items-center gap-1.5">
                              <span className="text-xs font-medium truncate">{c.label || "Remote browser"}</span>
                              <span
                                className="px-1.5 py-0.5 rounded text-[10px] w-mono border"
                                style={{ borderColor: "var(--w-border)", color: "var(--w-muted)" }}
                              >
                                http
                              </span>
                            </div>
                            <div className="text-[11px] w-muted">
                              {[c.ip, formatTime(c.paired_at_ms)].filter(Boolean).join(" · ")}
                            </div>
                          </div>
                          <button
                            type="button"
                            onClick={() => revokeClient(c.client_id, c.label)}
                            className="w-btn w-btn-danger w-btn-xs shrink-0"
                          >
                            Revoke
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {/* Alerts & Chime */}
              <div
                className="rounded-lg border p-3 space-y-2"
                style={{ background: "var(--w-bg-elev)", borderColor: "var(--w-border)" }}
              >
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold flex items-center gap-1.5">
                    <Bell size={13} /> Notifications
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      playChime();
                      showToast("Test chime played");
                    }}
                    className="w-btn w-btn-ghost w-btn-xs"
                  >
                    Test chime
                  </button>
                </div>
                <label className="flex items-center justify-between text-xs cursor-pointer">
                  <span>Notify me when agents need a decision or finish</span>
                  <input
                    type="checkbox"
                    checked={alertsEnabled}
                    onChange={(e) => setAlertsEnabled(e.target.checked)}
                    className="accent-[var(--w-accent)]"
                  />
                </label>
                <p className="task-sub">
                  Keep Wisp connected to receive alerts. Your browser may pause them while the app sleeps.
                </p>
                <label className="flex items-center justify-between text-xs cursor-pointer">
                  <span>Subtle audio chime on approvals</span>
                  <input
                    type="checkbox"
                    checked={chimeEnabled}
                    onChange={(e) => setChimeEnabled(e.target.checked)}
                    className="accent-[var(--w-accent)]"
                  />
                </label>
              </div>
            </div>
          )}
        </div>
      </div>
    </Overlay>
  );
}
