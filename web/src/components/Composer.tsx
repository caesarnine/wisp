import { workerAssignment } from "../work/assignments";
import { ProviderMark, approvalLabel, effortLabel, modelLabel, SessionChoices } from "../work/ModelFields";
import { AddressBar, useAddress } from "../work/Delegation";
import { useSaveTask } from "../work/Projects";
import {
  environmentNotice,
  namedAddress,
  type NamedAddress,
  agentTitle,
  agentWorkspaces,
  fileReference,
  workspaceName,
  type Workspace,
} from "../work/model";
import { useWork } from "../work/context";
import { useDraft } from "../work/drafts";
import { MovedDrafts } from "../work/MovedDrafts";
import { DraftNotice } from "../work/DraftNotice";
import { AttachmentChip, useComposerFiles } from "./ComposerFiles";
import { GitFork, Paperclip, Plus, Search, Users } from "lucide-react";
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  formatEffortLabel,
  formatModelDisplay,
  formatPermissionDesc,
  formatPermissionLabel,
  fuzzyScore,
  getEffortOptionsFor,
  getPermissionModesFor,
} from "../api";
import { useStore } from "../store";
import type { PlanItem, SessionSummary } from "../types";
import { extractLatestPlan, extractSessionCommands } from "../utils/inbox";
import {
  ArrowUp,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Circle,
  FileCode2,
  ListChecks,
  Loader2,
  Mic,
  MicOff,
  Server,
  Sparkles,
  X,
  Zap,
} from "./Icons";

const WISP_SLASH_COMMANDS = [
  { cmd: "/compact", desc: "Compact conversation context", source: "wisp" as const },
  { cmd: "/files", desc: "Browse task files", source: "wisp" as const },
  { cmd: "/overview", desc: "Open the task overview", source: "wisp" as const },
  { cmd: "/diff", desc: "Show changes", source: "wisp" as const },
  { cmd: "/terminal", desc: "Toggle Terminal panel", source: "wisp" as const },
  { cmd: "/preview", desc: "Preview a server", source: "wisp" as const },
  { cmd: "/archive", desc: "Archive this task", source: "wisp" as const },
  { cmd: "/new", desc: "Start a new task", source: "wisp" as const },
  { cmd: "/rename", desc: "Rename this agent", source: "wisp" as const },
  { cmd: "/fork", desc: "Fork this conversation", source: "wisp" as const },
  { cmd: "/pause", desc: "Pause (hibernate) session", source: "wisp" as const },
  { cmd: "/stop", desc: "Stop the running response", source: "wisp" as const },
  { cmd: "/help", desc: "Show keyboard shortcuts", source: "wisp" as const },
];

type AutocompleteItem =
  | { type: "slash"; cmd: string; desc: string; source: "wisp" | "agent"; hint?: string | null }
  | { type: "file"; path: string; label?: string; reference: string }
  | { type: "session"; address?: NamedAddress; label?: string; rank?: number; sessionId: string; title: string; ownerName: string; driver: string }
  | { type: "spawn"; endpointId: string; nodeLabel: string };

