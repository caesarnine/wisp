import { managerRole } from "./model";
import { defaultLimits, Limits } from "./Limits";
import { EnvironmentField, environmentChoice } from "./EnvironmentField";
import { useState } from "react";
import { Bot, Compass, Feather, FolderGit2, Hexagon, Leaf, Orbit, Sprout, Waves, X } from "lucide-react";
import { useStore } from "../store";
import { useWork, type Panel } from "./context";
import { useLaunch } from "./Launch";
import { useRecipients } from "./recipients";
import { blankProject } from "./Projects";
import {
  AgentOptions,
  emptyChoice,
  FolderPicker,
  HostPicker,
  useChoice,
  type Destination,
} from "./WorkspacePicker";
import { rememberCoordinator } from "./Leads";
import type { ResourceRef, EnvironmentRef } from "./model";

export const portraits = [Orbit, Sprout, Waves, Hexagon, Feather, Compass, Bot, Leaf];
export function Portrait({ index = 0, size = 22 }: { index?: number; size?: number }) {
  const Glyph = portraits[index] || Orbit;
  return (
    <span aria-hidden className="manager-avatar" data-color={index} style={{ width: size, height: size }}>
      <Glyph size={Math.round(size * 0.69)} strokeWidth={1.9} />
    </span>
  );
}

export { managerRole } from "./model";

