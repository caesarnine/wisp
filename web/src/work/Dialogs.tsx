import { Exchange } from "./Exchange";
import { MessageSearch } from "./MessageSearch";
import { Reruns } from "./Reruns";
import { dismissStep } from "./back";
import { AttentionList, AgentPicker, MachineInfo } from "./Navigation";
import { Organize, ProjectEditor } from "./Projects";
import { AgentFolders, Attach } from "./WorkspacePicker";
import React, { useEffect, useRef, useState } from "react";
import { X } from "lucide-react";
import { api, isLocalhostOrigin } from "../api";
import { ApprovalDock } from "../components/Timeline";
import { useStore } from "../store";
import { IS_IROH_MODE } from "../transport";
import type { PeerInfo } from "../types";
import { useWork } from "./context";
import { decisionTargets, job, workspaceName, type Profile } from "./model";

// Loading a conversation does not need the machine transfer workflow.
const Transfer = React.lazy(() => import("./Transfer").then(({ Transfer }) => ({ default: Transfer })));

function Dialog({ title, children }: { title: string; children: React.ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  const { open } = useWork();
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return (
    <dialog
      ref={ref}
      className="w-work-dialog"
      aria-label={title}
      onCancel={(e) => {
        if (dismissStep(ref.current)) e.preventDefault();
        else open(null);
      }}
    >
      <header className="flex justify-between items-center gap-2">
        <h2 className="truncate text-sm font-semibold">{title}</h2>
        <button aria-label="Close" className="w-btn w-btn-ghost w-btn-icon" onClick={() => open(null)}>
          <X size={15} />
        </button>
      </header>
      {children}
    </dialog>
  );
}

export function WorkDialogs() {
  const { panel, open, pending, groups, current, projects, matching } = useWork();
  const { peers, sessions, selectSession, setConnectModal, hostPeers, closeWorkbench } = useStore();
  const decision = panel?.kind === "decision" ? pending.find((p) => p.approval.approval_id === panel.id) : null;
  useEffect(() => {
    if (panel?.kind === "decision" && !decision) {
      const next = panel.advance && matching.find((a) => a.approval && a.id !== panel.id);
      open(next ? { kind: "decision", id: next.id, advance: true } : null);
    }
    if (panel?.kind === "rerun" && panel.id !== current?.id) open(null);
    if (panel?.kind === "agents" && !current) open(null);
    if (panel?.kind === "continue" && !sessions.has(panel.id)) open(null);
    if (panel?.kind === "machine" && !peers.has(panel.id)) open(null);
  }, [decision, panel, open, sessions, peers, current]);
  if (!panel) return null;
  if (panel.kind === "exchange")
    return (
      <Dialog title="Agent exchange">
        <Exchange key={panel.message} panel={panel} />
      </Dialog>
    );
  if (panel.kind === "messages")
    return (
      <Dialog title={panel.ask ? "Ask this agent" : "Search messages"}>
        <MessageSearch panel={panel} />
      </Dialog>
    );
  if (panel.kind === "rerun")
    return current && current.id === panel.id ? (
      <Dialog title="Review checks">
        <Reruns group={current} />
      </Dialog>
    ) : null;
  if (panel.kind === "machines")
    return (
      <Dialog title="Machines">
        <div className="w-work-body">
          {hostPeers.map((p) => (
            <MachineInfo peer={p} key={p.endpoint_id} />
          ))}
          <div className="flex flex-wrap gap-2">
            {(["machines", "agents", "phone"] as const).map((tab, i) => (
              <button
                key={tab}
                className="w-btn"
                onClick={() => {
                  open(null);
                  setConnectModal({ tab });
                }}
              >
                {["Connect a machine", "Agent setup", "Pair phone & alerts"][i]}
              </button>
            ))}
          </div>
        </div>
      </Dialog>
    );
  if (panel.kind === "agents")
    return (
      <Dialog title="Switch agent">
        <AgentPicker />
      </Dialog>
    );
  if (panel.kind === "attention")
    return (
      <Dialog title="Needs attention">
        <AttentionList />
      </Dialog>
    );
  if (panel.kind === "project")
    return (
      <Dialog title={panel.id ? "Edit project" : "New project"}>
        <ProjectEditor existing={projects.find((p) => p.id === panel.id)} />
      </Dialog>
    );
  if (panel.kind === "organize") {
    const group = panel.id ? groups.get(panel.id) : current;
    if (group)
      return (
        <Dialog title="Organize task">
          <Organize group={group} />
        </Dialog>
      );
  }
  if (panel.kind === "agent-folders" && current) {
    const agent = current.members.find((s) => s.session_id === panel.id);
    if (agent)
      return (
        <Dialog title="Agent workspaces">
          <AgentFolders key={agent.session_id} agent={agent} group={current} />
        </Dialog>
      );
  }
  if (panel.kind === "attach")
    return (
      <Dialog title="Add workspace">
        <Attach suggestion={panel.suggestion} />
      </Dialog>
    );
  if (panel.kind === "delegate" && current)
    return (
      <Dialog title="Add agent">
        <Attach reference={panel.reference} existing={current.workspaces.find((w) => w.id === panel.id)} />
      </Dialog>
    );
  if (decision) {
    const { session, approval } = decision;
    const group = groups.get(session.thread_id);
    const targets = decisionTargets(group, session, approval);
    const agent = job(session, group);
    const next = matching.find((item) => item.approval && item.id !== approval.approval_id);
    return (
      <Dialog title={"Decision · " + session.driver + " @" + session.owner_name}>
        <div className="flex items-center gap-2 px-4 py-3">
          <div className="min-w-0 flex-1">
            <strong className="block">{group?.task.title || session.title}</strong>
            {agent !== group?.task.title && <p>{agent}</p>}
            {targets.workspaces.map((ws) => (
              <details className="task-sub break-all" key={ws.id}>
                <summary>{workspaceName(ws, group?.workspaces)}</summary>
                {ws.path}
              </details>
            ))}
            {targets.other.length > 0 && (
              <div className="git-warning break-all">
                Outside attached workspaces
                {targets.other.map((path) => (
                  <div key={path}>{path}</div>
                ))}
              </div>
            )}
            {!targets.workspaces.length && !targets.other.length && (
              <span className="task-sub">Private scratch folder</span>
            )}
          </div>
          <button
            className="w-btn w-btn-sm"
            onClick={() => {
              open(null);
              closeWorkbench();
              void selectSession(session.session_id);
            }}
          >
            Conversation
          </button>
        </div>
        <ApprovalDock key={approval.approval_id} session={session} approvals={[approval]} standalone />
        {next && (
          <div className="dialog-actions px-4 pb-3">
            <button className="w-btn w-btn-ghost" onClick={() => open({ kind: "attention" })}>
              All matching items
            </button>
            <button className="w-btn" onClick={() => open({ kind: "decision", id: next.id })}>
              Next decision
            </button>
          </div>
        )}
      </Dialog>
    );
  }
  if (panel.kind === "machine") {
    const peer = peers.get(panel.id);
    if (peer)
      return (
        <Dialog title={"Machine · @" + peer.label}>
          <Machine peer={peer} />
        </Dialog>
      );
  }
  if (panel.kind === "continue") {
    const source = sessions.get(panel.id);
    const group = source && groups.get(source.thread_id);
    if (source && group)
      return (
        <Dialog title="Hand off work">
          <React.Suspense fallback={<p className="w-work-body" role="status">Loading handoff…</p>}>
            <Transfer key={panel.id} source={source} group={group} preset={panel} />
          </React.Suspense>
        </Dialog>
      );
  }
  return null;
}

function Machine({ peer }: { peer: PeerInfo }) {
  const { machines, errors, refresh, readOnly } = useWork();
  const machine = machines.get(peer.endpoint_id);
  const error = errors.get(peer.endpoint_id);
  return (
    <div className="w-work-body">
      <div>
        <p>
          {[peer.is_local || peer.online ? "Online" : "Offline", machine?.os, machine?.arch]
            .filter(Boolean)
            .join(" · ")}
        </p>
        <p className="w-mono w-muted text-xs break-all">{peer.endpoint_id}</p>
        <div className="w-work-tags mt-2">
          {peer.drivers
            ?.filter((d) => d.available)
            .map((d) => (
              <span key={d.name}>
                {d.name} · {d.health || "installed"}
              </span>
            ))}
        </div>
      </div>
      {error && (
        <p role="alert">
          {error}{" "}
          <button className="w-btn w-btn-sm" onClick={() => refresh(peer.endpoint_id)}>
            Retry
          </button>
        </p>
      )}
      {machine && (
        <ProfileEditor
          id={peer.endpoint_id}
          profile={machine.profile}
          disabled={readOnly(peer.endpoint_id) || !!error || !(peer.is_local || peer.online)}
        />
      )}
      {peer.is_local && !IS_IROH_MODE && isLocalhostOrigin() && <Access local={peer} />}
    </div>
  );
}

function ProfileEditor({ id, profile, disabled }: { id: string; profile: Profile; disabled: boolean }) {
  const { transport } = useStore();
  const { refresh } = useWork();
  const [draft, setDraft] = useState(profile);
  const [tags, setTags] = useState(profile.capabilities.join(", "));
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  function load(p: Profile) {
    setDraft(p);
    setTags(p.capabilities.join(", "));
  }
  return (
    <form
      className="w-work-form"
      onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        try {
          const capabilities = [
            ...new Set(
              tags
                .split(",")
                .map((t) => t.trim())
                .filter(Boolean)
            ),
          ];
          load(await transport.work<Profile>(id, { op: "save_profile", profile: { ...draft, capabilities } }));
          await refresh(id);
          setMessage("Saved");
        } catch (err) {
          setMessage((err as Error).message);
        } finally {
          setBusy(false);
        }
      }}
      onChange={() => setMessage("")}
    >
      <label>
        Description
        <input
          className="w-input"
          value={draft.description}
          placeholder="Staging worker in AWS"
          onChange={(e) => setDraft({ ...draft, description: e.target.value })}
        />
      </label>
      <label>
        Capabilities
        <input
          className="w-input"
          value={tags}
          onChange={(e) => setTags(e.target.value)}
          placeholder="staging-db-read, integration-tests, arm64"
        />
      </label>
      <p className="w-muted text-xs">
        Separate labels with commas. Agents and paired clients can read this profile. Keep credentials out.
      </p>
      <h3 className="w-work-heading">Agent observations · {draft.notes.length}</h3>
      {draft.notes.map((note, i) => (
        <div className="w-work-block" key={i}>
          <button
            type="button"
            className="float-right w-btn w-btn-ghost w-btn-icon"
            aria-label="Remove observation"
            onClick={() => setDraft({ ...draft, notes: draft.notes.filter((n) => n !== note) })}
          >
            <X size={13} />
          </button>
          <p>{note.text}</p>
          <p className="w-muted text-xs">
            {note.driver} · {note.session_id} · {new Date(note.at_ms).toLocaleString()}
          </p>
        </div>
      ))}
      <p className="text-xs w-muted">Agents can add observations. Only an operator can edit capability labels.</p>
      {draft.revision < profile.revision && (
        <button type="button" className="w-btn" onClick={() => load(profile)}>
          Reload newer profile
        </button>
      )}
      <div className="flex items-center gap-3">
        <button className="w-btn w-btn-primary" disabled={disabled || busy}>
          Save profile
        </button>
        <span role="status">{message}</span>
      </div>
    </form>
  );
}

