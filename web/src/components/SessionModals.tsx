import { AgentOptions, useChoice, emptyChoice } from "../work/WorkspacePicker";
import { shortcut } from "../utils/shortcuts";
import { Overlay } from "./Overlay";
import React, { useEffect, useMemo, useState } from "react";
import { useStore } from "../store";
import { X } from "./Icons";

function ModalFrame({
  title,
  onClose,
  children,
}: {
  title: string;
  onClose: () => void;
  children: React.ReactNode;
}) {
  return (
    <Overlay title={title} close={onClose}>
      <div
        className="w-full max-w-md rounded-xl border overflow-hidden"
        style={{
          background: "var(--w-bg-panel)",
          borderColor: "var(--w-border-strong)",
          boxShadow: "var(--w-card-highlight), var(--w-shadow)",
        }}
      >
        <div
          className="flex items-center justify-between px-4 h-11 border-b"
          style={{ borderColor: "var(--w-border)" }}
        >
          <span className="text-[13.5px] font-semibold tracking-[-0.01em] truncate">{title}</span>
          <button type="button" onClick={onClose} className="w-btn w-btn-ghost w-btn-icon shrink-0" aria-label="Close">
            <X size={14} />
          </button>
        </div>
        <div className="p-4 max-h-[75dvh] overflow-y-auto">{children}</div>
      </div>
    </Overlay>
  );
}

