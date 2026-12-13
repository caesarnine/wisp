import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  formatEffortLabel,
  formatModelDisplay,
  formatPermissionDesc,
  formatPermissionLabel,
  formatWorkspaceTail,
  getEffortOptionsFor,
  getPermissionModesFor,
  getRecentFolders,
  pickDefaultDriver,
} from "../api";
import { useWork } from "../work/context";
import { useStore } from "../store";
import {
  ArrowUp,
  Check,
  ChevronDown,
  ChevronRight,
  Folder,
  GitBranch,
  PanelLeft,
  Server,
  Sparkles,
  WispLogo,
  X,
  Zap,
} from "./Icons";

type OpenMenu = null | "machine" | "driver" | "permission" | "model" | "effort";

export function NewSessionCanvas() {
  const {
    info,
    settings,
    hostPeers,
    getPeerDrivers,
    spawnSession,
    sidebarCollapsed,
    setSidebarCollapsed,
    setConnectModal,
    showToast,
  } = useStore();

  const { machines } = useWork();
  const [nodeId, setNodeId] = useState<string>("");
  const [driver, setDriver] = useState<string>("");
  const [workspace, setWorkspace] = useState<string>("");
  const [prompt, setPrompt] = useState<string>("");
  const [worktree, setWorktree] = useState<boolean>(settings.default_worktree);
  const [permissionMode, setPermissionMode] = useState<string>(settings.default_permission_mode);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [branch, setBranch] = useState("");
  const [model, setModel] = useState("");
  const [effort, setEffort] = useState("");
  const [launching, setLaunching] = useState(false);
  const [openMenu, setOpenMenu] = useState<OpenMenu>(null);

  const controlsRef = useRef<HTMLFormElement | null>(null);

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (controlsRef.current && !controlsRef.current.contains(e.target as Node)) {
        setOpenMenu(null);
      }
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, []);

  useEffect(() => {
    setWorktree(settings.default_worktree);
    setPermissionMode(settings.default_permission_mode);
  }, [settings.default_worktree, settings.default_permission_mode]);

  useEffect(() => {
    if (!nodeId && hostPeers.length > 0) {
      const local = hostPeers.find((p) => p.is_local) || hostPeers[0];
      if (local) setNodeId(local.endpoint_id);
    }
  }, [nodeId, hostPeers]);

  const peerDrivers = useMemo(
    () => getPeerDrivers(nodeId || info?.node_id),
    [getPeerDrivers, nodeId, info?.node_id]
  );
  const realDrivers = useMemo(() => peerDrivers.filter((d) => d.name !== "mock"), [peerDrivers]);

  useEffect(() => {
    if (peerDrivers.length === 0) return;
    if (!driver || !peerDrivers.some((d) => d.name === driver)) {
      setDriver(pickDefaultDriver(peerDrivers));
    }
  }, [peerDrivers, driver]);

  const selectedDriverDesc = useMemo(
    () => peerDrivers.find((d) => d.name === driver) || null,
    [peerDrivers, driver]
  );
  const selectedPeer = useMemo(
    () => hostPeers.find((p) => p.endpoint_id === nodeId) || null,
    [hostPeers, nodeId]
  );

  const recentFolders = useMemo(() => getRecentFolders(), []);
  const effortOpts = useMemo(
    () => getEffortOptionsFor(selectedDriverDesc, model),
    [selectedDriverDesc, model]
  );
  const permModes = useMemo(() => getPermissionModesFor(selectedDriverDesc), [selectedDriverDesc]);

  const isLocal = !nodeId || !info || nodeId === info.node_id;

  const selectedModelLabel = useMemo(
    () => (model ? formatModelDisplay(selectedDriverDesc, model) : "Default"),
    [model, selectedDriverDesc]
  );

  const defaultDirTail = isLocal && info?.cwd ? formatWorkspaceTail(info.cwd) : "";

  const handleLaunch = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (launching || !driver) return;
    if (!(selectedPeer?.is_local || selectedPeer?.online)) return showToast("Select an online machine.");
    setLaunching(true);
    try {
      const trimmed = prompt.trim();
      const autoTitle = trimmed ? trimmed.replace(/\s+/g, " ").slice(0, 48) : undefined;
      await spawnSession({
        node_id: nodeId || null,
        title: autoTitle,
        driver,
        model: model || null,
        effort: effort || null,
        permission_mode: permissionMode || null,
        workspace: { path: workspace.trim() || "." },
        initial_prompt: trimmed || null,
        isolate_worktree: worktree,
        branch: branch.trim() || null,
      });
      setPrompt("");
    } catch (err) {
      showToast(`Launch failed: ${(err as Error).message}`);
    } finally {
      setLaunching(false);
    }
  };

  return (
    <div className="flex flex-col flex-1 min-w-0 h-full">
      {/* Slim header when sidebar is collapsed */}
      {sidebarCollapsed && (
        <div
          className="flex items-center gap-2 px-3.5 h-[54px] border-b shrink-0"
          style={{ borderColor: "var(--w-border)" }}
        >
          <button
            type="button"
            onClick={() => setSidebarCollapsed(false, true)}
            className="w-btn w-btn-ghost w-btn-icon"
            title="Show sidebar (⌘\)"
            aria-label="Show sidebar"
          >
            <PanelLeft size={15} />
          </button>
          <span className="text-[13px] font-medium w-muted">New session</span>
        </div>
      )}

      <div className="flex-1 overflow-y-auto flex items-center justify-center px-6 py-10">
        <div className="w-full max-w-[660px] space-y-6">
          {/* Calm editorial header */}
          <div className="space-y-2 text-center">
            <div className="inline-flex items-center justify-center mb-1.5">
              <WispLogo size={30} />
            </div>
            <h1 className="text-[22px] font-semibold tracking-[-0.025em] leading-tight">
              What should an agent work on?
            </h1>
            <p className="text-[13px] w-muted max-w-md mx-auto">
              Launch parallel sessions across your machines and check back when they’re ready.
            </p>
          </div>

          {/* Agent readiness pills */}
          {realDrivers.length > 0 && (
            <div className="flex items-center justify-center gap-1.5 flex-wrap">
              {realDrivers.map((d) => {
                const health = d.health || (d.available ? "ready" : "not_installed");
                const isSelected = driver === d.name;
                const dotColor =
                  health === "ready"
                    ? "var(--w-green)"
                    : health === "needs_auth"
                      ? "var(--w-amber)"
                      : health === "broken"
                        ? "var(--w-red)"
                        : "var(--w-muted)";
                return (
                  <button
                    key={d.name}
                    type="button"
                    onClick={() => {
                      if (health === "ready") {
                        setDriver(d.name);
                        setModel("");
                        setEffort("");
                      } else if (health === "needs_auth" && d.login_command) {
                        setConnectModal({
                          tab: "agents",
                          setupAction: {
                            driver: d.name,
                            action: "login",
                            label: `Sign in to ${d.name}`,
                            nodeId: isLocal ? null : nodeId,
                          },
                        });
                      } else {
                        setConnectModal({ tab: "agents" });
                      }
                    }}
                    className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-[12px] border transition-all cursor-pointer"
                    style={{
                      background: isSelected ? "var(--w-sidebar-active-bg)" : "var(--w-bg-elev)",
                      borderColor: isSelected ? "var(--w-border-strong)" : "var(--w-border)",
                      color: isSelected ? "var(--w-text)" : "var(--w-text-secondary)",
                      boxShadow: isSelected ? "var(--w-shadow-sm)" : undefined,
                    }}
                    title={d.status_detail || d.description}
                  >
                    <span className="w-1.5 h-1.5 rounded-full" style={{ background: dotColor }} />
                    <span className="font-medium">{d.name}</span>
                    {health === "needs_auth" && (
                      <span style={{ color: "var(--w-amber)" }}>· Sign in</span>
                    )}
                    {health === "not_installed" && <span className="w-muted">· Setup</span>}
                  </button>
                );
              })}
            </div>
          )}

          {/* Composer-first card (no harsh inner outline; outer card focus-within highlight) */}
          <form
            ref={controlsRef}
            onSubmit={handleLaunch}
            className="w-card-focus rounded-xl border p-4 space-y-3"
            style={{
              background: "var(--w-bg-panel)",
              borderColor: "var(--w-border)",
              boxShadow: "var(--w-card-highlight), var(--w-shadow)",
            }}
          >
            <textarea
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  handleLaunch();
                }
              }}
              rows={3}
              placeholder="Describe a task, bug, or refactor… (Enter to launch, Shift+Enter for newline)"
              className="w-full resize-none bg-transparent border-0 w-unstyled-input text-[14px] leading-[1.6] placeholder:text-[var(--w-muted)]"
              autoFocus
            />

            {/* Workspace path + recent folder chips */}
            <div className="space-y-2 pt-2.5 border-t" style={{ borderColor: "var(--w-border)" }}>
              <div className="flex items-center gap-2">
                <Folder size={13} style={{ color: "var(--w-muted)", flexShrink: 0 }} />
                <input
                  type="text"
                  value={workspace}
                  onChange={(e) => setWorkspace(e.target.value)}
                  placeholder={defaultDirTail || "Default workspace directory…"}
                  className="flex-1 bg-transparent border-0 w-unstyled-input text-[12px] w-mono placeholder:text-[var(--w-text-secondary)]"
                  title={workspace.trim() || info?.cwd || "Workspace directory"}
                  aria-label="Workspace path"
                />
                {workspace.trim() ? (
                  <button
                    type="button"
                    onClick={() => setWorkspace("")}
                    className="w-muted hover:text-[var(--w-text)] p-0.5 transition-colors"
                    title="Reset to default workspace"
                    aria-label="Reset workspace path"
                  >
                    <X size={11} />
                  </button>
                ) : (
                  defaultDirTail && (
                    <span
                      className="text-[10.5px] px-1.5 py-[1px] rounded-full w-muted border shrink-0"
                      style={{ background: "var(--w-bg-elev)", borderColor: "var(--w-border)" }}
                      title={info?.cwd || undefined}
                    >
                      default
                    </span>
                  )
                )}
              </div>
              {isLocal && recentFolders.length > 0 && (
                <div className="flex items-center gap-1.5 flex-wrap pl-5">
                  {recentFolders.slice(0, 4).map((dir) => {
                    const active = workspace === dir;
                    return (
                      <button
                        key={dir}
                        type="button"
                        onClick={() => setWorkspace(dir)}
                        className="px-2 py-0.5 rounded-md text-[11px] w-mono border transition-colors"
                        style={{
                          background: active ? "var(--w-bg-active)" : "transparent",
                          borderColor: active ? "var(--w-border-strong)" : "var(--w-border)",
                          color: active ? "var(--w-text)" : "var(--w-muted)",
                        }}
                        title={dir}
                      >
                        {formatWorkspaceTail(dir)}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Needs auth warning */}
            {selectedDriverDesc?.health === "needs_auth" && (
              <div
                className="flex items-center justify-between gap-2 px-3 py-2 rounded-lg text-xs border"
                style={{
                  background: "var(--w-amber-soft)",
                  borderColor: "var(--w-amber-border)",
                  color: "var(--w-amber)",
                }}
              >
                <span>{selectedDriverDesc.name} needs sign-in before it can reply.</span>
                {selectedDriverDesc.login_command && (
                  <button
                    type="button"
                    className="w-btn w-btn-primary w-btn-xs"
                    onClick={() =>
                      setConnectModal({
                        tab: "agents",
                        setupAction: {
                          driver: selectedDriverDesc.name,
                          action: "login",
                          label: `Sign in to ${selectedDriverDesc.name}`,
                          nodeId: isLocal ? null : nodeId,
                        },
                      })
                    }
                  >
                    Sign in now
                  </button>
                )}
              </div>
            )}

            {/* Custom popover controls bar (zero raw OS <select> arrows!) */}
            <div className="flex items-center justify-between gap-2 flex-wrap pt-1 relative">
              <div className="flex items-center gap-1.5 flex-wrap">
                {/* Machine popover */}
                <div className="relative">
                  <button
                    type="button"
                    onClick={() => setOpenMenu(openMenu === "machine" ? null : "machine")}
                    className="w-btn w-btn-sm h-7 gap-1.5"
                    aria-expanded={openMenu === "machine"}
                  >
                    <Server size={11} className="w-muted" />
                    <span>@{selectedPeer?.label || "local"}</span>
                    <ChevronDown size={11} className="w-muted" />
                  </button>
                  {openMenu === "machine" && (
                    <div
                      className="absolute left-0 mt-1.5 w-52 rounded-lg border p-1 z-40"
                      style={{
                        background: "var(--w-bg-panel)",
                        borderColor: "var(--w-border-strong)",
                        boxShadow: "var(--w-shadow)",
                      }}
                    >
                      {hostPeers.map((p) => {
                        const active = p.endpoint_id === nodeId;
                        const online = Boolean(p.is_local || p.online);
                        return (
                          <button
                            key={p.endpoint_id}
                            type="button"
                            onClick={() => {
                              if (p.endpoint_id !== nodeId) { setWorkspace(""); setBranch(""); setModel(""); setEffort(""); }
                              setNodeId(p.endpoint_id);
                              setOpenMenu(null);
                            }}
                            className="flex items-center justify-between gap-2 w-full px-2.5 py-1.5 rounded-md text-xs w-row-hover text-left"
                            style={{ background: active ? "var(--w-bg-active)" : undefined }}
                          >
                            <span className="flex items-center gap-2 min-w-0">
                              <span
                                className="w-1.5 h-1.5 rounded-full shrink-0"
                                style={{ background: online ? "var(--w-green)" : "var(--w-muted)" }}
                              />
                              <span className="truncate font-medium">@{p.label}
                                <span className="block text-[11px] w-muted truncate">
                                  {online ? machines.get(p.endpoint_id)?.profile.capabilities.join(" · ") : "Offline"}
                                </span>
                              </span>
                            </span>
                            {active && <Check size={12} />}
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>

                {/* Agent popover */}
                <div className="relative">
                  <button
                    type="button"
                    onClick={() => setOpenMenu(openMenu === "driver" ? null : "driver")}
                    className="w-btn w-btn-sm h-7 gap-1.5"
                    aria-expanded={openMenu === "driver"}
                  >
                    <Sparkles size={11} className="w-muted" />
                    <span>{driver === "mock" ? "demo" : driver || "agent"}</span>
                    <ChevronDown size={11} className="w-muted" />
                  </button>
                  {openMenu === "driver" && (
                    <div
                      className="absolute left-0 mt-1.5 w-48 rounded-lg border p-1 z-40"
                      style={{
                        background: "var(--w-bg-panel)",
                        borderColor: "var(--w-border-strong)",
                        boxShadow: "var(--w-shadow)",
                      }}
                    >
                      {peerDrivers.map((d) => {
                        const active = d.name === driver;
                        return (
                          <button
                            key={d.name}
                            type="button"
                            onClick={() => {
                              setDriver(d.name);
                              setModel("");
                              setEffort("");
                              setOpenMenu(null);
                            }}
                            className="flex items-center justify-between gap-2 w-full px-2.5 py-1.5 rounded-md text-xs w-row-hover text-left"
                            style={{ background: active ? "var(--w-bg-active)" : undefined }}
                          >
                            <span className="font-medium">
                              {d.name === "mock" ? "demo (mock)" : d.name}
                            </span>
                            {active && <Check size={12} />}
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>

                {/* Approvals popover */}
                <div className="relative">
                  <button
                    type="button"
                    onClick={() => setOpenMenu(openMenu === "permission" ? null : "permission")}
                    className="w-btn w-btn-sm h-7 gap-1.5"
                    aria-expanded={openMenu === "permission"}
                  >
                    <Zap size={11} className="w-muted" />
                    <span>{formatPermissionLabel(permissionMode)}</span>
                    <ChevronDown size={11} className="w-muted" />
                  </button>
                  {openMenu === "permission" && (
                    <div
                      className="absolute left-0 mt-1.5 w-64 rounded-lg border p-1.5 z-40"
                      style={{
                        background: "var(--w-bg-panel)",
                        borderColor: "var(--w-border-strong)",
                        boxShadow: "var(--w-shadow)",
                      }}
                    >
                      {permModes.map((m) => {
                        const active = permissionMode === m;
                        return (
                          <button
                            key={m}
                            type="button"
                            onClick={() => {
                              setPermissionMode(m);
                              setOpenMenu(null);
                            }}
                            className="flex items-start gap-2 w-full px-2 py-1.5 rounded-md text-xs w-row-hover text-left"
                            style={{ background: active ? "var(--w-bg-active)" : undefined }}
                          >
                            <span className="w-3.5 mt-0.5 shrink-0">{active && <Check size={12} />}</span>
                            <span className="min-w-0">
                              <span className="block font-medium">{formatPermissionLabel(m)}</span>
                              <span className="block text-[10.5px] w-muted leading-snug">
                                {formatPermissionDesc(m)}
                              </span>
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>

                {/* Worktree toggle */}
                <button
                  type="button"
                  onClick={() => setWorktree((w) => !w)}
                  className="w-btn w-btn-sm h-7"
                  style={{
                    borderColor: worktree ? "var(--w-border-strong)" : undefined,
                    color: worktree ? "var(--w-text)" : "var(--w-muted)",
                    background: worktree ? "var(--w-bg-active)" : "transparent",
                  }}
                  title="Run in an isolated git worktree branch"
                >
                  <GitBranch size={11} />
                  <span>Worktree</span>
                </button>

                {/* Advanced toggle */}
                <button
                  type="button"
                  onClick={() => setShowAdvanced((v) => !v)}
                  className="w-btn w-btn-ghost w-btn-sm h-7"
                >
                  {showAdvanced ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                  <span>Options</span>
                </button>
              </div>

              <button
                type="submit"
                disabled={launching || !driver}
                className="w-btn w-btn-primary h-7 px-3.5"
              >
                <span>{launching ? "Starting…" : "Launch"}</span>
                <ArrowUp size={13} />
              </button>
            </div>

            {showAdvanced && (
              <div
                className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 pt-3 border-t"
                style={{ borderColor: "var(--w-border)" }}
              >
                {/* Model custom picker */}
                <div className="space-y-1 relative">
                  <div className="text-[11px] w-muted">Model</div>
                  <button
                    type="button"
                    onClick={() => setOpenMenu(openMenu === "model" ? null : "model")}
                    className="w-btn w-btn-sm w-full justify-between"
                  >
                    <span className="truncate">{selectedModelLabel}</span>
                    <ChevronDown size={11} className="w-muted shrink-0" />
                  </button>
                  {openMenu === "model" && (
                    <div
                      className="absolute left-0 right-0 mt-1 rounded-lg border p-1 z-40 max-h-56 overflow-y-auto"
                      style={{
                        background: "var(--w-bg-panel)",
                        borderColor: "var(--w-border-strong)",
                        boxShadow: "var(--w-shadow)",
                      }}
                    >
                      <button
                        type="button"
                        onClick={() => {
                          setModel("");
                          setOpenMenu(null);
                        }}
                        className="flex items-center justify-between w-full px-2 py-1.5 rounded text-xs w-row-hover text-left"
                      >
                        <span>Default</span>
                        {!model && <Check size={12} />}
                      </button>
                      {(selectedDriverDesc?.models || []).map((m) => (
                        <button
                          key={m.id}
                          type="button"
                          onClick={() => {
                            setModel(m.id);
                            setOpenMenu(null);
                          }}
                          className="flex items-center justify-between w-full px-2 py-1.5 rounded text-xs w-row-hover text-left"
                        >
                          <span className="truncate">{m.label}</span>
                          {model === m.id && <Check size={12} className="shrink-0" />}
                        </button>
                      ))}
                    </div>
                  )}
                </div>

                {/* Effort custom picker */}
                <div className="space-y-1 relative">
                  <div className="text-[11px] w-muted">Reasoning effort</div>
                  <button
                    type="button"
                    disabled={effortOpts.levels.length === 0}
                    onClick={() => setOpenMenu(openMenu === "effort" ? null : "effort")}
                    className="w-btn w-btn-sm w-full justify-between"
                  >
                    <span className="truncate">{effort ? formatEffortLabel(effort) : "Default"}</span>
                    <ChevronDown size={11} className="w-muted shrink-0" />
                  </button>
                  {openMenu === "effort" && effortOpts.levels.length > 0 && (
                    <div
                      className="absolute left-0 right-0 mt-1 rounded-lg border p-1 z-40"
                      style={{
                        background: "var(--w-bg-panel)",
                        borderColor: "var(--w-border-strong)",
                        boxShadow: "var(--w-shadow)",
                      }}
                    >
                      <button
                        type="button"
                        onClick={() => {
                          setEffort("");
                          setOpenMenu(null);
                        }}
                        className="flex items-center justify-between w-full px-2 py-1.5 rounded text-xs w-row-hover text-left"
                      >
                        <span>Default</span>
                        {!effort && <Check size={12} />}
                      </button>
                      {effortOpts.levels.map((lv) => (
                        <button
                          key={lv}
                          type="button"
                          onClick={() => {
                            setEffort(lv);
                            setOpenMenu(null);
                          }}
                          className="flex items-center justify-between w-full px-2 py-1.5 rounded text-xs w-row-hover text-left"
                        >
                          <span>{formatEffortLabel(lv)}</span>
                          {effort === lv && <Check size={12} />}
                        </button>
                      ))}
                    </div>
                  )}
                </div>

                <div className="space-y-1">
                  <label className="text-[11px] w-muted block">Branch (optional)</label>
                  <input
                    type="text"
                    value={branch}
                    onChange={(e) => setBranch(e.target.value)}
                    placeholder="auto"
                    className="w-input h-[27px] py-0 text-xs w-mono"
                  />
                </div>
              </div>
            )}
          </form>
        </div>
      </div>
    </div>
  );
}
