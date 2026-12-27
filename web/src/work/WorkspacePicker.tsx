import { isReady } from "./model";
import { deviceState } from "../utils/storage";
import { useEffect, useState } from "react";
import {
  ArrowLeft,
  ArrowUp,
  Check,
  ChevronRight,
  Folder,
  FolderGit2,
  GitBranch,
  Home,
  MapPin,
  Monitor,
  Search,
} from "lucide-react";
import {
  formatModelDisplay,
  formatPermissionLabel,
  getEffortOptionsFor,
  getPermissionModesFor,
  pickDefaultDriver,
} from "../api";
import { useStore } from "../store";
import { LaunchFields, providerName } from "./ModelFields";
import { useLaunch } from "./Launch";
import { useCurrentView } from "./useCurrentView";
import { useWork } from "./context";
import {
  basename,
  folderLabel,
  canShareFolders,
  job,
  type Group,
  inCollection,
  workspaceName,
  type Checkout,
  type Suggestion,
  type Workspace,
} from "./model";
import type { DriverDescriptor, SessionSummary } from "../types";

interface WorktreeBase {
  reference: string;
  revision: string;
}
export const baseName = (base: WorktreeBase) => base.reference.replace(/^refs\/(heads|remotes)\//, "");
export interface Destination {
  node: string;
  path: string;
  isolated: boolean;
  branch?: string;
  base?: WorktreeBase;
}
interface Listing {
  path: string;
  parent?: string;
  folders: string[];
  git: boolean;
  bases?: WorktreeBase[];
  branch?: string;
  truncated?: boolean;
  launch_path?: string;
}

export { isReady } from "./model";

export function HostPicker({
  node,
  onChange,
  access = "spawn",
  disabled = false,
}: {
  node: string;
  onChange: (node: string) => void;
  access?: string;
  disabled?: boolean;
}) {
  const { hostPeers } = useStore();
  const { readOnly, machines } = useWork();
  return (
    <label>
      Machine
      <select
        aria-label="Machine"
        className="w-input"
        value={node}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value)}
      >
        {!!node && !hostPeers.some((p) => p.endpoint_id === node) && (
          <option disabled value={node}>
            Unavailable machine
          </option>
        )}
        {hostPeers.map((p) => {
          const why =
            !p.online && !p.is_local
              ? "offline"
              : readOnly(p.endpoint_id)
                ? "read only"
                : machines.get(p.endpoint_id)?.access?.[access] === false
                  ? "access disabled"
                  : "";
          return (
            <option key={p.endpoint_id} value={p.endpoint_id} disabled={!!why}>
              {machines.get(p.endpoint_id)?.profile.display_name || p.label}
              {why ? " · " + why : ""}
            </option>
          );
        })}
      </select>
    </label>
  );
}

// v0.3.0 can spawn into an explicit folder but cannot attach it on
// its own or enumerate directories. Only offer paths from this host.
function ExplicitFolder({
  node,
  initial,
  onPick,
}: {
  node: string;
  initial?: Destination;
  onPick: (to: Destination) => void;
}) {
  const { sessions } = useStore();
  const [path, setPath] = useState(initial?.path || "");
  const [isolated, isolate] = useState(initial?.isolated ?? true);
  const known = [
    ...new Set(
      [...sessions.values()]
        .filter((s) => s.owner_node === node)
        .map((s) => s.workspace_path)
        .filter((p) => p.startsWith("/"))
    ),
  ].slice(0, 8);
  const valid = path.startsWith("/") && path.trim().length > 1 && !/[\r\n]/.test(path);
  return (
    <>
      <p role="status">This host needs a known folder. Update Wisp here to browse folders or start in scratch.</p>
      {known.length > 0 && (
        <div className="folder-recent">
          {known.map((p) => (
            <button
              key={p}
              type="button"
              className="w-btn"
              title={p}
              aria-label={"Recent folder " + p}
              onClick={() => setPath(p)}
            >
              <MapPin size={14} />
              {folderLabel(p, known)}
            </button>
          ))}
        </div>
      )}
      <label>
        Folder path
        <input
          className="w-input w-mono"
          autoCapitalize="none"
          spellCheck={false}
          autoComplete="off"
          value={path}
          onChange={(e) => setPath(e.target.value)}
          placeholder="/path/to/checkout"
        />
      </label>
      <label className="w-work-check">
        <input type="checkbox" checked={isolated} onChange={(e) => isolate(e.target.checked)} />
        Create isolated worktree
      </label>
      <p className="task-sub">
        {isolated
          ? "Requires a Git checkout. Local changes stay behind."
          : "Direct edits affect everyone using this folder."}
      </p>
      <div className="dialog-actions">
        <button
          type="button"
          className="w-btn w-btn-primary"
          disabled={!valid}
          onClick={() => onPick({ node, path, isolated })}
        >
          {isolated ? "Use worktree" : "Use shared folder"}
        </button>
      </div>
    </>
  );
}

