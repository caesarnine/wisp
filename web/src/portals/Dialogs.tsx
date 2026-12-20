import { useEffect, useRef, useState } from "react";
import {
  ArrowLeft,
  ArrowUpRight,
  Check,
  ChevronRight,
  Files,
  Paperclip,
  Keyboard,
  LayoutPanelLeft,
  Link2,
  MessageCircle,
  Moon,
  Search,
  Server,
  Smartphone,
  Sun,
  Terminal,
  X,
} from "lucide-react";
import { formatRelativeTime, formatWorkspaceTail, getRecentFolders, pickDefaultDriver } from "../api";
import { useStore } from "../store";
import { useWork } from "../work/context";
import { usePortals } from "./context";
import { Evidence, QuestionSheet } from "./Question";
import { agentName, eligible, portalContext, shellTitle, type Panel } from "./model";
import { Avatar, PortalGlyph, Row, useSuggestion, readyDriver } from "./Shared";
import { PortalForm, PortalInspector, PortalList } from "./Inspector";

const titles = {
  lead: "Your lead",
  origin: "Where is the app running?",
  replace: "Replace attached context?",
  settings: "Wisp",
  add: "Add to chat",
  context: "Attached context",
  portals: "Portals",
  new: "New portal",
  detail: "Manage portal",
  service: "Service connection",
  app: "Local app",
  device: "Private preview",
  trace: "Latest activity",
  connect: "Connect a service",
  share: "Share an app",
  close: "Close portal?",
};

function LeadPicker() {
  const {
    hostPeers,
    getPeerDrivers,
    info,
    sessions,
    setConnectModal,
    draftsBySession,
    setSessionDraft,
    composerFiles,
    moveComposerFiles,
    activeSessionId,
    showToast,
    settings,
  } = useStore();
  const { lead, choose, start, open, panel } = usePortals();
  const from = panel?.kind === "lead" && panel.from;
  const suggested = useSuggestion();
  const [node, setNode] = useState(suggested.node);
  const [driver, setDriver] = useState(suggested.driver);
  const [path, setPath] = useState(suggested.path);
  const [isolate, setIsolate] = useState(settings.default_worktree);
  const [filter, setFilter] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const ready = (id: string) => getPeerDrivers(id).filter(readyDriver);
  const drivers = ready(node);
  const host = hostPeers.find((p) => p.endpoint_id === node);
  const options = [...sessions.values()]
    .filter((s) => eligible(s) && !s.parent_session_id)
    .sort((a, b) => b.updated_at_ms - a.updated_at_ms);
  const pick = async (id?: string) => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const draftKey = `welcome-${suggested.node}`;
      const welcome = !lead && !from && !activeSessionId;
      const draft = welcome && draftsBySession.get(draftKey);
      const session = id
        ? sessions.get(id)!
        : await start({ node, driver, path, isolate: driver !== "mock" && isolate });
      if (id) await choose(session);
      if (welcome && (draft || composerFiles.length)) {
        const existing = draftsBySession.get(session.session_id);
        if (draft) {
          setSessionDraft(session.session_id, existing ? existing + "\n\n" + draft : draft);
          setSessionDraft(draftKey, "", draft);
        }
        moveComposerFiles(composerFiles, session.session_id);
        if (existing) showToast("Added to the existing draft. Review it before sending.");
      }
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <p className="wc-hint">
        {from ? (
          <>
            Choose who to ask about <strong>{from.context.label}</strong>. You can review the message before
            sending.
          </>
        ) : (
          "Choose who gets your messages. Other sessions and open portals stay where they are."
        )}
      </p>
      {options.length > 0 && (
        <>
          <h3>Existing chats</h3>
          {options.length > 5 && (
            <input
              type="search"
              aria-label="Find a lead"
              value={filter}
              placeholder="Find a chat…"
              onChange={(e) => setFilter(e.target.value)}
            />
          )}
          <div className="wc-scroll">
            {options
              .filter((s) =>
                [s.title, s.driver, s.owner_name].join(" ").toLowerCase().includes(filter.toLowerCase()),
              )
              .map((s) => (
                <Row
                  key={s.session_id}
                  icon={<Avatar driver={s.driver} />}
                  title={`${agentName(s.driver)} @${s.owner_name}`}
                  detail={s.title}
                  current={lead?.session_id === s.session_id}
                  disabled={busy}
                  onClick={() => void pick(s.session_id)}
                />
              ))}
          </div>
        </>
      )}
      <h3>Start a new chat</h3>
      <form
        className="wc-fields"
        onSubmit={(e) => {
          e.preventDefault();
          void pick();
        }}
      >
        <div className="wc-split">
          <label>
            Machine
            <select
              value={node}
              onChange={(e) => {
                const id = e.target.value;
                const next = ready(id);
                setNode(id);
                setDriver(
                  next.some((d) => d.name === driver) ? driver : next.length ? pickDefaultDriver(next) : "",
                );
                setPath(id === info?.node_id ? (info?.cwd ?? ".") : ".");
              }}
            >
              {hostPeers.map((p) => (
                <option key={p.endpoint_id} value={p.endpoint_id} disabled={!p.online && !p.is_local}>
                  @{p.label}
                  {p.is_local || p.online ? "" : " · offline"}
                </option>
              ))}
            </select>
          </label>
          <label>
            Agent
            <select value={driver} onChange={(e) => setDriver(e.target.value)}>
              {!drivers.length && <option value="">None ready</option>}
              {drivers.map((d) => (
                <option key={d.name} value={d.name}>
                  {agentName(d.name)}
                </option>
              ))}
            </select>
          </label>
        </div>
        <label>
          Working folder
          <input
            list="wc-recent-paths"
            placeholder="Default folder"
            value={path === "." ? "" : path}
            onChange={(e) => setPath(e.target.value)}
          />
        </label>
        {host?.is_local && (
          <datalist id="wc-recent-paths">
            {getRecentFolders().map((dir) => (
              <option key={dir} value={dir} />
            ))}
          </datalist>
        )}
        {driver && driver !== "mock" && (
          <label className="wc-check">
            <input type="checkbox" checked={isolate} onChange={(e) => setIsolate(e.target.checked)} />
            Use an isolated Git worktree
          </label>
        )}
        <p className="wc-hint">
          {driver === "mock"
            ? "Demo uses Wisp’s built-in test driver. It can’t run agent tools."
            : !driver
              ? "Set up an agent on this machine first."
              : isolate
                ? "Starts from the last commit. Turn this off to work on local changes or an app you’re already running."
                : "The lead works directly in this folder. You can delegate other folders from chat."}
        </p>
        {error && (
          <p role="alert" className="wc-error">
            {error}
          </p>
        )}
        <div className="wc-buttons">
          <button
            type="button"
            className="wc-quiet"
            onClick={() => {
              open(null);
              setConnectModal({ tab: "agents" });
            }}
          >
            Set up agents
          </button>
          <button
            type="submit"
            className="wc-solid"
            disabled={busy || !driver || !host || (!host.online && !host.is_local)}
          >
            {busy ? "Starting…" : "Start chat"}
          </button>
        </div>
      </form>
    </>
  );
}

