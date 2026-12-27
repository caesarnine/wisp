import React, { useState } from "react";
import { Archive, ArchiveRestore, ArrowDown, ArrowUp, Pin, PinOff, Plus } from "lucide-react";
import { useStore } from "../store";
import { useWork } from "./context";
import { assignment, inCollection, type Collection, type Group, type Project, type Task } from "./model";

const nextOrder = (projects: Project[]) => (projects.at(-1)?.order ?? 0) + 1024;

export const blankProject = (name = "", order = 0): Project => ({
  name,
  id: "project_" + crypto.getRandomValues(new Uint32Array(4)).join("_"),
  order,
  instructions: "",
  host: "",
  driver: "",
  folders: [],
  commands: {},
});

function projectFields(project: Collection | undefined, order: number) {
  if (!project || project.legacy) return blankProject(project?.name, project?.order ?? order);
  const { owner, legacy, label, key, ...fields } = project;
  return fields;
}

export function ProjectEditor({ existing: initial }: { existing?: Collection }) {
  const { transport, hostPeers, info, showToast } = useStore();
  const { projects, groups, machines, readOnly, refresh, save, open, start, launchHosts } = useWork();
  // Keep the original catalog and form bound to the same host through a
  // refresh, including a partial upgrade of a name-only assignment.
  const [opened] = useState(initial);
  const [draft, set] = useState<Project>(() => projectFields(initial, nextOrder(projects)));
  const existing =
    projects.find((p) => p.id === draft.id && (!opened || p.owner === opened.owner)) || initial || opened;
  const [node, chooseOwner] = useState(
    () =>
      opened?.owner ||
      hostPeers.find(
        (p) =>
          (p.online || p.is_local) &&
          machines.get(p.endpoint_id)?.projects &&
          machines.get(p.endpoint_id)?.access?.prompt !== false &&
          !readOnly(p.endpoint_id)
      )?.endpoint_id ||
      info?.node_id ||
      ""
  );
  const book = machines.get(node)?.projects;
  const [version, setVersion] = useState(book?.revision);
  const [message, error] = useState("");
  const [busy, setBusy] = useState(false);
  const [offset, move] = useState(0);
  const index = existing ? projects.indexOf(existing) : projects.length;
  const position = Math.max(0, Math.min(index + offset, projects.length - 1));
  const linked =
    opened?.legacy &&
    existing?.id === draft.id &&
    existing.name === opened.name &&
    !existing.host &&
    !existing.driver &&
    !existing.instructions &&
    !existing.folders.length &&
    !Object.keys(existing.commands).length &&
    existing.order === opened.order;
  const conflict = !busy && version !== undefined && book && version !== book.revision;
  const unresolved = existing?.legacy && !existing.id.startsWith("legacy:");
  const ambiguous = existing?.legacy && existing.label && !unresolved;
  const disabled =
    !!conflict ||
    !!ambiguous ||
    unresolved ||
    readOnly(node) ||
    machines.get(node)?.access?.prompt === false ||
    !book ||
    busy;
  const update = (patch: Partial<Project>) => set((old) => ({ ...old, ...patch }));
  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (disabled || !book || !draft.name.trim()) return;
    const name = draft.name.trim();
    if (
      name !== existing?.name &&
      projects.some((p) => p.id !== existing?.id && p.name.toLowerCase() === name.toLowerCase())
    ) {
      error("This project name is already in use.");
      return;
    }
    if (existing && existing.name !== name) {
      const blocked = [...groups.values()].find(
        (g) =>
          inCollection(g.task, existing) && !g.task.project_id && !machines.get(g.root.owner_node)?.work_version
      );
      if (blocked) {
        error("Connect and update Wisp on " + blocked.root.owner_name + " before renaming this project.");
        return;
      }
    }
    setBusy(true);
    error("");
    try {
      let revision = book.revision;
      // Keep the old name resolvable even if we lose a host while anchoring
      // legacy assignments. A retry can continue from the new catalog ID.
      if (existing?.legacy && existing.name !== name) {
        const saved = await transport.work<{ revision: number }>(node, {
          op: "save_projects",
          projects: {
            revision,
            items: [...book.items, { ...blankProject(existing.name, existing.order), id: draft.id }],
          },
        });
        revision = saved.revision;
        setVersion(revision);
        await refresh(node);
      }
      if (existing && existing.name !== name)
        for (const group of groups.values()) {
          if (inCollection(group.task, existing) && !group.task.project_id) {
            await save(group, { project: existing.name, project_id: draft.id, project_node: node });
          }
        }
      const order = !offset ? draft.order : projects[position].order + Math.sign(offset);
      const items = book.items.filter((p) => p.id !== draft.id);
      const sorted = [
        ...items,
        { ...draft, name, order, folders: draft.folders.map((f) => f.trim()).filter(Boolean) },
      ];
      if (offset) {
        const dir = Math.sign(offset);
        for (let i = 0; i < items.length; i++) {
          const p = items[i];
          if ((p.order - order) * dir >= 0) sorted[i] = { ...p, order: p.order + dir };
        }
      }
      await transport.work(node, { op: "save_projects", projects: { revision, items: sorted } });
      await refresh(node);
      open(null);
      showToast(
        existing ? "Project saved" : "Project created",
        launchHosts.length ? { label: "Start in " + name, onClick: () => start(draft.id) } : undefined
      );
    } catch (err) {
      error((err as Error).message);
      await refresh(node);
    } finally {
      setBusy(false);
    }
  }
  return (
    <form className="w-work-body" onSubmit={submit}>
      {!existing && hostPeers.length > 1 && (
        <label>
          Project machine
          <select
            aria-label="Project machine"
            className="w-input"
            value={node}
            onChange={(e) => {
              const id = e.target.value;
              chooseOwner(id);
              setVersion(machines.get(id)?.projects?.revision);
            }}
          >
            {hostPeers.map((host) => (
              <option
                key={host.endpoint_id}
                value={host.endpoint_id}
                disabled={
                  !machines.get(host.endpoint_id)?.projects ||
                  readOnly(host.endpoint_id) ||
                  machines.get(host.endpoint_id)?.access?.prompt === false
                }
              >
                {host.label}
              </option>
            ))}
          </select>
          <span className="task-sub">Keeps the lead and shared notes. Jobs can run on other machines.</span>
        </label>
      )}
      <label>
        Project name
        <input
          autoFocus
          required
          className="w-input"
          value={draft.name}
          placeholder="Payments"
          onChange={(e) => update({ name: e.target.value })}
        />
      </label>
      {existing && !existing.legacy && (
        <button
          type="button"
          className="w-btn"
          onClick={() => open({ kind: "lead", project: existing.key || existing.id })}
        >
          Project lead · {machines.get(node)?.name || "Unavailable"}
        </button>
      )}
      {existing && projects.length > 1 && (
        <div className="flex gap-2 items-center">
          <span className="flex-1">
            Position {position + 1} of {projects.length}
          </span>
          <button
            type="button"
            aria-label="Move project up"
            disabled={position === 0}
            className="w-btn"
            onClick={() => move(offset - 1)}
          >
            <ArrowUp size={16} />
          </button>
          <button
            type="button"
            aria-label="Move project down"
            disabled={position === projects.length - 1}
            className="w-btn"
            onClick={() => move(offset + 1)}
          >
            <ArrowDown size={16} />
          </button>
        </div>
      )}
      <details>
        <summary>Suggestions for new work</summary>
        <div className="w-work-form mt-3">
          <p className="w-muted">You choose what to use each time. These settings grant no access.</p>
          <label>
            Suggested instructions
            <textarea
              className="w-input"
              value={draft.instructions}
              onChange={(e) => update({ instructions: e.target.value })}
            />
          </label>
          <label>
            Preferred host
            <select className="w-input" value={draft.host} onChange={(e) => update({ host: e.target.value })}>
              <option value="">Any machine</option>
              {hostPeers.map((p) => (
                <option key={p.endpoint_id} value={p.endpoint_id}>
                  {p.label}
                </option>
              ))}
            </select>
          </label>
          <label>
            Preferred agent
            <select className="w-input" value={draft.driver} onChange={(e) => update({ driver: e.target.value })}>
              <option value="">Any ready agent</option>
              {[...new Set(hostPeers.flatMap((p) => p.drivers?.map((d) => d.name) ?? []))].map((d) => (
                <option key={d}>{d}</option>
              ))}
            </select>
          </label>
          <label>
            Suggested folders, one per line
            <textarea
              className="w-input"
              value={draft.folders.join("\n")}
              onChange={(e) => update({ folders: e.target.value.split("\n") })}
            />
          </label>
          {["Test", "Build", "Lint", "Start server"].map((key) => (
            <label key={key}>
              {key} command
              <input
                className="w-input w-mono"
                value={draft.commands[key] ?? ""}
                onChange={(e) => update({ commands: { ...draft.commands, [key]: e.target.value } })}
              />
            </label>
          ))}
        </div>
      </details>
      {conflict && (
        <div role="alert" className="space-y-2">
          <p>
            {linked
              ? "The host linked your existing project. Finish the rename when you’re ready."
              : "The project list changed. Your edits are still here."}
          </p>
          {existing && <p className="task-sub">Saved name · {existing.name}</p>}
          <button
            type="button"
            className="w-btn"
            onClick={() => {
              if (!linked && existing && !existing.legacy) set(projectFields(existing, existing.order));
              setVersion(book.revision);
              if (!linked) move(0);
              error("");
            }}
          >
            {linked
              ? "Keep editing the linked project"
              : existing && !existing.legacy
                ? "Load saved project"
                : "Refresh list"}
          </button>
        </div>
      )}
      {ambiguous && (
        <p role="status">Several projects have this name. File each task in the intended project to link it.</p>
      )}
      {unresolved && <p role="alert">Reconnect to the machine that owns this project before editing.</p>}
      {!book && <p role="alert">Connect to a current Wisp host to edit projects.</p>}
      {message && !conflict && (
        <p role="alert">
          {message === "Failed to fetch"
            ? "Couldn’t confirm this change. Reconnect to check the project before saving again."
            : message}
        </p>
      )}
      <div className="dialog-actions">
        <button className="w-btn w-btn-primary" disabled={disabled || !draft.name.trim()}>
          {existing ? "Save project" : "Create project"}
        </button>
      </div>
    </form>
  );
}

