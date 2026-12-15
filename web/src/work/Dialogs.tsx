import React, { useEffect, useRef, useState } from "react";
import { ControlCenter, Switcher } from "./ControlCenter";
import { X } from "lucide-react";
import { api, formatModelDisplay, isLocalhostOrigin } from "../api";
import { ApprovalDock } from "../components/Timeline";
import { useStore } from "../store";
import { IS_IROH_MODE } from "../transport";
import type { PeerInfo, SessionSummary, WorkspaceDeltaRef } from "../types";
import { useWork } from "./context";
import { handoffText, type Group, type Profile } from "./model";

function Dialog({ title, children }: { title: string; children: React.ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  const { open } = useWork();
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return <dialog ref={ref} className="w-work-dialog" aria-label={title} onCancel={() => open(null)}>
    <header className="flex justify-between items-center gap-2">
      <h2 className="truncate text-sm font-semibold">{title}</h2>
      <button aria-label="Close" className="w-btn w-btn-ghost w-btn-icon" onClick={() => open(null)}><X size={15} /></button>
    </header>
    {children}
  </dialog>;
}

export function WorkDialogs() {
  const { panel, open, pending, groups } = useWork();
  const { peers, sessions, selectSession } = useStore();
  const decision = panel?.kind === "decision" ? pending.find(p => p.approval.approval_id === panel.id) : null;
  useEffect(() => {
    if (panel?.kind === "decision" && !decision) open(null);
    if (panel?.kind === "continue" && !sessions.has(panel.id)) open(null);
    if (panel?.kind === "machine" && !peers.has(panel.id)) open(null);
  }, [decision, panel, open, sessions, peers]);
  if (!panel) return null;
  if (panel.kind === "control") return <Dialog title={panel.page}>
    <ControlCenter key={panel.page} page={panel.page} session={panel.session} />
  </Dialog>;
  if (panel.kind === "switcher") return <Dialog title="Conversations"><Switcher /></Dialog>;
  if (decision) {
    const { session, approval } = decision;
    return <Dialog title={"Decision · " + session.driver + " @" + session.owner_name}>
      <div className="flex items-center gap-2 px-4 py-3">
        <div className="min-w-0 flex-1">
          <strong className="block truncate">{session.title}</strong>
          <div className="w-muted text-xs break-all">{session.workspace_path}</div>
        </div>
        <button className="w-btn w-btn-sm" onClick={() => {
          open(null);
          void selectSession(session.session_id);
        }}>Open session</button>
      </div>
      <ApprovalDock key={approval.approval_id} session={session} approvals={[approval]} standalone />
    </Dialog>;
  }
  if (panel.kind === "machine") {
    const peer = peers.get(panel.id);
    if (peer) return <Dialog title={"Machine · @" + peer.label}><Machine peer={peer} /></Dialog>;
  }
  if (panel.kind === "continue") {
    const source = sessions.get(panel.id);
    const group = source && groups.get(source.thread_id);
    if (source && group) return <Dialog title="Continue with another agent">
      <Continue source={source} group={group} />
    </Dialog>;
  }
  return null;
}

function Machine({ peer }: {peer: PeerInfo}) {
  const { machines, errors, refresh } = useWork();
  const machine = machines.get(peer.endpoint_id);
  const error = errors.get(peer.endpoint_id);
  return <div className="w-work-body">
    <div>
      <p>{[peer.is_local || peer.online ? "Online" : "Offline", machine?.os, machine?.arch].filter(Boolean).join(" · ")}</p>
      <p className="w-mono w-muted text-xs break-all">{peer.endpoint_id}</p>
      <div className="w-work-tags mt-2">
        {peer.drivers?.filter(d => d.available).map(d => <span key={d.name}>{d.name} · {d.health || "installed"}</span>)}
      </div>
    </div>
    {error && <p role="alert">{error} <button className="w-btn w-btn-sm" onClick={() => refresh(peer.endpoint_id)}>Retry</button></p>}
    {machine && <ProfileEditor id={peer.endpoint_id} profile={machine.profile}
      disabled={!!error || !(peer.is_local || peer.online)} />}
    {peer.is_local && !IS_IROH_MODE && isLocalhostOrigin() && <Access local={peer} />}
  </div>;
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
  return <form className="w-work-form" onSubmit={async e => {
    e.preventDefault();
    setBusy(true);
    try {
      const capabilities = [...new Set(tags.split(",").map(t => t.trim()).filter(Boolean))];
      load(await transport.work<Profile>(id, {op: "save_profile", profile: {...draft, capabilities}}));
      await refresh(id);
      setMessage("Saved");
    } catch (err) { setMessage((err as Error).message); }
    finally { setBusy(false); }
  }} onChange={() => setMessage("")}>
    <label>Description<input className="w-input" value={draft.description} placeholder="Staging worker in AWS"
      onChange={e => setDraft({...draft, description: e.target.value})} /></label>
    <label>Capabilities<input className="w-input" value={tags} onChange={e => setTags(e.target.value)}
      placeholder="staging-db-read, integration-tests, arm64" /></label>
    <p className="w-muted text-xs">Separate labels with commas. Agents and paired clients can read this profile. Keep credentials out.</p>
    <h3 className="w-work-heading">Agent observations · {draft.notes.length}</h3>
    {draft.notes.map((note,i) => <div className="w-work-block" key={i}>
      <button type="button" className="float-right w-btn w-btn-ghost w-btn-icon" aria-label="Remove observation"
        onClick={() => setDraft({...draft, notes: draft.notes.filter(n => n !== note)})}><X size={13} /></button>
      <p>{note.text}</p><p className="w-muted text-xs">{note.driver} · {note.session_id} · {new Date(note.at_ms).toLocaleString()}</p>
    </div>)}
    <p className="text-xs w-muted">Agents can add observations. Only an operator can edit capability labels.</p>
    {draft.revision < profile.revision && <button type="button" className="w-btn" onClick={() => load(profile)}>Reload newer profile</button>}
    <div className="flex items-center gap-3"><button className="w-btn w-btn-primary" disabled={disabled || busy}>Save profile</button>
      <span role="status">{message}</span></div>
  </form>;
}

const grants = {
  spawn: "Start agents", prompt: "Prompt and message", approve: "Resolve decisions",
  manage: "Manage sessions and settings", workspace: "Workspaces and blobs", migrate: "Move sessions",
  terminal: "Interactive terminals", tunnel: "Port tunnels", commands: "One-off commands",
};
type AccessPolicy = Record<keyof typeof grants, boolean>;
function Access({ local }: {local: PeerInfo}) {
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
    api<AccessPolicy>(path).then(v => { if (live) setPolicy(v); }, err => { if (live) setMessage(err.message); });
    return () => { live = false; };
  }, [path]);
  return <details>
    <summary>Access to this machine</summary>
    <div className="w-work-form pt-3">
      <label>Caller<select className="w-input" value={id} disabled={busy} onChange={e => setId(e.target.value)}>
        {sortedPeers.map(p => <option key={p.endpoint_id} value={p.endpoint_id}>
          {p.is_local ? "Local operators and agents" : p.label + " · " + p.role + " · " + p.endpoint_id.slice(0,10)}
        </option>)}
      </select></label>
      <p className="w-muted text-xs">Pairing roles still apply. These switches limit direct requests. Agents and terminals can also run code with your account’s permissions. Enable commands only for trusted callers.</p>
      {policy && <div className="grid grid-cols-2 gap-2">
        {(Object.keys(grants) as (keyof AccessPolicy)[]).filter(k => id !== local.endpoint_id || k === "commands").map(k =>
          <label className="w-work-check" key={k}><input type="checkbox" checked={policy[k]}
            onChange={e => { setPolicy({...policy,[k]:e.target.checked}); setMessage(""); }} />{grants[k]}</label>)}
      </div>}
      <div className="flex items-center gap-3">
        <button className="w-btn" disabled={!policy || busy} onClick={async () => {
          setBusy(true);
          try {
            await api(path, {method:"PUT", body:JSON.stringify(policy)});
            await refresh(local.endpoint_id);
            setMessage("Access saved");
          } catch (err) { setMessage((err as Error).message); }
          finally { setBusy(false); }
        }}>Save access</button>
        <span role="status">{message}</span>
      </div>
    </div>
  </details>;
}

