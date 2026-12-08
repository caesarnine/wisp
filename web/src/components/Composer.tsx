import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  api,
  formatBytes,
  formatEffortLabel,
  formatModelDisplay,
  formatPermissionDesc,
  formatPermissionLabel,
  fuzzyScore,
  getEffortOptionsFor,
  getPermissionModesFor,
  pickDefaultDriver,
} from "../api";
import { useStore } from "../store";
import {
  ArrowUp,
  Check,
  ChevronDown,
  FileCode2,
  Mic,
  MicOff,
  Server,
  Sparkles,
  X,
  Zap,
} from "./Icons";

const SLASH_COMMANDS = [
  { cmd: "/diff", desc: "Toggle Diff panel" },
  { cmd: "/terminal", desc: "Toggle Terminal panel" },
  { cmd: "/preview", desc: "Toggle Port Preview" },
  { cmd: "/archive", desc: "Archive this session" },
  { cmd: "/new", desc: "Start a new session" },
  { cmd: "/rename", desc: "Rename this session" },
  { cmd: "/fork", desc: "Fork this conversation" },
  { cmd: "/pause", desc: "Pause (hibernate) session" },
  { cmd: "/stop", desc: "Stop the running response" },
  { cmd: "/help", desc: "Show keyboard shortcuts" },
];

type AutocompleteItem =
  | { type: "slash"; cmd: string; desc: string }
  | { type: "file"; path: string }
  | { type: "session"; sessionId: string; title: string; ownerName: string; driver: string }
  | { type: "spawn"; endpointId: string; nodeLabel: string };

