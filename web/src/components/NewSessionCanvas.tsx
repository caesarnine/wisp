import { EnvironmentField, environmentChoice } from "../work/EnvironmentField";
import type { EnvironmentRef } from "../work/model";
import { deviceState, tabState } from "../utils/storage";
import { launchChoice, readObjective, rememberAgent, rememberObjective } from "../work/objective";
import { finishLaunchContext, useLaunchContext } from "../work/launchContext";
import { isLocalhostOrigin } from "../api";
import { useBackLayer } from "../work/back";
import { useEffect, useRef, useState } from "react";
import {
  ArrowLeft,
  ArrowUp,
  ChevronDown,
  FolderGit2,
  FolderPlus,
  GitBranch,
  Paperclip,
  PanelLeft,
  Settings2,
  X,
} from "lucide-react";
import { approvalLabel, driverLabel, modelLabel } from "../work/ModelFields";
import { formatEffortLabel } from "../api";
import { useStore } from "../store";
import { useWork } from "../work/context";
import {
  AgentOptions,
  baseName,
  emptyChoice,
  FolderPicker,
  HostPicker,
  isReady,
  useChoice,
  type Destination,
} from "../work/WorkspacePicker";
import { useRecipients, type Recipient } from "../work/recipients";
import {
  assignment,
  basename,
  folderLabel,
  canShareFolders,
  validAddress,
  type Overview,
  type Checkout,
} from "../work/model";
import { uploadFiles } from "../utils/files";
import { useLaunch } from "../work/Launch";
import { draftFor } from "../work/drafts";
import { useLocalFiles } from "../work/localFiles";
import { FileChip } from "./DraftFiles";
import { WispLogo } from "./Icons";