function PlanBar({
  plan,
  mobile,
}: {
  plan: { explanation: string | null; items: PlanItem[] };
  mobile: boolean;
}) {
  const activeItems = plan.items.filter((i) => i.status !== "cancelled");
  const completedCount = activeItems.filter((i) => i.status === "completed").length;
  const totalCount = activeItems.length;
  const allDone = totalCount > 0 && completedCount === totalCount;
  const currentStep =
    activeItems.find((i) => i.status === "in_progress") ||
    activeItems.find((i) => i.status === "pending") ||
    null;

  const [expanded, setExpanded] = useState(false);

  // Auto-collapse calmly when all tasks complete
  useEffect(() => {
    if (allDone) setExpanded(false);
  }, [allDone]);

  if (totalCount === 0) return null;

  return (
    <div
      className="mb-2 rounded-lg border overflow-hidden"
      style={{
        background: "var(--w-bg-elev)",
        borderColor: "var(--w-border)",
      }}
    >
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="flex items-center justify-between gap-2 w-full px-3 py-1.5 text-left text-xs hover:bg-[var(--w-bg-hover)] transition-colors"
      >
        <span className="flex items-center gap-2 min-w-0">
          {allDone ? (
            <CheckCircle2 size={13} style={{ color: "var(--w-green)", flexShrink: 0 }} />
          ) : (
            <ListChecks size={13} className="w-muted shrink-0" />
          )}
          <span
            className="w-mono text-[11px] font-medium px-1.5 py-[1px] rounded shrink-0"
            style={{
              background: allDone ? "var(--w-green-soft)" : "var(--w-bg-surface)",
              color: allDone ? "var(--w-green)" : "var(--w-text-secondary)",
            }}
          >
            {completedCount}/{totalCount}
          </span>
          <span className="truncate w-text-secondary">
            {allDone
              ? "All plan steps completed"
              : currentStep?.active_form || currentStep?.content || "Plan in progress"}
          </span>
        </span>
        <span className="w-muted shrink-0 flex items-center gap-1 text-[11px]">
          {!mobile && <span>{expanded ? "Hide" : "Plan"}</span>}
          {expanded ? <ChevronDown size={12} /> : <ChevronUp size={12} />}
        </span>
      </button>

      {expanded && (
        <div
          className="px-3 py-2 border-t space-y-1.5 max-h-48 overflow-y-auto"
          style={{ borderColor: "var(--w-border)", background: "var(--w-bg)" }}
        >
          {plan.explanation && (
            <div className="text-[11.5px] w-muted pb-1">{plan.explanation}</div>
          )}
          {plan.items.map((item, idx) => {
            const done = item.status === "completed";
            const inProg = item.status === "in_progress";
            const cancelled = item.status === "cancelled";
            return (
              <div key={item.id || idx} className="flex items-start gap-2 text-xs leading-snug">
                {done ? (
                  <CheckCircle2 size={13} className="shrink-0 mt-0.5" style={{ color: "var(--w-green)" }} />
                ) : inProg ? (
                  <Loader2 size={13} className="w-spin shrink-0 mt-0.5" style={{ color: "var(--w-accent)" }} />
                ) : (
                  <Circle size={12} className="w-muted shrink-0 mt-0.5 opacity-60" />
                )}
                <span
                  className={
                    cancelled
                      ? "line-through w-muted"
                      : done
                        ? "w-muted"
                        : inProg
                          ? "font-medium w-text"
                          : "w-text-secondary"
                  }
                >
                  {inProg && item.active_form ? item.active_form : item.content}
                </span>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

export function Composer({ mobile = false, recipient }: { mobile?: boolean; recipient?: SessionSummary }) {
  const {
    transport,
    activeSession: selectedSession,
    selectSession,
    settings,
    sessions,
    eventsBySession,
    hostPeers,
    getPeerDrivers,
    promptMode,
    setPromptMode,
    compactSession,
    renameSession,
    hibernateSession,
    interruptSession,
    updateSessionConfig,
    toggleWorkbenchTab,
    setActiveModal,
    showToast,
  } = useStore();

  const [openPicker, setOpenPicker] = useState<null | "model" | "effort" | "permission">(null);
  const [extras, showExtras] = useState(false);
  const [acItems, setAcItems] = useState<AutocompleteItem[]>([]);
  const [acSelected, setAcSelected] = useState(0);
  const [acRange, setAcRange] = useState<{ start: number; end: number } | null>(null);
  const [dictating, setDictating] = useState(false);
  const [dragOver, setDragOver] = useState(false);

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const pickerRef = useRef<HTMLDivElement | null>(null);
  const filesCacheRef = useRef<Map<string, { ts: number; files: string[] }>>(new Map());
  const speechRef = useRef<{ stop: () => void } | null>(null);

  const activeSession = recipient || selectedSession;
  const sid = activeSession?.session_id || "";
  const { machines, readOnly, errors, start, groups, open, assignments } = useWork();
  const current = activeSession ? groups.get(activeSession.thread_id) : undefined;
  const { wsConnected, wsEverOpened } = useStore();
  const saveTask = useSaveTask();
  const requestId = useRef(0);
  const fileTimer = useRef<number | undefined>(undefined);
  useEffect(
    () => () => {
      requestId.current++;
      window.clearTimeout(fileTimer.current);
    },
    []
  );
  const listId = React.useId();
  const auto = useRef<HTMLDivElement>(null);
  useEffect(() => {
    auto.current?.children[acSelected]?.scrollIntoView({ block: "nearest" });
  }, [acSelected, acItems]);
  const node = activeSession?.owner_node || "";
  const owner = machines.get(node);
  const offline = errors.has(node) || (wsEverOpened && !wsConnected);
  const shared = (owner?.work_version ?? 0) >= 2 && owner?.access?.prompt !== false && !readOnly(node);
  const draftState = useDraft(transport, node, sid, "agent", shared);
  const { buffer, queue, value } = draftState;
  const { text: draft, comments: composerComments, attachments: readyAttachments } = value;
  const { add: handleImageFiles, pending, blocked } = useComposerFiles(buffer);
  const route = useAddress(buffer, recipient);
  // A second operator can clear the shared draft after accepting the
  // same worker. Keep this tab’s recovery controls available independently.
  const routeTarget = !!route.address || !!route.launch.pending;
  const sending = route.sending || !!draftState.sending;
  const locked =
    sending ||
    !!route.pending ||
    route.launch.pending ||
    !!draftState.outbox ||
    owner?.access?.prompt === false;
  const setSessionDraft = (_: string, text: string) => buffer.edit({ text });
  const removeComposerComment = (id: string) =>
    buffer.edit({ comments: composerComments.filter((c) => c.id !== id) });
  const queued = queue.pending;
  const changeQueue = (action: "cancel" | "resume" | "steer", id: string) => {
    buffer.changeQueue(action, id).catch((err) => {
      showToast(err.message);
      void buffer.checkQueue();
    });
  };
  useEffect(() => {
    if (activeSession?.state !== "running") setPromptMode("follow_up");
    if (shared) void buffer.checkQueue();
  }, [activeSession?.state, shared, buffer, setPromptMode]);
  const events = eventsBySession.get(sid) || [];

  const latestPlan = useMemo(() => extractLatestPlan(events), [events]);
  const harnessCommands = useMemo(() => extractSessionCommands(events), [events]);

  const allSlashCommands = useMemo(() => {
    const seen = new Set<string>();
    const out: Array<{ cmd: string; desc: string; source: "wisp" | "agent"; hint?: string | null }> = [];
    for (const c of WISP_SLASH_COMMANDS) {
      seen.add(c.cmd.toLowerCase());
      out.push(c);
    }
    for (const hc of harnessCommands) {
      const normalized = hc.name.startsWith("/") ? hc.name : `/${hc.name}`;
      if (seen.has(normalized.toLowerCase())) continue;
      seen.add(normalized.toLowerCase());
      out.push({
        cmd: normalized,
        desc: hc.description || "Agent command",
        source: "agent",
        hint: hc.argument_hint,
      });
    }
    return out;
  }, [harnessCommands]);

  const driverDesc = useMemo(() => {
    if (!activeSession) return null;
    const list = getPeerDrivers(activeSession.owner_node);
    return list.find((d) => d.name === activeSession.driver) || null;
  }, [activeSession, getPeerDrivers]);

  const effortOpts = useMemo(
    () => getEffortOptionsFor(driverDesc, activeSession?.model),
    [driverDesc, activeSession?.model]
  );
  const permModes = useMemo(() => getPermissionModesFor(driverDesc), [driverDesc]);

  // Close popovers on outside click
  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (pickerRef.current && !pickerRef.current.contains(e.target as Node)) {
        setOpenPicker(null);
        showExtras(false);
      }
    };
    const escape = (e: KeyboardEvent) => {
      if (e.key === "Escape" && (openPicker || extras)) {
        e.preventDefault();
        setOpenPicker(null);
        showExtras(false);
        textareaRef.current?.focus();
      }
    };
    document.addEventListener("keydown", escape);
    document.addEventListener("mousedown", onDown);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", escape);
    };
  }, [openPicker, extras]);

  // Reserve the previous row while measuring. Otherwise the transient
  // one-line height clamps the transcript's scrollTop before a long draft
  // (or the cleared textarea after sending) gets its actual height.
  const fitDraft = useCallback(() => {
    const ta = textareaRef.current;
    const row = ta?.parentElement;
    if (!ta || !row) return;
    const previous = row.style.minHeight;
    row.style.minHeight = row.getBoundingClientRect().height + "px";
    const minimum = mobile ? 40 : 44;
    ta.style.height = minimum + "px";
    ta.style.height = Math.min(180, Math.max(minimum, ta.scrollHeight)) + "px";
    row.style.minHeight = previous;
  }, [mobile]);
  useLayoutEffect(fitDraft, [fitDraft, draft]);
  useLayoutEffect(() => {
    const ta = textareaRef.current;
    if (!ta) return;
    let width = ta.clientWidth;
    const observer = new ResizeObserver(() => {
      if (width === ta.clientWidth) return;
      width = ta.clientWidth;
      fitDraft();
    });
    observer.observe(ta);
    return () => observer.disconnect();
  }, [fitDraft]);

  // Stop speech recognition on unmount
  useEffect(() => {
    return () => {
      try {
        speechRef.current?.stop();
      } catch {
        // ignore
      }
    };
  }, []);

  if (!activeSession) return null;

  const addressee =
    route.agent && route.address?.type === "session"
      ? machines.get(route.agent.owner_node)?.agent_names?.[route.agent.session_id] || route.agent.title
      : machines.get(activeSession.owner_node)?.agent_names?.[activeSession.session_id] ||
        workerAssignment(assignments, activeSession)?.role ||
        activeSession.driver;
  const isRunning = activeSession.state === "running";
  const isMoved = activeSession.state === "moved" && !routeTarget;
  const execution = owner?.executions?.[sid];
  const run = execution?.generation === activeSession.generation ? execution : undefined;
  const runState = run?.state;
  const notice = environmentNotice(owner, run);
  const preparationBlocked =
    !routeTarget &&
    (!!notice || (!!runState && ["preparing", "setup_failed", "monitoring"].includes(runState)));
  const verifying = !!runState && ["verifying", "repairing", "publishing"].includes(runState);
  const queueing = verifying || isRunning || activeSession.state === "waiting_approval" || queued.length > 0;
  const pendingTurn = (isRunning || activeSession.state === "waiting_approval") && owner?.current_turn?.[sid];
  const effectivePerm = activeSession.permission_mode?.trim() || "";
  const permDeviates =
    effectivePerm !==
    (machines.get(activeSession.owner_node)?.default_permission_mode || settings.default_permission_mode);

  // A project or another agent's checkout isn't an implicit folder grant.
  const roots = agentWorkspaces(current, activeSession);
  const fetchFiles = async (query: string, ws?: Workspace): Promise<string[]> => {
    const cacheKey = ws?.id || sid;
    const cached = filesCacheRef.current.get(cacheKey);
    const now = Date.now();
    if (cached && now - cached.ts < 15_000) {
      if (!query) return cached.files.slice(0, 10);
      return cached.files
        .map((f) => ({ f, sc: fuzzyScore(f, query) }))
        .filter((x) => x.sc !== null)
        .sort((a, b) => (a.sc as number) - (b.sc as number))
        .slice(0, 10)
        .map((x) => x.f);
    }
    try {
      const res =
        ws && (owner?.work_version ?? 0) >= 2
          ? await transport.work<{ files: string[]; truncated?: boolean }>(ws.node, {
              op: "file",
              checkout_id: ws.id,
              command: { action: "list", query },
            })
          : await transport.listWorkspaceFiles(sid, query);
      const files = Array.isArray(res?.files) ? res.files : [];
      if (!query && !res?.truncated) {
        filesCacheRef.current.set(cacheKey, { ts: now, files });
      }
      return files.slice(0, 10);
    } catch {
      return [];
    }
  };

  const updateAutocomplete = (value: string, caret: number) => {
    const generation = ++requestId.current;
    window.clearTimeout(fileTimer.current);
    const prefix = value.slice(0, caret);

    // Leading /slash command (merges Wisp + dynamic harness commands)
    const slashM = prefix.match(/^\/([a-z0-9_:-]*)$/i);
    if (slashM) {
      const q = slashM[1].toLowerCase();
      const hits: AutocompleteItem[] = allSlashCommands
        .filter((c) => !q || c.cmd.toLowerCase().includes(q) || c.desc.toLowerCase().includes(q))
        .slice(0, 12)
        .map((c) => ({ type: "slash", cmd: c.cmd, desc: c.desc, source: c.source, hint: c.hint }));
      setAcItems(hits);
      setAcSelected(0);
      setAcRange({ start: 0, end: caret });
      return;
    }

    // @mention for sessions/machines/files
    // Allow full names such as @Payments API at the start without
    // turning the rest of an inline file reference into a recipient.
    const fullName = prefix.match(/^@([^@\n]{1,120} [^@\n]{0,120})$/);
    const atM = prefix.match(/(?:^|\s)@([^\s]*)$/) || fullName;
    if (atM) {
      const query = atM[1];
      const tokenStart = caret - query.length - 1;
      const atColZero = tokenStart === 0;
      const immediate: AutocompleteItem[] = [];
      if (atColZero) {
        for (const s of sessions.values()) {
          if (
            s.archived_at_ms ||
            groups.get(s.thread_id)?.task.archived ||
            s.session_id === sid ||
            readOnly(s.owner_node) ||
            machines.get(s.owner_node)?.access?.prompt === false
          )
            continue;
          const title = agentTitle(s, machines.get(s.owner_node));
          const named = owner?.addresses ? namedAddress(s, machines.get(s.owner_node), current, query) : undefined;
          const hay = `${s.owner_name} ${title} ${s.driver}`;
          if (named || (!fullName && fuzzyScore(hay, query) !== null)) {
            immediate.push({
              type: "session",
              sessionId: s.session_id,
              ...named,
              title,
              ownerName: s.owner_name || "local",
              driver: s.driver,
            });
          }
        }
        for (const p of hostPeers) {
          if (
            (p.is_local || p.online) &&
            !readOnly(p.endpoint_id) &&
            machines.get(p.endpoint_id)?.access?.spawn !== false &&
            machines.get(p.endpoint_id)?.access?.prompt !== false &&
            fuzzyScore(p.label, query) !== null
          ) {
            immediate.push({ type: "spawn", endpointId: p.endpoint_id, nodeLabel: p.label });
          }
        }
        const rank = (item: AutocompleteItem) => {
          const q = query.trim().toLowerCase();
          if (item.type === "spawn")
            return item.nodeLabel.toLowerCase() === q
              ? -1
              : q && item.nodeLabel.toLowerCase().startsWith(q)
                ? 7
                : 11;
          if (item.type === "session") return item.rank ?? (q && item.title.toLowerCase() === q ? 5 : 10);
          return 12;
        };
        immediate.sort((a, b) => rank(a) - rank(b));
      }
      const trimmed = immediate.slice(0, 6);
      setAcItems(trimmed);
      setAcSelected(0);
      setAcRange({ start: tokenStart, end: caret });

      if (!fullName && !offline && !routeTarget && owner?.access?.workspace !== false) {
        fileTimer.current = window.setTimeout(async () => {
          const matches = await Promise.all(
            (roots.length ? roots : [undefined]).map(async (ws) => {
              const names = await fetchFiles(query, ws);
              const label =
                ws && current && current.workspaces.length > 1
                  ? workspaceName(ws, current.workspaces) + " · " + ws.host
                  : undefined;
              return names.map(
                (path): AutocompleteItem => ({
                  type: "file",
                  path,
                  label,
                  reference: ws && label ? fileReference(ws, activeSession, path, current?.workspaces) : "@" + path,
                })
              );
            })
          );
          if (
            requestId.current !== generation ||
            textareaRef.current?.value !== value ||
            textareaRef.current.selectionStart !== caret
          )
            return;
          const files: AutocompleteItem[] = [];
          // Interleave roots so a common name can appear for every checkout.
          for (let i = 0; i < 10; i++) for (const list of matches) if (list[i]) files.push(list[i]);
          const items = files.slice(0, atColZero ? Math.max(5, roots.length) : 10);
          setAcItems([...trimmed, ...items]);
        }, 130);
      }
      return;
    }

    setAcItems([]);
    setAcRange(null);
  };

  const applyAutocomplete = (item: AutocompleteItem) => {
    requestId.current++;
    const range = acRange;
    setAcItems([]);
    setAcRange(null);
    if (!range) return;

    if (item.type === "slash") {
      const editor = textareaRef.current;
      const addition = item.cmd + (/^\s/.test(draft.slice(range.end)) ? "" : " ");
      editor?.focus({ preventScroll: true });
      editor?.setSelectionRange(range.start, range.end);
      // A native replacement participates in the textarea's Undo history.
      if (!editor || !document.execCommand?.("insertText", false, addition)) {
        setSessionDraft(sid, draft.slice(0, range.start) + addition + draft.slice(range.end));
        const end = range.start + addition.length;
        requestAnimationFrame(() => editor?.setSelectionRange(end, end));
      }
      return;
    }
    if (item.type === "file") {
      const next = `${draft.slice(0, range.start)}${item.reference} ${draft.slice(range.end)}`;
      setSessionDraft(sid, next);
      textareaRef.current?.focus({ preventScroll: true });
      const end = range.start + item.reference.length + 1;
      requestAnimationFrame(() => textareaRef.current?.setSelectionRange(end, end));
      return;
    }
    if (item.type === "session") {
      const agent = sessions.get(item.sessionId);
      if (!agent) return;
      route.edit({
        type: "session",
        session: agent.session_id,
        node: agent.owner_node,
        generation: agent.generation,
        from_agent: !!item.address,
        address: item.address,
        patch: false,
      });
      setSessionDraft(sid, draft.slice(range.end).trimStart());
      textareaRef.current?.focus();
      return;
    }
    if (item.type === "spawn") {
      route.edit({ type: "spawn", node: item.endpointId });
      setSessionDraft(sid, draft.slice(range.end).trimStart());
      textareaRef.current?.focus();
    }
  };

  const handlePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    const imgs: File[] = [];
    for (const item of Array.from(items)) {
      if (item.kind === "file") {
        const file = item.getAsFile();
        if (file) imgs.push(file);
      }
    }
    if (imgs.length > 0) {
      e.preventDefault();
      handleImageFiles(imgs);
    }
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setDragOver(false);
    if (e.dataTransfer?.files?.length) {
      handleImageFiles(e.dataTransfer.files);
    }
  };

  const toggleVoiceDictation = () => {
    if (dictating) {
      speechRef.current?.stop();
      setDictating(false);
      return;
    }
    const Win = window as unknown as {
      SpeechRecognition?: new () => {
        continuous: boolean;
        interimResults: boolean;
        lang: string;
        onresult: ((ev: { results: ArrayLike<ArrayLike<{ transcript: string }> & { isFinal: boolean }> }) => void) | null;
        onerror: (() => void) | null;
        onend: (() => void) | null;
        start: () => void;
        stop: () => void;
      };
      webkitSpeechRecognition?: new () => {
        continuous: boolean;
        interimResults: boolean;
        lang: string;
        onresult: ((ev: { results: ArrayLike<ArrayLike<{ transcript: string }> & { isFinal: boolean }> }) => void) | null;
        onerror: (() => void) | null;
        onend: (() => void) | null;
        start: () => void;
        stop: () => void;
      };
    };
    const SR = Win.SpeechRecognition || Win.webkitSpeechRecognition;
    if (!SR) {
      showToast("Voice dictation isn't supported in this browser");
      return;
    }
    try {
      const rec = new SR();
      rec.continuous = true;
      rec.interimResults = false;
      rec.lang = navigator.language || "en-US";
      rec.onresult = (ev) => {
        let added = "";
        for (let i = 0; i < ev.results.length; i++) {
          if (ev.results[i].isFinal) {
            added += (ev.results[i][0]?.transcript || "") + " ";
          }
        }
        if (added.trim()) {
          const cur = buffer.snapshot().value.text;
          setSessionDraft(sid, (cur ? `${cur.trimEnd()} ` : "") + added.trim());
        }
      };
      rec.onerror = () => setDictating(false);
      rec.onend = () => setDictating(false);
      speechRef.current = rec;
      rec.start();
      setDictating(true);
    } catch {
      setDictating(false);
    }
  };

  const executeSlash = async (trimmed: string): Promise<boolean> => {
    const [cmd, ...rest] = trimmed.split(/\s+/);
    if (recipient && ["/overview", "/files", "/diff", "/terminal", "/preview"].includes(cmd.toLowerCase()))
      await selectSession(sid);
    const arg = rest.join(" ").trim();
    switch (cmd.toLowerCase()) {
      case "/compact":
        await compactSession(sid, arg || null);
        return true;
      case "/overview":
        toggleWorkbenchTab("task");
        return true;
      case "/files":
        toggleWorkbenchTab("files");
        return true;
      case "/diff":
        toggleWorkbenchTab("diff");
        return true;
      case "/terminal":
        toggleWorkbenchTab("terminal");
        return true;
      case "/preview":
        toggleWorkbenchTab("preview");
        return true;
      case "/archive":
        if (current) await saveTask(current, current.task, true);
        return true;
      case "/new":
        start();
        return true;
      case "/rename":
        if (arg) {
          await renameSession(sid, arg);
        } else {
          setActiveModal({ kind: "rename", sessionId: sid });
        }
        return true;
      case "/fork":
        setActiveModal({ kind: "fork", sessionId: sid });
        return true;
      case "/pause":
        await hibernateSession(sid);
        return true;
      case "/stop":
        await interruptSession(sid);
        return true;
      case "/help":
        setActiveModal({ kind: "shortcuts" });
        return true;
      default:
        // Pass through any harness slash commands (e.g. /review, /init, /plan, skills) directly to the agent
        return false;
    }
  };

  const handleSubmit = async (e?: React.FormEvent) => {
    e?.preventDefault();
    // Let people type while the overview loads, but don't submit through
    // the legacy path before the host has advertised draft support.
    if (!owner || locked || offline || isMoved || blocked || preparationBlocked || draftState.conflict)
      return;
    const trimmed = draft.trim();
    if (!trimmed && composerComments.length === 0 && readyAttachments.length === 0) return;

    if (trimmed.startsWith("/") && !routeTarget && !composerComments.length && !readyAttachments.length) {
      const handled = await executeSlash(trimmed).catch((err) => {
        showToast((err as Error).message);
        return null;
      });
      if (handled === null) return;
      if (handled) {
        setSessionDraft(sid, "");
        return;
      }
    }

    const sections: string[] = [];
    if (composerComments.length > 0) {
      const commentBlock = composerComments
        .map((c) => `- \`${c.file}:${c.line}\`${c.snippet ? ` (\`${c.snippet}\`)` : ""}: ${c.note}`)
        .join("\n");
      sections.push(`Review comments:\n${commentBlock}`);
    }
    if (trimmed) sections.push(trimmed);
    const payloadText = sections.join("\n\n") || "Review the attached files.";
    if (!routeTarget) {
      const sent = await buffer.send(payloadText, isRunning ? promptMode : "follow_up");
      if (sent && recipient && textareaRef.current) await selectSession(sid);
      if (!mobile) requestAnimationFrame(() => textareaRef.current?.focus({ preventScroll: true }));
      return;
    }
    if (readyAttachments.length) {
      showToast("Open the receiving conversation before attaching files.");
      return;
    }

    await route.send(payloadText);
  };

  return (
    <div
      className={`agent-composer shrink-0 border-t ${mobile ? "px-2.5 pt-2 pb-2 safe-bottom" : "px-5 py-3"}`}
      style={{ borderColor: "var(--w-border)", background: "var(--w-bg)" }}
    >
      <div className="max-w-[760px] mx-auto relative">
        {recipient && mobile && !routeTarget && (
          <button
            type="button"
            className="dock-model w-btn w-btn-ghost"
            onClick={() => open({ kind: "provider", id: sid })}
          >
            <span className="sr-only">Agent settings · </span>
            <ProviderMark driver={activeSession.driver} />
            <span className="truncate">
              {modelLabel(driverDesc, activeSession.model)} ·{" "}
              {approvalLabel(activeSession.driver, effectivePerm)}
            </span>
            <ChevronDown size={13} />
          </button>
        )}
        {recipient && preparationBlocked && run && (
          <button
            type="button"
            className="turn-configuration"
            onClick={() => open({ kind: "execution", id: sid })}
          >
            {notice || run.reason} · Details
          </button>
        )}
        {/* Pinned collapsible Plan / Todo Bar */}
        {latestPlan && <PlanBar plan={latestPlan} mobile={mobile} />}

        {pendingTurn && !routeTarget && (
          <p className="turn-configuration" role="status">
            Current turn · {modelLabel(driverDesc, pendingTurn.model)} ·{" "}
            {pendingTurn.effort ? formatEffortLabel(pendingTurn.effort) + " · " : ""}
            {approvalLabel(activeSession.driver, pendingTurn.permission)}. New settings apply next turn.
          </p>
        )}
        <DraftNotice buffer={buffer} />
        {shared && (activeSession?.generation || 0) > 1 && <MovedDrafts current={buffer} />}
        {pending}
        {owner?.access?.prompt === false && (
          <p className="task-sub">This machine has not granted prompt access.</p>
        )}
        <span role="status" className="sr-only">
          {draftState.outcome}
        </span>
        {/* Host-owned queue */}
        {queued.length > 0 && (
          <div className="follow-ups mb-2 space-y-1">
            {queued.map((q) => (
              <div
                key={q.id}
                className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg border text-xs"
                style={{ background: "var(--w-bg-elev)", borderColor: "var(--w-border)" }}
              >
                <div className="flex items-center gap-2 min-w-0">
                  <span
                    className="px-1.5 py-0.5 rounded text-[10.5px] font-medium shrink-0"
                    style={{ background: "var(--w-accent-soft)", color: "var(--w-accent-text)" }}
                  >
                    Queued
                  </span>
                  <details className="min-w-0">
                    <summary className="truncate w-text-secondary">{q.text}</summary>
                    <p>{q.text}</p>
                    {q.attachments.map((a) => (
                      <span key={a.blob_hash}>{a.name}</span>
                    ))}
                  </details>
                </div>
                <div className="flex items-center gap-1 shrink-0">
                  {!isRunning &&
                    !verifying &&
                    !preparationBlocked &&
                    activeSession.state !== "waiting_approval" && (
                      <button
                        type="button"
                        className="w-btn w-btn-ghost"
                        onClick={() => changeQueue("resume", q.id)}
                      >
                        Run
                      </button>
                    )}
                  {isRunning && driverDesc?.mid_turn_steer && (
                    <button
                      type="button"
                      onClick={() => changeQueue("steer", q.id)}
                      className="w-btn w-btn-ghost w-btn-xs"
                    >
                      Steer now
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => changeQueue("cancel", q.id)}
                    className="w-btn w-btn-ghost w-btn-xs px-1"
                    aria-label="Remove queued prompt"
                  >
                    <X size={12} />
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}

        {/* Autocomplete popover */}
        {acItems.length > 0 && (
          <div
            ref={auto}
            id={listId}
            role="listbox"
            aria-label="Suggestions"
            className="composer-suggestions absolute bottom-full left-0 right-0 mb-1.5 max-h-60 overflow-y-auto rounded-lg border p-1 z-30"
            style={{
              background: "var(--w-bg-panel)",
              borderColor: "var(--w-border-strong)",
              boxShadow: "var(--w-shadow)",
            }}
          >
            {acItems.map((item, idx) => {
              const sel = idx === acSelected;
              return (
                <button
                  key={idx}
                  type="button"
                  id={listId + "-" + idx}
                  role="option"
                  aria-selected={sel}
                  tabIndex={-1}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => applyAutocomplete(item)}
                  className="flex items-center justify-between gap-2 w-full px-2.5 py-1.5 rounded-md text-xs text-left"
                  style={{ background: sel ? "var(--w-bg-active)" : undefined }}
                >
                  {item.type === "slash" && (
                    <>
                      <span className="flex items-center gap-1.5 min-w-0">
                        <span className="w-mono font-medium shrink-0" style={{ color: "var(--w-accent-text)" }}>
                          {item.cmd}
                        </span>
                        {item.hint && (
                          <span className="w-mono text-[11px] w-muted truncate">{item.hint}</span>
                        )}
                      </span>
                      <span className="flex items-center gap-1.5 min-w-0 shrink-0">
                        <span className="w-muted truncate max-w-[260px]">{item.desc}</span>
                        {item.source === "agent" && (
                          <span
                            className="px-1 py-0.2 rounded text-[10px] w-mono border"
                            style={{ borderColor: "var(--w-border)", color: "var(--w-muted)" }}
                          >
                            agent
                          </span>
                        )}
                      </span>
                    </>
                  )}
                  {item.type === "file" && (
                    <>
                      <span className="flex items-center gap-1.5 min-w-0">
                        <FileCode2 size={12} className="w-muted shrink-0" />
                        <span className="w-mono truncate">{item.path}</span>
                      </span>
                      <span className="w-muted mention-location">{item.label || "file"}</span>
                    </>
                  )}
                  {item.type === "session" && item.address && (
                    <span className="flex min-w-0 flex-col">
                      <span className="truncate font-medium">
                        @{item.label}{item.label !== item.address.name && " · " + item.address.name}
                        {item.address.preferred && " · Default"}
                      </span>
                      <span className="w-muted truncate">
                        {item.ownerName} · {item.driver} · {sessions.get(item.sessionId)?.title}
                      </span>
                    </span>
                  )}
                  {item.type === "session" && !item.address && (
                    <>
                      <span className="truncate font-medium">
                        @{item.ownerName} / {item.title}
                      </span>
                      <span className="w-mono w-muted shrink-0">{item.driver}</span>
                    </>
                  )}
                  {item.type === "spawn" && (
                    <>
                      <span className="flex items-center gap-1.5">
                        <Server size={12} className="w-muted" />
                        <span>New agent on @{item.nodeLabel}</span>
                      </span>
                      <span className="w-muted">spawn</span>
                    </>
                  )}
                </button>
              );
            })}
          </div>
        )}

        {/* Hidden image picker */}
        <input
          ref={fileInputRef}
          type="file"
          aria-label="Choose attachments"
          multiple
          className="hidden"
          onChange={(e) => {
            if (e.target.files?.length) {
              handleImageFiles(e.target.files);
              e.target.value = "";
            }
          }}
        />

        {/* Composer container */}
        <form
          onSubmit={handleSubmit}
          onDragOver={(e) => {
            e.preventDefault();
            if (!dragOver) setDragOver(true);
          }}
          onDragLeave={() => setDragOver(false)}
          onDrop={handleDrop}
          className="w-card-focus rounded-xl border transition-colors"
          style={{
            background: "var(--w-bg-panel)",
            borderColor: dragOver ? "var(--w-accent)" : "var(--w-border)",
            boxShadow: "var(--w-card-highlight), var(--w-shadow-sm)",
          }}
        >
          {/* @route banner */}
          {routeTarget && <AddressBar route={route} />}

          {/* Inline diff comments + uploaded image attachment chips */}
          {(composerComments.length > 0 || readyAttachments.length > 0) && (
            <div className="composer-attachments">
              {composerComments.map((c) => (
                <span
                  key={c.id}
                  className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md text-[11.5px] border max-w-full"
                  style={{ background: "var(--w-bg-elev)", borderColor: "var(--w-border)" }}
                >
                  <span className="w-mono font-medium" style={{ color: "var(--w-accent-text)" }}>
                    {c.file.split("/").pop()}:{c.line}
                  </span>
                  <span className="truncate max-w-[180px] w-text-secondary">“{c.note}”</span>
                  <button
                    type="button"
                    onClick={() => removeComposerComment(c.id)}
                    className="w-muted hover:text-[var(--w-text)]"
                    aria-label="Remove comment"
                  >
                    <X size={11} />
                  </button>
                </span>
              ))}
              {readyAttachments.map((file, i) => (
                <AttachmentChip
                  key={file.blob_hash + i}
                  node={node}
                  file={file}
                  remove={() => {
                    buffer.edit({ attachments: readyAttachments.filter((_, n) => n !== i) });
                  }}
                />
              ))}
            </div>
          )}

          {/* Moved notice */}
          {isMoved && (
            <div className="px-3 pt-2 text-xs w-muted">
              This session moved to another machine. Select the moved session or @-route to another session.
            </div>
          )}

          {/* Textarea */}
          <div className="px-3 pt-2.5 pb-1.5">
            <textarea
              ref={textareaRef}
              value={draft}
              disabled={isMoved}
              readOnly={locked}
              aria-label="Message agent"
              aria-autocomplete="list"
              aria-controls={acItems.length ? listId : undefined}
              aria-activedescendant={acItems.length ? listId + "-" + acSelected : undefined}
              onPaste={handlePaste}
              onChange={(e) => {
                setSessionDraft(sid, e.target.value);
                updateAutocomplete(e.target.value, e.target.selectionStart || 0);
              }}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing) return;
                if (e.key === "Escape") requestId.current++;
                if (acItems.length > 0) {
                  if (e.key === "ArrowDown") {
                    e.preventDefault();
                    setAcSelected((i) => (i + 1) % acItems.length);
                    return;
                  }
                  if (e.key === "ArrowUp") {
                    e.preventDefault();
                    setAcSelected((i) => (i - 1 + acItems.length) % acItems.length);
                    return;
                  }
                  if (e.key === "Enter" || e.key === "Tab") {
                    e.preventDefault();
                    applyAutocomplete(acItems[acSelected]);
                    return;
                  }
                  if (e.key === "Escape") {
                    e.preventDefault();
                    setAcItems([]);
                    return;
                  }
                }
                if (
                  e.key === "Enter" &&
                  !e.shiftKey &&
                  (!mobile || e.metaKey || e.ctrlKey) &&
                  !e.nativeEvent.isComposing
                ) {
                  e.preventDefault();
                  handleSubmit();
                }
              }}
              rows={1}
              placeholder={
                recipient && !routeTarget && !isRunning
                  ? `Ask ${addressee} anything…`
                  : mobile
                    ? `Message ${addressee}…`
                    : isRunning
                      ? `Queue follow-up or steer ${addressee}…`
                      : `Message ${addressee}, /command, or @file…`
              }
              className={`w-full resize-none bg-transparent border-0 w-unstyled-input leading-relaxed placeholder:text-[var(--w-muted)] ${
                mobile ? "text-[16px]" : "text-[13.5px]"
              }`}
            />
          </div>

          {/* Bottom bar */}
          <div
            ref={pickerRef}
            className="flex items-center justify-between gap-2 px-2.5 pb-2 pt-0.5 flex-wrap relative"
          >
            {extras && (
              <div className="composer-more" onClick={() => showExtras(false)}>
                <button type="button" className="nav-link" onClick={() => fileInputRef.current?.click()}>
                  <Paperclip size={16} />
                  Attach file
                </button>
                {!routeTarget && (owner?.work_version || 0) >= 13 && (
                  <button
                    type="button"
                    className="nav-link"
                    onClick={() => open({ kind: "direct", id: sid })}
                  >
                    <GitFork size={16} />
                    Delegate work
                  </button>
                )}
                <button
                  type="button"
                  className="nav-link"
                  onClick={() => open({ kind: "messages", host: node })}
                >
                  <Search size={16} />
                  Search messages
                </button>
                {recipient && (
                  <button type="button" className="nav-link" onClick={() => void selectSession(sid)}>
                    <Users size={16} />
                    Open {addressee}
                  </button>
                )}
              </div>
            )}
            {!mobile ? (
              <div className="flex items-center gap-1 flex-wrap">
                <button
                  className="w-btn w-btn-ghost w-btn-icon w-btn-xs"
                  type="button"
                  aria-label="More composer actions"
                  aria-expanded={extras}
                  onClick={() => {
                    setOpenPicker(null);
                    showExtras(!extras);
                  }}
                >
                  <Plus size={16} />
                </button>
                {!routeTarget && (
                  <>
                    {/* Model picker */}
                    <button
                      type="button"
                      onClick={() => {
                        showExtras(false);
                        setOpenPicker(openPicker === "model" ? null : "model");
                      }}
                      className="w-btn w-btn-ghost w-btn-xs gap-1 max-w-[220px]"
                      title={activeSession.model ? `Model: ${activeSession.model}` : "Choose model"}
                      aria-expanded={openPicker === "model"}
                    >
                      <ProviderMark driver={activeSession.driver} size={14} />
                      <span className="truncate">{modelLabel(driverDesc, activeSession.model)}</span>
                      <ChevronDown size={10} className="w-muted shrink-0" />
                    </button>

                    {/* Effort picker */}
                    {(effortOpts.levels.length > 0 || activeSession.effort) && (
                      <button
                        type="button"
                        onClick={() => {
                          showExtras(false);
                          setOpenPicker(openPicker === "effort" ? null : "effort");
                        }}
                        className="w-btn w-btn-ghost w-btn-xs gap-1"
                        aria-expanded={openPicker === "effort"}
                        title="Reasoning effort"
                      >
                        <span>{effortLabel(driverDesc, activeSession.model, activeSession.effort)}</span>
                        <ChevronDown size={10} className="w-muted" />
                      </button>
                    )}

                    {/* Approvals picker */}
                    <button
                      type="button"
                      onClick={() => {
                        showExtras(false);
                        setOpenPicker(openPicker === "permission" ? null : "permission");
                      }}
                      className="w-btn w-btn-ghost w-btn-xs gap-1"
                      style={{
                        color:
                          effectivePerm === "bypass"
                            ? "var(--w-red)"
                            : permDeviates
                              ? "var(--w-amber)"
                              : "var(--w-text-secondary)",
                        background:
                          effectivePerm === "bypass"
                            ? "var(--w-red-soft)"
                            : permDeviates
                              ? "var(--w-amber-soft)"
                              : undefined,
                      }}
                      aria-expanded={openPicker === "permission"}
                      title="Approvals mode for this session"
                    >
                      <Zap size={11} />
                      <span>{approvalLabel(activeSession.driver, effectivePerm)}</span>
                      <ChevronDown size={10} />
                    </button>
                  </>
                )}
                {/* Attach image button */}
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className="w-btn w-btn-ghost w-btn-xs px-1.5"
                  title="Attach image or file (or paste / drop)"
                  aria-label="Attach image or file"
                >
                  <Paperclip size={12.5} className="w-muted" />
                </button>

                {/* Popover menu */}
                {!routeTarget && openPicker && (
                  <div
                    className="absolute bottom-full left-2 w-80 max-w-[95%] rounded-lg border p-1.5 z-40 max-h-[min(440px,52dvh)] overflow-y-auto"
                    style={{
                      background: "var(--w-bg-panel)",
                      borderColor: "var(--w-border-strong)",
                      boxShadow: "var(--w-shadow)",
                    }}
                  >
                    <SessionChoices
                      key={sid + openPicker}
                      session={activeSession}
                      agent={driverDesc}
                      section={openPicker}
                      close={() => setOpenPicker(null)}
                    />
                  </div>
                )}
              </div>
            ) : (
              <div className="flex items-center gap-1">
                <button
                  className="w-btn w-btn-ghost w-btn-icon w-9 h-9"
                  type="button"
                  aria-label="More composer actions"
                  aria-expanded={extras}
                  onClick={() => showExtras(!extras)}
                >
                  <Plus size={17} />
                </button>
                <button
                  type="button"
                  onClick={toggleVoiceDictation}
                  className="w-btn w-btn-ghost w-btn-icon w-9 h-9"
                  style={{ color: dictating ? "var(--w-red)" : "var(--w-muted)" }}
                  aria-label={dictating ? "Stop dictation" : "Dictate message"}
                >
                  {dictating ? <MicOff size={17} /> : <Mic size={17} />}
                </button>
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className="w-btn w-btn-ghost w-btn-icon w-9 h-9"
                  style={{ color: "var(--w-muted)" }}
                  aria-label="Attach image or file"
                >
                  <Paperclip size={17} />
                </button>
              </div>
            )}

            {/* Right: Queue | Steer switch (when running) + Send button */}
            <div className="flex items-center gap-1.5">
              {isRunning && !routeTarget && !!driverDesc?.mid_turn_steer && shared && (
                <div className="inline-flex w-segment rounded-md text-[11px]">
                  <button
                    type="button"
                    onClick={() => setPromptMode("follow_up")}
                    data-active={promptMode === "follow_up"}
                    className="w-segment-item px-2 py-0.5 rounded-[4px]"
                  >
                    Queue
                  </button>
                  <button
                    type="button"
                    onClick={() => setPromptMode("steer")}
                    data-active={promptMode === "steer"}
                    className="w-segment-item px-2 py-0.5 rounded-[4px] disabled:opacity-40"
                    style={
                      promptMode === "steer"
                        ? {
                            background: "var(--w-accent-soft)",
                            color: "var(--w-accent-text)",
                            boxShadow: "none",
                          }
                        : undefined
                    }
                    title="Inject course-correction mid-turn"
                  >
                    Steer
                  </button>
                </div>
              )}

              <button
                type="submit"
                disabled={
                  !owner ||
                  locked ||
                  !!route.warning ||
                  offline ||
                  isMoved ||
                  preparationBlocked ||
                  blocked ||
                  !!draftState.conflict ||
                  (!draft.trim() && composerComments.length === 0 && !readyAttachments.length)
                }
                className={`w-btn w-btn-primary ${mobile ? "h-9 px-3.5" : "w-btn-sm px-2.5"}`}
                aria-label={route.include ? "Review message and changes" : "Send message"}
                title={
                  offline
                    ? "Reconnect before sending"
                    : !owner
                      ? "Checking host access…"
                      : preparationBlocked
                        ? notice || run?.reason
                        : undefined
                }
              >
                {sending ? <Loader2 className="w-spin" size={16} /> : <ArrowUp size={mobile ? 18 : 14} />}
                {!mobile && (
                  <span>
                    {routeTarget
                      ? route.include
                        ? "Review"
                        : "Send"
                      : queueing && shared
                        ? promptMode === "steer"
                          ? "Steer"
                          : "Queue"
                        : "Send"}
                  </span>
                )}
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}
