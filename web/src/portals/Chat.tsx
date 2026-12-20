import React, { useRef, useState } from "react";
import {
  ArrowUp,
  ArrowUpRight,
  BellDot,
  ChevronDown,
  ChevronRight,
  Folder,
  Loader2,
  Globe,
  Maximize2,
  Terminal,
  Smartphone,
  Paperclip,
} from "lucide-react";
import { formatRelativeTime, formatRepoName, formatWorkspaceTail } from "../api";
import { Composer } from "../components/Composer";
import { DropHint, FileChip, FileInput, useFileDrop } from "../components/DraftFiles";
import { WispLogo } from "../components/Icons";
import { Timeline } from "../components/Timeline";
import { useStore } from "../store";
import { reviewLabel } from "../work/model";
import { useWork } from "../work/context";
import { usePortals } from "./context";
import { agentName, eligible } from "./model";
import {
  Avatar,
  BackButton,
  ChatReturn,
  FolderChoice,
  needsRepository,
  JumpButton,
  PortalGlyph,
  Row,
  useSuggestion,
} from "./Shared";

function DirectHeader({ mobile }: { mobile: boolean }) {
  const { activeSession: s, toggleWorkbenchTab } = useStore();
  const { goSession } = usePortals();
  if (!s) return null;
  return (
    <header className="wc-header wl-direct safe-top">
      <ChatReturn compact={mobile} />
      <i className="wc-divider" />
      <div className="wl-recipient">
        <strong>{s.title}</strong>
        <small title={s.workspace_path}>
          {agentName(s.driver)} @{s.owner_name} ·{" "}
          {formatRepoName(s.workspace_path, s.repo_url) || formatWorkspaceTail(s.workspace_path)}
        </small>
      </div>
      <div className="wc-header-tools">
        {!mobile && (
          <button
            className="wc-icon"
            title="Toggle Port Preview"
            aria-label="Preview an app"
            onClick={() => toggleWorkbenchTab("preview")}
          >
            <Globe size={16} />
          </button>
        )}
        <button
          className="wc-icon"
          title="Open full session"
          aria-label="Open full session"
          onClick={() => goSession(s, true)}
        >
          <Maximize2 size={15} />
        </button>
        <JumpButton compact />
      </div>
    </header>
  );
}

function Header() {
  const { lead, open, preview, show, terminal, layout, focus, trail } = usePortals();
  const suggestion = useSuggestion();
  const driver = lead?.driver || suggestion.driver;
  const host = lead?.owner_name || suggestion.host;
  return (
    <header className="wc-header safe-top">
      {trail.previous && layout.front === "work" && <BackButton />}
      <button className="wc-brand" onClick={() => open({ kind: "settings" })} aria-label="Wisp menu">
        <WispLogo size={23} />
        <span>wisp</span>
      </button>
      <i className="wc-divider" />
      <button
        type="button"
        className="wc-lead"
        onClick={() => open({ kind: "lead" })}
        aria-label="Choose lead"
        aria-live="polite"
        title={lead?.title ?? "Choose your lead"}
      >
        {driver && <Avatar driver={driver} />}
        <strong>{driver ? agentName(driver) : "Choose lead"}</strong>
        {host && <span>@{host}</span>}
        <ChevronDown size={14} />
      </button>
      <div className="wc-header-tools">
        {preview && layout.main !== "app" && trail.previous !== "portal:" + preview.id && (
          <button
            className={"wc-quiet wc-resume" + (layout.side === "app" ? " wl-on-small" : "")}
            onClick={() => show(preview)}
            aria-label="Return to preview"
          >
            <Smartphone size={15} />
            <span>{preview.name}</span>
          </button>
        )}
        {terminal && layout.side === "terminal" && (
          <button
            className="wc-quiet wc-resume wl-on-small"
            onClick={() => focus("terminal")}
            aria-label="Return to terminal"
          >
            <Terminal size={16} />
          </button>
        )}
        <JumpButton />
      </div>
    </header>
  );
}

