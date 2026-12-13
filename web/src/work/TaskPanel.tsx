import React, { useEffect, useState } from "react";
import { Pencil, Plus, RefreshCw } from "lucide-react";
import { ArtifactLink } from "../components/Timeline";
import { useStore } from "../store";
import type { BlobAttachment, SessionSummary, WorkspaceDeltaRef } from "../types";
import { useWork } from "./context";
import { progress, type Group, type Task } from "./model";

export function TaskPanel() {
  const { current, open, machines, errors } = useWork();
  const { activeSession, selectSession } = useStore();
  if (!current || !activeSession) return null;
  const s = activeSession;
  const host = machines.get(s.owner_node);
  return <div className="w-task-panel w-work-body">
    <Brief key={current.id} group={current} />
    <section className="space-y-1">
      <h3 className="w-work-heading flex items-center justify-between">Agents · {current.active.length}
        <button className="w-btn w-btn-sm" onClick={() => open({kind:"continue", id:s.session_id})}>
          <Plus size={13} /> Continue with…
        </button>
      </h3>
      {current.active.map(member => <button key={member.session_id} className="w-work-row"
        data-selected={member.session_id === s.session_id} onClick={() => selectSession(member.session_id)}>
        <span className="flex justify-between items-center gap-2">
          <strong className="truncate">{member.title}</strong>
          <span className="w-muted text-xs">{member.state.replaceAll("_"," ")}</span>
        </span>
        <span className="text-xs w-muted">{member.driver} @{member.owner_name}</span>
        {progress(member) !== member.state && <span className="line-clamp-3">{progress(member)}</span>}
      </button>)}
    </section>
    <Artifacts key={"files-" + current.id} group={current} source={s} />
    <section className="w-work-form">
      <div>
        <h3 className="w-work-heading">Workspace · @{s.owner_name}</h3>
        <span className="w-mono w-muted text-xs break-all">{s.workspace_path}</span>
      </div>
      {errors.has(s.owner_node) && <p role="alert">{errors.get(s.owner_node)}</p>}
      {host?.can_run && <Run key={"run-" + s.session_id} session={s} />}
      <ReviewPanel key={s.session_id + ":" + s.generation} session={s} group={current} />
    </section>
  </div>;
}

function Brief({group}: {group: Group}) {
  const { machines, groups, refresh, errors } = useWork();
  const { transport } = useStore();
  const { task, root } = group;
  const [draft, setDraft] = useState<Task>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const projects = [...new Set([...groups.values()].map(g => g.task.project).filter(Boolean))];
  const unavailable = !machines.has(root.owner_node) || errors.has(root.owner_node);
  return <section>
    {!draft ? <>
      <div className="flex gap-2 justify-between items-start">
        <div>
          <p className="w-work-heading">{task.project || "Unassigned"}{task.pinned && " · Pinned"}</p>
          <h2 className="text-base font-semibold">{task.title || root.title}</h2>
        </div>
        <button className="w-btn w-btn-sm" disabled={unavailable} onClick={() => setDraft(task)}>
          <Pencil size={12} /> Edit task
        </button>
      </div>
      {unavailable && <p className="text-xs w-muted">Waiting for task owner @{root.owner_name}</p>}
      {(["objective","summary","decisions","next"] as const).map(k => task[k] && <div key={k} className="mt-3">
        <h3 className="w-work-heading">{k === "next" ? "Next steps" : k}</h3>
        <p className="whitespace-pre-wrap">{task[k]}</p>
      </div>)}
      {!task.revision && <p className="w-muted text-xs mt-2">Add an objective, decisions or next steps to share with the next agent.</p>}
    </> : <form className="w-work-form" onSubmit={async e => {
      e.preventDefault();
      if (busy) return;
      setBusy(true);
      try {
        await transport.work(root.owner_node, {op:"save_task", session_id:root.session_id,
          task: {...draft, title:draft.title.trim() || root.title, project:draft.project.trim()}});
        await refresh(root.owner_node);
        setDraft(undefined);
        setError("");
      } catch (err) { setError((err as Error).message); await refresh(root.owner_node); }
      finally { setBusy(false); }
    }}>
      <label>Task name<input className="w-input" value={draft.title} onChange={e => setDraft({...draft,title:e.target.value})} /></label>
      <label>Project<input className="w-input" list="work-projects" placeholder="Optional" value={draft.project}
        onChange={e => setDraft({...draft,project:e.target.value})} /></label>
      <datalist id="work-projects">{projects.map(p => <option key={p}>{p}</option>)}</datalist>
      <label className="w-work-check"><input type="checkbox" checked={draft.pinned}
        onChange={e => setDraft({...draft,pinned:e.target.checked})} />Pin in project</label>
      {(["objective","summary","decisions","next"] as const).map(k => <label key={k} className="capitalize">
        {k === "next" ? "Next steps" : k}<textarea rows={k === "summary" ? 4 : 2} className="w-input normal-case"
          value={draft[k]} onChange={e => setDraft({...draft,[k]:e.target.value})} />
      </label>)}
      {error && <p role="alert">{error}</p>}
      {task.revision !== draft.revision && <button type="button" className="w-btn" onClick={() => setDraft(task)}>Load latest version</button>}
      <div className="flex items-center gap-2">
        <button className="w-btn w-btn-primary" disabled={busy || unavailable}>Save task</button>
        <button type="button" className="w-btn w-btn-ghost" onClick={() => { setDraft(undefined); setError(""); }}>Cancel</button>
      </div>
    </form>}
  </section>;
}