// The shortcut, task menu and organize sheet all archive the objective.
// Older name-only tasks still need their original root session restored.
export function useSaveTask() {
  const { save, readOnly } = useWork();
  const { showToast, activeSession, selectSession, archiveSession, closeWorkbench } = useStore();
  return async (group: Group, draft: Task, archive = false) => {
    const archived = group.task.archived || !group.active.length;
    const previous = group.task;
    const next = {
      ...draft,
      title: draft.title.trim() || group.root.title,
      archived: archive ? !archived : !!draft.archived,
    };
    if (readOnly(group.root.owner_node)) throw new Error("This machine is read-only");
    await save(group, next);
    const restoreRoot = archive && archived && group.members.every((s) => s.archived_at_ms);
    if (restoreRoot) await archiveSession(group.root.session_id, false);
    const returnTo = archive && next.archived && activeSession?.thread_id === group.id && activeSession.session_id;
    if (returnTo) {
      closeWorkbench();
      await selectSession(null);
    }
    showToast(archive ? (archived ? "Task restored" : "Task archived") : "Task saved", {
      label: "Undo",
      onClick: async () => {
        try {
          await save(group, { ...previous, revision: previous.revision + 1 });
          if (restoreRoot) await archiveSession(group.root.session_id, true);
          if (returnTo) await selectSession(returnTo);
        } catch (err) {
          showToast((err as Error).message);
        }
      },
    });
  };
}

