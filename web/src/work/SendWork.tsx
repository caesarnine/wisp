import { approvalLabel, modelLabel } from "./ModelFields";
import { useCurrentView } from "./useCurrentView";
import { useEffect, useRef, useState } from "react";
import { Check, ChevronRight, FileDiff, Send } from "lucide-react";
import { useStore } from "../store";
import { useWork } from "./context";
import { AgentOptions, emptyChoice, FolderPicker, useChoice } from "./WorkspacePicker";
import { Destination, FileSummary, Machines, Step, useTargets } from "./TransferFields";
import type { TransferProps } from "./Transfer";
import { handoffText, workspaceName, type Workspace } from "./model";
import { short } from "./delivery";
import { uniqueId } from "./drafts";
import {
  bytes,
  detail,
  handoff,
  intents,
  prepare,
  readBatch,
  recordBatch,
  suggestion,
  type Batch,
  type Item,
  type Ready,
  type Result,
  type Selection,
  type Source,
} from "./handoff";

type Props = TransferProps & { mode: "clean" | "copy"; file?: string };
const initial = emptyChoice;
const scratch: Selection = { id: "scratch", label: "Private scratch", paths: [], destination: "" };

export function SendWork({ source, group, start, mode, back, file }: Props) {
  const { machines, readOnly, refresh, open } = useWork();
  const { transport, reloadControlPlane, selectSession, closeWorkbench } = useStore();
  const targets = useTargets();
  const key = "wisp.handoff." + group.id + "." + mode;
  const visible = useCurrentView(key);
  const [batch, setBatch] = useState(() => readBatch(key));
  const [node, setNode] = useState(
    batch?.target ||
      targets.find((t) => !t.reason && t.id !== (start?.node || source.owner_node))?.id ||
      targets.find((t) => !t.reason)?.id ||
      ""
  );
  const target = targets.find((t) => t.id === node);
  const [choice, change] = useState(initial);
  const { agent, mode: permission } = useChoice(node, choice, source.driver);
  const [rows, setRows] = useState<Selection[]>([]);
  const [approved, setApproval] = useState("");
  const [prepared, setPrepared] = useState<Ready[]>();
  const [retry, restore] = useState<Item[]>();
  const [folder, browse] = useState("");
  const [picking, pick] = useState("");
  const [busy, working] = useState("");
  const [error, fail] = useState("");
  const [name, rename] = useState("");
  const [text, instruct] = useState(() =>
    [group.task.objective || group.task.title, group.task.next].filter(Boolean).join("\n\n")
  );
  const [context, include] = useState("");
  const [cancelled, cancel] = useState(false);
  const [unconfirmed, checkUnknown] = useState(false);
  const [verified, acknowledge] = useState(false);
  const stop = useRef(false);
  const loading = useRef(new Map<string, string>());
  const enabled = !!target && !target.reason && !!agent;
  const clean = mode === "clean";
  const instruction = target?.machine?.access?.prompt === false ? "" : text.trim();
  const config = JSON.stringify([agent?.name, choice, permission, node, instruction]);
  const current = rows.find((r) => r.id === picking);
  const label = (ws: Workspace) => workspaceName(ws, group.workspaces);
  const automatic = clean ? "Implementation" : "Review on " + (target?.label || "destination");

  function patch(id: string, values: Partial<Selection>) {
    setRows((list) => list.map((r) => (r.id === id ? { ...r, ...values } : r)));
  }
  function remember(next?: Batch) {
    if (!visible.current) return;
    recordBatch(key, next);
    setBatch(next);
  }
  function add(w: Workspace, to: string, previous?: Item) {
    const id = w.id;
    const tag = uniqueId();
    loading.current.set(id, tag);
    const row: Selection = {
      id,
      label: label(w),
      source: w,
      paths: [],
      destination: previous?.destination || suggestion(w, machines, to),
    };
    setRows((list) => [...list.filter((r) => r.id !== id), row]);
    const host = machines.get(w.node);
    if (readOnly(w.node) || (host?.work_version || 0) < 5 || !host?.access?.workspace || !host?.access.spawn) {
      patch(id, { error: "A connected, updated host with workspace and agent access is required." });
      return;
    }
    handoff<Source>(transport, w.node, { action: "list", checkout_id: id }).then(
      (data) => {
        if (loading.current.get(id) !== tag) return;
        const paths = clean
          ? []
          : data.files
              .filter((f) =>
                previous
                  ? previous.paths.includes(f.path)
                  : file && w.id === start?.id
                    ? f.path === file
                    : !f.untracked
              )
              .map((f) => f.path);
        patch(id, {
          data,
          paths,
          error:
            data.warning || (data.is_git && !data.head ? "Commit a base revision before transferring." : undefined),
        });
      },
      (err) => {
        if (loading.current.get(id) === tag) patch(id, { error: err.message });
      }
    );
  }

  useEffect(() => {
    stop.current = false;
    if (!batch && !retry) {
      if (start) add(start, node);
      else if (clean) setRows([scratch]);
    }
    return () => {
      stop.current = true;
    };
  }, []);
  const choose = (to: string) => {
    setNode(to);
    change(initial);
    fail("");
    setRows((current) =>
      current.map((r) => ({ ...r, destination: r.source ? suggestion(r.source, machines, to) : "" }))
    );
  };
  async function review() {
    if (!target || !agent || busy) return;
    fail("");
    const list: Ready[] = [];
    for (const [i, row] of rows.entries()) {
      working("Checking " + (i + 1) + " of " + rows.length + "…");
      const title = (name.trim() || automatic) + (rows.length > 1 ? " · " + row.label : "");
      const destination = row.data && !row.data.is_git ? row.source!.source : row.destination.trim();
      try {
        const packed = await prepare(transport, node, agent.name, { ...row, destination }, mode);
        list.push({ ...row, destination, packed, title });
      } catch (err) {
        list.push({ ...row, destination, title, error: (err as Error).message });
      }
    }
    setApproval(config);
    setPrepared(list);
    working("");
  }

  async function send() {
    if (!prepared || !target || !agent || busy || !enabled || approved !== config) return;
    stop.current = false;
    cancel(false);
    let work: Batch = {
      mode,
      target: node,
      host: target.label,
      items: prepared.map((r) => ({
        id: r.id,
        label: r.label,
        destination: r.destination,
        paths: r.paths,
        request: uniqueId(),
        status: r.error ? "failed" : "skipped",
        message: r.error,
      })),
    };
    const update = (id: string, result: Result) => {
      work = { ...work, items: work.items.map((i) => (i.id === id ? { ...i, ...result, id: i.id } : i)) };
      remember(work);
    };
    remember(work);
    setPrepared(undefined);
    for (const [index, row] of prepared.entries()) {
      if (stop.current || !visible.current) break;
      if (row.error) continue;
      working("Sending " + (index + 1) + " of " + prepared.length + "…");
      const item = work.items[index];
      update(row.id, { status: "running" });
      try {
        // The approved payload is immutable. A late edit cannot silently
        // become part of a reviewed transfer.
        const receipt = await handoff<Result>(transport, node, {
          action: "receive",
          request_id: item.request,
          plan: {
            thread_id: group.id,
            parent_session_id: group.root.session_id,
            workspace: row.packed ? row.destination : "",
            driver: agent.name,
            model: choice.model || null,
            effort: choice.effort || null,
            permission_mode: permission,
            title: row.title,
            prompt: instruction,
            source_key: row.packed?.source_key || "",
            delta: row.packed?.delta || null,
          },
        });
        update(row.id, receipt);
      } catch (err) {
        update(row.id, { status: "unknown", message: (err as Error).message });
        break; // no further sends until the user can reconcile this one
      }
    }
    await Promise.allSettled([refresh(node), reloadControlPlane()]);
    working("");
  }

  async function reconcile() {
    if (!batch || busy) return;
    working("Checking…");
    checkUnknown(false);
    acknowledge(false);
    let queried = true;
    const items = await Promise.all(
      batch.items.map(async (i) => {
        if (i.status !== "unknown" && i.status !== "running") return i;
        try {
          const receipt = await handoff<Result>(transport, batch.target, {
            action: "status",
            request_id: i.request,
          });
          return { ...i, ...receipt, id: i.id, message: receipt.message };
        } catch (err) {
          queried = false;
          return { ...i, message: (err as Error).message };
        }
      })
    );
    checkUnknown(
      queried && items.some((i) => i.status === "unknown") && items.every((i) => i.status !== "running")
    );
    remember({ ...batch, items });
    await Promise.allSettled([refresh(batch.target), reloadControlPlane()]);
    working("");
  }

  if (batch) {
    const pending = batch.items.some((i) => i.status === "unknown" || i.status === "running");
    const remaining = batch.items.filter((i) => i.status === "failed" || i.status === "skipped");
    const completed = batch.items.filter((i) => i.status === "complete");
    function retryRemaining() {
      if (!batch) return;
      setRows([]);
      restore(remaining);
      setNode(batch.target);
      remember();
      for (const item of remaining) {
        const w = group.workspaces.find((w) => w.id === item.id);
        if (w) add(w, batch.target, item);
        else if (item.id === "scratch") setRows([scratch]);
        else fail("The original workspace is no longer attached.");
      }
    }
    // A missing receipt is never a failure to retry. An operator can clear
    // the reminder only after checking the destination separately.
    function dismissUnknown() {
      if (!batch || !unconfirmed || !verified || busy) return;
      checkUnknown(false);
      acknowledge(false);
      if (remaining.length) remember({ ...batch, items: batch.items.filter((i) => i.status !== "unknown") });
      else {
        remember();
        open(null);
      }
    }
    const finish = () => {
      if (!pending) remember();
      open(null);
    };
    return (
      <div className="w-work-body">
        <Step
          title={
            busy ||
            (pending
              ? "Check transfer to " + batch.host
              : completed.length + " of " + batch.items.length + " sent to " + batch.host)
          }
          back={() => {
            if (!pending) remember();
            back();
          }}
          disabled={!!busy}
        />
        <p>{group.task.title} · The original sessions are unchanged.</p>
        <div role="status">
          {batch.items.map((i) => (
            <div className="transfer-line" key={i.id}>
              <strong>{i.label}</strong> ·{" "}
              {i.status === "complete"
                ? "Agent created"
                : i.status === "skipped"
                  ? "Not sent"
                  : i.status === "unknown"
                    ? "Outcome unknown"
                    : i.status === "running"
                      ? busy
                        ? "Sending…"
                        : "Awaiting receipt"
                      : "Failed"}
              {(i.path || i.destination) && (
                <details className="task-sub">
                  <summary>{i.path ? "Workspace location" : "Checkout location"}</summary>
                  {i.path || i.destination}
                </details>
              )}
              {i.message && <p role="alert">{i.message}</p>}
              {i.warning && <p role="alert">{i.warning}</p>}
              {i.session_id && (
                <button
                  type="button"
                  disabled={!!busy}
                  className="w-btn mt-2"
                  onClick={async () => {
                    await selectSession(i.session_id!);
                    closeWorkbench();
                    if (!remaining.length && !pending) remember();
                    open(null);
                  }}
                >
                  Open agent
                  <ChevronRight size={14} />
                </button>
              )}
            </div>
          ))}
        </div>
        {!busy && pending && (
          <p>
            The destination may have started an agent. Check the receipt before doing anything else. No request will
            be replayed.
          </p>
        )}
        {!busy && pending && unconfirmed && (
          <div>
            <p role="alert">
              No receipt found on {batch.host}. Look for the agent in this task before starting a separate handoff.
            </p>
            <label className="w-work-check">
              <input type="checkbox" checked={verified} onChange={(e) => acknowledge(e.target.checked)} />I checked
              the agents and files on {batch.host}
            </label>
            {verified && (
              <button className="w-btn" onClick={dismissUnknown}>
                Dismiss without sending
              </button>
            )}
          </div>
        )}
        <div className="dialog-actions">
          {busy ? (
            batch.items.some((i) => i.status === "skipped") && (
              <button
                className="w-btn"
                disabled={cancelled}
                onClick={() => {
                  stop.current = true;
                  cancel(true);
                }}
              >
                {cancelled ? "Stopping after this item…" : "Cancel remaining"}
              </button>
            )
          ) : pending ? (
            <button className="w-btn w-btn-primary" onClick={reconcile}>
              Check outcome
            </button>
          ) : (
            <>
              <button className="w-btn" onClick={finish}>
                Done
              </button>
              {remaining.length > 0 && (
                <button className="w-btn w-btn-primary" onClick={retryRemaining}>
                  Retry remaining
                </button>
              )}
            </>
          )}
        </div>
      </div>
    );
  }
  if (folder)
    return (
      <FolderPicker
        fixedHost
        destination
        initial={node}
        onBack={() => browse("")}
        onPick={(to) => {
          patch(folder, { destination: to.path });
          browse("");
        }}
      />
    );
  if (current?.data)
    return (
      <ChooseFiles
        row={current}
        save={(paths) => {
          patch(current.id, { paths });
          pick("");
        }}
        close={() => pick("")}
      />
    );
  if (prepared) {
    const ready = prepared.filter((r) => !r.error);
    return (
      <div className="w-work-body transfer-review">
        <Step title="Review handoff" back={() => setPrepared(undefined)} />
        <div>
          <strong>
            {group.task.title} → {target?.label}
          </strong>
          <p className="task-sub">
            {agent?.name} · {modelLabel(agent, choice.model)} · {approvalLabel(agent?.name, permission)}
          </p>
          <p className="task-sub">Original agents and checkouts stay available.</p>
        </div>
        {ready.length < prepared.length && (
          <p role="alert">
            {ready.length} of {prepared.length} ready. Check the destination for{" "}
            {prepared
              .filter((r) => r.error)
              .map((r) => r.label)
              .join(", ")}{" "}
            below.
          </p>
        )}
        {prepared.map((r) => (
          <section key={r.id} className="transfer-line">
            <strong>{r.title}</strong>
            {r.source && (
              <p>
                {prepared.length === 1 ? r.label + " · " : ""}
                {r.source.host}{" "}
                {r.data?.is_git && " · " + (r.data.branch || "Detached") + " · " + short(r.data.head)}
              </p>
            )}
            {r.error ? (
              <p role="alert">{r.error}</p>
            ) : r.packed ? (
              <>
                <p className="task-sub">
                  {r.data?.is_git ? "New detached worktree from " + r.destination : "Private folder copy"} ·{" "}
                  {bytes(r.packed.delta.bytes)} · {short(r.packed.delta.revision)}
                </p>
                <FileSummary files={r.data!.files} included={r.paths} plain={!r.data!.is_git} />
              </>
            ) : (
              <p>New private scratch folder</p>
            )}
          </section>
        ))}
        {instruction ? (
          <details open>
            <summary>Instructions</summary>
            <p className="transfer-text">{instruction}</p>
          </details>
        ) : (
          <p>Start idle without sending instructions.</p>
        )}
        {ready.length > 1 && (
          <p className="task-sub">One linked agent per checkout. Each receives the instructions above.</p>
        )}
        {ready.length > 0 && ready.length !== prepared.length && (
          <p>Only verified workspaces will be sent. You can retry the others separately.</p>
        )}
        {config !== approved && (
          <p role="alert">The target or permissions changed. Edit and check the handoff again.</p>
        )}
        <div className="dialog-actions">
          <button className="w-btn" onClick={() => setPrepared(undefined)}>
            Edit selection
          </button>
          {ready.length > 0 && (
            <button
              className="w-btn w-btn-primary"
              onClick={send}
              disabled={!enabled || !!busy || config !== approved}
            >
              <Send size={15} />
              {ready.length !== prepared.length
                ? "Send " + ready.length + " ready"
                : ready.length === 1
                  ? "Start agent"
                  : "Start " + ready.length + " agents"}
            </button>
          )}
        </div>
      </div>
    );
  }

  const eligible =
    rows.length &&
    rows.every(
      (row) =>
        row.id === "scratch" ||
        (row.data && !row.error && (!row.data.is_git || row.destination.trim()) && (clean || row.paths.length))
    );
  const available = retry
    ? group.workspaces.filter((w) => retry.some((item) => item.id === w.id))
    : group.workspaces;
  function toggleContext(on: boolean) {
    const reports = group.members
      .flatMap((s) => machines.get(s.owner_node)?.reviews[s.session_id] || [])
      .sort((a, b) => b.at_ms - a.at_ms)
      .slice(0, 4)
      .map((r) => r.result + " · " + r.revision.slice(0, 10) + " · " + r.notes.slice(0, 600));
    const extra = "\n\n" + handoffText(group, source, reports);
    instruct((current) => (on ? current + extra : current.replace(context, "")));
    include(on ? extra : "");
  }
  return (
    <div className="w-work-body">
      <Step title={intents[mode]} back={back} disabled={!!busy} />
      <fieldset className="transfer-form" disabled={!!busy}>
        <Machines node={node} targets={targets} choose={choose} />
        {available.length > 1 && (
          <div>
            <h4 className="w-work-heading">From this task · {rows.length} selected</h4>
            {available.map((w) => {
              const selected = rows.some((r) => r.id === w.id);
              return (
                <label key={w.id} className="w-work-check transfer-choice">
                  <input
                    type="checkbox"
                    checked={selected}
                    aria-label={"Include " + label(w) + " on " + w.host}
                    onChange={() =>
                      selected
                        ? setRows((old) => old.filter((r) => r.id !== w.id))
                        : add(
                            w,
                            node,
                            retry?.find((i) => i.id === w.id)
                          )
                    }
                  />
                  <span title={w.path}>
                    {label(w)} · {w.host}
                    <small className="task-sub">{w.isolated ? "Isolated worktree" : "Original checkout"}</small>
                  </span>
                </label>
              );
            })}
          </div>
        )}
        {rows.map((r) => (
          <section key={r.id} className="transfer-line">
            <strong>
              {r.label}
              {r.source && " · " + r.source.host}
            </strong>
            {r.source && (
              <details className="task-sub">
                <summary>Source path</summary>
                {r.source.path}
              </details>
            )}
            {r.error ? (
              <>
                <p role="alert">{r.error}</p>
                <button className="w-btn" onClick={() => add(r.source!, node)}>
                  Retry
                </button>
              </>
            ) : r.data ? (
              <>
                <p className="task-sub">
                  {r.data.is_git ? (r.data.branch || "Detached") + " · " + short(r.data.head) : "Plain folder"}
                </p>
                {!clean ? (
                  <button type="button" className="w-work-row transfer-pick" onClick={() => pick(r.id)}>
                    <FileDiff size={15} />
                    <span>
                      {r.paths.length} of {r.data.files.length} files selected
                      <span className="task-sub">
                        {r.data.files.length ? "Choose files to send" : "No current changes"}
                      </span>
                    </span>
                    <ChevronRight size={16} />
                  </button>
                ) : (
                  <p className="task-sub">
                    {r.data.is_git
                      ? "New worktree at this commit. All local edits stay here."
                      : "New scratch folder. No files copied."}
                  </p>
                )}
                {node && r.data.is_git && (
                  <Destination
                    value={r.destination}
                    label={rows.length > 1 ? "Destination for " + r.label : "Destination folder"}
                    saved={
                      node !== r.source!.node &&
                      !!r.destination &&
                      r.destination === suggestion(r.source!, machines, node)
                    }
                    change={(destination) => patch(r.id, { destination })}
                    browse={() => browse(r.id)}
                  />
                )}
              </>
            ) : r.id === "scratch" ? (
              <p className="task-sub">No files copied.</p>
            ) : (
              <p role="status">Reading changes…</p>
            )}
          </section>
        ))}
        <AgentOptions value={choice} onChange={change} node={node} preferred={source.driver} />
        <label>
          Agent name
          <input
            className="w-input"
            value={name}
            onChange={(e) => rename(e.target.value)}
            placeholder={automatic}
          />
        </label>
        {target?.machine?.access?.prompt === false ? (
          <p>Instructions disabled on this machine. The new agent starts idle.</p>
        ) : (
          <>
            <label>
              Context and instructions
              <textarea
                aria-label="Context and instructions"
                className="w-input"
                rows={3}
                value={text}
                onChange={(e) => {
                  instruct(e.target.value);
                  if (context && !e.target.value.includes(context)) include("");
                }}
                placeholder="Optional · start idle if empty"
              />
            </label>
            <label className="w-work-check">
              <input type="checkbox" checked={!!context} onChange={(e) => toggleContext(e.target.checked)} />
              Add recent reports and reviews
            </label>
          </>
        )}
      </fieldset>
      {error && <p role="alert">{error}</p>}
      <div className="dialog-actions">
        <button className="w-btn w-btn-primary" onClick={review} disabled={!!busy || !eligible || !enabled}>
          {busy || "Review handoff"}
          <ChevronRight size={15} />
        </button>
      </div>
    </div>
  );
}

