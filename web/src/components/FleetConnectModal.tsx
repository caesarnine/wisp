import React, { useEffect, useMemo, useState } from "react";
import { api, copyText, extractSemver, formatTime, isNewerVersion } from "../api";
import { useStore } from "../store";
import type { MobilePairLink, RemoteAuthStatus } from "../types";
import { XtermSessionView } from "./TerminalPanel";
import {
  Bell,
  ClipboardCopy,
  QrCode,
  RefreshCw,
  Server,
  Smartphone,
  Sparkles,
  X,
} from "./Icons";

export function FleetConnectModal() {
  const {
    info,
    auth,
    sortedPeers,
    lanPeers,
    lanPendingRequests,
    driverUpdates,
    driverUpdatesLoading,
    connectModal,
    setConnectModal,
    refreshPeers,
    refreshLanPeers,
    refreshAuth,
    refreshDrivers,
    checkDriverUpdates,
    approveLanPair,
    declineLanPair,
    alertsEnabled,
    chimeEnabled,
    setAlertsEnabled,
    setChimeEnabled,
    playChime,
    setActiveModal,
    showToast,
  } = useStore();

  const [tab, setTab] = useState<"machines" | "agents" | "phone">("machines");
  const [selectedAgentNode, setSelectedAgentNode] = useState<string>("");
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

  // Phone QR states
  const [selectedOrigin, setSelectedOrigin] = useState("");
  const [customOrigin, setCustomOrigin] = useState("");
  const [pairLink, setPairLink] = useState<MobilePairLink | null>(null);

  useEffect(() => {
    if (!connectModal) {
      setSetupRun(null);
      return;
    }
    setTab(connectModal.tab);
    refreshPeers();
    refreshLanPeers();
    refreshAuth();
    if (connectModal.setupAction) {
      setSetupRun({ key: Date.now(), ...connectModal.setupAction });
    }
  }, [connectModal, refreshAuth, refreshLanPeers, refreshPeers]);

  useEffect(() => {
    if (!selectedAgentNode && sortedPeers.length > 0) {
      const local = sortedPeers.find((p) => p.is_local) || sortedPeers[0];
      if (local) setSelectedAgentNode(local.endpoint_id);
    }
  }, [selectedAgentNode, sortedPeers]);

  const effectiveOrigins = useMemo(() => {
    const list = auth?.detected_origins || [];
    const nonLoop = list.filter((o) => o.kind !== "loopback");
    return nonLoop.length > 0 ? nonLoop : list;
  }, [auth]);

  const generateQr = async (originOverride?: string) => {
    const origin = originOverride ?? (customOrigin.trim() || selectedOrigin || null);
    try {
      const link = await api<MobilePairLink>("/api/auth/mobile-link", {
        method: "POST",
        body: JSON.stringify({ origin }),
      });
      setPairLink(link);
    } catch (err) {
      showToast(`QR generation failed: ${(err as Error).message}`);
    }
  };

  useEffect(() => {
    if (connectModal && tab === "phone" && auth?.remote_access_enabled) {
      const rec = effectiveOrigins.find((o) => o.recommended) || effectiveOrigins[0];
      const orig = selectedOrigin || rec?.url || "";
      if (!selectedOrigin && orig) setSelectedOrigin(orig);
      generateQr(orig || undefined);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connectModal, tab, auth?.remote_access_enabled]);

  if (!connectModal) return null;

  const activeAgentPeer =
    sortedPeers.find((p) => p.endpoint_id === selectedAgentNode) ||
    sortedPeers.find((p) => p.is_local) ||
    sortedPeers[0] ||
    null;

  const agentDrivers = (activeAgentPeer?.drivers || info?.drivers || []).slice().sort((a, b) => {
    if (a.name === "mock") return 1;
    if (b.name === "mock") return -1;
    return 0;
  });

  const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
  const host = window.location.host;

  const createInvite = async () => {
    try {
      const res = await api<{
        join_command: string;
        bootstrap_command: string;
        expires_at_ms: number;
      }>("/api/pair", { method: "POST", body: JSON.stringify({ role: "server", ttl_secs: 600 }) });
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
      const peer = await api<{ label: string }>("/api/join", {
        method: "POST",
        body: JSON.stringify({ ticket: joinTicket.trim() }),
      });
      setJoinTicket("");
      await refreshPeers();
      showToast(`Paired with @${peer.label}`);
    } catch (err) {
      showToast(`Join failed: ${(err as Error).message}`);
    } finally {
      setJoining(false);
    }
  };

  const proposeLan = async (endpointId: string) => {
    try {
      const req = await api<{ sas_code: string; remote_name: string }>("/api/lan/pair", {
        method: "POST",
        body: JSON.stringify({ endpoint_id: endpointId }),
      });
      await refreshLanPeers();
      showToast(`Verify code ${req.sas_code} on @${req.remote_name}`);
    } catch (err) {
      showToast(`LAN pair failed: ${(err as Error).message}`);
    }
  };

  const toggleRemoteAccess = async (enable: boolean) => {
    try {
      await api<RemoteAuthStatus>(enable ? "/api/auth/enable-remote" : "/api/auth/disable-remote", {
        method: "POST",
      });
      await refreshAuth();
      showToast(enable ? "Phone access enabled" : "Phone access disabled");
    } catch (err) {
      showToast(`Failed: ${(err as Error).message}`);
    }
  };

  const revokeClient = async (clientId: string, label: string) => {
    try {
      await api(`/api/auth/clients/${encodeURIComponent(clientId)}/revoke`, { method: "POST" });
      await refreshAuth();
      showToast(`Revoked ${label}`);
    } catch (err) {
      showToast(`Revoke failed: ${(err as Error).message}`);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 w-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) setConnectModal(null);
      }}
    >
      <div
        className="w-full max-w-2xl max-h-[86vh] flex flex-col rounded-xl border overflow-hidden"
        style={{
          background: "var(--w-bg-panel)",
          borderColor: "var(--w-border-strong)",
          boxShadow: "var(--w-card-highlight), var(--w-shadow)",
        }}
      >
        {/* Header + 3 Tabs */}
        <div
          className="flex items-center justify-between px-4 h-12 border-b shrink-0"
          style={{ borderColor: "var(--w-border)" }}
        >
          <div className="inline-flex items-center w-segment text-xs">
            {(
              [
                { id: "machines", label: "Machines", icon: <Server size={12.5} /> },
                { id: "agents", label: "Agents", icon: <Sparkles size={12.5} /> },
                { id: "phone", label: "Phone & Alerts", icon: <Smartphone size={12.5} /> },
              ] as const
            ).map((t) => (
              <button
                key={t.id}
                type="button"
                onClick={() => setTab(t.id)}
                data-active={tab === t.id}
                className="w-segment-item inline-flex items-center gap-1.5 px-2.5 h-7"
              >
                {t.icon}
                <span>{t.label}</span>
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
        <div className="flex-1 overflow-y-auto p-4 space-y-5">
          {/* TAB 1: MACHINES */}
          {tab === "machines" && (
            <>
              <section className="space-y-2">
                <div className="flex items-center justify-between">
                  <h3 className="text-xs font-semibold uppercase tracking-wider w-muted">Connected Machines</h3>
                  {sortedPeers.length > 1 && (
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
                  {sortedPeers.map((p) => {
                    const online = Boolean(p.is_local || p.online);
                    const real = (p.drivers || []).filter((d) => d.name !== "mock");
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
                            {real.map((d) => (
                              <span
                                key={d.name}
                                className="px-1.5 py-0.5 rounded text-[10.5px] w-mono border"
                                style={{
                                  borderColor: "var(--w-border)",
                                  opacity: d.available ? 1 : 0.45,
                                }}
                              >
                                {d.name}
                              </span>
                            ))}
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
                    <button type="button" onClick={createInvite} className="w-btn w-btn-xs">
                      Generate
                    </button>
                  </div>
                  {inviteData ? (
                    <div className="space-y-1.5">
                      <div className="flex items-center gap-1">
                        <input
                          type="text"
                          readOnly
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

          {/* TAB 2: AGENTS + INTERACTIVE SETUP PTY */}
          {tab === "agents" && (
            <div className="space-y-4">
              {sortedPeers.length > 1 && (
                <div className="flex items-center gap-1.5 flex-wrap">
                  {sortedPeers.map((p) => (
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
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    disabled={driverUpdatesLoading}
                    onClick={() => checkDriverUpdates(true)}
                    className="w-btn w-btn-xs"
                  >
                    {driverUpdatesLoading ? "Checking…" : "Check updates"}
                  </button>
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
                      <div className="text-[11.5px] w-muted">{d.status_detail || d.description}</div>
                      {d.name !== "mock" && (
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

              {/* Embedded Setup PTY (xterm.js) */}
              {setupRun && (
                <div
                  className="rounded-lg border overflow-hidden flex flex-col"
                  style={{ height: 260, borderColor: "var(--w-border-strong)" }}
                >
                  <div
                    className="flex items-center justify-between px-3 py-1.5 border-b text-xs"
                    style={{ background: "var(--w-bg-elev)", borderColor: "var(--w-border)" }}
                  >
                    <span className="font-medium">{setupRun.label}</span>
                    <button
                      type="button"
                      onClick={() => setSetupRun(null)}
                      className="w-btn w-btn-ghost w-btn-xs px-1"
                    >
                      <X size={12} />
                    </button>
                  </div>
                  <XtermSessionView
                    key={setupRun.key}
                    wsUrlBuilder={(cols, rows) => {
                      const params = new URLSearchParams({
                        driver: setupRun.driver,
                        action: setupRun.action,
                        cols: String(cols),
                        rows: String(rows),
                      });
                      if (setupRun.nodeId) params.set("node", setupRun.nodeId);
                      return `${proto}//${host}/ws/setup-shell?${params.toString()}`;
                    }}
                    onExit={() => {
                      refreshDrivers(setupRun.nodeId);
                    }}
                  />
                </div>
              )}
            </div>
          )}

          {/* TAB 3: PHONE ACCESS, QR PAIRING & ALERTS */}
          {tab === "phone" && (
            <div className="space-y-4">
              <div
                className="rounded-lg border p-3 flex items-center justify-between gap-3 flex-wrap"
                style={{ background: "var(--w-bg-elev)", borderColor: "var(--w-border)" }}
              >
                <div>
                  <div className="text-xs font-semibold">
                    {auth?.remote_access_enabled ? "Phone access enabled" : "This computer only"}
                  </div>
                  <div className="text-[11.5px] w-muted">
                    {auth?.remote_access_enabled
                      ? "Scan the QR code below with your phone camera to connect."
                      : "Turn on LAN/remote access to steer agents from your phone."}
                  </div>
                </div>
                {auth?.remote_access_enabled ? (
                  auth.lan_listener_active && (
                    <button
                      type="button"
                      onClick={() => toggleRemoteAccess(false)}
                      className="w-btn w-btn-danger w-btn-xs"
                    >
                      Turn off
                    </button>
                  )
                ) : (
                  <button
                    type="button"
                    onClick={() => toggleRemoteAccess(true)}
                    className="w-btn w-btn-primary w-btn-sm"
                  >
                    <QrCode size={13} />
                    <span>Enable Phone Access</span>
                  </button>
                )}
              </div>

              {auth?.remote_access_enabled && (
                <div
                  className="rounded-lg border p-3.5 space-y-3"
                  style={{ background: "var(--w-bg-elev)", borderColor: "var(--w-border)" }}
                >
                  {effectiveOrigins.length > 0 && (
                    <div className="flex items-center gap-1.5 flex-wrap">
                      {effectiveOrigins.map((o) => (
                        <button
                          key={o.url}
                          type="button"
                          onClick={() => {
                            setSelectedOrigin(o.url);
                            setCustomOrigin("");
                            generateQr(o.url);
                          }}
                          className={`w-btn w-btn-xs ${selectedOrigin === o.url ? "w-btn-primary" : ""}`}
                          title={o.url}
                        >
                          {o.label}
                        </button>
                      ))}
                    </div>
                  )}

                  <form
                    onSubmit={(e) => {
                      e.preventDefault();
                      generateQr(customOrigin.trim() || selectedOrigin);
                    }}
                    className="flex items-center gap-1.5"
                  >
                    <input
                      type="text"
                      value={customOrigin}
                      onChange={(e) => setCustomOrigin(e.target.value)}
                      placeholder="Custom origin URL (optional)…"
                      className="w-input h-7 text-xs flex-1"
                    />
                    <button type="submit" className="w-btn w-btn-xs h-7">
                      Refresh QR
                    </button>
                  </form>

                  {pairLink && (
                    <div className="flex items-center gap-4 flex-wrap">
                      <div
                        className="p-2.5 rounded-xl bg-white border shrink-0"
                        style={{ width: 156, height: 156, borderColor: "var(--w-border)", boxShadow: "var(--w-shadow-sm)" }}
                        dangerouslySetInnerHTML={{ __html: pairLink.qr_svg }}
                      />
                      <div className="flex-1 min-w-[200px] space-y-2">
                        <div className="text-xs font-medium">Scan with your phone camera</div>
                        <div className="flex items-center gap-1">
                          <input
                            type="text"
                            readOnly
                            value={pairLink.pair_url}
                            className="w-input h-7 text-[11px] w-mono flex-1"
                          />
                          <button
                            type="button"
                            onClick={async () => {
                              await copyText(pairLink.pair_url);
                              showToast("Copied pairing link");
                            }}
                            className="w-btn w-btn-xs"
                          >
                            Copy
                          </button>
                        </div>
                        <div className="text-[11px] w-muted">
                          Valid until {formatTime(pairLink.expires_at_ms)} · single use
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              )}

              {/* Paired devices */}
              <div className="space-y-2">
                <div className="text-xs font-semibold uppercase tracking-wider w-muted">Paired Devices</div>
                {(auth?.paired_clients || []).length === 0 ? (
                  <div className="text-xs w-muted">No phones or remote browsers paired yet.</div>
                ) : (
                  (auth?.paired_clients || []).map((c) => (
                    <div
                      key={c.client_id}
                      className="rounded-lg border p-2.5 flex items-center justify-between gap-2"
                      style={{ background: "var(--w-bg-elev)", borderColor: "var(--w-border)" }}
                    >
                      <div>
                        <div className="text-xs font-medium">{c.label || "Remote browser"}</div>
                        <div className="text-[11px] w-muted">
                          {[c.ip, formatTime(c.paired_at_ms)].filter(Boolean).join(" · ")}
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => revokeClient(c.client_id, c.label)}
                        className="w-btn w-btn-danger w-btn-xs"
                      >
                        Revoke
                      </button>
                    </div>
                  ))
                )}
              </div>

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
                  <span>Browser / OS notifications when agents finish or need you</span>
                  <input
                    type="checkbox"
                    checked={alertsEnabled}
                    onChange={(e) => setAlertsEnabled(e.target.checked)}
                    className="accent-[var(--w-accent)]"
                  />
                </label>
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
    </div>
  );
}