export function SessionModals() {
  const {
    transport,
    activeModal,
    setActiveModal,
    sessions,
    hostPeers,
    getPeerDrivers,
    diffBySession,
    renameSession,
    updateSessionConfig,
    selectSession,
    reloadControlPlane,
    showToast,
  } = useStore();

  const [val1, setVal1] = useState("");
  const [val2, setVal2] = useState("");
  const [val3, setVal3] = useState("");
  const [fork, setFork] = useState(emptyChoice);
  const [flag, setFlag] = useState(false);
  const [busy, setBusy] = useState(false);
  const [report, setReport] = useState("");

  const session = useMemo(() => {
    if (!activeModal) return null;
    if ("sessionId" in activeModal) return sessions.get(activeModal.sessionId) || null;
    if ("fromSessionId" in activeModal) return sessions.get(activeModal.fromSessionId) || null;
    return null;
  }, [activeModal, sessions]);

  const forkSelection = useChoice(session?.owner_node || "", fork);
  useEffect(() => {
    setBusy(false);
    setFlag(false);
    setReport("");
    if (!activeModal) return;
    if (activeModal.kind === "rename" && session) {
      setVal1(session.title);
    } else if (activeModal.kind === "custom_model" && session) {
      setVal1(session.model || "");
    } else if (activeModal.kind === "drain") {
      const remote = hostPeers.find((p) => !p.is_local && p.online);
      setVal1(remote?.endpoint_id || "");
      setVal2("");
    } else if (activeModal.kind === "fork" && session) {
      setVal1(`${session.title} (fork)`);
      setFork({
        driver: session.driver,
        model: session.model || "",
        effort: session.effort || "",
        mode: session.permission_mode || "",
      });
    } else if (activeModal.kind === "share") {
      setVal1("");
    } else if (activeModal.kind === "pr" && session) {
      setVal1(session.title);
      const files = diffBySession.get(session.session_id)?.files || [];
      setVal2(
        files.length > 0
          ? `Changes:\n${files.slice(0, 10).map((f) => `- \`${f.path}\` (+${f.insertions} -${f.deletions})`).join("\n")}`
          : ""
      );
    } else if (activeModal.kind === "message") {
      const others = Array.from(sessions.values()).filter(
        (s) => s.session_id !== activeModal.fromSessionId && !s.archived_at_ms
      );
      setVal1(activeModal.toSessionId || others[0]?.session_id || "");
      setVal2("");
    }
  }, [activeModal]);

  if (!activeModal) return null;
  const close = () => setActiveModal(null);

  if (activeModal.kind === "rename" && session) {
    return (
      <ModalFrame title="Rename session" onClose={close}>
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            if (!val1.trim() || busy) return;
            setBusy(true);
            try {
              await renameSession(session.session_id, val1.trim());
              close();
            } catch (err) {
              showToast(`Rename failed: ${(err as Error).message}`);
            } finally {
              setBusy(false);
            }
          }}
          className="space-y-3"
        >
          <input
            type="text"
            value={val1}
            onChange={(e) => setVal1(e.target.value)}
            className="w-input text-[16px] md:text-[13px]"
            autoFocus
          />
          <div className="flex justify-end gap-2">
            <button type="button" onClick={close} className="w-btn w-btn-ghost">
              Cancel
            </button>
            <button type="submit" disabled={busy || !val1.trim()} className="w-btn w-btn-primary">
              Save
            </button>
          </div>
        </form>
      </ModalFrame>
    );
  }

  if (activeModal.kind === "custom_model" && session) {
    return (
      <ModalFrame title={`Custom model · ${session.driver}`} onClose={close}>
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            setBusy(true);
            try {
              await updateSessionConfig(session.session_id, { model: val1.trim() || null });
              close();
            } catch (err) {
              showToast(`Update failed: ${(err as Error).message}`);
            } finally {
              setBusy(false);
            }
          }}
          className="space-y-3"
        >
          <input
            type="text"
            value={val1}
            onChange={(e) => setVal1(e.target.value)}
            placeholder="e.g. claude-opus-4-6 or provider/model"
            className="w-input w-mono text-[16px] md:text-[13px]"
            autoFocus
          />
          <div className="flex justify-end gap-2">
            <button type="button" onClick={close} className="w-btn w-btn-ghost">
              Cancel
            </button>
            <button type="submit" disabled={busy} className="w-btn w-btn-primary">
              Apply
            </button>
          </div>
        </form>
      </ModalFrame>
    );
  }

  if (activeModal.kind === "drain") {
    const targets = hostPeers.filter((p) => !p.is_local);
    return (
      <ModalFrame title="Drain local sessions" onClose={close}>
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            if (!val1 || busy) return;
            setBusy(true);
            try {
              const rep = await transport.drainSessions({
                target_node: val1,
                workspace_hint: val2.trim() || null,
              });
              await reloadControlPlane();
              if (rep.failed.length) {
                setReport([`Moved ${rep.moved.length} · ${rep.failed.length} need attention`,
                  ...rep.failed.map(f => f.title + " — " + f.error)].join("\n"));
                return;
              }
              showToast(`Moved ${rep.moved.length} session(s) to @${rep.target_node_name}`);
              close();
            } catch (err) {
              showToast(`Drain failed: ${(err as Error).message}`);
            } finally {
              setBusy(false);
            }
          }}
          className="space-y-3"
        >
          <p className="text-xs w-muted">
            Move unarchived sessions one at a time. Running agents and sessions waiting for a decision will stay here. Workspace transfers include untracked files.
          </p>
          {report && <pre className="whitespace-pre-wrap overflow-auto max-h-48 text-xs" role="status">{report}</pre>}
          <select value={val1} onChange={(e) => setVal1(e.target.value)} className="w-input">
            {targets.map((p) => (
              <option key={p.endpoint_id} value={p.endpoint_id}>
                @{p.label} {p.online ? "(online)" : "(offline)"}
              </option>
            ))}
          </select>
          <input
            type="text"
            value={val2}
            onChange={(e) => setVal2(e.target.value)}
            placeholder="Remote workspace path hint (optional)"
            className="w-input w-mono"
          />
          <div className="flex justify-end gap-2">
            <button type="button" onClick={close} className="w-btn w-btn-ghost">
              Cancel
            </button>
            <button type="submit" disabled={busy || !val1} className="w-btn w-btn-primary">
              {busy ? "Draining…" : "Move all"}
            </button>
          </div>
        </form>
      </ModalFrame>
    );
  }

  if (activeModal.kind === "fork" && session) {
    const drivers = getPeerDrivers(session.owner_node);
    return (
      <ModalFrame title={`Fork "${session.title}"`} onClose={close}>
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            if (busy) return;
            setBusy(true);
            try {
              const forked = await transport.forkSession(session.session_id, {
                title: val1.trim() || null,
                override_driver: fork.driver,
                model: fork.model.trim() || "default",
                effort: fork.effort || "default",
                permission_mode: forkSelection.mode || "default",
              });
              await reloadControlPlane();
              await selectSession(forked.session_id);
              showToast(`Forked "${forked.title}"`);
              close();
            } catch (err) {
              showToast(`Fork failed: ${(err as Error).message}`);
            } finally {
              setBusy(false);
            }
          }}
          className="space-y-3"
        >
          <div className="space-y-1">
            <label className="text-xs w-muted block">Title</label>
            <input type="text" value={val1} onChange={(e) => setVal1(e.target.value)} className="w-input" />
          </div>
          {fork.driver && fork.driver !== session.driver && (
            <p className="w-muted">
              A different provider starts a separate conversation with a handoff. The original stays in
              history.
            </p>
          )}
          <AgentOptions node={session.owner_node} value={fork} onChange={setFork} />
          <div className="flex justify-end gap-2">
            <button type="button" onClick={close} className="w-btn w-btn-ghost">
              Cancel
            </button>
            <button
              type="submit"
              disabled={busy || !forkSelection.agent || !fork.driver}
              className="w-btn w-btn-primary"
            >
              {busy ? "Forking…" : "Fork"}
            </button>
          </div>
        </form>
      </ModalFrame>
    );
  }

  if (activeModal.kind === "share" && session) {
    return (
      <ModalFrame title="Share file artifact" onClose={close}>
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            if (!val1.trim() || busy) return;
            setBusy(true);
            try {
              await transport.publishArtifact(session.session_id, val1.trim());
              showToast(`Published ${val1.trim()}`);
              close();
            } catch (err) {
              showToast(`Share failed: ${(err as Error).message}`);
            } finally {
              setBusy(false);
            }
          }}
          className="space-y-3"
        >
          <input
            type="text"
            value={val1}
            onChange={(e) => setVal1(e.target.value)}
            placeholder="Relative or absolute path inside workspace…"
            className="w-input w-mono"
            autoFocus
          />
          <div className="flex justify-end gap-2">
            <button type="button" onClick={close} className="w-btn w-btn-ghost">
              Cancel
            </button>
            <button type="submit" disabled={busy || !val1.trim()} className="w-btn w-btn-primary">
              Publish
            </button>
          </div>
        </form>
      </ModalFrame>
    );
  }

  if (activeModal.kind === "pr" && session) {
    return (
      <ModalFrame title="Create Pull Request" onClose={close}>
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            if (!val1.trim() || busy) return;
            setBusy(true);
            try {
              const res = await transport.createPullRequest(session.session_id, {
                title: val1.trim(),
                body: val2.trim() || null,
                draft: flag,
              });
              showToast("Pull request created", {
                label: "Open PR",
                onClick: () => window.open(res.url, "_blank", "noopener,noreferrer"),
              });
              close();
            } catch (err) {
              showToast(`PR failed: ${(err as Error).message}`);
            } finally {
              setBusy(false);
            }
          }}
          className="space-y-3"
        >
          <div className="space-y-1">
            <label className="text-xs w-muted block">Title</label>
            <input type="text" value={val1} onChange={(e) => setVal1(e.target.value)} className="w-input" autoFocus />
          </div>
          <div className="space-y-1">
            <label className="text-xs w-muted block">Description</label>
            <textarea
              value={val2}
              onChange={(e) => setVal2(e.target.value)}
              rows={4}
              className="w-input resize-y"
            />
          </div>
          <label className="flex items-center gap-2 text-xs cursor-pointer">
            <input type="checkbox" checked={flag} onChange={(e) => setFlag(e.target.checked)} />
            <span>Create as draft PR</span>
          </label>
          <div className="flex justify-end gap-2">
            <button type="button" onClick={close} className="w-btn w-btn-ghost">
              Cancel
            </button>
            <button type="submit" disabled={busy || !val1.trim()} className="w-btn w-btn-primary">
              {busy ? "Creating…" : "Create PR"}
            </button>
          </div>
        </form>
      </ModalFrame>
    );
  }

  if (activeModal.kind === "message" && session) {
    const others = Array.from(sessions.values()).filter(
      (s) => s.session_id !== session.session_id && !s.archived_at_ms
    );
    return (
      <ModalFrame title="Send inter-agent envelope" onClose={close}>
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            if (!val1 || !val2.trim() || busy) return;
            setBusy(true);
            try {
              await transport.sendEnvelope({
                from_session_id: session.session_id,
                to_session_id: val1,
                body: val2.trim(),
                attach_workspace: flag,
              });
              showToast("Message delivered");
              close();
            } catch (err) {
              showToast(`Send failed: ${(err as Error).message}`);
            } finally {
              setBusy(false);
            }
          }}
          className="space-y-3"
        >
          <div className="space-y-1">
            <label className="text-xs w-muted block">Recipient session</label>
            <select value={val1} onChange={(e) => setVal1(e.target.value)} className="w-input">
              {others.map((s) => (
                <option key={s.session_id} value={s.session_id}>
                  @{s.owner_name} / {s.title} ({s.driver})
                </option>
              ))}
            </select>
          </div>
          <textarea
            value={val2}
            onChange={(e) => setVal2(e.target.value)}
            rows={4}
            placeholder="Instructions or handoff context…"
            className="w-input resize-y"
            autoFocus
          />
          <label className="flex items-center gap-2 text-xs cursor-pointer">
            <input type="checkbox" checked={flag} onChange={(e) => setFlag(e.target.checked)} />
            <span>Attach uncommitted git diff</span>
          </label>
          <div className="flex justify-end gap-2">
            <button type="button" onClick={close} className="w-btn w-btn-ghost">
              Cancel
            </button>
            <button type="submit" disabled={busy || !val1 || !val2.trim()} className="w-btn w-btn-primary">
              {busy ? "Sending…" : "Send"}
            </button>
          </div>
        </form>
      </ModalFrame>
    );
  }

  if (activeModal.kind === "shortcuts") {
    const shortcuts = [
      [shortcut("K"), "Command palette and quick switcher"],
      [shortcut("P"), "Find a file or jump to a line"],
      ["N", "New task"],
      [shortcut("\\"), "Toggle sidebar"],
      [shortcut("D", true), "Toggle Changes"],
      [shortcut("F"), "Search this conversation"],
      [shortcut("F", true), "Search messages on all machines"],
      ["/", "Focus task search"],
      ["E", "Archive or restore the active task"],
      ["Esc", "Close the active menu or dialog"],
      ["!", "Open the first matching attention item"],
      ["Alt + [ / ]", "Previous or next agent in task"],
      ["?", "Open this keyboard shortcut guide"],
    ];
    return (
      <ModalFrame title="Keyboard shortcuts" onClose={close}>
        <div className="space-y-2 text-xs">
          {shortcuts.map(([k, desc]) => (
            <div key={k} className="flex items-center justify-between py-1 border-b" style={{ borderColor: "var(--w-border)" }}>
              <span className="w-text-secondary">{desc}</span>
              <kbd className="w-kbd">{k}</kbd>
            </div>
          ))}
        </div>
      </ModalFrame>
    );
  }

  return null;
}