function ChooseFiles({ row, save, close }: { row: Selection; save: (v: string[]) => void; close: () => void }) {
  const [query, search] = useState("");
  const [selected, choose] = useState(new Set(row.paths));
  const [limit, more] = useState(120);
  const { files, is_git } = row.data!;
  const matched = files.filter((f) => f.path.toLowerCase().includes(query.trim().toLowerCase()));
  return (
    <div className="w-work-body">
      <Step title={"Choose files · " + row.label} back={close} />
      <p>Both staged and unstaged edits travel with a selected file. Ignored files stay on the source.</p>
      <input
        type="search"
        className="w-input"
        aria-label="Filter files"
        placeholder="Filter files"
        value={query}
        onChange={(e) => {
          search(e.target.value);
          more(120);
        }}
      />
      <div className="inline-actions">
        {is_git && (
          <button
            type="button"
            className="w-btn"
            onClick={() => choose(new Set(files.filter((f) => !f.untracked).map((f) => f.path)))}
          >
            Tracked only
          </button>
        )}
        <button type="button" className="w-btn" onClick={() => choose(new Set())}>
          Clear selection
        </button>
      </div>
      <div>
        {matched.slice(0, limit).map((f) => (
          <label className="w-work-check transfer-choice" key={f.path}>
            <input
              type="checkbox"
              checked={selected.has(f.path)}
              aria-label={"Send " + f.path}
              onChange={(e) => {
                const set = new Set(selected);
                if (e.target.checked) set.add(f.path);
                else set.delete(f.path);
                choose(set);
              }}
            />
            <span>
              <code>{f.path}</code>
              <span className="task-sub">
                {is_git ? detail(f) + " · " : ""}
                {bytes(f.bytes)}
                {f.binary ? " · Binary" : ""}
              </span>
            </span>
          </label>
        ))}
        {matched.length === 0 && <p>No matching files</p>}
        {limit < matched.length && (
          <button className="w-btn" onClick={() => more(limit + 120)}>
            Show more
          </button>
        )}
      </div>
      <div className="dialog-actions">
        <span>{selected.size} selected</span>
        <button type="button" className="w-btn w-btn-primary" onClick={() => save([...selected])}>
          <Check size={14} />
          Use selection
        </button>
      </div>
    </div>
  );
}