// This component is embedded in the current dialog or page, never a nested sheet.
export function FolderPicker({
  initial,
  existing,
  onPick,
  onBack,
  fixedHost,
  template,
  destination,
  proposal,
  forAgent,
  suggestions = [],
}: {
  initial: string;
  existing?: Destination;
  onPick: (choice: Destination) => void;
  onBack: () => void;
  fixedHost?: boolean;
  template?: boolean;
  destination?: boolean;
  forAgent?: boolean;
  proposal?: Suggestion;
  suggestions?: string[];
}) {
  const { transport, hostPeers, settings } = useStore();
  const { machines, readOnly, errors } = useWork();
  const [node, setNode] = useState(initial);
  const machine = machines.get(node);
  const [dir, visit] = useState<string | undefined>(existing?.path);
  const [field, input] = useState("");
  const [query, search] = useState("");
  const [showHidden, hide] = useState(false);
  const [list, setList] = useState<Listing>();
  const [error, fail] = useState("");
  const [branch, name] = useState("");
  const [start, select] = useState("");
  const [isolated, isolate] = useState(settings.default_worktree);
  const [tick, retry] = useState(0);
  const [loading, load] = useState(true);
  const peer = hostPeers.find((p) => p.endpoint_id === node);
  const enabled =
    !!(peer?.online || peer?.is_local) &&
    !readOnly(node) &&
    machine?.access?.workspace !== false &&
    machine?.access?.spawn !== false;
  const supports = !!machine?.work_version && !errors.has(node);
  const [generation, bump] = useState(0);
  const recent = [
    ...new Set([
      machine?.launch_path,
      ...Object.values(machine?.checkouts || {})
        .reverse()
        .map((w) => w.source),
    ]),
  ]
    .filter((s): s is string => !!s)
    .slice(0, 8);
  useEffect(() => {
    if (!enabled || !supports) return;
    let live = true;
    load(true);
    fail("");
    setList(undefined);
    search("");
    name("");
    select("");
    transport
      .work<Listing>(node, { op: "folders", path: dir, hidden: showHidden })
      .then(
        (result) => {
          if (!live) return;
          const current = existing?.node === node && existing.path === result.path ? existing : undefined;
          setList(result);
          input(result.path);
          isolate(!!result.branch && (current?.isolated ?? settings.default_worktree));
          if (current) {
            name(current.branch || "");
            if (current.base) {
              const base = current.base;
              if (result.bases?.some((b) => b.reference === base.reference && b.revision === base.revision))
                select(base.reference);
              else fail("The starting revision changed. Choose the new starting point before continuing.");
            }
          }
        },
        (err) => {
          if (live) fail(err.message);
        }
      )
      .finally(() => {
        if (live) load(false);
      });
    return () => {
      live = false;
    };
  }, [node, dir, showHidden, transport, enabled, supports, tick, generation]);
  const move = (to?: string) => {
    visit(to);
    input(to || "");
    setList(undefined);
    bump((v) => v + 1);
  };
  const browse = () => move(field.trim());
  const base = list?.bases?.find((b) => b.reference === start);
  const changed = field.trim() !== list?.path;
  const matches = (list?.folders ?? []).filter((f) => f.toLowerCase().includes(query.toLowerCase()));
  if (proposal) matches.sort((a, b) => Number(b === proposal.name) - Number(a === proposal.name));
  return (
    <div className="w-work-body picker-body">
      {proposal && (
        <div className="workspace-hint">
          <strong>Suggested workspace · {proposal.name}</strong>
          <p>{proposal.reason}</p>
          <small>Choose the machine and folder yourself. The suggestion grants no access.</small>
        </div>
      )}
      <div className="inline-actions">
        <button type="button" className="w-btn w-btn-ghost" data-navigate-back onClick={onBack}>
          <ArrowLeft size={15} />
          Back
        </button>
        {!fixedHost ? (
          <HostPicker
            node={node}
            onChange={(v) => {
              setNode(v);
              move();
            }}
          />
        ) : (
          <span className="flex items-center gap-2">
            <Monitor size={15} />
            {peer?.label}
          </span>
        )}
      </div>
      {!enabled ? (
        <p role="alert">Choose a connected machine with workspace access.</p>
      ) : machine && !machine.work_version && !errors.has(node) && forAgent ? (
        <ExplicitFolder
          key={node}
          node={node}
          initial={existing?.node === node ? existing : undefined}
          onPick={onPick}
        />
      ) : !supports ? (
        <p role="alert">Folder browsing requires a connected, updated Wisp host.</p>
      ) : (
        <>
          {!!suggestions.length && (
            <div>
              <p className="task-sub mb-1">Suggested by this project. Select a folder to inspect it.</p>
              {suggestions.map((s) => (
                <button className="w-work-row" type="button" key={s} onClick={() => move(s)}>
                  {s}
                </button>
              ))}
            </div>
          )}
          {recent.length > 0 && (
            <div className="folder-recent">
              {recent.map((f) => (
                <button
                  type="button"
                  key={f}
                  className="w-btn"
                  title={f}
                  aria-label={"Recent folder " + f}
                  onClick={() => move(f)}
                >
                  <MapPin size={14} />
                  {folderLabel(f, recent)}
                </button>
              ))}
            </div>
          )}
          <div className="flex gap-1 items-center">
            <button type="button" className="nav-icon" onClick={() => move()} aria-label="Home folder">
              <Home size={17} />
            </button>
            <button
              type="button"
              className="nav-icon"
              disabled={!list?.parent}
              aria-label="Parent folder"
              onClick={() => move(list?.parent)}
            >
              <ArrowUp size={17} />
            </button>
            <input
              className="w-input w-mono flex-1 min-w-0"
              value={field}
              onChange={(e) => input(e.target.value)}
              aria-label="Folder path"
              placeholder="Folder path"
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  browse();
                }
              }}
            />
            <button type="button" className="w-btn" onClick={browse}>
              Go
            </button>
          </div>
          {error && (
            <p role="alert">
              {error}{" "}
              <button type="button" className="w-btn" onClick={() => retry(tick + 1)}>
                Retry
              </button>
            </p>
          )}
          {loading && (
            <p className="w-muted" role="status">
              Reading folders…
            </p>
          )}
          {list && !changed && (
            <>
              <div className="flex gap-2 items-center">
                <Search size={16} />
                <input
                  className="w-input min-w-0 flex-1"
                  placeholder="Find folder"
                  aria-label="Find folder"
                  value={query}
                  onChange={(e) => search(e.target.value)}
                />
                <label className="w-work-check">
                  <input type="checkbox" checked={showHidden} onChange={(e) => hide(e.target.checked)} />
                  Hidden
                </label>
              </div>
              <div className="folder-list">
                {matches.slice(0, 150).map((f) => (
                  <button
                    type="button"
                    className="w-work-row flex gap-2 items-center"
                    key={f}
                    onClick={() => move(list.path.replace(/\/$/, "") + "/" + f)}
                  >
                    <Folder size={15} />
                    <span className="flex-1">{f}</span>
                    <ChevronRight size={14} />
                  </button>
                ))}
                {matches.length > 150 && <p>Refine your search for more results.</p>}
                {list.truncated && <p>Large folder. Enter the full path for folders outside this list.</p>}
                {!matches.length && <p className="w-muted">{query ? "No matching subfolders" : "No subfolders"}</p>}
              </div>
              <div className="folder-choice">
                <strong className="flex items-center gap-2">
                  <FolderGit2 size={16} />
                  {basename(list.path)}
                  {list.branch && (
                    <>
                      <GitBranch size={14} />
                      {list.branch}
                    </>
                  )}
                </strong>
                {!destination && !!list.branch && (
                  <label className="w-work-check">
                    <input type="checkbox" checked={isolated} onChange={(e) => isolate(e.target.checked)} />
                    Create isolated worktree
                  </label>
                )}
                {!template && !destination && isolated && !!list.bases?.length && (
                  <label>
                    Start from
                    <select
                      aria-label="Start from"
                      className="w-input"
                      value={start}
                      onChange={(e) => select(e.target.value)}
                    >
                      <option value="">Current commit · {list.branch}</option>
                      {list.bases.map((b) => (
                        <option key={b.reference} value={b.reference}>
                          {baseName(b)} · {b.revision.slice(0, 8)}
                          {b.reference.startsWith("refs/remotes/") ? " · remote" : ""}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
                {!template && !destination && isolated && (
                  <input
                    aria-label="New branch"
                    className="w-input"
                    value={branch}
                    onChange={(e) => name(e.target.value)}
                    placeholder="New branch · automatic"
                  />
                )}
                {!destination && !isolated && (
                  <p className="task-sub">
                    Edits will change this folder directly. Other users of the folder will see them.
                  </p>
                )}
              </div>
              <div className="dialog-actions">
                <button
                  type="button"
                  className="w-btn w-btn-primary"
                  onClick={() =>
                    onPick({
                      node,
                      path: list.path,
                      isolated: !destination && isolated,
                      ...(!destination && isolated ? { branch: branch.trim() || undefined, base } : {}),
                    })
                  }
                >
                  <Check size={16} />
                  {destination ? "Use this checkout" : isolated ? "Use worktree" : "Use shared folder"}
                </button>
              </div>
            </>
          )}
        </>
      )}
    </div>
  );
}

export type Choice = { driver: string; model: string; effort: string; mode: string };
export const emptyChoice: Choice = { driver: "", model: "", effort: "", mode: "" };

export function useChoice(node: string, choice: Choice, preferred?: string) {
  const { getPeerDrivers, settings } = useStore();
  const { machines } = useWork();
  const mode = machines.get(node)?.default_permission_mode || settings.default_permission_mode;
  return resolveChoice(node, choice, getPeerDrivers(node), mode, preferred);
}

export function resolveChoice(
  node: string,
  choice: Choice,
  drivers: DriverDescriptor[],
  defaultMode: string,
  preferred?: string
) {
  const name = choice.driver || preferred || deviceState.getItem("wisp.driver." + node) || "";
  // A simulator choice saved before installation must not take priority
  // over a real agent. A failed sign-in must not send work to a demo.
  const installed = drivers.some(
    (d) => d.name !== "mock" && (d.available || d.health === "broken" || d.health === "needs_auth")
  );
  const allowDemo = (choice.driver || preferred) === "mock" || (!installed && (!name || name === "mock"));
  const ready = drivers.filter((d) => isReady(d) && (allowDemo || d.name !== "mock"));
  const fallback = pickDefaultDriver(ready);
  const agent =
    ready.find((d) => d.name === name) ||
    (choice.driver ? undefined : ready.find((d) => d.name === fallback) || ready[0]);
  const modes = getPermissionModesFor(agent);
  const mode = modes.includes(choice.mode)
    ? choice.mode
    : modes.includes(defaultMode)
      ? defaultMode
      : modes.includes("auto")
        ? "auto"
        : modes[0] || "";
  return { drivers, agent, mode, modes };
}

export function AgentOptions({
  node,
  value,
  onChange,
  preferred,
}: {
  node: string;
  value: Choice;
  onChange: (v: Choice) => void;
  preferred?: string;
}) {
  const { drivers, agent, mode } = useChoice(node, value, preferred);
  return (
    <div className="agent-options">
      <label>
        Agent
        <select
          aria-label="Agent"
          className="w-input"
          value={agent?.name || ""}
          onChange={(e) => onChange({ ...emptyChoice, driver: e.target.value })}
        >
          {!agent && (
            <option disabled value="">
              {value.driver ? providerName(value.driver) + " unavailable" : "Choose an agent"}
            </option>
          )}
          {drivers.map((d) => (
            <option key={d.name} disabled={!isReady(d)} value={d.name}>
              {providerName(d.name)}
              {!isReady(d) ? (d.health === "needs_auth" ? " · sign in" : " · setup") : ""}
            </option>
          ))}
        </select>
      </label>
      <LaunchFields
        key={node + "." + agent?.name}
        agent={agent}
        node={node}
        value={value}
        mode={mode}
        onChange={onChange}
      />
    </div>
  );
}

export function Attach({
  existing,
  reference,
  suggestion,
}: {
  existing?: Workspace;
  reference?: string;
  suggestion?: Suggestion;
}) {
  const { current, open, projects, refresh, readOnly, machines } = useWork();
  const request = useLaunch("agent." + current?.id);
  const { activeSession, transport, spawnSession, showToast, closeWorkbench, peers } = useStore();
  const view = useCurrentView([current?.id, activeSession?.session_id, activeSession?.generation].join(":"));
  const [to, choose] = useState<Destination | undefined>(
    () => existing && { node: existing.node, path: existing.path, isolated: false }
  );
  const [choice, change] = useState<Choice>(emptyChoice);
  const [title, name] = useState("");
  const [text, instruct] = useState(reference ? "@" + reference + " " : "");
  const [busy, setBusy] = useState(false);
  const [error, fail] = useState("");
  const [shared, allow] = useState(false);
  useEffect(() => {
    allow(false);
    change(emptyChoice);
  }, [to?.node, to?.path]);
  const project = projects.find((p) => current && inCollection(current.task, p));
  const { agent, mode } = useChoice(to?.node ?? activeSession?.owner_node ?? "", choice, project?.driver);
  if (!current || !activeSession) return null;
  const group = current;
  if (request.notice) return <div className="w-work-body">{request.notice}</div>;
  const source = group.members.find((m) => m.session_id === suggestion?.session_id);
  if (!to)
    return (
      <FolderPicker
        forAgent
        initial={source?.owner_node || activeSession.owner_node}
        proposal={suggestion}
        onPick={choose}
        onBack={() => open(null)}
        suggestions={project?.folders}
      />
    );
  const host = machines.get(to.node);
  const canAttach = !!host?.work_version;
  const taken =
    existing?.agents.length ||
    group.workspaces.find((w) => w.node === to.node && w.path === to.path)?.agents.length;
  const label = existing ? workspaceName(existing, group.workspaces) : basename(to.path);
  const canShare =
    to.node === activeSession.owner_node &&
    (to.isolated || to.path !== activeSession.workspace_path) &&
    canShareFolders(host, activeSession.driver) &&
    !host?.executions?.[activeSession.session_id];
  const hasInstructions = !!(title.trim() || text.trim());
  const run = async (action: "worker" | "attach" | "access") => {
    const withAgent = action === "worker";
    if (
      busy ||
      readOnly(to.node) ||
      !host ||
      (withAgent && !agent) ||
      (action === "access" && !canShare) ||
      (!withAgent && (!canAttach || hasInstructions))
    )
      return;
    setBusy(true);
    fail("");
    try {
      if (withAgent && agent) {
        if ((machines.get(to.node)?.work_version || 0) >= 7) {
          await request.launch(to.node, {
            title: title.trim() || label + " implementation",
            driver: agent.name,
            model: choice.model || null,
            effort: choice.effort || null,
            permission_mode: mode,
            thread_id: group.id,
            parent_session_id: group.root.session_id,
            prompt: text.trim(),
            folders: [to],
          });
          return;
        }
        await spawnSession({
          node_id: to.node,
          title: title.trim() || label + " implementation",
          driver: agent.name,
          model: choice.model || null,
          effort: choice.effort || null,
          permission_mode: mode,
          thread_id: group.id,
          parent_session_id: group.root.session_id,
          initial_prompt: text.trim() || null,
          workspace: { path: to.path },
          isolate_worktree: to.isolated,
          branch: to.branch,
        });
        if (view.current) closeWorkbench();
      } else {
        const attached = await transport.work<Checkout>(to.node, {
          op: "attach",
          thread_id: group.id,
          path: to.path,
          isolated: to.isolated,
          branch: to.branch,
          base: to.base,
        });
        if (action === "access") {
          // Attaching and authorizing are deliberately separate. Keep the
          // existing grant until the operator reviews the actual checkout.
          await refresh(to.node);
          if (view.current)
            open({ kind: "agent-folders", id: activeSession.session_id, suggested: attached.id });
          return;
        }
        showToast(label + " attached");
      }
      await refresh(to.node);
      if (view.current) open(null);
    } catch (err) {
      fail((err as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <form
      className="w-work-body"
      onSubmit={(e) => {
        e.preventDefault();
        void run("worker");
      }}
    >
      <div>
        <p className="w-work-heading">{group.task.title}</p>
        <strong>
          {label} · {peers.get(to.node)?.label} · {to.isolated ? "New worktree" : "Direct edits"}
        </strong>
        <p className="task-sub break-all">{to.path}</p>
        {to.isolated && (
          <p className="task-sub break-all">
            {to.branch || "New branch"} from{" "}
            {to.base ? baseName(to.base) + " · " + to.base.revision.slice(0, 8) : "current commit"} · local
            changes stay behind
          </p>
        )}
        {!existing && (
          <button
            type="button"
            className="w-btn w-btn-ghost"
            data-navigate-back
            onClick={() => choose(undefined)}
          >
            Choose another folder
          </button>
        )}
      </div>
      {!existing && canAttach && (
        <section className="space-y-2">
          <h3 className="w-work-heading">Use this folder</h3>
          <div className="inline-decision">
            <button
              type="button"
              className="w-btn"
              disabled={busy || hasInstructions}
              onClick={() => run("attach")}
            >
              Attach only
            </button>
            {canShare && (
              <button
                type="button"
                className="w-btn"
                disabled={busy || hasInstructions}
                onClick={() => run("access")}
              >
                Attach &amp; review access
              </button>
            )}
          </div>
          <p className="task-sub">
            {hasInstructions
              ? "Clear the worker name and instructions to attach without starting an agent."
              : canShare
                ? "Attach only for browsing, or review which folders " +
                  (group.names?.[activeSession.session_id] || activeSession.title || activeSession.driver) +
                  " can edit. Access requires confirmation."
                : "Attach only adds the folder for browsing. No agent receives access."}
          </p>
          <h3 className="w-work-heading">Start a worker</h3>
        </section>
      )}
      {!!taken && !to.isolated && (
        <label className="w-work-check">
          <input type="checkbox" checked={shared} onChange={(e) => allow(e.target.checked)} />
          Share writes with the existing {taken === 1 ? "agent" : "agents"} in this folder
        </label>
      )}
      <label>
        Agent name
        <input
          className="w-input"
          value={title}
          onChange={(e) => name(e.target.value)}
          placeholder={label + " implementation"}
        />
      </label>
      <label>
        Instructions
        <textarea
          aria-label="Instructions"
          className="w-input"
          rows={3}
          value={text}
          onChange={(e) => instruct(e.target.value)}
          placeholder="Optional · you can send a prompt later"
        />
      </label>
      {host && !canAttach && (
        <p className="task-sub">
          This host needs an agent in each folder. If interrupted, check the task before trying again.
        </p>
      )}
      {host?.access?.prompt === false && <p role="alert">Prompt access is disabled on this machine.</p>}
      <AgentOptions node={to.node} value={choice} onChange={change} preferred={project?.driver} />
      {error && <p role="alert">{error}</p>}
      <div className="dialog-actions">
        <button
          className="w-btn w-btn-primary"
          disabled={
            busy || !agent || !host || host.access?.prompt === false || (!!taken && !to.isolated && !shared)
          }
        >
          {busy ? "Saving…" : "Start agent"}
        </button>
      </div>
    </form>
  );
}

export function AgentFolders({
  agent,
  group,
  suggested,
}: {
  agent: SessionSummary;
  group: Group;
  suggested?: string;
}) {
  const { machines, refresh, open, readOnly } = useWork();
  const { transport, showToast } = useStore();
  const node = agent.owner_node;
  const machine = machines.get(node);
  const [prior] = useState(() => machine?.agent_workspaces?.[agent.session_id]);
  const [selected, choose] = useState(() => {
    const ids = new Set(prior?.checkout_ids);
    if (suggested) ids.add(suggested);
    return ids;
  });
  const execution = machine?.executions?.[agent.session_id];
  const pinned = execution && (execution.share_writes ? execution.checkouts.slice(1) : []);
  const view = useCurrentView(agent.session_id + ":" + agent.generation);
  const [accepted, allow] = useState(false);
  const [busy, working] = useState(false);
  const [error, fail] = useState("");
  const locked = readOnly(node) || !canShareFolders(machine, agent.driver);
  const active = agent.state === "running" || !!agent.pending_approvals;
  const available = group.workspaces.filter(
    (w) =>
      w.node === node &&
      w.path !== agent.workspace_path &&
      (!pinned || pinned.includes(w.id) || prior?.checkout_ids.includes(w.id))
  );
  const missing = [...selected].filter((id) => !available.some((w) => w.id === id));
  const save = async () => {
    if (locked || busy || active || missing.length || (selected.size && !accepted)) return;
    working(true);
    fail("");
    try {
      await transport.work(node, {
        op: "agent_workspaces",
        session_id: agent.session_id,
        generation: agent.generation,
        checkout_ids: [...selected],
        expected: prior?.revision || 0,
        share_writes: accepted,
      });
      await refresh(node);
      showToast("Workspace choices saved for " + job(agent, group));
      if (view.current) open(null);
    } catch (err) {
      fail((err as Error).message);
      await refresh(node);
    } finally {
      working(false);
    }
  };
  return (
    <div className="w-work-body">
      <div>
        <strong>
          {group.names?.[agent.session_id] || agent.title || agent.driver} · {agent.driver} on{" "}
          {agent.owner_name}
        </strong>
        <p className="task-sub">Primary folder · {agent.workspace_path}</p>
      </div>
      {suggested ? (
        <p role="status">
          Workspace attached. Save to grant access on the next turn. Close to keep current permissions.
        </p>
      ) : (
        <p>Choose folders for the next turn. The agent keeps its history and approval mode.</p>
      )}
      {pinned && (
        <p className="task-sub">
          This environment sets the allowed agent folders. Removing a required folder pauses new turns until
          you restore access or start a new conversation.
        </p>
      )}
      {available.map((w) => {
        const others = w.agents.filter((s) => s.session_id !== agent.session_id).map((s) => job(s, group));
        return (
          <label className="w-work-check transfer-choice" key={w.id}>
            <input
              type="checkbox"
              aria-label={"Work in " + workspaceName(w, available)}
              checked={selected.has(w.id)}
              disabled={busy || locked}
              onChange={(e) => {
                const set = new Set(selected);
                if (e.target.checked) set.add(w.id);
                else set.delete(w.id);
                choose(set);
                allow(false);
              }}
            />
            <span>
              {workspaceName(w, available)} · {w.isolated ? "Isolated worktree" : "Shared folder"}
              <span className="task-sub block">{w.path}</span>
              {others.length > 0 && <span className="task-sub block">Also used by {others.join(", ")}</span>}
            </span>
          </label>
        );
      })}
      {missing.map((id) => (
        <button
          key={id}
          className="w-btn"
          onClick={() => {
            const next = new Set(selected);
            next.delete(id);
            choose(next);
            allow(false);
          }}
        >
          Remove missing folder · {id.slice(-6)}
        </button>
      ))}
      {selected.size > 0 && (
        <label className="w-work-check">
          <input type="checkbox" checked={accepted} onChange={(e) => allow(e.target.checked)} />
          Allow access and shared edits in these folders under the current agent permissions
        </label>
      )}
      <p className="task-sub">
        Removing a folder stops Wisp from including it on future launches. The CLI’s own permissions still
        apply.
      </p>
      {active && <p role="status">Finish this turn and pending decisions before changing access.</p>}
      {error && <p role="alert">{error}</p>}
      <div className="dialog-actions">
        <button
          className="w-btn w-btn-primary"
          disabled={locked || active || busy || !!missing.length || (selected.size > 0 && !accepted)}
          onClick={save}
        >
          {busy ? "Saving…" : "Save workspaces"}
        </button>
      </div>
    </div>
  );
}