const grants = {
  spawn: "Start agents",
  prompt: "Prompt and message",
  approve: "Resolve decisions",
  manage: "Manage sessions and settings",
  workspace: "Workspaces and blobs",
  migrate: "Move sessions",
  terminal: "Interactive terminals",
  tunnel: "Port tunnels",
  commands: "One-off commands",
};
type AccessPolicy = Record<keyof typeof grants, boolean>;
function Access({ local }: { local: PeerInfo }) {
  const { sortedPeers } = useStore();
  const { refresh } = useWork();
  const [id, setId] = useState(local.endpoint_id);
  const [policy, setPolicy] = useState<AccessPolicy>();
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const path = "/api/access/" + encodeURIComponent(id);
  useEffect(() => {
    let live = true;
    setPolicy(undefined);
    setMessage("");
    api<AccessPolicy>(path).then(
      (v) => {
        if (live) setPolicy(v);
      },
      (err) => {
        if (live) setMessage(err.message);
      }
    );
    return () => {
      live = false;
    };
  }, [path]);
  return (
    <details>
      <summary>Access to this machine</summary>
      <div className="w-work-form pt-3">
        <label>
          Caller
          <select className="w-input" value={id} disabled={busy} onChange={(e) => setId(e.target.value)}>
            {sortedPeers.map((p) => (
              <option key={p.endpoint_id} value={p.endpoint_id}>
                {p.is_local
                  ? "Local operators and agents"
                  : p.label + " · " + p.role + " · " + p.endpoint_id.slice(0, 10)}
              </option>
            ))}
          </select>
        </label>
        <p className="w-muted text-xs">
          Pairing roles still apply. These switches limit direct requests. Agents and terminals can also run code
          with your account’s permissions. Enable commands only for trusted callers.
        </p>
        {policy && (
          <div className="grid grid-cols-2 gap-2">
            {(Object.keys(grants) as (keyof AccessPolicy)[])
              .filter((k) => id !== local.endpoint_id || k === "commands")
              .map((k) => (
                <label className="w-work-check" key={k}>
                  <input
                    type="checkbox"
                    checked={policy[k]}
                    onChange={(e) => {
                      setPolicy({ ...policy, [k]: e.target.checked });
                      setMessage("");
                    }}
                  />
                  {grants[k]}
                </label>
              ))}
          </div>
        )}
        <div className="flex items-center gap-3">
          <button
            className="w-btn"
            disabled={!policy || busy}
            onClick={async () => {
              setBusy(true);
              try {
                await api(path, { method: "PUT", body: JSON.stringify(policy) });
                await refresh(local.endpoint_id);
                setMessage("Access saved");
              } catch (err) {
                setMessage((err as Error).message);
              } finally {
                setBusy(false);
              }
            }}
          >
            Save access
          </button>
          <span role="status">{message}</span>
        </div>
      </div>
    </details>
  );
}