function Artifacts({group, source}: {group: Group; source: SessionSummary}) {
  const { transport, showToast } = useStore();
  const [path, setPath] = useState("");
  const [busy, setBusy] = useState(false);
  const [version, reload] = useState(0);
  const [files, setFiles] = useState<[string, BlobAttachment][]>([]);
  const [error, setError] = useState("");
  const nodes = [...new Set(group.members.map(s => s.owner_node))].sort().join(",");
  useEffect(() => { setPath(""); }, [source.session_id]);
  useEffect(() => {
    let live = true;
    void Promise.allSettled(nodes.split(",").map(id =>
      transport.work<[string, BlobAttachment][]>(id,{op:"artifacts",thread_id:group.id})
    )).then(results => {
      if (!live) return;
      setFiles(results.flatMap(r => r.status === "fulfilled" ? r.value : []));
      setError(results.some(r => r.status === "rejected") ? "Some machines could not be reached." : "");
    });
    return () => { live = false; };
  }, [group.id, nodes, version, transport]);
  return <section className="w-work-form">
    <h3 className="w-work-heading flex justify-between items-center">Artifacts · {files.length}
      <button className="w-btn w-btn-ghost w-btn-icon" aria-label="Refresh artifacts" onClick={() => reload(n => n+1)}><RefreshCw size={13} /></button>
    </h3>
    {files.map(([id,f],i) => {
      const member = group.members.find(s => s.session_id === id);
      return member && <div key={i}>
        <ArtifactLink ownerNode={member.owner_node} blobHash={f.blob_hash} mime={f.mime} bytes={f.bytes} name={f.name} />
        <span className="w-muted text-xs ml-2">@{member.owner_name}</span>
      </div>;
    })}
    {error && <p className="text-xs w-muted">{error}</p>}
    <form className="flex gap-2" onSubmit={async e => {
      e.preventDefault();
      if (busy || !path.trim()) return;
      setBusy(true);
      try {
        await transport.publishArtifact(source.session_id, path.trim());
        setPath("");
        reload(n => n+1);
      } catch (err) { showToast((err as Error).message); }
      finally { setBusy(false); }
    }}>
      <input className="w-input min-w-0" aria-label="Artifact file" placeholder={"File in @" + source.owner_name + " workspace"}
        value={path} onChange={e => setPath(e.target.value)} />
      <button className="w-btn" disabled={!path.trim() || busy}>Publish</button>
    </form>
  </section>;
}