export function Composer({ mobile = false }: { mobile?: boolean }) {
  const {
    activeSession,
    settings,
    sessions,
    sortedPeers,
    getPeerDrivers,
    promptMode,
    setPromptMode,
    draftsBySession,
    setSessionDraft,
    queuedPromptsBySession,
    removeQueuedPrompt,
    steerQueuedPromptNow,
    composerComments,
    removeComposerComment,
    composerImages,
    addComposerImage,
    removeComposerImage,
    routeTarget,
    routeKind,
    routeAttachWs,
    setRouteTarget,
    setRouteKind,
    setRouteAttachWs,
    sendPrompt,
    spawnSession,
    selectSession,
    archiveSession,
    hibernateSession,
    interruptSession,
    updateSessionConfig,
    toggleWorkbenchTab,
    setActiveModal,
    showToast,
  } = useStore();

  const [sending, setSending] = useState(false);
  const [openPicker, setOpenPicker] = useState<null | "model" | "effort" | "permission">(null);
  const [acItems, setAcItems] = useState<AutocompleteItem[]>([]);
  const [acSelected, setAcSelected] = useState(0);
  const [acRange, setAcRange] = useState<{ start: number; end: number } | null>(null);
  const [dictating, setDictating] = useState(false);

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const pickerRef = useRef<HTMLDivElement | null>(null);
  const filesCacheRef = useRef<Map<string, { ts: number; files: string[] }>>(new Map());
  const speechRef = useRef<{ stop: () => void } | null>(null);

  const sid = activeSession?.session_id || "";
  const draft = draftsBySession.get(sid) || "";
  const queued = queuedPromptsBySession.get(sid) || [];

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
      }
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, []);

  // Auto-grow textarea height smoothly
  useEffect(() => {
    const ta = textareaRef.current;
    if (!ta) return;
    ta.style.height = "auto";
    ta.style.height = `${Math.min(180, Math.max(mobile ? 40 : 44, ta.scrollHeight))}px`;
  }, [draft, mobile]);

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

  const isRunning = activeSession.state === "running";
  const isMoved = activeSession.state === "moved" && !routeTarget;
  const effectivePerm = (activeSession.permission_mode || settings.default_permission_mode || "auto").trim();
  const permDeviates = effectivePerm !== settings.default_permission_mode;

  const fetchFiles = async (query: string): Promise<string[]> => {
    const cached = filesCacheRef.current.get(sid);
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
      const res = await api<{ files: string[]; truncated?: boolean }>(
        `/api/sessions/${encodeURIComponent(sid)}/files?q=${encodeURIComponent(query)}`
      );
      const files = Array.isArray(res?.files) ? res.files : [];
      if (!query && !res?.truncated) {
        filesCacheRef.current.set(sid, { ts: now, files });
      }
      return files.slice(0, 10);
    } catch {
      return [];
    }
  };

  const updateAutocomplete = (value: string, caret: number) => {
    const prefix = value.slice(0, caret);

    // Leading /slash command
    const slashM = prefix.match(/^\/([a-z0-9_-]*)$/i);
    if (slashM) {
      const q = slashM[1].toLowerCase();
      const hits: AutocompleteItem[] = SLASH_COMMANDS.filter(
        (c) => !q || c.cmd.includes(q) || c.desc.toLowerCase().includes(q)
      ).map((c) => ({ type: "slash", cmd: c.cmd, desc: c.desc }));
      setAcItems(hits);
      setAcSelected(0);
      setAcRange({ start: 0, end: caret });
      return;
    }

    // @mention for sessions/machines/files
    const atM = prefix.match(/(?:^|\s)@([^\s]*)$/);
    if (atM) {
      const query = atM[1];
      const tokenStart = caret - query.length - 1;
      const atColZero = tokenStart === 0;
      const immediate: AutocompleteItem[] = [];
      if (atColZero) {
        for (const s of sessions.values()) {
          if (s.archived_at_ms) continue;
          const hay = `${s.owner_name} ${s.title} ${s.driver}`;
          if (fuzzyScore(hay, query) !== null) {
            immediate.push({
              type: "session",
              sessionId: s.session_id,
              title: s.title,
              ownerName: s.owner_name || "local",
              driver: s.driver,
            });
          }
        }
        for (const p of sortedPeers) {
          if (fuzzyScore(p.label, query) !== null) {
            immediate.push({ type: "spawn", endpointId: p.endpoint_id, nodeLabel: p.label });
          }
        }
      }
      const trimmed = immediate.slice(0, 6);
      setAcItems(trimmed);
      setAcSelected(0);
      setAcRange({ start: tokenStart, end: caret });

      fetchFiles(query).then((files) => {
        const fileItems: AutocompleteItem[] = files
          .slice(0, atColZero ? 5 : 10)
          .map((path) => ({ type: "file", path }));
        const merged = atColZero ? [...trimmed, ...fileItems] : fileItems;
        setAcItems(merged);
        setAcSelected(0);
      });
      return;
    }

    setAcItems([]);
    setAcRange(null);
  };

  const applyAutocomplete = (item: AutocompleteItem) => {
    const range = acRange;
    setAcItems([]);
    setAcRange(null);
    if (!range) return;

    if (item.type === "slash") {
      setSessionDraft(sid, `${item.cmd} `);
      textareaRef.current?.focus();
      return;
    }
    if (item.type === "file") {
      const next = `${draft.slice(0, range.start)}@${item.path} ${draft.slice(range.end)}`;
      setSessionDraft(sid, next);
      textareaRef.current?.focus();
      return;
    }
    if (item.type === "session") {
      setRouteTarget({
        type: "session",
        sessionId: item.sessionId,
        title: item.title,
        ownerName: item.ownerName,
      });
      setSessionDraft(sid, draft.slice(range.end).trimStart());
      textareaRef.current?.focus();
      return;
    }
    if (item.type === "spawn") {
      setRouteTarget({
        type: "spawn",
        endpointId: item.endpointId,
        nodeLabel: item.nodeLabel,
      });
      setSessionDraft(sid, draft.slice(range.end).trimStart());
      textareaRef.current?.focus();
    }
  };

  const handlePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    for (const item of Array.from(items)) {
      if (item.kind === "file" && item.type.startsWith("image/")) {
        const file = item.getAsFile();
        if (!file) continue;
        e.preventDefault();
        const reader = new FileReader();
        reader.onload = () => {
          const dataUrl = String(reader.result || "");
          addComposerImage({
            name: file.name || "screenshot.png",
            dataUrl,
            width: 0,
            height: 0,
            bytes: file.size || 0,
          });
        };
        reader.readAsDataURL(file);
        return;
      }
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
          const cur = draftsBySession.get(sid) || "";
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
    const arg = rest.join(" ").trim();
    switch (cmd.toLowerCase()) {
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
        await archiveSession(sid, true);
        return true;
      case "/new":
        await selectSession(null);
        return true;
      case "/rename":
        if (arg) {
          await api(`/api/sessions/${encodeURIComponent(sid)}`, {
            method: "PATCH",
            body: JSON.stringify({ title: arg }),
          });
          showToast(`Renamed to "${arg}"`);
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
        return false;
    }
  };

  const handleSubmit = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (sending || isMoved) return;
    const trimmed = draft.trim();
    if (!trimmed && composerComments.length === 0 && composerImages.length === 0) return;

    if (trimmed.startsWith("/") && !routeTarget) {
      const handled = await executeSlash(trimmed);
      if (handled) {
        setSessionDraft(sid, "");
        return;
      }
    }

    // Build final prompt text including inline diff comments & pasted image markers
    const sections: string[] = [];
    if (composerComments.length > 0) {
      const commentBlock = composerComments
        .map((c) => `- \`${c.file}:${c.line}\`${c.snippet ? ` (\`${c.snippet}\`)` : ""}: ${c.note}`)
        .join("\n");
      sections.push(`Review comments:\n${commentBlock}`);
    }
    if (trimmed) sections.push(trimmed);
    if (composerImages.length > 0) {
      sections.push(
        composerImages
          .map((img) => `[Attached image: ${img.name} (${formatBytes(img.bytes)})]`)
          .join("\n")
      );
    }
    const payloadText = sections.join("\n\n");

    setSending(true);
    try {
      if (routeTarget) {
        if (routeTarget.type === "spawn") {
          const drivers = getPeerDrivers(routeTarget.endpointId);
          await spawnSession({
            node_id: routeTarget.endpointId,
            title: payloadText.slice(0, 42),
            driver: pickDefaultDriver(drivers),
            workspace: { path: "." },
            initial_prompt: payloadText,
          });
          showToast(`Started session on @${routeTarget.nodeLabel}`);
        } else if (routeKind === "envelope" && routeTarget.sessionId !== sid) {
          await api("/api/envelopes", {
            method: "POST",
            body: JSON.stringify({
              from_session_id: sid,
              to_session_id: routeTarget.sessionId,
              body: payloadText,
              attach_workspace: routeAttachWs,
              priority: promptMode === "steer" ? "interrupt" : "normal",
            }),
          });
          showToast(`Sent envelope to @${routeTarget.ownerName} / ${routeTarget.title}`, {
            label: "Open",
            onClick: () => selectSession(routeTarget.sessionId),
          });
        } else {
          await sendPrompt(routeTarget.sessionId, payloadText);
          if (routeTarget.sessionId !== sid) {
            showToast(`Sent to @${routeTarget.ownerName} / ${routeTarget.title}`, {
              label: "Open",
              onClick: () => selectSession(routeTarget.sessionId),
            });
          }
        }
        setRouteTarget(null);
      } else {
        await sendPrompt(sid, payloadText);
      }

      setSessionDraft(sid, "");
      composerComments.forEach((c) => removeComposerComment(c.id));
      composerImages.forEach((img) => removeComposerImage(img.id));
    } catch (err) {
      showToast(`Send failed: ${(err as Error).message}`);
    } finally {
      setSending(false);
    }
  };

  return (
    <div
      className={`shrink-0 border-t ${mobile ? "px-2.5 pt-2 pb-2 safe-bottom" : "px-5 py-3"}`}
      style={{ borderColor: "var(--w-border)", background: "var(--w-bg)" }}
    >
      <div className="max-w-[760px] mx-auto relative">
        {/* Visible Queued Prompts strip */}
        {queued.length > 0 && (
          <div className="mb-2 space-y-1">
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
                  <span className="truncate w-text-secondary">{q.text}</span>
                </div>
                <div className="flex items-center gap-1 shrink-0">
                  {driverDesc?.mid_turn_steer !== false && (
                    <button
                      type="button"
                      onClick={() => steerQueuedPromptNow(sid, q.id)}
                      className="w-btn w-btn-ghost w-btn-xs"
                    >
                      Steer now
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => removeQueuedPrompt(sid, q.id)}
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
            className="absolute bottom-full left-0 right-0 mb-1.5 max-h-60 overflow-y-auto rounded-lg border p-1 z-30"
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
                  onMouseDown={(e) => {
                    e.preventDefault();
                    applyAutocomplete(item);
                  }}
                  className="flex items-center justify-between gap-2 w-full px-2.5 py-1.5 rounded-md text-xs text-left"
                  style={{ background: sel ? "var(--w-bg-active)" : undefined }}
                >
                  {item.type === "slash" && (
                    <>
                      <span className="w-mono font-medium" style={{ color: "var(--w-accent-text)" }}>
                        {item.cmd}
                      </span>
                      <span className="w-muted truncate">{item.desc}</span>
                    </>
                  )}
                  {item.type === "file" && (
                    <>
                      <span className="flex items-center gap-1.5 min-w-0">
                        <FileCode2 size={12} className="w-muted shrink-0" />
                        <span className="w-mono truncate">{item.path}</span>
                      </span>
                      <span className="w-muted shrink-0">file</span>
                    </>
                  )}
                  {item.type === "session" && (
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
                        <span>New session on @{item.nodeLabel}</span>
                      </span>
                      <span className="w-muted">spawn</span>
                    </>
                  )}
                </button>
              );
            })}
          </div>
        )}

        {/* Composer container */}
        <form
          onSubmit={handleSubmit}
          className="w-card-focus rounded-xl border transition-colors"
          style={{
            background: "var(--w-bg-panel)",
            borderColor: "var(--w-border)",
            boxShadow: "var(--w-card-highlight), var(--w-shadow-sm)",
          }}
        >
          {/* @route banner */}
          {routeTarget && (
            <div
              className="flex items-center justify-between gap-2 px-3 py-1.5 border-b text-xs flex-wrap"
              style={{ borderColor: "var(--w-border)", background: "var(--w-accent-soft)" }}
            >
              <span className="font-medium truncate">
                {routeTarget.type === "session"
                  ? `↪ @${routeTarget.ownerName} / ${routeTarget.title}`
                  : `↪ Start new session on @${routeTarget.nodeLabel}`}
              </span>
              <div className="flex items-center gap-2">
                {routeTarget.type === "session" && (
                  <>
                    <div className="inline-flex rounded border overflow-hidden text-[11px]" style={{ borderColor: "var(--w-border)" }}>
                      <button
                        type="button"
                        onClick={() => setRouteKind("direct")}
                        className="px-2 py-0.5"
                        style={{ background: routeKind === "direct" ? "var(--w-bg-active)" : "transparent" }}
                      >
                        Direct
                      </button>
                      <button
                        type="button"
                        onClick={() => setRouteKind("envelope")}
                        className="px-2 py-0.5"
                        style={{ background: routeKind === "envelope" ? "var(--w-bg-active)" : "transparent" }}
                      >
                        Envelope
                      </button>
                    </div>
                    {routeKind === "envelope" && (
                      <label className="inline-flex items-center gap-1 text-[11px] cursor-pointer">
                        <input
                          type="checkbox"
                          checked={routeAttachWs}
                          onChange={(e) => setRouteAttachWs(e.target.checked)}
                        />
                        <span>Attach diff</span>
                      </label>
                    )}
                  </>
                )}
                <button
                  type="button"
                  onClick={() => setRouteTarget(null)}
                  className="w-muted hover:text-[var(--w-text)]"
                  aria-label="Clear route"
                >
                  <X size={13} />
                </button>
              </div>
            </div>
          )}

          {/* Inline diff comments + pasted image chips */}
          {(composerComments.length > 0 || composerImages.length > 0) && (
            <div className="flex items-center gap-1.5 flex-wrap px-3 pt-2">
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
              {composerImages.map((img) => (
                <span
                  key={img.id}
                  className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md text-[11.5px] border"
                  style={{ background: "var(--w-bg-elev)", borderColor: "var(--w-border)" }}
                >
                  <img src={img.dataUrl} alt={img.name} className="w-4 h-4 rounded object-cover" />
                  <span className="truncate max-w-[140px]">{img.name}</span>
                  <button
                    type="button"
                    onClick={() => removeComposerImage(img.id)}
                    className="w-muted hover:text-[var(--w-text)]"
                    aria-label="Remove image"
                  >
                    <X size={11} />
                  </button>
                </span>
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
              onPaste={handlePaste}
              onChange={(e) => {
                setSessionDraft(sid, e.target.value);
                updateAutocomplete(e.target.value, e.target.selectionStart || 0);
              }}
              onKeyDown={(e) => {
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
                if (e.key === "Enter" && !e.shiftKey && !mobile && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  handleSubmit();
                }
              }}
              rows={1}
              placeholder={
                mobile
                  ? `Message ${activeSession.driver}…`
                  : isRunning
                    ? `Queue follow-up or steer ${activeSession.driver}…`
                    : `Message ${activeSession.driver}, /command, or @file…`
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
            {/* Left: Model / Effort / Approvals pickers (Desktop) */}
            {!mobile ? (
              <div className="flex items-center gap-1 flex-wrap">
                {/* Model picker */}
                <button
                  type="button"
                  onClick={() => setOpenPicker(openPicker === "model" ? null : "model")}
                  className="w-btn w-btn-ghost w-btn-xs gap-1 max-w-[220px]"
                  title={activeSession.model ? `Model: ${activeSession.model}` : "Choose model"}
                  aria-expanded={openPicker === "model"}
                >
                  <Sparkles size={11} className="w-muted shrink-0" />
                  <span className="truncate">{formatModelDisplay(driverDesc, activeSession.model)}</span>
                  <ChevronDown size={10} className="w-muted shrink-0" />
                </button>

                {/* Effort picker */}
                {(effortOpts.levels.length > 0 || activeSession.effort) && (
                  <button
                    type="button"
                    onClick={() => setOpenPicker(openPicker === "effort" ? null : "effort")}
                    className="w-btn w-btn-ghost w-btn-xs gap-1"
                    aria-expanded={openPicker === "effort"}
                  >
                    <span>{formatEffortLabel(activeSession.effort || effortOpts.defaultEffort)}</span>
                    <ChevronDown size={10} className="w-muted" />
                  </button>
                )}

                {/* Approvals picker — neutral when matching global default, tinted when deviating */}
                <button
                  type="button"
                  onClick={() => setOpenPicker(openPicker === "permission" ? null : "permission")}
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
                  <span>{formatPermissionLabel(effectivePerm)}</span>
                  <ChevronDown size={10} />
                </button>

                {/* Popover menu */}
                {openPicker && (
                  <div
                    className="absolute bottom-9 left-2 w-64 rounded-lg border p-1.5 z-40 max-h-72 overflow-y-auto"
                    style={{
                      background: "var(--w-bg-panel)",
                      borderColor: "var(--w-border-strong)",
                      boxShadow: "var(--w-shadow)",
                    }}
                  >
                    {openPicker === "model" && (
                      <>
                        <div className="px-2 py-1 text-[11px] font-medium w-muted">
                          Model · {activeSession.driver}
                        </div>
                        <button
                          type="button"
                          onClick={() => {
                            setOpenPicker(null);
                            updateSessionConfig(sid, { model: null });
                          }}
                          className="flex items-center gap-2 w-full px-2 py-1.5 rounded text-xs hover:bg-[var(--w-bg-hover)] text-left"
                        >
                          <span className="w-3.5">{!activeSession.model && <Check size={12} />}</span>
                          <span>Default</span>
                        </button>
                        {activeSession.model &&
                          !(driverDesc?.models || []).some((m) => m.id === activeSession.model) && (
                            <div
                              className="flex items-start gap-2 w-full px-2 py-1.5 rounded text-xs"
                              style={{ background: "var(--w-bg-active)" }}
                            >
                              <span className="w-3.5 mt-0.5 shrink-0">
                                <Check size={12} />
                              </span>
                              <span className="min-w-0">
                                <span className="block font-medium truncate">
                                  {formatModelDisplay(driverDesc, activeSession.model)}
                                </span>
                                <span className="block text-[10px] w-mono w-muted truncate" title={activeSession.model}>
                                  {activeSession.model}
                                </span>
                              </span>
                            </div>
                          )}
                        {(driverDesc?.models || []).map((m) => (
                          <button
                            key={m.id}
                            type="button"
                            onClick={() => {
                              setOpenPicker(null);
                              updateSessionConfig(sid, { model: m.id });
                            }}
                            className="flex items-start gap-2 w-full px-2 py-1.5 rounded text-xs hover:bg-[var(--w-bg-hover)] text-left"
                          >
                            <span className="w-3.5 mt-0.5">{activeSession.model === m.id && <Check size={12} />}</span>
                            <span className="min-w-0">
                              <span className="block font-medium">{m.label}</span>
                              {m.description && <span className="block text-[10.5px] w-muted">{m.description}</span>}
                            </span>
                          </button>
                        ))}
                        {driverDesc?.supports_custom_model !== false && (
                          <button
                            type="button"
                            onClick={() => {
                              setOpenPicker(null);
                              setActiveModal({ kind: "custom_model", sessionId: sid });
                            }}
                            className="flex items-center gap-2 w-full px-2 py-1.5 rounded text-xs hover:bg-[var(--w-bg-hover)] text-left w-muted"
                          >
                            <span className="w-3.5" />
                            <span>Custom model ID…</span>
                          </button>
                        )}
                      </>
                    )}

                    {openPicker === "effort" && (
                      <>
                        <div className="px-2 py-1 text-[11px] font-medium w-muted">Reasoning Effort</div>
                        <button
                          type="button"
                          onClick={() => {
                            setOpenPicker(null);
                            updateSessionConfig(sid, { effort: null });
                          }}
                          className="flex items-center gap-2 w-full px-2 py-1.5 rounded text-xs hover:bg-[var(--w-bg-hover)] text-left"
                        >
                          <span className="w-3.5">{!activeSession.effort && <Check size={12} />}</span>
                          <span>Default</span>
                        </button>
                        {effortOpts.levels.map((lv) => (
                          <button
                            key={lv}
                            type="button"
                            onClick={() => {
                              setOpenPicker(null);
                              updateSessionConfig(sid, { effort: lv });
                            }}
                            className="flex items-center gap-2 w-full px-2 py-1.5 rounded text-xs hover:bg-[var(--w-bg-hover)] text-left"
                          >
                            <span className="w-3.5">{activeSession.effort === lv && <Check size={12} />}</span>
                            <span>{formatEffortLabel(lv)}</span>
                          </button>
                        ))}
                      </>
                    )}

                    {openPicker === "permission" && (
                      <>
                        <div className="px-2 py-1 text-[11px] font-medium w-muted">Approvals</div>
                        {permModes.map((m) => (
                          <button
                            key={m}
                            type="button"
                            onClick={() => {
                              setOpenPicker(null);
                              updateSessionConfig(sid, { permission_mode: m });
                            }}
                            className="flex items-start gap-2 w-full px-2 py-1.5 rounded text-xs hover:bg-[var(--w-bg-hover)] text-left"
                          >
                            <span className="w-3.5 mt-0.5">{effectivePerm === m && <Check size={12} />}</span>
                            <span className="min-w-0">
                              <span className="block font-medium">{formatPermissionLabel(m)}</span>
                              <span className="block text-[10.5px] w-muted">{formatPermissionDesc(m)}</span>
                            </span>
                          </button>
                        ))}
                      </>
                    )}
                  </div>
                )}
              </div>
            ) : (
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={toggleVoiceDictation}
                  className="w-btn w-btn-ghost w-btn-icon w-9 h-9"
                  style={{ color: dictating ? "var(--w-red)" : "var(--w-muted)" }}
                  aria-label={dictating ? "Stop dictation" : "Dictate message"}
                >
                  {dictating ? <MicOff size={17} /> : <Mic size={17} />}
                </button>
              </div>
            )}

            {/* Right: Queue | Steer switch (when running) + Send button */}
            <div className="flex items-center gap-1.5">
              {isRunning && !routeTarget && (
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
                    disabled={driverDesc?.mid_turn_steer === false}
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
                  sending ||
                  isMoved ||
                  (!draft.trim() && composerComments.length === 0 && composerImages.length === 0)
                }
                className={`w-btn w-btn-primary ${mobile ? "h-9 px-3.5" : "w-btn-sm px-2.5"}`}
                aria-label="Send message"
              >
                <ArrowUp size={mobile ? 16 : 13} />
                {!mobile && (
                  <span>
                    {routeTarget
                      ? "Route"
                      : isRunning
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