function Welcome({ mobile }: { mobile: boolean }) {
  const {
    sessions,
    setPaletteOpen,
    sessionsLoaded,
    setConnectModal,
    draftsBySession,
    setSessionDraft,
    composerFiles,
    addComposerFiles,
    removeComposerFile,
  } = useStore();
  const { start, creating, open, goSession } = usePortals();
  const { groups } = useWork();
  const suggestion = useSuggestion();
  const recents = [...sessions.values()]
    .filter((s) => eligible(s) && !s.parent_session_id)
    .sort((a, b) => b.updated_at_ms - a.updated_at_ms)
    .slice(0, 3);
  const key = `welcome-${suggestion.node}`;
  const draft = draftsBySession.get(key) ?? "";
  const form = useRef<HTMLFormElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const dragOver = useFileDrop(field, key, creating || !sessionsLoaded);
  const ready = !!(draft.trim() || composerFiles.length) && !creating;
  const [error, setError] = useState("");
  const chooseFolder = suggestion.isolate && needsRepository(error);
  const submit = async (e?: React.FormEvent, useFolder = false) => {
    e?.preventDefault();
    if (!ready || (chooseFolder && !useFolder)) return;
    if (!suggestion.driver) {
      open({ kind: "lead" });
      return;
    }
    setError("");
    try {
      await start(
        { ...suggestion, isolate: suggestion.isolate && !useFolder },
        { text: draft, files: composerFiles },
      );
      setSessionDraft(key, "", draft);
    } catch (err) {
      setError((err as Error).message);
    }
  };
  return (
    <div className="wc-welcome">
      <div className="wc-welcome-inner">
        <div className="wc-orbits" aria-hidden="true">
          <PortalGlyph size={48} />
        </div>
        <h1>What are we working on?</h1>
        <form ref={form} className="wc-start-box" onSubmit={submit}>
          <FileInput picker={picker} />
          {dragOver && <DropHint />}
          {!!composerFiles.length && (
            <div className="wi-files flex items-center gap-1.5 flex-wrap mb-2">
              {composerFiles.map(({ id, file }) => (
                <FileChip key={id} file={file} busy={creating} remove={() => removeComposerFile(id)} />
              ))}
            </div>
          )}
          <textarea
            ref={field}
            rows={2}
            onPaste={(e) => {
              const files = Array.from(e.clipboardData.files);
              if (files.length) {
                e.preventDefault();
                addComposerFiles(files);
              }
            }}
            aria-label="Message your lead"
            value={draft}
            disabled={creating}
            placeholder={suggestion.driver ? `Message ${agentName(suggestion.driver)}…` : "Ask your lead…"}
            onChange={(e) => {
              setSessionDraft(key, e.target.value);
              e.currentTarget.style.height = "auto";
              e.currentTarget.style.height = `${Math.min(192, e.currentTarget.scrollHeight)}px`;
            }}
            onKeyDown={(e) => {
              if (!mobile && e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                form.current?.requestSubmit();
              }
            }}
          />
          <div className="wc-foot">
            <button
              className="wc-icon"
              type="button"
              title="Attach files"
              aria-label="Attach files"
              disabled={creating}
              onClick={() => picker.current?.click()}
            >
              <Paperclip size={16} />
            </button>
            <button
              type="button"
              className="wc-quiet wc-picker"
              onClick={() => open({ kind: "lead" })}
              title="Choose a lead and workspace"
            >
              <Folder size={15} />
              <span>
                {suggestion.driver
                  ? suggestion.path === "."
                    ? "Default folder"
                    : formatWorkspaceTail(suggestion.path)
                  : "Choose a lead"}
                {suggestion.driver && suggestion.isolate && " · Worktree"}
              </span>
              <ChevronDown size={13} />
            </button>
            <button
              className="wc-send"
              type="submit"
              disabled={!ready || chooseFolder}
              aria-label="Send message"
            >
              {creating ? <Loader2 size={16} className="w-spin" /> : <ArrowUp size={18} />}
            </button>
          </div>
        </form>
        {chooseFolder ? (
          <FolderChoice
            host={suggestion.host}
            path={suggestion.path}
            choose={() => open({ kind: "lead" })}
            send={() => void submit(undefined, true)}
            disabled={!ready}
          />
        ) : (
          error && (
            <p className="wc-error" role="alert">
              {error}
            </p>
          )
        )}
        <div className="wc-start-actions">
          <button type="button" className="wc-quiet" onClick={() => open({ kind: "new" })}>
            <PortalGlyph size={16} />
            Open a portal
          </button>
          <button type="button" className="wc-quiet" onClick={() => setConnectModal({ tab: "phone" })}>
            <Smartphone size={15} />
            Pair a phone
          </button>
        </div>
        {recents.length > 0 && (
          <div className="wc-recents">
            <button className="wc-section-link" onClick={() => setPaletteOpen(true)}>
              Recent threads <ChevronRight size={13} />
            </button>
            {recents.map((s) => (
              <Row
                key={s.session_id}
                icon={<Avatar driver={s.driver} />}
                title={s.title}
                onClick={() => goSession(s)}
                detail={[groups.get(s.thread_id)?.task.project, agentName(s.driver), `@${s.owner_name}`]
                  .filter(Boolean)
                  .join(" · ")}
                end={
                  <span className="wc-age">
                    {formatRelativeTime(s.updated_at_ms)}
                    <ArrowUpRight size={13} />
                  </span>
                }
              />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

// Stay on the current app, terminal or draft. A click opens just the
// requested review. Nothing is accepted or switched on arrival.
export function RequestNotice({ inChat = false }: { inChat?: boolean }) {
  const { activeSessionId } = useStore();
  const { pending, open } = useWork();
  const others = inChat ? pending.filter(({ session }) => session.session_id !== activeSessionId) : pending;
  const next = others[0];
  if (!next) return null;
  const { session, approval } = next;
  const action = reviewLabel(approval);
  const label = session.title + " · @" + session.owner_name;
  return (
    <div className={"w-decisions wc-attention" + (inChat ? "" : " safe-bottom")} aria-live="polite">
      <button
        type="button"
        title={action + " · " + label}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => open({ kind: "decision", id: approval.approval_id })}
      >
        <BellDot size={16} />
        <span className="wi-request">
          <strong>{session.title}</strong>
          <small>@{session.owner_name}</small>
        </span>
        {others.length > 1 && <span className="wi-more">+{others.length - 1}</span>}
        <span className="wi-review-action">
          {action}
          <ChevronRight size={14} />
        </span>
      </button>
    </div>
  );
}

export function Chat({ mobile }: { mobile: boolean }) {
  const { activeSession, sessionsLoaded, sessions, hostPeers } = useStore();
  const { lead, creating, direct, layout } = usePortals();
  const { machines, errors } = useWork();
  // A session list can beat the overview that names the saved lead. Never
  // accept keystrokes into a temporary welcome composer during this gap.
  const resolving =
    !sessionsLoaded ||
    (!lead &&
      [...sessions.values()].some((s) => {
        const host = hostPeers.find((p) => p.endpoint_id === s.owner_node);
        return (
          eligible(s) &&
          !s.parent_session_id &&
          (host?.is_local || host?.online) &&
          !machines.has(s.owner_node) &&
          !errors.has(s.owner_node)
        );
      }));
  return (
    <main className="wc-chat">
      {direct ? <DirectHeader mobile={mobile} /> : <Header />}
      {(mobile ? layout.front === "work" : layout.main === "work") && <RequestNotice inChat />}
      {activeSession && (direct || lead?.session_id === activeSession.session_id) ? (
        <>
          <Timeline key={activeSession.session_id} compactMobile={mobile} chat />
          <Composer key={"chat-" + activeSession.session_id} mobile={mobile} chat />
        </>
      ) : resolving || lead || activeSession ? (
        <div className="wc-loading" role="status">
          <Loader2 className="w-spin" size={17} /> {creating ? "Starting chat…" : "Opening chat…"}
        </div>
      ) : (
        <Welcome mobile={mobile} />
      )}
    </main>
  );
}