export function objectiveTitle(text: string) {
  const line = text
    .trim()
    .split(/\r?\n/)[0]
    .replace(/^#+\s*/, "")
    .replace(/\s+/g, " ");
  return line.length > 60 ? line.slice(0, 58).replace(/\s+\S*$/, "") + "…" : line;
}

export function NewSessionCanvas({ mobile = false }: { mobile?: boolean }) {
  const {
    hostPeers,
    sessions,
    transport,
    spawnSession,
    setConnectModal,
    setMobileNewSheetOpen,
    selectSession,
    closeWorkbench,
    showToast,
    sidebarCollapsed,
    setSidebarCollapsed,
    settings,
    reloadControlPlane,
  } = useStore();
  const {
    newProject,
    newEnvironment,
    projects,
    machines,
    launchHosts: eligible,
    refresh,
    errors,
    readOnly,
  } = useWork();
  const [savedContext] = useState(readObjective);
  const [projectId, fileUnder] = useState(newProject || savedContext?.projectId || "");
  const lastStart = useRef(newProject);
  useEffect(() => {
    if (lastStart.current !== newProject) fileUnder(newProject);
    lastStart.current = newProject;
  }, [newProject]);
  const project = projects.find((p) => (p.key || p.id) === projectId);
  const [host, setHost] = useState(savedContext?.node || newEnvironment?.node || "");
  const [environment, setEnvironment] = useState<EnvironmentRef | undefined>(
    savedContext
      ? savedContext.environment
      : newEnvironment
        ? { id: newEnvironment.id, revision: newEnvironment.revision }
        : undefined
  );
  const launchFolder = useLaunchContext(!savedContext && !newProject && !newEnvironment);
  const preferred = launchFolder.local
    ? hostPeers.find((p) => p.is_local)?.endpoint_id
    : project?.host || deviceState.getItem("wisp.last-host");
  const node =
    host ||
    eligible.find((p) => p.endpoint_id === preferred)?.endpoint_id ||
    eligible.find((p) => p.drivers?.some((d) => d.name !== "mock" && isReady(d)))?.endpoint_id ||
    eligible[0]?.endpoint_id ||
    "";
  const peer = eligible.find((p) => p.endpoint_id === node);
  const machine = machines.get(node);
  const [intent, choose] = useState(savedContext?.choice || emptyChoice);
  const recipe = machine?.environments?.items.find(
    (item) => item.id === environment?.id && item.revision === environment?.revision
  );
  const { agent, mode } = useChoice(node, recipe ? environmentChoice(recipe) : intent, project?.driver);
  const choice = recipe
    ? environmentChoice(recipe)
    : agent
      ? launchChoice(node, agent, mode, intent.driver === agent.name ? intent : undefined)
      : intent;
  const [selected, attach] = useState<Destination[] | undefined>(savedContext?.folders);
  const suggested =
    peer?.is_local && isLocalhostOrigin() && transport.mode !== "iroh"
      ? launchFolder.explicit
        ? launchFolder.path
        : !mobile && !newProject
          ? machine?.launch_path
          : undefined
      : undefined;
  const defaults: Destination[] = suggested
    ? [{ node, path: suggested, isolated: settings.default_worktree }]
    : [];
  const folders = environment ? [] : (selected ?? defaults);
  const shared =
    folders[0] &&
    !folders[0].isolated &&
    [...sessions.values()].some(
      (s) => s.owner_node === folders[0].node && s.workspace_path === folders[0].path && !s.archived_at_ms
    );
  const [confirmedPath, confirmShared] = useState("");
  const directPath = shared ? JSON.stringify([node, folders[0].path]) : "";
  const [allowed, grant] = useState("");
  const label =
    peer?.label ||
    hostPeers.find((h) => h.endpoint_id === node)?.label ||
    (node === savedContext?.node ? savedContext?.host : undefined);
  const localExtras = folders.slice(1).filter((w) => w.node === node);
  const shareKey = JSON.stringify([agent?.name, mode, node, folders]);
  const share = !!canShareFolders(machine, agent?.name) && !!localExtras.length && allowed === shareKey;
  const [options, configure] = useState(false);
  const [picker, pick] = useState<boolean | Destination>(false);
  const existing = typeof picker === "object" ? picker : undefined;
  useBackLayer(
    !!picker || options,
    () => {
      if (picker) pick(false);
      else configure(false);
    },
    2
  );
  const [prompt, type] = useState(() => tabState.getItem("wisp.new-prompt") ?? "");
  const { files, updateFiles, ready, error: fileError } = useLocalFiles("new");
  const launchRequest = useLaunch("new", (saved) => {
    if (saved) {
      finishLaunchContext();
      rememberObjective();
      updateFiles(() => []);
      try {
        tabState.removeItem("wisp.new-prompt");
      } catch {
        /* session storage is optional */
      }
    }
  });
  const [busy, status] = useState("");
  const [error, fail] = useState("");
  const field = useRef<HTMLTextAreaElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const sending = useRef(false);
  useEffect(() => {
    try {
      tabState.setItem("wisp.new-prompt", prompt);
    } catch {
      /* private browsing */
    }
  }, [prompt]);
  const editing = !!(prompt || files.length);
  const folderKey = JSON.stringify(folders);
  useEffect(() => {
    if (!ready || busy || launchRequest.pending || launchFolder.pending) return;
    if (!editing) {
      rememberObjective();
      return;
    }
    if (!node || !agent || !machine || !peer) return;
    // Bind an in-progress draft to its displayed destination. Never fall
    // back to another machine or driver in the middle of writing.
    if (!host) setHost(node);
    if (!intent.driver) choose(choice);
    if (!selected) attach(folders);
    rememberObjective({ node, host: label, folders, choice, projectId, environment });
  }, [
    ready,
    busy,
    launchRequest.pending,
    launchFolder.pending,
    editing,
    node,
    agent,
    machine,
    peer,
    host,
    intent.driver,
    choice.driver,
    choice.model,
    choice.effort,
    choice.mode,
    folderKey,
    environment,
    projectId,
  ]);
  useEffect(() => {
    if (!picker && !mobile && !document.querySelector("dialog[open]"))
      field.current?.focus({ preventScroll: true });
  }, [picker, mobile]);
  const addFiles = (items: FileList) => {
    if ([...items].some((f) => f.size > 15 * 1024 * 1024)) {
      fail("Choose files up to 15 MiB each.");
      return;
    }
    if (files.length + items.length > 12) {
      fail("Attach up to 12 files per prompt.");
      return;
    }
    const added = [...items].map((file) => ({ id: Math.random().toString(36), file }));
    updateFiles((old) => [...old, ...added]);
    fail("");
  };
  const [dismissed, dismiss] = useState(false);
  const [highlight, highlightRow] = useState(0);
  const mention = !dismissed && prompt.match(/^\s*@([^\s]*)(?:\s+([\s\S]*))?$/);
  const { leads, others } = useRecipients(undefined, !!mention);
  const lead =
    project &&
    leads.find((t) => t.session.owner_node === project.owner && t.address?.scope === "project:" + project.id);
  const matches = mention
    ? [...leads, ...others]
        .filter((t) => t.title.toLowerCase().includes(mention[1].toLowerCase()))
        .slice(0, 6)
    : [];
  const highlighted = Math.min(highlight, matches.length - 1);

  // A typed @name is never permission to start a new process. Resolve a
  // concrete conversation and move only the text, leaving Send to the user.
  async function continueWith(target: Recipient) {
    if (sending.current || !ready || launchRequest.pending) return;
    const s = target.session;
    const node = s.owner_node;
    const text = mention ? mention[2] || "" : prompt;
    sending.current = true;
    status("Checking…");
    fail("");
    try {
      if (files.length)
        throw Error("This task has attachments. Keep them here or remove them before moving the text.");
      if (readOnly(node) || errors.has(node))
        throw Error("Reconnect to " + s.owner_name + " with prompt access first.");
      const host = await transport.work<Overview>(node, { op: "overview" });
      if (host.access?.prompt === false || host.tasks[s.thread_id]?.archived)
        throw Error("This conversation can’t receive a message.");
      if (target.address && !validAddress(s.session_id, target.address, host)) {
        await refresh(node);
        throw Error("This lead changed. Review the new destination first.");
      }
      if (text.trim()) {
        const buffer = draftFor(transport, node, s.session_id, "agent", (host.work_version || 0) >= 2);
        await buffer.sync();
        const { value, conflict, outbox, error, sending } = buffer.snapshot();
        if (
          conflict ||
          outbox ||
          error ||
          sending ||
          value.address ||
          value.comments.length ||
          value.attachments.length ||
          value.text.trim()
        )
          throw Error("There’s already a draft in " + target.title + ". Your new text is still here.");
        if (!buffer.edit({ text }) || !(await buffer.flush()))
          throw Error("Couldn’t confirm the draft. Check the conversation before retrying.");
      }
      type("");
      rememberObjective();
      finishLaunchContext();
      tabState.removeItem("wisp.new-prompt");
      closeWorkbench();
      setMobileNewSheetOpen(false);
      await selectSession(s.session_id);
      if (text.trim())
        showToast("Draft ready for " + (target.address?.name || s.title) + " · Review before sending");
    } catch (err) {
      fail((err as Error).message);
    } finally {
      sending.current = false;
      status("");
    }
  }
  const restrictedModel = !!(
    agent &&
    choice.model &&
    !agent.supports_custom_model &&
    !agent.models?.some((model) => model.id === choice.model)
  );
  const canLaunch =
    !restrictedModel &&
    !mention &&
    ready &&
    !launchFolder.pending &&
    (!environment || (recipe && machine?.access?.manage && (!recipe.requires_commands || machine.can_run))) &&
    (!shared || confirmedPath === directPath) &&
    peer &&
    agent &&
    machine &&
    (!projectId || project) &&
    (machine.work_version || (folders.length === 1 && folders[0].node === node && !folders[0].base)) &&
    !errors.has(node) &&
    machine.access?.prompt !== false &&
    (!folders.length || machine.access?.workspace !== false) &&
    !launchRequest.pending &&
    (!!prompt.trim() || files.length) &&
    !busy;
  const launch = async () => {
    if (sending.current || busy || launchRequest.pending) return;
    if (!canLaunch || !agent) {
      // Enter can arrive while IndexedDB is restoring files or a peer
      // is connecting. Never send later with unreviewed attachments.
      if (prompt.trim() || files.length)
        showToast(
          !ready || launchFolder.pending || !machine
            ? "Still loading your workspace and draft. Review them, then send again."
            : "Check the selected agent and workspace before sending."
        );
      return;
    }
    sending.current = true;
    fail("");
    const text = prompt.trim() || "Review the attached " + (files.length > 1 ? "files" : "file");
    const title = objectiveTitle(text) || files[0]?.file.name || "New task";
    const [first, ...extra] = folders;
    try {
      status(files.length ? "Attaching…" : "Starting…");
      const attachments = await uploadFiles(transport, node, files);
      status("Starting…");
      if ((machine.work_version || 0) >= 7) {
        if (!recipe) rememberAgent(node, choice);
        await launchRequest.launch(node, {
          title,
          environment,
          driver: agent.name,
          model: choice.model || null,
          effort: choice.effort || null,
          permission_mode: mode,
          folders,
          share_writes: share,
          prompt: text,
          attachments,
          ...assignment(project),
        });
        return;
      }
      // Older peers lack launch receipts and may not support extra folders.
      const created = await spawnSession({
        node_id: node,
        driver: agent.name,
        model: choice.model || null,
        effort: choice.effort || null,
        permission_mode: mode,
        title,
        workspace: { path: first?.path ?? "" },
        branch: first?.branch,
        isolate_worktree: first?.isolated ?? false,
      });
      const draft = draftFor(transport, node, created.session_id, "agent", (machine?.work_version ?? 0) >= 2);
      draft.edit({ text, attachments });
      const firstTurn = share ? null : draft.send(text, "follow_up");
      updateFiles(() => []);
      tabState.removeItem("wisp.new-prompt");
      setMobileNewSheetOpen(false);
      rememberAgent(node, choice);
      finishLaunchContext();
      rememberObjective();
      // From here on recovery must target this session. Never create another
      // task in response to an ambiguous acknowledgement.
      const warnings: string[] = [];
      try {
        await transport.work(node, {
          op: "save_task",
          session_id: created.session_id,
          task: {
            title,
            objective: text.slice(0, 6500),
            ...assignment(project),
          },
        });
      } catch (err) {
        warnings.push("Brief not saved. " + (err as Error).message);
      }
      const additional: string[] = [];
      for (const folder of extra) {
        try {
          const link = await transport.work<Checkout>(folder.node, {
            op: "attach",
            thread_id: created.thread_id,
            path: folder.path,
            isolated: folder.isolated,
            branch: folder.branch,
            base: folder.base,
          });
          if (folder.node === node) additional.push(link.id);
          void refresh(folder.node);
        } catch (err) {
          warnings.push(basename(folder.path) + " not attached. " + (err as Error).message);
        }
      }
      if (share && localExtras.length === additional.length) {
        try {
          await transport.work(node, {
            op: "agent_workspaces",
            session_id: created.session_id,
            generation: created.generation,
            expected: 0,
            checkout_ids: additional,
            share_writes: true,
          });
          if (!(await draft.send(text, "follow_up")))
            warnings.push("Review the unsent message in the conversation.");
        } catch (err) {
          warnings.push("Review workspace access before sending the draft. " + (err as Error).message);
        }
      } else if (!firstTurn || !(await firstTurn)) warnings.push("Review the unsent message in the conversation.");
      void refresh(node);
      if (warnings.length) showToast(warnings.join(" "));
    } catch (err) {
      fail(
        (err as Error).message + ((machine.work_version || 0) >= 7 ? "" : " Check recent tasks before retrying.")
      );
      void reloadControlPlane();
    } finally {
      status("");
      sending.current = false;
    }
  };
  const head = (
    <header className="new-heading">
      {mobile ? (
        <button
          type="button"
          className="nav-icon"
          aria-label="Back to tasks"
          onClick={() => setMobileNewSheetOpen(false)}
        >
          <ArrowLeft size={20} />
        </button>
      ) : (
        sidebarCollapsed && (
          <button
            type="button"
            className="nav-icon"
            aria-label="Show sidebar"
            onClick={() => setSidebarCollapsed(false)}
          >
            <PanelLeft size={17} />
          </button>
        )
      )}
      {(mobile || sidebarCollapsed) && <strong>New task</strong>}
      {project && (
        <button type="button" className="w-btn w-btn-ghost" title="Remove project" onClick={() => fileUnder("")}>
          {project.label || project.name}
          <X size={14} />
        </button>
      )}
    </header>
  );
  if (picker)
    return (
      <div className="new-picker">
        <FolderPicker
          forAgent={!folders.length || (!!existing && folders.length === 1)}
          initial={existing?.node || node}
          existing={existing}
          onBack={() => pick(false)}
          suggestions={project?.folders}
          onPick={(next) => {
            const match = existing || next;
            const index = folders.findIndex((f) => f.node === match.node && f.path === match.path);
            const updated =
              index < 0
                ? [...folders, next]
                : folders
                    .map((f, i) => (i === index ? next : f))
                    .filter((f) => f === next || f.node !== next.node || f.path !== next.path);
            const target = updated[0].node;
            setHost(target);
            if (target !== node) choose(emptyChoice);
            attach(updated);
            confirmShared("");
            pick(false);
          }}
        />
      </div>
    );
  return (
    <div className="new-page">
      {head}
      <div className="new-viewport">
        <section className="new-center">
          {!mobile && <WispLogo size={40} />}
          <h1>What are you working on?</h1>
          <p className="new-subtitle">
            {leads.length
              ? "Start a task or type @ to reach an existing agent."
              : "Ask a question, plan a feature or start coding."}
          </p>
          {lead && !mention && !launchRequest.pending && (
            <button
              type="button"
              disabled={!ready || !!busy}
              className="w-btn w-btn-sm continue-lead"
              onClick={() => void continueWith(lead)}
            >
              <span className="truncate">
                Continue with {lead.address?.name} · {lead.session.owner_name}
              </span>
            </button>
          )}
          {launchRequest.notice}
          <form
            inert={launchRequest.pending}
            className="objective"
            onSubmit={(e) => {
              e.preventDefault();
              void launch();
            }}
            onDragOver={(e) => e.preventDefault()}
            onDrop={(e) => {
              e.preventDefault();
              addFiles(e.dataTransfer.files);
            }}
          >
            <textarea
              autoFocus={!mobile}
              data-objective
              ref={field}
              aria-label="Objective"
              placeholder="Describe the task…"
              value={prompt}
              disabled={!!busy}
              onChange={(e) => {
                if (!e.target.value.trimStart().startsWith("@")) dismiss(false);
                highlightRow(0);
                type(e.target.value);
              }}
              onPaste={(e) => {
                if (e.clipboardData.files.length) {
                  e.preventDefault();
                  addFiles(e.clipboardData.files);
                }
              }}
              onKeyDown={(e) => {
                if (mention && !e.nativeEvent.isComposing && !e.shiftKey) {
                  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                    e.preventDefault();
                    if (matches.length)
                      highlightRow(
                        (highlighted + (e.key === "ArrowUp" ? -1 : 1) + matches.length) % matches.length
                      );
                    return;
                  }
                  if (e.key === "Escape") {
                    e.preventDefault();
                    e.stopPropagation();
                    dismiss(true);
                    return;
                  }
                  if (e.key === "Enter" && (!mobile || e.ctrlKey || e.metaKey)) {
                    e.preventDefault();
                    if (matches[highlighted]) void continueWith(matches[highlighted]);
                    return;
                  }
                }
                if (
                  e.key === "Enter" &&
                  !e.nativeEvent.isComposing &&
                  !e.shiftKey &&
                  (!mobile || e.ctrlKey || e.metaKey)
                ) {
                  e.preventDefault();
                  void launch();
                }
              }}
            />
            {mention && (
              <div className="existing-agents">
                <span className="task-sub">
                  {matches.length ? "Open an existing conversation · Draft text only" : "No matching agents"}
                </span>
                {matches.map((t, i) => (
                  <button
                    key={t.key}
                    type="button"
                    className="w-work-row"
                    data-highlighted={i === highlighted}
                    disabled={!ready || !!busy}
                    onClick={() => void continueWith(t)}
                  >
                    <span className="truncate">{t.title}</span>
                    <span className="task-sub">{t.session.driver}</span>
                  </button>
                ))}
                <button
                  type="button"
                  className="w-btn w-btn-sm w-btn-ghost"
                  onClick={() => {
                    dismiss(true);
                    field.current?.focus();
                  }}
                >
                  Keep as new task
                </button>
              </div>
            )}
            {!!files.length && (
              <div className="draft-files">
                {files.map(({ id, file }) => (
                  <FileChip
                    key={id}
                    busy={!!busy}
                    file={file}
                    remove={() => updateFiles((old) => old.filter((f) => f.id !== id))}
                  />
                ))}
              </div>
            )}
            {!!folders.length && (
              <div className="new-folders">
                {folders.map((f) => {
                  const name = folderLabel(
                    f.path,
                    folders.filter((w) => w.node === f.node).map((w) => w.path)
                  );
                  const machine = hostPeers.find((p) => p.endpoint_id === f.node)?.label;
                  return (
                    <div key={f.node + f.path} title={f.path}>
                      <button
                        type="button"
                        className="new-folder-path"
                        onClick={() => pick(f)}
                      >
                        <span className="sr-only">Edit workspace </span>
                        {f.isolated ? <GitBranch size={14} /> : <FolderGit2 size={14} />}
                        <span className="truncate">{name}</span>
                        <small className="truncate">
                          {machine} · {f.isolated ? f.branch || "Worktree" : "Shared"}
                          {f.base && " from " + baseName(f.base)}
                        </small>
                        <ChevronDown size={13} />
                      </button>
                      <button
                        type="button"
                        className="nav-icon"
                        aria-label={"Remove " + name}
                        onClick={() => {
                          const remaining = folders.filter((item) => item !== f);
                          attach(remaining);
                          confirmShared("");
                          if (remaining.length && remaining[0].node !== node) {
                            setHost(remaining[0].node);
                            choose(emptyChoice);
                          }
                        }}
                      >
                        <X size={14} />
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
            {shared && (
              <div className="new-extra">
                <label className="w-work-check">
                  <input
                    type="checkbox"
                    checked={confirmedPath === directPath}
                    onChange={(e) => confirmShared(e.target.checked ? directPath : "")}
                  />
                  Another agent uses this checkout. Allow shared edits in {basename(folders[0].path)} on {label}.
                </label>
              </div>
            )}
            {folders.length > 1 && (
              <div className="new-extra">
                {canShareFolders(machine, agent?.name) && localExtras.length > 0 && (
                  <label className="w-work-check">
                    <input
                      type="checkbox"
                      checked={share}
                      onChange={(e) => grant(e.target.checked ? shareKey : "")}
                    />
                    Allow {agent?.name} to work in all {localExtras.length + 1} folders on {peer?.label}, including
                    shared edits
                  </label>
                )}
                {(!share || folders.length > localExtras.length + 1) && (
                  <p className="task-sub">
                    {share
                      ? "Other hosts need linked agents."
                      : "The agent starts in the first folder. Add linked agents for the others in Overview."}
                  </p>
                )}
              </div>
            )}
            <div className="objective-toolbar">
              <input
                type="file"
                aria-label="Choose files"
                multiple
                hidden
                ref={input}
                onChange={(e) => {
                  if (e.target.files?.length) addFiles(e.target.files);
                  e.target.value = "";
                }}
              />
              <button
                type="button"
                title="Attach image or file"
                aria-label="Attach image or file"
                className="nav-icon"
                onClick={() => input.current?.click()}
              >
                <Paperclip size={17} />
              </button>
              {!environment && (
                <button
                  type="button"
                  className="w-btn w-btn-ghost"
                  onClick={() => pick(true)}
                  disabled={
                    !!environment ||
                    !peer ||
                    launchFolder.pending ||
                    (!!machine && !machine.work_version && folders.length > 0)
                  }
                >
                  <FolderPlus size={16} />
                  Add workspace
                </button>
              )}
              <span className="flex-1" />
              <button
                type="submit"
                className="w-btn w-btn-primary start-task"
                aria-label={
                  mobile
                    ? "Send objective"
                    : "Send objective · " +
                      (busy || (agent?.name === "mock" ? "Run simulator" : "Start task"))
                }
                disabled={!canLaunch}
              >
                {busy || (!mobile && (agent?.name === "mock" ? "Run simulator" : "Start task"))}
                <ArrowUp size={17} />
              </button>
            </div>
          </form>
          {environment && !options && (
            <div className="active-recipe">
              <EnvironmentField
                node={node}
                value={environment}
                onChange={(e) => {
                  setEnvironment(e && { id: e.id, revision: e.revision });
                  choose(emptyChoice);
                  attach([]);
                }}
              />
            </div>
          )}
          {restrictedModel && (
            <div className="model-warning" role="alert">
              {choice.model} is no longer offered on this machine.{" "}
              {recipe ? "Update the environment or choose another one." : "Choose a model in Agent settings."}
            </div>
          )}
          <div className="new-controls" inert={launchRequest.pending}>
            <button
              type="button"
              className="w-btn w-btn-ghost agent-settings-toggle"
              aria-expanded={options}
              onClick={() => configure(!options)}
            >
              <Settings2 size={15} />
              <span className="sr-only">Agent settings · </span>
              <span className="truncate">{agent ? driverLabel(agent.name) : "Choose agent"}</span>
              <span className="truncate w-muted">· {label || "No machine"}</span>
              {agent && (
                <span className="truncate">
                  · {modelLabel(agent, choice.model)}
                  {choice.effort && " · " + formatEffortLabel(choice.effort)}
                </span>
              )}
              <span className="w-muted">· {approvalLabel(agent?.name, mode)}</span>
              <ChevronDown size={13} />
            </button>
            {!environment && !mobile && !options && folders.length < 2 && machine?.work_version && (
              <span className="task-sub">
                {folders.length ? "First workspace starts the agent" : "Private scratch folder"}
              </span>
            )}
          </div>
          {options && (
            <div className="w-work-body launch-settings">
              <HostPicker
                node={node}
                onChange={(v) => {
                  setHost(v);
                  setEnvironment(undefined);
                  choose(emptyChoice);
                  attach([]);
                }}
              />
              {folders.length > 0 && (
                <p className="task-sub">Changing the machine clears this workspace selection.</p>
              )}
              <EnvironmentField
                node={node}
                value={environment}
                allowEmpty
                onChange={(e) => {
                  setHost(node);
                  setEnvironment(e && { id: e.id, revision: e.revision });
                  choose(emptyChoice);
                  attach([]);
                }}
              />
              {!environment && (
                <AgentOptions node={node} value={choice} onChange={choose} preferred={project?.driver} />
              )}
              {projects.length > 0 && (
                <label>
                  Project
                  <select
                    aria-label="Project"
                    className="w-input"
                    value={projectId}
                    onChange={(e) => fileUnder(e.target.value)}
                  >
                    <option value="">Unfiled</option>
                    {projects.map((p) => (
                      <option value={p.key || p.id} key={p.key || p.id}>
                        {p.label || p.name}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              <button type="button" className="w-btn" onClick={() => configure(false)}>
                Done
              </button>
            </div>
          )}
          {launchFolder.pending && <p role="status">Opening the checkout from your terminal…</p>}
          {launchFolder.error && !selected && <p role="alert">{launchFolder.error}</p>}
          {!!projectId && !project && (
            <p role="status">
              Waiting for the selected project.
              <button type="button" className="w-btn" onClick={() => fileUnder("")}>
                Start unfiled
              </button>
            </p>
          )}
          {project?.instructions && (
            <button
              type="button"
              className="w-work-row"
              onClick={() => type(prompt + "\n\n" + project.instructions)}
            >
              <strong>Use instructions from {project.label || project.name}</strong>
              <p>{project.instructions}</p>
            </button>
          )}
          {machine?.access?.prompt === false && (
            <p role="alert">Prompt access is disabled on {peer?.label}. Choose another machine.</p>
          )}
          {machine && !!folders.length && machine.access?.workspace === false && (
            <p role="alert">Workspace access is disabled. Remove the workspace or choose another machine.</p>
          )}
          {machine && !machine.work_version && (
            <p role="status">
              {folders.length === 1
                ? "This host supports one folder per agent. If interrupted, check Recent before retrying."
                : "Choose one known folder. Update Wisp on " + label + " to start without a folder."}
            </p>
          )}
          {fileError && !!files.length && <p role="alert">{fileError}</p>}
          {error && <p role="alert">{error}</p>}
          {errors.has(node) && (
            <div className="space-y-2">
              <p role="alert">
                {editing && "Unsent. "}
                {errors.get(node)}
              </p>
              <button className="w-btn" onClick={() => refresh(node)}>
                Reconnect
              </button>
              {!peer && eligible.length > 0 && !options && (
                <button type="button" className="w-btn" onClick={() => configure(true)}>
                  Choose machine
                </button>
              )}
            </div>
          )}
          {(!agent || agent.name === "mock") && !!peer && (
            <div className="setup-help">
              <span>
                {agent
                  ? "Simulator selected. No provider will receive this task."
                  : "Choose an available agent in Agent settings."}
              </span>
              <button type="button" onClick={() => setConnectModal({ tab: "agents" })}>
                Set up an agent
              </button>
            </div>
          )}
          {!peer && !errors.has(node) && (!!hostPeers.length || !!host) && (
            <p role="status">
              {host
                ? "This machine is unavailable for new agents."
                : "Connect to a machine with permission to start agents."}
              {eligible.length > 0 && !options && (
                <button type="button" className="w-btn" onClick={() => configure(true)}>
                  Choose machine
                </button>
              )}
            </p>
          )}
        </section>
      </div>
    </div>
  );
}