function More({ add }: { add: boolean }) {
  const { open, workspace, lead, portals, attach, filePicker, newShell, goSession } = usePortals();
  const { machines } = useWork();
  const { theme, toggleTheme, selectSession, setConnectModal, setActiveModal, toggleWorkbenchTab } =
    useStore();
  return (
    <>
      {add ? (
        <>
          <Row
            icon={<Paperclip size={17} />}
            title="Attach files"
            detail="Images, documents or data · up to 15 MB each"
            onClick={() => {
              open(null);
              filePicker.current?.click();
            }}
          />
          <Row
            icon={<PortalGlyph />}
            title="Open a portal"
            detail="Connect a service or preview an app"
            onClick={() => open({ kind: "new" })}
          />
          {lead && machines.get(lead.owner_node)?.can_terminal !== false && (
            <Row
              icon={<Terminal size={17} />}
              title={shellTitle(lead)}
              detail={"@" + lead.owner_name + " · " + formatWorkspaceTail(lead.workspace_path)}
              onClick={() => void newShell(lead)}
            />
          )}
          <Row
            icon={<Files size={17} />}
            title="Review changes"
            onClick={() => {
              open(null);
              toggleWorkbenchTab("diff");
            }}
          />
          {portals.length > 0 && <h3>Attach context</h3>}
          {portals.map((p) => (
            <Row
              key={p.id}
              title={p.name}
              icon={<Link2 size={16} />}
              detail={p.trace ? "Latest interaction" : "Connection details"}
              onClick={() => attach(portalContext(p, true))}
            />
          ))}
        </>
      ) : (
        <>
          <Row
            icon={<MessageCircle size={17} />}
            title="Choose lead"
            onClick={() => open({ kind: "lead" })}
          />
          {lead && (
            <Row
              icon={<Terminal size={17} />}
              title="Full session"
              detail="Model, permissions, terminal and changes"
              onClick={() => {
                open(null);
                goSession(lead, true);
              }}
            />
          )}
          <Row
            icon={<LayoutPanelLeft size={17} />}
            title="Open workspace"
            detail="Inbox, projects and machines"
            onClick={workspace}
          />
          <Row
            icon={<Server size={17} />}
            title="Connect machines"
            onClick={() => {
              open(null);
              setConnectModal({ tab: "machines" });
            }}
          />
          <Row
            icon={<Smartphone size={17} />}
            title="Pair a phone"
            onClick={() => {
              open(null);
              setConnectModal({ tab: "phone" });
            }}
          />
          <Row
            icon={theme === "light" ? <Moon size={17} /> : <Sun size={17} />}
            title={`Use ${theme === "light" ? "dark" : "light"} theme`}
            onClick={toggleTheme}
          />
          <Row
            icon={<Keyboard size={17} />}
            title="Keyboard shortcuts"
            onClick={() => {
              open(null);
              setActiveModal({ kind: "shortcuts" });
            }}
          />
        </>
      )}
    </>
  );
}