export function Organize({ group }: { group: Group }) {
  const { open, projects, readOnly, machines, refresh, errors } = useWork();
  const { transport } = useStore();
  const node = group.root.owner_node;
  const book = machines.get(node)?.projects;
  const [creating, create] = useState(false);
  const [name, rename] = useState("");
  const saveTask = useSaveTask();
  const [draft, set] = useState(group.task);
  const [error, fail] = useState("");
  const [busy, setBusy] = useState(false);
  const archived = group.task.archived || !group.active.length;
  const project = projects.find((p) => inCollection(draft, p));
  const disabled = group.missingOwner || readOnly(node) || busy || machines.get(node)?.access?.prompt === false;
  const conflict = group.task.revision !== draft.revision || group.task.anchor !== draft.anchor;
  async function submit(archive = false) {
    if (disabled || conflict) return;
    setBusy(true);
    fail("");
    let target = draft;
    try {
      if (creating) {
        if (!book || errors.has(node))
          throw new Error("Reconnect to " + group.root.owner_name + " to create the project.");
        if (!name.trim()) throw new Error("Enter the project name.");
        if (projects.some((p) => p.name.toLowerCase() === name.trim().toLowerCase()))
          throw new Error("This project already exists. Choose it from the list.");
        const next = blankProject(name.trim(), nextOrder(projects));
        try {
          await transport.work(node, {
            op: "save_projects",
            projects: { revision: book.revision, items: [...book.items, next] },
          });
        } finally {
          await refresh(node);
        }
        // Hold on to an acknowledged project if the task save conflicts.
        target = { ...draft, project: next.name, project_id: next.id, project_node: node };
        set(target);
        create(false);
      }
      await saveTask(group, target, archive);
      open(null);
    } catch (err) {
      fail((err as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <form
      className="w-work-body"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      {machines.has(node) && !book && (
        <p role="status">
          This host saves project names only. Update Wisp on {group.root.owner_name} to create projects or archive
          tasks.
        </p>
      )}
      {group.missingOwner && (
        <p role="status">Connect to the machine that started this task to change its title or project.</p>
      )}
      <label>
        Task title
        <input
          disabled={disabled}
          required
          autoFocus
          className="w-input"
          value={draft.title}
          onChange={(e) => set({ ...draft, title: e.target.value })}
        />
      </label>
      {creating ? (
        <label>
          New project name
          <input
            required
            autoFocus
            className="w-input"
            value={name}
            disabled={disabled}
            onChange={(e) => rename(e.target.value)}
          />
        </label>
      ) : (
        <label>
          Project
          <select
            disabled={disabled}
            aria-label="Project"
            className="w-input"
            value={project?.key ?? project?.id ?? ""}
            onChange={(e) => {
              const next = projects.find((p) => (p.key || p.id) === e.target.value);
              set({ ...draft, ...assignment(next) });
            }}
          >
            <option value="">Unfiled</option>
            {projects.map((p) => (
              <option key={p.key || p.id} value={p.key || p.id}>
                {p.label || p.name}
              </option>
            ))}
          </select>
        </label>
      )}
      <p className="w-muted text-xs">Filing a task leaves agents, workspaces and permissions unchanged.</p>
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          disabled={disabled}
          className="w-btn"
          aria-pressed={draft.pinned}
          onClick={() => set({ ...draft, pinned: !draft.pinned })}
        >
          {draft.pinned ? <PinOff size={15} /> : <Pin size={15} />}
          {draft.pinned ? "Unpin" : "Pin task"}
        </button>
        <button
          type="button"
          className="w-btn w-btn-ghost"
          disabled={disabled || !book}
          onClick={() => {
            fail("");
            create(!creating);
          }}
        >
          {creating ? (
            "Choose existing"
          ) : (
            <>
              <Plus size={15} />
              New project
            </>
          )}
        </button>
      </div>
      {error && !conflict && <p role="alert">{error}</p>}
      {conflict && (
        <p role="alert">
          The task changed on another device.
          <button
            type="button"
            className="w-btn"
            onClick={() => {
              set(group.task);
              fail("");
            }}
          >
            Load latest task
          </button>
        </p>
      )}
      <div className="dialog-actions">
        <button
          type="button"
          className="w-btn w-btn-ghost"
          disabled={disabled || creating || conflict || !book}
          onClick={() => submit(true)}
        >
          {archived ? <ArchiveRestore size={15} /> : <Archive size={15} />}
          {archived ? "Restore" : "Archive"}
        </button>
        <button className="w-btn w-btn-primary" disabled={disabled || conflict}>
          {creating ? "Create & file task" : "Save task"}
        </button>
      </div>
    </form>
  );
}