function ReviewPanel({ session, group }: {session: SessionSummary; group: Group}) {
  const { transport, openWorkbench } = useStore();
  const { machines, refresh } = useWork();
  const [snapshot, setSnapshot] = useState<WorkspaceDeltaRef>();
  const [notes, setNotes] = useState("");
  const [result, setResult] = useState("reviewed");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const id = session.session_id;
  const owner = session.owner_node;
  const history = group.members.flatMap(s => (machines.get(s.owner_node)?.reviews[s.session_id] ?? [])
    .map(review => ({review, s}))).sort((a,b) => b.review.at_ms - a.review.at_ms);
  async function perform(save: boolean) {
    setError("");
    setBusy(true);
    try {
      if (save && snapshot) {
        await transport.work(owner, {op:"review", session_id:id, revision:snapshot.revision,result,notes});
        await refresh(owner);
        setNotes("");
      } else {
        setSnapshot(await transport.work<WorkspaceDeltaRef>(owner, {op:"revision",session_id:id}));
      }
    } catch (err) { setError((err as Error).message); setSnapshot(undefined); }
    finally { setBusy(false); }
  }
  return <>
    <div className="flex items-center gap-2 flex-wrap">
      <button className="w-btn" disabled={busy} onClick={() => perform(false)}>{snapshot ? "Refresh revision" : "Capture revision"}</button>
      <button className="w-btn w-btn-ghost" onClick={() => openWorkbench("diff")}>See changes</button>
    </div>
    {snapshot && <>
      <p className="text-xs w-muted">Captured {snapshot.revision.slice(0,12)} · {(snapshot.bytes/1024).toFixed(1)} KiB. Saving checks that the workspace still matches.</p>
      <label>Review or validation<select className="w-input" value={result} onChange={e => setResult(e.target.value)}>
        <option value="reviewed">Reviewed</option><option value="changes_requested">Changes requested</option>
        <option value="verified">Validation passed</option><option value="failed">Validation failed</option>
      </select></label>
      <textarea aria-label="Review notes" className="w-input" placeholder="What did you check?" rows={2} value={notes} onChange={e => setNotes(e.target.value)} />
      <button className="w-btn" disabled={busy} onClick={() => perform(true)}>Record result</button>
    </>}
    {error && <p role="alert">{error}</p>}
    {!!history.length && <details open>
      <summary>Task review history · {history.length}</summary>
      {history.map(({review, s},i) => <div key={i} className="w-work-block mt-2">
        <strong className="capitalize">{review.result.replaceAll("_"," ")}</strong> · @{s.owner_name}
        <p>{review.notes}</p>
        <p className="w-muted text-xs" title={"Recorded by " + review.actor}>
          {new Date(review.at_ms).toLocaleString()} · {review.revision.slice(0,12)}
          {snapshot && (snapshot.revision === review.revision ? " · Matches capture" : " · Different revision")}
        </p>
      </div>)}
    </details>}
  </>;
}

function Run({session}: {session: SessionSummary}) {
  const { transport, showToast, eventsBySession } = useStore();
  const { machines, refresh } = useWork();
  const [command, setCommand] = useState("");
  const [busy, setBusy] = useState(false);
  const id = session.session_id;
  const owner = session.owner_node;
  const runs = Object.entries(machines.get(owner)?.runs ?? {}).filter(([,sid]) => sid === id);
  const output = eventsBySession.get(id)?.filter(e => e.kind.type === "tool_call_output" && e.kind.call_id.startsWith("run_")).at(-1);
  useEffect(() => { if (output) void refresh(owner); }, [output?.seq, owner, refresh]);
  async function send(action: Record<string,unknown>) {
    setBusy(true);
    try {
      await transport.work(owner, action);
      await refresh(owner);
    } catch (err) { showToast((err as Error).message); }
    finally { setBusy(false); }
  }
  return <details>
    <summary>One-off command</summary>
    <form className="w-work-form pt-2" onSubmit={e => {
      e.preventDefault();
      if (!command.trim() || busy) return;
      try {
        const argv = command.trim().startsWith("[") ? JSON.parse(command) : command.trim().split(/\s+/);
        void send({op:"run", session_id:id, argv});
      } catch { showToast("Use a JSON array of argument strings."); }
    }}>
      <input className="w-input w-mono" aria-label="Command" placeholder="cargo test" value={command} onChange={e => setCommand(e.target.value)} />
      <p className="text-xs w-muted">Arguments split on spaces. Use a JSON array for quoted arguments. Commands and output are saved to the timeline. Five-minute limit.</p>
      <button className="w-btn" disabled={busy || !command.trim()}>Run on @{session.owner_name}</button>
      {runs.map(([run_id]) => <button type="button" className="w-btn" key={run_id} disabled={busy}
        onClick={() => send({op:"cancel",run_id})}>Stop {run_id.slice(-6)}</button>)}
      {output?.kind.type === "tool_call_output" && <pre className="w-work-block overflow-auto max-h-48 text-xs whitespace-pre-wrap">
        {JSON.stringify(output.kind.output,null,2)}
      </pre>}
    </form>
  </details>;
}