export function PortalDialogs() {
  const { panel, open, portals, attachment, detach, attach, openLocal } = usePortals();
  const { sessions, showToast } = useStore();
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    if (!panel || !ref.current) return;
    const node = ref.current;
    node.showModal();
    return () => node.close();
  }, [panel]);
  if (!panel) return null;
  if (panel.kind === "question")
    return <QuestionSheet question={panel.question} recipient={panel.recipient} />;
  const p = "id" in panel ? portals.find((item) => item.id === panel.id) : undefined;
  const title =
    panel.kind === "detail" && p
      ? p.name
      : panel.kind === "share" && p?.sharing
        ? "Change app port"
        : panel.kind === "share" && p?.operator_only
          ? "Resume preview"
          : titles[panel.kind];
  const previous: Panel = !p
    ? panel.kind === "new"
      ? { kind: "portals" }
      : null
    : panel.kind === "detail"
      ? { kind: "portals" }
      : { kind: "detail", id: p.id };
  const close = () => open(null);
  return (
    <dialog
      key={panel.kind}
      ref={ref}
      className="wc-dialog"
      aria-label={title}
      onCancel={close}
      onClick={(e) => {
        if (e.target === e.currentTarget) close();
      }}
    >
      <div className="wc-sheet">
        <header>
          {previous && (
            <button className="wc-icon" onClick={() => open(previous)} aria-label="Back">
              <ArrowLeft size={16} />
            </button>
          )}
          <h2>{title}</h2>
          <button className="wc-icon" aria-label="Close" onClick={close}>
            <X size={17} />
          </button>
        </header>
        <div className="wc-sheet-body">
          {panel.kind === "lead" ? (
            <LeadPicker />
          ) : panel.kind === "origin" ? (
            <>
              <p className="wc-hint">
                More than one machine could be serving localhost:{panel.port}. Choose which one to open.
              </p>
              {panel.options.map((choice) => (
                <Row
                  key={choice.node}
                  icon={<Server size={16} />}
                  title={choice.label}
                  detail={"@" + choice.host + " · :" + panel.port}
                  onClick={() => {
                    close();
                    if (sessions.get(choice.session)?.owner_node !== choice.node)
                      showToast("The session moved. Open its latest app link.");
                    else openLocal(choice.session, panel.uri, panel.beside);
                  }}
                />
              ))}
            </>
          ) : panel.kind === "settings" || panel.kind === "add" ? (
            <More add={panel.kind === "add"} />
          ) : panel.kind === "portals" ? (
            <PortalList />
          ) : panel.kind === "replace" ? (
            <>
              <p className="wc-hint">
                Your draft already includes <strong>{attachment?.label}</strong>. Replace it with the
                following context?
              </p>
              <Evidence context={panel.context} />
              <div className="wc-buttons">
                <button className="wc-quiet" onClick={close}>
                  Keep original
                </button>
                <button className="wc-solid" onClick={() => attach(panel.context, true)}>
                  Replace
                </button>
              </div>
            </>
          ) : panel.kind === "context" ? (
            <>
              <p className="wc-hint">This is included with your next message to the lead.</p>
              {attachment && <Evidence context={attachment} />}
              <div className="wc-buttons">
                <button
                  className="wc-quiet"
                  onClick={() => {
                    detach();
                    close();
                  }}
                >
                  Remove
                </button>
                <button className="wc-solid" onClick={close}>
                  <Check size={14} />
                  Done
                </button>
              </div>
            </>
          ) : panel.kind === "new" ? (
            <PortalForm name={panel.name} port={panel.port} sessionId={panel.sessionId} />
          ) : !p ? (
            <p className="wc-hint">This portal has ended.</p>
          ) : panel.kind === "share" || panel.kind === "connect" ? (
            <PortalForm portal={p} mode={panel.kind} />
          ) : (
            <PortalInspector portal={p} kind={panel.kind} />
          )}
        </div>
      </div>
    </dialog>
  );
}