function Continue({ source, group }: {source: SessionSummary; group: Group}) {
  const { hostPeers, transport, spawnSession } = useStore();
  const { machines, errors, open } = useWork();
  const [node, setNode] = useState(source.owner_node);
  const [filter, setFilter] = useState("");
  const [driver, setDriver] = useState(source.driver);
  const [model, setModel] = useState("");
  const [path, setPath] = useState(source.workspace_path);
  const [title, setTitle] = useState("");
  const [text, setText] = useState("");
  function insertNotes() {
    const reviews = group.members.flatMap(s => machines.get(s.owner_node)?.reviews[s.session_id] ?? [])
      .sort((a,b) => b.at_ms - a.at_ms).slice(0,4);
    const report = reviews.map(r => r.result + " · " + r.revision.slice(0,12) + " · " + r.notes.slice(0,600));
    setText(current => [current, handoffText(group, report)].filter(Boolean).join("\n\n"));
  }
  const [mode, setMode] = useState("isolate");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const matches = hostPeers.filter(p => !filter || (!errors.has(p.endpoint_id) &&
    machines.get(p.endpoint_id)?.profile.capabilities.includes(filter)));
  const target = matches.find(p => p.endpoint_id === node);
  const drivers = target?.drivers?.filter(d => (d.health ? d.health === "ready" : d.available)) ?? [];
  const selected = drivers.find(d => d.name === driver) ?? drivers[0];
  const models = selected?.models ?? [];
  const chosen = models.find(m => m.id === model);
  const automatic = models.find(m => m.is_default);
  const labels = [...new Set([...machines.values()].flatMap(m => m.profile.capabilities))].sort();
  function switchTo(id: string) {
    setNode(id);
    setModel("");
    setPath(id === source.owner_node ? source.workspace_path : "");
    setError("");
  }
  return <form className="w-work-body" onSubmit={async e => {
    e.preventDefault();
    if (!target || !selected || busy) return;
    setBusy(true);
    setError("");
    try {
      const workspace_delta = mode === "copy" ? await transport.work<WorkspaceDeltaRef>(source.owner_node,
        {op:"revision", session_id:source.session_id}) : undefined;
      await spawnSession({
        node_id: node, driver: selected.name, model: chosen?.id ?? null, title: title.trim() || group.task.title + " · " + selected.name,
        thread_id: group.id, parent_session_id: group.root.session_id,
        workspace: { path: path.trim() }, workspace_delta, isolate_worktree: mode === "isolate",
        permission_mode: "ask", initial_prompt: text.trim(),
      });
      open(null);
    } catch (err) { setError((err as Error).message); }
    finally { setBusy(false); }
  }}>
    <p className="w-muted text-xs">The original agent stays on @{source.owner_name}. Review what the new agent will receive.</p>
    {labels.length > 0 && <label>Required capability<select className="w-input" value={filter} onChange={e => {
      const label = e.target.value;
      setFilter(label);
      if (label && !machines.get(node)?.profile.capabilities.includes(label)) {
        const first = hostPeers.find(p => (p.online || p.is_local) && machines.get(p.endpoint_id)?.profile.capabilities.includes(label));
        switchTo(first?.endpoint_id ?? "");
      }
    }}><option value="">Any machine</option>{labels.map(l => <option key={l}>{l}</option>)}</select></label>}
    <div className="grid grid-cols-2 gap-3">
      <label>Machine<select className="w-input" value={target ? node : ""} onChange={e => switchTo(e.target.value)}>
        <option value="" disabled>Select machine</option>
        {matches.map(p => <option key={p.endpoint_id} value={p.endpoint_id} disabled={!p.online && !p.is_local}>
          @{p.label}{!p.is_local && !p.online && " · offline"}
        </option>)}
      </select></label>
      <label>Agent<select className="w-input" value={selected?.name ?? ""} onChange={e => { setDriver(e.target.value); setModel(""); }}>
        {!drivers.length && <option value="">None ready</option>}
        {drivers.map(d => <option key={d.name}>{d.name}</option>)}
      </select></label>
    </div>
    {target && <div className="flex flex-wrap gap-1.5 items-center text-xs w-muted -mt-2">
      <span className="rounded-full size-1.5" style={{background: target.is_local || target.online ? "var(--w-green)" : "var(--w-muted)"}} />
      <span title={node}>{target.is_local ? "Local" : target.online ? "Online" : "Offline"}</span>
      {machines.get(node)?.profile.description && <span>· {machines.get(node)?.profile.description}</span>}
      <span className="w-work-tags">{machines.get(node)?.profile.capabilities.map(c => <span key={c}>{c}</span>)}</span>
    </div>}
    {selected && models.length > 0 && <label>Model
      <select className="w-input" value={chosen?.id ?? ""} onChange={e => setModel(e.target.value)}>
        <option value="">Automatic{automatic ? " · " + formatModelDisplay(selected, automatic.id) : " · Machine default"}</option>
        {models.map(m => <option key={m.id} value={m.id}>{formatModelDisplay(selected, m.id)}</option>)}
      </select>
    </label>}
    <label>Session title<input className="w-input" value={title} onChange={e => setTitle(e.target.value)} placeholder={group.task.title} /></label>
    <label>Workspace<select className="w-input" value={mode} onChange={e => setMode(e.target.value)}>
      <option value="isolate">New Git worktree at destination HEAD</option>
      <option value="copy">Copy current changes into an isolated workspace</option>
      <option value="existing">Use destination folder directly</option>
    </select></label>
    {mode === "copy" && <p className="w-muted text-xs">Includes untracked files. For Git, choose a checkout containing the same base commit. Both machines must be paired.</p>}
    <label>Destination folder<input required className="w-input w-mono" value={path} onChange={e => setPath(e.target.value)}
      placeholder="/workspace/repo" /></label>
    <div>
      <div className="flex flex-wrap items-center justify-between gap-1">
        <label htmlFor="handoff-prompt">Context and instructions</label>
        <button type="button" className="w-btn w-btn-sm" onClick={insertNotes}>Insert task notes and reviews</button>
      </div>
      <textarea id="handoff-prompt" placeholder="What should this session do?" className="w-input block"
        rows={4} required value={text} onChange={e => setText(e.target.value)} />
    </div>
    {error && <p role="alert">{error}</p>}
    <div className="flex items-center gap-2 justify-between">
      <span className="w-muted text-xs">Ask for approvals</span>
      <button className="w-btn w-btn-primary" disabled={busy || !selected || !(target?.online || target?.is_local) || !path.trim() || !text.trim()}>
        {busy ? "Starting…" : "Start agent"}
      </button>
    </div>
  </form>;
}