export function ManagerForm({ panel }: { panel: Extract<Panel, { kind: "manager" }> }) {
  const { sessions, hostPeers, setConnectModal } = useStore();
  const { projects, machines, launchHosts, readOnly, refresh, open, errors, groups } = useWork();
  const previous = (panel.previous && sessions.get(panel.previous)) || undefined;
  const previousRole = managerRole(previous && machines.get(previous.owner_node), previous);
  const initialProject = projects.find((p) =>
    panel.project
      ? (p.key || p.id) === panel.project
      : previousRole?.scope === "project:" + p.id && p.owner === previous?.owner_node
  );
  const [personal, setPersonal] = useState(!!(panel.personal || previousRole?.personal));
  const [chosen, choose] = useState(previous?.owner_node || initialProject?.owner || "");
  const node =
    chosen ||
    launchHosts.find((h) => h.is_local)?.endpoint_id ||
    launchHosts[0]?.endpoint_id ||
    hostPeers[0]?.endpoint_id ||
    "";
  const host = machines.get(node);
  const [projectId, setProject] = useState(initialProject?.id || "");
  const selected = !personal && projects.find((p) => p.id === projectId && p.owner === node);
  const [id] = useState(() => blankProject().id);
  const [name, rename] = useState(previousRole?.name || initialProject?.name || (personal ? "Atlas" : ""));
  const [purpose, describe] = useState("");
  const [instructions, instruct] = useState("");
  const [handoff, carry] = useState(true);
  const [inspect, restrict] = useState(false);
  const [avatar, icon] = useState(
    previousRole?.settings?.avatar ?? (personal ? 0 : 1 + (projects.length % 7))
  );
  const [supervisor, assign] = useState<ResourceRef | null>(previousRole?.settings?.supervisor || null);
  const { leads } = useRecipients(previous, false);
  const [choice, change] = useState(
    previous
      ? {
          driver: previous.driver,
          model: previous.model || "",
          effort: previous.effort || "",
          mode: previous.permission_mode || "",
        }
      : emptyChoice
  );
  const [limits, setLimits] = useState(previousRole?.settings?.limits || defaultLimits);
  // The old chat owns its files and unsent drafts. Launch the reviewed
  // environment again, even if its full catalog arrives after this dialog.
  const priorRun = previous && host?.executions?.[previous.session_id];
  const pinned = priorRun && priorRun.generation === previous?.generation ? priorRun.environment : undefined;
  const [selectedEnvironment, setEnvironment] = useState<EnvironmentRef | null>();
  const environment = selectedEnvironment === undefined ? pinned : selectedEnvironment || undefined;
  const recipe = host?.environments?.items.find(
    (e) => e.id === environment?.id && e.revision === environment?.revision
  );
  const configuration = recipe ? environmentChoice(recipe) : choice;
  const { agent, mode } = useChoice(node, configuration, selected ? selected.driver : undefined);
  const [folder, pick] = useState<Destination | undefined>(() => {
    if (!previous || pinned) return;
    const current = groups
      .get(previous.thread_id)
      ?.workspaces.find((w) => w.node === node && w.path === previous.workspace_path);
    return current && !current.detached
      ? { node, path: current.isolated ? current.source : current.path, isolated: current.isolated }
      : undefined;
  });
  const [picking, browse] = useState(false);
  const [busy, wait] = useState(false);
  const [error, fail] = useState("");
  const directory = host?.addresses;
  const version = directory?.revision;
  const [base, pin] = useState<{ host: string; version: number; projects: number }>();
  const catalog = host?.projects;
  const stale =
    !!base && base.host === node && (version !== base.version || catalog?.revision !== base.projects);
  const blocked =
    !host ||
    errors.has(node) ||
    (host.work_version || 0) < 14 ||
    !host.access?.manage ||
    !host.access?.workspace ||
    !host.access?.spawn ||
    !host.access?.prompt ||
    readOnly(node);
  const request = useLaunch("manager." + (panel.previous || panel.project || "new"), () => {
    if (personal) rememberCoordinator(node);
  });
  const missing = (!!panel.previous && !previousRole) || (!!projectId && !personal && !selected);
  const duplicate =
    !previous &&
    (personal
      ? !!directory?.leads.personal
      : !selected && catalog?.items.some((p) => p.name.toLowerCase() === name.trim().toLowerCase()));
  const disabled =
    missing ||
    blocked ||
    busy ||
    (!!environment && (!recipe || (recipe.requires_commands && !host?.can_run))) ||
    !agent ||
    !name.trim() ||
    !!duplicate ||
    stale;
  if (request.notice) return <div className="w-work-body">{request.notice}</div>;
  if (picking)
    return (
      <div className="w-work-body">
        <FolderPicker
          initial={node}
          existing={folder}
          fixedHost
          forAgent
          suggestions={selected ? selected.folders : undefined}
          onBack={() => browse(false)}
          onPick={(d) => {
            pick(d);
            browse(false);
          }}
        />
      </div>
    );
  const remember = () => {
    if (!base && version != null && catalog) pin({ host: node, version, projects: catalog.revision });
  };
  async function submit() {
    if (disabled || !catalog || version == null || !agent) return;
    wait(true);
    fail("");
    try {
      await request.launch(node, {
        title: name.trim(),
        ...(!personal
          ? {
              project: selected ? selected.name : name.trim(),
              project_node: node,
              project_id: selected ? selected.id : id,
            }
          : {}),
        driver: agent.name,
        model: configuration.model || null,
        effort: configuration.effort || null,
        permission_mode: mode,
        prompt: "",
        environment,
        folders: !environment && folder ? [folder] : [],
        lead: {
          expected: version,
          ...(previousRole
            ? { identity_id: previousRole.id }
            : { profile: { name: name.trim(), purpose, instructions } }),
        },
        manager: {
          catalog_revision: catalog.revision,
          previous: panel.previous,
          preferences: {
            avatar,
            supervisor,
            limits,
            environments: [
              ...(environment ? [{ node, id: environment.id }] : []),
              ...(previousRole?.settings?.environments || []).filter(
                (r) => r.node !== node || r.id !== environment?.id
              ),
            ],
          },
          create_project: !personal && !selected,
          handoff: !!previousRole && handoff,
          ...(!previousRole
            ? {
                coordination: {
                  read_projects: personal || inspect,
                  message: !inspect,
                  spawn: !inspect,
                  assign: !inspect,
                  control: !inspect,
                },
              }
            : {}),
        },
      });
    } catch (err) {
      fail((err as Error).message);
      await refresh(node);
    } finally {
      wait(false);
    }
  }
  return (
    <div className="w-work-body manager-form" onChangeCapture={remember}>
      {!previous && !panel.project && (
        <div className="lead-tabs">
          <button
            className="w-btn"
            aria-pressed={!personal}
            onClick={() => {
              setPersonal(false);
              restrict(false);
              icon(1 + (projects.length % 7));
              if (name === "Atlas") rename("");
            }}
          >
            Project Manager
          </button>
          <button
            className="w-btn"
            aria-pressed={personal}
            onClick={() => {
              setPersonal(true);
              assign(null);
              icon(0);
              if (!name) rename("Atlas");
            }}
          >
            Personal Manager
          </button>
        </div>
      )}
      <div className="manager-name">
        <Portrait index={avatar} size={38} />
        {previous ? (
          <div>
            <strong>{name}</strong>
            <p className="w-muted">New conversation on {host?.name}</p>
          </div>
        ) : (
          <label>
            Manager name
            <input
              className="w-input"
              autoFocus
              value={name}
              maxLength={100}
              placeholder={personal ? "Atlas" : "e.g. Payments"}
              onChange={(e) => rename(e.target.value)}
            />
          </label>
        )}
      </div>
      {!previous && (
        <label>
          Responsibility <span className="w-muted">Optional</span>
          <input
            className="w-input"
            placeholder={personal ? "Coordinate work across my projects" : "What should this Manager own?"}
            value={purpose}
            onChange={(e) => describe(e.target.value)}
            maxLength={500}
          />
        </label>
      )}
      {!previous && (
        <div className="manager-target">
          <HostPicker
            node={node}
            access="manage"
            disabled={!!initialProject}
            onChange={(next) => {
              pin(undefined);
              choose(next);
              change(emptyChoice);
              setEnvironment(undefined);
              pick(undefined);
              setProject("");
              fail("");
            }}
          />
          {!personal && (
            <label>
              Project
              <select
                className="w-input"
                value={projectId}
                disabled={!!panel.project}
                onChange={(e) => {
                  setProject(e.target.value);
                  if (!name) rename(catalog?.items.find((p) => p.id === e.target.value)?.name || "");
                }}
              >
                <option value="">New · {name.trim() || "Same name"}</option>
                {catalog?.items
                  .filter((p) => !directory?.leads["project:" + p.id])
                  .map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
              </select>
            </label>
          )}
        </div>
      )}
      {duplicate && (
        <p role="alert">
          {personal
            ? "This machine already has a personal Manager."
            : "A project with that name already exists. Choose it above or use another name."}
        </p>
      )}
      {missing && <p role="alert">This Manager or project is no longer available. Check its machine.</p>}
      {blocked ? (
        <p role="status">
          {errors.get(node) ||
            (host
              ? (host.work_version || 0) < 14
                ? "Update this machine to create Managers here."
                : "Manager setup requires control, workspace, prompt and spawn access."
              : "Checking machine access…")}
        </p>
      ) : (
        <>
          <EnvironmentField
            node={node}
            value={environment}
            onChange={(e) => setEnvironment(e ? { id: e.id, revision: e.revision } : null)}
          />
          {previous && recipe && (
            <p className="w-muted">
              {recipe.isolated && recipe.folder_count > 0 ? "Creates a fresh worktree. " : ""}
              {recipe.setup > 0 ? "Setup will run again. " : ""}
              Choose a one-off workspace to change providers or use different settings.
            </p>
          )}
          {previous && pinned && !environment && (
            <p className="w-muted">
              This conversation won’t use the previous environment’s setup, checks or credentials.
            </p>
          )}
          {!environment && (
            <div className="manager-folder">
              <button className="w-btn" onClick={() => browse(true)}>
                <FolderGit2 size={16} />
                {folder ? "Change folder" : "Choose folder"}
              </button>
              <span className="w-muted" title={folder?.path}>
                {folder
                  ? (folder.isolated ? "New worktree" : "Direct access") +
                    " · " +
                    folder.path.split("/").at(-1)
                  : "Scratch space"}
              </span>
              {folder && (
                <button className="nav-icon" aria-label="Use scratch" onClick={() => pick(undefined)}>
                  <X size={15} />
                </button>
              )}
            </div>
          )}
          {!environment && (
            <AgentOptions
              key={node}
              node={node}
              value={choice}
              onChange={change}
              preferred={selected ? selected.driver : undefined}
            />
          )}
          {(!agent || agent.name === "mock") && (
            <button
              className="w-btn"
              onClick={() => {
                open(null);
                setConnectModal({ tab: "agents" });
              }}
            >
              Set up an agent
            </button>
          )}
          {previous ? (
            <>
              <label className="w-work-check">
                <input type="checkbox" checked={handoff} onChange={(e) => carry(e.target.checked)} />
                <span>
                  Carry over a short handoff
                  <small className="block w-muted">
                    Includes the previous result, objective, decisions and next steps.
                  </small>
                </span>
              </label>
              <p className="w-muted">
                {previous.driver !== agent?.name && "Switching providers starts a new chat. "}
                {name} keeps its identity, instructions, knowledge and open work. Drafts and running turns
                stay in the earlier chat.
              </p>
            </>
          ) : (
            <>
              {personal && (
                <label className="w-work-check">
                  <input type="checkbox" checked={inspect} onChange={(e) => restrict(e.target.checked)} />
                  Inspect only across projects
                </label>
              )}
              <details className="manager-advanced">
                <summary>Avatar, instructions & access</summary>
                <div className="portrait-picker">
                  {portraits.map((_, i) => (
                    <button
                      key={i}
                      aria-label={"Avatar " + (i + 1)}
                      aria-pressed={avatar === i}
                      onClick={() => icon(i)}
                    >
                      <Portrait index={i} size={26} />
                    </button>
                  ))}
                </div>
                <label>
                  Standing instructions
                  <textarea
                    rows={3}
                    className="w-input"
                    value={instructions}
                    maxLength={4096}
                    onChange={(e) => instruct(e.target.value)}
                    placeholder="Preferences for every conversation"
                  />
                </label>
                {!personal && leads.length > 0 && (
                  <label>
                    Supervising Manager
                    <select
                      className="w-input"
                      value={supervisor ? supervisor.node + "/" + supervisor.id : ""}
                      onChange={(e) => {
                        const [node, id] = e.target.value.split("/");
                        assign(id ? { node, id } : null);
                      }}
                    >
                      <option value="">None</option>
                      {leads.map((l) => (
                        <option key={l.key} value={l.session.owner_node + "/" + l.address?.identity_id}>
                          {l.title}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
                <p className="w-muted">
                  {personal
                    ? "Can read authorized projects. "
                    : "History access starts within this project’s conversation. "}
                  {inspect
                    ? "Wisp messages and delegation are off."
                    : "Provider tools follow their own permission settings."}
                </p>
                {!inspect && <Limits value={limits} change={setLimits} />}
              </details>
            </>
          )}
        </>
      )}
      {error && <p role="alert">{error}</p>}
      {stale && (
        <button className="w-btn" onClick={() => pin(undefined)}>
          Directory changed · Review updated choices
        </button>
      )}
      <div className="dialog-actions">
        {!previous && (
          <button
            className="w-btn w-btn-ghost"
            disabled={!personal && !selected}
            onClick={() =>
              open({ kind: "lead", project: selected ? selected.key || selected.id : undefined, host: node })
            }
            title={!personal && !selected ? "Select an existing project first" : undefined}
          >
            Use existing agent
          </button>
        )}
        <button className="w-btn w-btn-primary" disabled={disabled} onClick={submit}>
          {busy ? "Creating…" : previous ? "Start new conversation" : "Create Manager"}
        </button>
      </div>
    </div>
  );
}
