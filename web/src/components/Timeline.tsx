import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  copyText,
  driverShortTag,
  formatBytes,
  formatModelDisplay,
  formatTime,
  formatTokensCompact,
  formatToolDisplayName,
} from "../api";
import { useStore } from "../store";
import type { EventRecord, PendingApproval, SessionSummary } from "../types";
import { buildEditInlineDiff, renderMarkdownHtml } from "../utils/highlight";
import { computeSessionUsage, getChildRowsForParent, isSubagentToolName } from "../utils/inbox";
import {
  AlertTriangle,
  ArrowDown,
  ArrowDownLeft,
  ArrowUpRight,
  Check,
  ChevronDown,
  ChevronRight,
  CornerDownRight,
  Download,
  FileCode2,
  Globe,
  Loader2,
  Search,
  ShieldAlert,
  StatusGlyph,
  X,
} from "./Icons";

type TimelineBlock =
  | { key: string; kind: "user"; text: string; sourceLabel: string; timestampMs: number }
  | { key: string; kind: "assistant"; text: string; timestampMs: number; showHeader: boolean }
  | { key: string; kind: "reasoning"; text: string; timestampMs: number }
  | {
      key: string;
      kind: "tool";
      callId: string;
      name: string;
      input: Record<string, unknown>;
      output: unknown | null;
      isError: boolean;
      timestampMs: number;
    }
  | {
      key: string;
      kind: "explore_cluster";
      tools: Extract<TimelineBlock, { kind: "tool" }>[];
    }
  | { key: string; kind: "envelope"; direction: "sent" | "received"; from: string; body: string; timestampMs: number }
  | { key: string; kind: "artifact"; name: string; blobHash: string; bytes: number; timestampMs: number }
  | { key: string; kind: "port"; port: number; label: string | null }
  | { key: string; kind: "error"; message: string; timestampMs: number }
  | { key: string; kind: "note"; text: string; timestampMs: number };

const EXPLORE_TOOLS = new Set([
  "read",
  "read_file",
  "view",
  "view_file",
  "grep",
  "ripgrep",
  "search",
  "grep_search",
  "glob",
  "find",
  "find_by_name",
  "ls",
  "list",
  "list_dir",
  "websearch",
  "web_search",
  "webfetch",
  "fetch",
]);

function isExploreTool(name: string): boolean {
  const n = (name || "").trim().toLowerCase();
  if (!n || n.startsWith("wisp_") || n.includes("mcp")) return false;
  return EXPLORE_TOOLS.has(n);
}

function parseInjectedEnvelopePrompt(text: string): {
  firstLine: string;
  body: string;
  msgId: string | null;
  fromSessionId: string | null;
} | null {
  const s = String(text || "");
  if (!s.startsWith("[Message from ")) return null;
  const nl = s.indexOf("\n");
  const firstLine = nl === -1 ? s : s.slice(0, nl);
  if (!firstLine.endsWith("]")) return null;
  const body = nl === -1 ? "" : s.slice(nl + 1);
  const msgIdMatch = firstLine.match(/\bmsg_id:\s*([^,)\]]+)/);
  const fromSessionMatch = firstLine.match(/\bfrom_session:\s*([^,)\]]+)/);
  return {
    firstLine,
    body: body.trim(),
    msgId: msgIdMatch ? msgIdMatch[1].trim() : null,
    fromSessionId: fromSessionMatch ? fromSessionMatch[1].trim() : null,
  };
}

function cleanStandaloneEnvelopePrompt(text: string): string {
  const s = String(text || "");
  if (!s.startsWith("[Message from ")) return s;
  const nl = s.indexOf("\n");
  const firstLine = nl === -1 ? s : s.slice(0, nl);
  if (!firstLine.endsWith("]")) return s;
  const cleanedHeader = firstLine.replace(
    /\s*\((?:msg_id|from_session|correlation_id):[^)]*\)(?=\]$)/,
    ""
  );
  if (nl === -1) return cleanedHeader;
  return `${cleanedHeader}\n${s.slice(nl + 1)}`;
}

function summarizeToolInput(name: string, input: Record<string, unknown>): string {
  if (!input || typeof input !== "object") return "";
  if (typeof input.command === "string" || typeof input.cmd === "string") {
    return `$ ${String(input.command || input.cmd).split("\n")[0].trim()}`;
  }
  if (typeof input.file_path === "string" || typeof input.path === "string" || typeof input.file === "string") {
    return String(input.file_path || input.path || input.file);
  }
  if (typeof input.message === "string" || typeof input.body === "string" || typeof input.text === "string") {
    const msg = String(input.message || input.body || input.text).replace(/\s+/g, " ").trim();
    return msg.length > 78 ? `${msg.slice(0, 77)}…` : msg;
  }
  if (typeof input.pattern === "string" || typeof input.query === "string") {
    const q = String(input.pattern || input.query).trim();
    // Humanize Claude ToolSearch queries like `select:mcp__wisp__wisp_reply`
    const selectMcp = q.match(/^select:(mcp__.+)$/i);
    if (selectMcp) {
      const fmt = formatToolDisplayName(selectMcp[1]);
      return fmt.prefix ? `${fmt.prefix} · ${fmt.label}` : fmt.label;
    }
    return `"${q}"`;
  }
  if (typeof input.description === "string") return input.description;
  const keys = Object.keys(input);
  if (keys.length > 0 && typeof input[keys[0]] === "string") {
    let val = String(input[keys[0]]).trim();
    // Compact long opaque IDs (UUIDs / msg_01a24f3e-...)
    if (/^(?:msg_|ses_|call_)?[0-9a-f-]{20,}$/i.test(val)) {
      val = `${val.slice(0, 14)}…`;
    }
    return `${keys[0]}=${val.slice(0, 64)}`;
  }
  return name;
}

function formatToolVal(val: unknown): string {
  if (val === null || val === undefined) return "";
  if (typeof val === "string") return val;
  if (typeof val === "object") {
    const o = val as Record<string, unknown>;
    if (typeof o.stdout === "string" || typeof o.stderr === "string" || typeof o.aggregatedOutput === "string") {
      const parts: string[] = [];
      const out = typeof o.stdout === "string" ? o.stdout : typeof o.aggregatedOutput === "string" ? o.aggregatedOutput : "";
      if (out) parts.push(out);
      if (typeof o.stderr === "string" && o.stderr) parts.push(`[stderr]\n${o.stderr}`);
      const code = o.exit_code ?? o.exitCode;
      if (code !== undefined && code !== null) parts.push(`exit ${code}`);
      return parts.join("\n").trim() || "(no output)";
    }
    if (typeof o.output === "string") return o.output;
  }
  try {
    return JSON.stringify(val, null, 2);
  } catch {
    return String(val);
  }
}

function buildTimelineBlocks(events: EventRecord[]): TimelineBlock[] {
  const raw: TimelineBlock[] = [];
  const toolByCall = new Map<string, Extract<TimelineBlock, { kind: "tool" }>>();
  const seenEnvelopeMsgIds = new Set<string>();
  const pendingEnvelopes: Array<{
    msgId: string | null;
    fromSessionId: string | null;
    fromLabel: string;
    body: string;
  }> = [];
  let prevSignificantType: string | null = null;
  let needAssistantHeader = true;

  for (const ev of events) {
    const k = ev.kind;
    switch (k.type) {
      case "envelope_received": {
        const env = k.envelope;
        if (env.msg_id) seenEnvelopeMsgIds.add(env.msg_id);
        pendingEnvelopes.push({
          msgId: env.msg_id || null,
          fromSessionId: env.from?.session_id || null,
          fromLabel: env.from?.label || "",
          body: String(env.body || "").trim(),
        });
        raw.push({
          key: `er:${ev.seq}`,
          kind: "envelope",
          direction: "received",
          from: env.from.label,
          body: env.body,
          timestampMs: ev.timestamp_ms,
        });
        prevSignificantType = "envelope_received";
        needAssistantHeader = true;
        break;
      }
      case "prompt_accepted": {
        const parsedEnv = parseInjectedEnvelopePrompt(k.text);
        const srcSessionId = k.source?.session_id || null;
        const srcLabel = k.source?.label || "";
        const rawTrim = String(k.text || "").trim();

        let suppressDuplicate = false;
        if (parsedEnv && parsedEnv.msgId && seenEnvelopeMsgIds.has(parsedEnv.msgId)) {
          suppressDuplicate = true;
          const idx = pendingEnvelopes.findIndex((e) => e.msgId === parsedEnv.msgId);
          if (idx !== -1) pendingEnvelopes.splice(idx, 1);
        } else if (srcSessionId || parsedEnv) {
          const candidateBody = parsedEnv ? parsedEnv.body : rawTrim;
          const candidateFromSid = srcSessionId || (parsedEnv && parsedEnv.fromSessionId) || null;
          const matchIdx = pendingEnvelopes.findIndex((e) => {
            const bodyMatch =
              e.body.length > 0 &&
              (candidateBody === e.body || candidateBody.startsWith(e.body));
            const sidMatch = Boolean(candidateFromSid && e.fromSessionId === candidateFromSid);
            const labelMatch = Boolean(srcLabel && e.fromLabel === srcLabel);
            return (
              (sidMatch && (bodyMatch || prevSignificantType === "envelope_received")) ||
              (Boolean(parsedEnv) && bodyMatch && (sidMatch || labelMatch || !e.fromSessionId)) ||
              (Boolean(srcSessionId) && prevSignificantType === "envelope_received")
            );
          });
          if (matchIdx !== -1) {
            suppressDuplicate = true;
            pendingEnvelopes.splice(matchIdx, 1);
          }
        }

        prevSignificantType = "prompt_accepted";
        needAssistantHeader = true;
        if (!suppressDuplicate) {
          raw.push({
            key: `u:${ev.seq}`,
            kind: "user",
            text: cleanStandaloneEnvelopePrompt(k.text),
            sourceLabel: k.source?.label || "you",
            timestampMs: ev.timestamp_ms,
          });
        }
        break;
      }
      case "message_delta": {
        const blockKind = k.channel === "reasoning" ? "reasoning" : "assistant";
        const prev = raw[raw.length - 1];
        if (prev && prev.kind === blockKind) {
          prev.text += k.text;
        } else if (blockKind === "assistant") {
          raw.push({
            key: `assistant:${ev.seq}`,
            kind: "assistant",
            text: k.text,
            timestampMs: ev.timestamp_ms,
            showHeader: needAssistantHeader,
          });
          needAssistantHeader = false;
        } else {
          raw.push({
            key: `reasoning:${ev.seq}`,
            kind: "reasoning",
            text: k.text,
            timestampMs: ev.timestamp_ms,
          });
        }
        prevSignificantType = "message_delta";
        break;
      }
      case "tool_call_started": {
        const blk: Extract<TimelineBlock, { kind: "tool" }> = {
          key: `t:${ev.seq}:${k.call_id}`,
          kind: "tool",
          callId: k.call_id,
          name: k.name,
          input: k.input || {},
          output: null,
          isError: false,
          timestampMs: ev.timestamp_ms,
        };
        toolByCall.set(k.call_id, blk);
        raw.push(blk);
        prevSignificantType = "tool_call_started";
        break;
      }
      case "tool_call_output": {
        const hit = toolByCall.get(k.call_id);
        if (hit) {
          hit.output = k.output;
          hit.isError = k.is_error;
        }
        break;
      }
      case "envelope_sent":
        raw.push({
          key: `es:${ev.seq}`,
          kind: "envelope",
          direction: "sent",
          from: k.envelope.from.label,
          body: k.envelope.body,
          timestampMs: ev.timestamp_ms,
        });
        prevSignificantType = "envelope_sent";
        break;
      case "artifact_published":
        raw.push({
          key: `art:${ev.seq}`,
          kind: "artifact",
          name: k.name,
          blobHash: k.blob_hash,
          bytes: k.bytes,
          timestampMs: ev.timestamp_ms,
        });
        break;
      case "port_exposed":
        raw.push({
          key: `port:${ev.seq}:${k.port}`,
          kind: "port",
          port: k.port,
          label: k.label || null,
        });
        break;
      case "error":
        raw.push({
          key: `err:${ev.seq}`,
          kind: "error",
          message: k.message,
          timestampMs: ev.timestamp_ms,
        });
        prevSignificantType = "error";
        break;
      case "migration_note":
        raw.push({
          key: `note:${ev.seq}`,
          kind: "note",
          text: k.text,
          timestampMs: ev.timestamp_ms,
        });
        break;
      default:
        break;
    }
  }

  // Fold consecutive non-error read-only explore tools into quiet clusters
  const folded: TimelineBlock[] = [];
  let i = 0;
  while (i < raw.length) {
    const b = raw[i];
    if (b.kind === "tool" && !b.isError && isExploreTool(b.name)) {
      let j = i + 1;
      while (j < raw.length) {
        const next = raw[j];
        if (next.kind === "tool" && !next.isError && isExploreTool(next.name)) {
          j++;
        } else {
          break;
        }
      }
      if (j - i >= 2) {
        const tools = raw.slice(i, j) as Extract<TimelineBlock, { kind: "tool" }>[];
        folded.push({ key: `exp:${tools[0].key}`, kind: "explore_cluster", tools });
        i = j;
        continue;
      }
    }
    folded.push(b);
    i++;
  }

  return folded;
}

function ApprovalDock({ session, approvals }: { session: SessionSummary; approvals: PendingApproval[] }) {
  const { resolveApproval, showToast } = useStore();
  const [denyNoteId, setDenyNoteId] = useState<string | null>(null);
  const [denyReason, setDenyReason] = useState("");
  const [rawOpenId, setRawOpenId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  if (approvals.length === 0) return null;

  const act = async (
    approvalId: string,
    decision: { type: "allow_once" } | { type: "allow_session" } | { type: "deny"; reason?: string | null }
  ) => {
    setBusyId(approvalId);
    try {
      await resolveApproval(session.session_id, approvalId, decision);
      setDenyNoteId(null);
      setDenyReason("");
    } catch (err) {
      showToast(`Approval failed: ${(err as Error).message}`);
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div
      id="approval-dock"
      className="px-4 py-2.5 space-y-2 border-t shrink-0"
      style={{ borderColor: "var(--w-amber-border)", background: "var(--w-amber-soft)" }}
    >
      {approvals.map((a) => (
        <div
          key={a.approval_id}
          className="max-w-[760px] mx-auto rounded-lg border p-3 space-y-2"
          style={{ background: "var(--w-bg-panel)", borderColor: "var(--w-amber-border)" }}
        >
          <div className="flex items-start justify-between gap-2">
            <div className="flex items-start gap-2 min-w-0">
              <ShieldAlert size={15} style={{ color: "var(--w-amber)", marginTop: 2, flexShrink: 0 }} />
              <div className="min-w-0">
                <div className="text-xs font-semibold">
                  Approval requested · <span className="w-mono">{a.tool}</span>
                </div>
                <div className="text-xs w-text-secondary break-words">{a.summary}</div>
              </div>
            </div>
            <button
              type="button"
              onClick={() => setRawOpenId(rawOpenId === a.approval_id ? null : a.approval_id)}
              className="w-btn w-btn-ghost w-btn-xs shrink-0"
            >
              {rawOpenId === a.approval_id ? "Hide JSON" : "Raw JSON"}
            </button>
          </div>

          {rawOpenId === a.approval_id && (
            <pre
              className="text-[11.5px] w-mono p-2.5 rounded overflow-x-auto max-h-40 border"
              style={{ background: "var(--w-code-bg)", borderColor: "var(--w-border)" }}
            >
              {JSON.stringify(a.args, null, 2)}
            </pre>
          )}

          {denyNoteId === a.approval_id ? (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                act(a.approval_id, { type: "deny", reason: denyReason.trim() || null });
              }}
              className="flex items-center gap-2"
            >
              <input
                type="text"
                value={denyReason}
                onChange={(e) => setDenyReason(e.target.value)}
                placeholder="Tell the agent why or what to do instead…"
                className="w-input h-7 text-xs flex-1"
                autoFocus
              />
              <button type="submit" disabled={busyId === a.approval_id} className="w-btn w-btn-danger w-btn-sm">
                Deny
              </button>
              <button type="button" onClick={() => setDenyNoteId(null)} className="w-btn w-btn-ghost w-btn-sm">
                Cancel
              </button>
            </form>
          ) : (
            <div className="flex items-center gap-1.5 flex-wrap">
              <button
                type="button"
                disabled={busyId === a.approval_id}
                onClick={() => act(a.approval_id, { type: "allow_once" })}
                className="w-btn w-btn-primary w-btn-sm"
              >
                Allow once
              </button>
              <button
                type="button"
                disabled={busyId === a.approval_id}
                onClick={() => act(a.approval_id, { type: "allow_session" })}
                className="w-btn w-btn-sm"
              >
                Allow for session
              </button>
              <button
                type="button"
                disabled={busyId === a.approval_id}
                onClick={() => act(a.approval_id, { type: "deny", reason: null })}
                className="w-btn w-btn-danger w-btn-sm"
              >
                Deny
              </button>
              <button
                type="button"
                disabled={busyId === a.approval_id}
                onClick={() => setDenyNoteId(a.approval_id)}
                className="w-btn w-btn-ghost w-btn-sm"
              >
                Deny with note…
              </button>
            </div>
          )}
        </div>
      ))}
    </div>
  );
}

export function Timeline({ compactMobile = false }: { compactMobile?: boolean }) {
  const {
    activeSession,
    sessions,
    eventsBySession,
    approvalsBySession,
    getPeerDrivers,
    openWorkbench,
    threadSearchOpen,
    threadSearchQuery,
    setThreadSearchOpen,
    setThreadSearchQuery,
  } = useStore();

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [pinnedBottom, setPinnedBottom] = useState(true);
  const [expandedKeys, setExpandedKeys] = useState<Set<string>>(() => new Set());

  const sessionId = activeSession?.session_id || "";
  const events = eventsBySession.get(sessionId) || [];
  const approvals = approvalsBySession.get(sessionId) || [];

  const blocks = useMemo(() => buildTimelineBlocks(events), [events]);
  const usage = useMemo(() => computeSessionUsage(events), [events]);
  const childRows = useMemo(
    () =>
      activeSession
        ? getChildRowsForParent(activeSession.session_id, Array.from(sessions.values()), eventsBySession)
        : [],
    [activeSession, sessions, eventsBySession]
  );

  const searchTerm = threadSearchOpen ? threadSearchQuery.trim().toLowerCase() : "";
  const matchingKeys = useMemo(() => {
    if (!searchTerm) return null;
    const set = new Set<string>();
    for (const b of blocks) {
      let text = "";
      if (b.kind === "user" || b.kind === "assistant" || b.kind === "reasoning") text = b.text;
      else if (b.kind === "tool") text = `${b.name} ${summarizeToolInput(b.name, b.input)} ${formatToolVal(b.output)}`;
      else if (b.kind === "explore_cluster") text = b.tools.map((t) => summarizeToolInput(t.name, t.input)).join(" ");
      else if (b.kind === "error") text = b.message;
      else if (b.kind === "envelope") text = b.body;
      if (text.toLowerCase().includes(searchTerm)) set.add(b.key);
    }
    return set;
  }, [blocks, searchTerm]);

  useEffect(() => {
    if (!pinnedBottom) return;
    const el = scrollRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [events.length, pinnedBottom, sessionId]);

  useEffect(() => {
    setPinnedBottom(true);
    setExpandedKeys(new Set());
  }, [sessionId]);

  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
    setPinnedBottom(dist < 64);
  };

  const toggleExpand = (key: string) => {
    setExpandedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const handleProseClick = async (e: React.MouseEvent) => {
    const target = (e.target as HTMLElement)?.closest("[data-copy-code]") as HTMLElement | null;
    if (!target) return;
    const encoded = target.getAttribute("data-copy-code");
    if (!encoded) return;
    const raw = decodeURIComponent(encoded);
    await copyText(raw);
    const prev = target.textContent;
    target.textContent = "Copied";
    setTimeout(() => {
      target.textContent = prev || "Copy";
    }, 1400);
  };

  if (!activeSession) return null;

  const driverLabel = driverShortTag(activeSession.driver);
  const driverDesc = getPeerDrivers(activeSession.owner_node).find((d) => d.name === activeSession.driver) || null;
  const displayModel = activeSession.model ? formatModelDisplay(driverDesc, activeSession.model) : null;

  return (
    <div className="relative flex flex-col flex-1 min-h-0">
      {/* Scoped ⌘F thread search bar */}
      {threadSearchOpen && (
        <div
          className="flex items-center gap-2 px-4 py-2 border-b text-xs shrink-0"
          style={{ background: "var(--w-bg-elev)", borderColor: "var(--w-border)" }}
        >
          <Search size={13} className="w-muted" />
          <input
            type="text"
            value={threadSearchQuery}
            onChange={(e) => setThreadSearchQuery(e.target.value)}
            placeholder="Find in thread…"
            className="flex-1 bg-transparent border-0 w-unstyled-input text-xs"
            autoFocus
          />
          {matchingKeys && <span className="w-mono w-muted">{matchingKeys.size} matches</span>}
          <button
            type="button"
            onClick={() => {
              setThreadSearchOpen(false);
              setThreadSearchQuery("");
            }}
            className="w-btn w-btn-ghost w-btn-xs px-1"
            aria-label="Close search"
          >
            <X size={13} />
          </button>
        </div>
      )}

      {/* Main scrolling editorial thread */}
      <div
        ref={scrollRef}
        onScroll={onScroll}
        onClick={handleProseClick}
        className={`flex-1 overflow-y-auto ${compactMobile ? "px-3.5 py-4" : "px-6 py-6"}`}
      >
        <div className="max-w-[760px] mx-auto space-y-4">
          {blocks.length === 0 && (
            <div className="py-16 text-center space-y-2">
              <div className="text-[14.5px] font-semibold tracking-[-0.01em]">{activeSession.title}</div>
              <div className="text-xs w-muted">
                {driverLabel} on @{activeSession.owner_name} · Send a prompt below to get started.
              </div>
            </div>
          )}

          {blocks.map((b) => {
            const dimmed = matchingKeys !== null && !matchingKeys.has(b.key);
            const dimStyle = dimmed ? { opacity: 0.25 } : undefined;

            /* Full-width calm Neutral Studio user prompt card (matching editorial vertical rhythm) */
            if (b.kind === "user") {
              return (
                <div
                  key={b.key}
                  style={{
                    ...dimStyle,
                    background: "var(--w-bg-elev)",
                    borderColor: "var(--w-border)",
                  }}
                  className="rounded-lg border px-4 py-3 space-y-1.5"
                >
                  <div className="flex items-center justify-between gap-2 text-[11.5px]">
                    <span className="font-medium w-muted">{b.sourceLabel || "you"}</span>
                    <span className="w-mono w-muted text-[11px]">{formatTime(b.timestampMs)}</span>
                  </div>
                  <div className="text-[14px] leading-[1.6] whitespace-pre-wrap break-words">
                    {b.text}
                  </div>
                </div>
              );
            }

            /* Left-aligned editorial assistant response */
            if (b.kind === "assistant") {
              return (
                <div key={b.key} style={dimStyle} className="space-y-1.5 pt-0.5">
                  {b.showHeader && (
                    <div className="flex items-center justify-between gap-2 text-[11.5px]">
                      <span className="font-semibold w-text-secondary tracking-[-0.005em]">
                        {driverLabel}
                      </span>
                      <span className="w-mono w-muted text-[11px]">{formatTime(b.timestampMs)}</span>
                    </div>
                  )}
                  <div
                    className="w-prose"
                    dangerouslySetInnerHTML={{ __html: renderMarkdownHtml(b.text) }}
                  />
                </div>
              );
            }

            /* Subtle bordered collapsible Reasoning card (zero harsh vertical white bar) */
            if (b.kind === "reasoning") {
              const open = expandedKeys.has(b.key);
              return (
                <div
                  key={b.key}
                  style={{
                    ...dimStyle,
                    background: "var(--w-bg-elev)",
                    borderColor: "var(--w-border)",
                  }}
                  className="rounded-lg border overflow-hidden"
                >
                  <button
                    type="button"
                    onClick={() => toggleExpand(b.key)}
                    className="flex items-center justify-between gap-2 w-full px-3 py-1.5 text-xs w-muted hover:text-[var(--w-text)] transition-colors text-left"
                  >
                    <span className="flex items-center gap-1.5">
                      {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                      <span className="font-medium">Reasoning</span>
                    </span>
                    <span className="text-[11px] w-mono opacity-75">
                      {open ? "hide" : `${b.text.length} chars`}
                    </span>
                  </button>
                  {open && (
                    <div
                      className="px-3.5 py-2.5 border-t text-[12.5px] w-muted whitespace-pre-wrap leading-relaxed"
                      style={{ borderColor: "var(--w-border)", background: "var(--w-bg)" }}
                    >
                      {b.text}
                    </div>
                  )}
                </div>
              );
            }

            /* Collapsed read-only Explore cluster pill */
            if (b.kind === "explore_cluster") {
              const open = expandedKeys.has(b.key);
              const stillRunning = b.tools.some((t) => t.output === null);
              return (
                <div
                  key={b.key}
                  style={{
                    ...dimStyle,
                    background: "var(--w-bg-elev)",
                    borderColor: "var(--w-border)",
                  }}
                  className="rounded-lg border overflow-hidden"
                >
                  <button
                    type="button"
                    onClick={() => toggleExpand(b.key)}
                    className="flex items-center justify-between gap-2 w-full px-3 py-1.5 text-xs w-muted hover:text-[var(--w-text)] transition-colors text-left"
                  >
                    <span className="flex items-center gap-1.5">
                      {stillRunning ? (
                        <Loader2 size={12} className="w-spin" style={{ color: "var(--w-green)" }} />
                      ) : open ? (
                        <ChevronDown size={12} />
                      ) : (
                        <ChevronRight size={12} />
                      )}
                      <span>
                        {stillRunning ? "Exploring" : "Explored"} {b.tools.length} files & searches
                      </span>
                    </span>
                    <span
                      className="inline-flex items-center gap-1 text-[10.5px] w-mono px-1.5 py-0.2 rounded"
                      style={{
                        color: stillRunning ? "var(--w-green)" : "var(--w-green)",
                        opacity: stillRunning ? 1 : 0.8,
                      }}
                    >
                      {!stillRunning && <Check size={10} />}
                      {stillRunning ? "running" : "ok"}
                    </span>
                  </button>
                  {open && (
                    <div
                      className="px-3 py-2 border-t space-y-1"
                      style={{ borderColor: "var(--w-border)", background: "var(--w-code-bg)" }}
                    >
                      {b.tools.map((t) => (
                        <div key={t.key} className="text-[11.5px] w-mono w-muted truncate">
                          <span className="w-text-secondary">{t.name}</span>{" "}
                          <span>{summarizeToolInput(t.name, t.input)}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              );
            }

            /* Tool invocation card */
            if (b.kind === "tool") {
              if (isSubagentToolName(b.name)) {
                const subTitle = String(
                  b.input.description || b.input.title || b.input.role || b.name || "Subagent"
                );
                const status = b.output === null ? "working" : b.isError ? "error" : "done";
                return (
                  <button
                    key={b.key}
                    type="button"
                    style={{
                      ...dimStyle,
                      background: "var(--w-bg-elev)",
                      borderColor: "var(--w-border)",
                    }}
                    onClick={() =>
                      openWorkbench("inspect", {
                        inspect: { kind: "subagent", parentSessionId: activeSession.session_id, callId: b.callId },
                      })
                    }
                    className="flex items-center justify-between gap-2 w-full text-left px-3.5 py-2.5 rounded-lg border hover:border-[var(--w-border-strong)] transition-colors"
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      <CornerDownRight size={13} className="w-muted shrink-0" />
                      <StatusGlyph kind={status} size={13} />
                      <span className="text-xs font-medium truncate">{subTitle}</span>
                      <span className="text-[11px] w-mono w-muted shrink-0">subagent</span>
                    </div>
                    <span className="text-[11.5px] w-muted shrink-0">Inspect →</span>
                  </button>
                );
              }

              const editDiff = buildEditInlineDiff(b.input);
              const open = expandedKeys.has(b.key);
              const summary = summarizeToolInput(b.name, b.input);
              const running = b.output === null;
              const toolFmt = formatToolDisplayName(b.name);

              return (
                <div
                  key={b.key}
                  style={{
                    ...dimStyle,
                    background: "var(--w-bg-elev)",
                    borderColor: b.isError ? "var(--w-red-border)" : "var(--w-border)",
                  }}
                  className="rounded-lg border overflow-hidden transition-colors hover:border-[var(--w-border-strong)]"
                >
                  <div className="flex items-center justify-between gap-2 px-3 py-1.5 min-w-0">
                    <button
                      type="button"
                      onClick={() => toggleExpand(b.key)}
                      title={toolFmt.prefix ? `${toolFmt.raw}` : undefined}
                      className="flex items-center gap-1.5 text-xs w-text-secondary hover:text-[var(--w-text)] min-w-0 flex-1 text-left"
                    >
                      {running ? (
                        <Loader2 size={11} className="w-spin shrink-0" style={{ color: "var(--w-green)" }} />
                      ) : b.isError ? (
                        <AlertTriangle size={11} className="shrink-0" style={{ color: "var(--w-red)" }} />
                      ) : open ? (
                        <ChevronDown size={11} className="shrink-0 w-muted" />
                      ) : (
                        <ChevronRight size={11} className="shrink-0 w-muted" />
                      )}
                      {toolFmt.prefix ? (
                        <span className="inline-flex items-center gap-1 shrink-0 w-mono text-[12px]">
                          <span className="w-muted text-[11px]">{toolFmt.prefix}</span>
                          <span className="w-muted opacity-50">·</span>
                          <span className="font-medium w-text">{toolFmt.label}</span>
                        </span>
                      ) : (
                        <span className="w-mono font-medium shrink-0 text-[12px] w-text">{toolFmt.label}</span>
                      )}
                      {summary && summary !== b.name && (
                        <span className="w-mono truncate w-muted text-[11.5px]">{summary}</span>
                      )}
                    </button>

                    <div className="flex items-center gap-2 shrink-0">
                      {editDiff && (
                        <button
                          type="button"
                          onClick={() => openWorkbench("diff", { focusFile: editDiff.filePath })}
                          className="text-[11px] w-muted hover:text-[var(--w-text)] inline-flex items-center gap-1 transition-colors"
                          title="View in Diff panel"
                        >
                          <FileCode2 size={11} />
                          <span>Diff</span>
                        </button>
                      )}
                      <span
                        className="inline-flex items-center gap-1 text-[10.5px] w-mono px-1.5 py-0.5 rounded"
                        style={{
                          background: running
                            ? "var(--w-green-soft)"
                            : b.isError
                              ? "var(--w-red-soft)"
                              : "transparent",
                          color: running
                            ? "var(--w-green)"
                            : b.isError
                              ? "var(--w-red)"
                              : "var(--w-green)",
                          opacity: !running && !b.isError ? 0.8 : 1,
                        }}
                      >
                        {!running && !b.isError && <Check size={10} />}
                        {running ? "running" : b.isError ? "error" : "ok"}
                      </span>
                    </div>
                  </div>

                  {editDiff && (
                    <div
                      className="border-t overflow-hidden text-[11.5px] w-mono"
                      style={{ borderColor: "var(--w-border)", background: "var(--w-code-bg)" }}
                    >
                      {editDiff.lines.slice(0, open ? 40 : 8).map((ln, idx) => (
                        <div
                          key={idx}
                          className={`px-3 py-0.5 truncate ${ln.kind === "add" ? "w-diff-row-add" : "w-diff-row-del"}`}
                        >
                          <span
                            className="select-none mr-2 font-medium"
                            style={{ color: ln.kind === "add" ? "var(--w-diff-add-ink)" : "var(--w-diff-del-ink)" }}
                          >
                            {ln.kind === "add" ? "+" : "-"}
                          </span>
                          {ln.text}
                        </div>
                      ))}
                    </div>
                  )}

                  {open && b.output !== null && (
                    <pre
                      className="text-[11.5px] w-mono px-3 py-2.5 border-t overflow-x-auto max-h-72 whitespace-pre-wrap break-all m-0"
                      style={{
                        background: "var(--w-code-bg)",
                        borderColor: "var(--w-border)",
                        color: b.isError ? "var(--w-red)" : "var(--w-text-secondary)",
                      }}
                    >
                      {formatToolVal(b.output)}
                    </pre>
                  )}
                </div>
              );
            }

            /* Cross-agent envelope card (deduplicated from injected prompt_accepted!) */
            if (b.kind === "envelope") {
              return (
                <div
                  key={b.key}
                  style={{
                    ...dimStyle,
                    background: "var(--w-envelope-bg)",
                    borderColor: "var(--w-envelope-border)",
                    boxShadow: "inset 2.5px 0 0 var(--w-envelope-accent)",
                  }}
                  className="rounded-lg border px-4 py-3 text-[13px] space-y-1.5"
                >
                  <div className="flex items-center justify-between gap-2 text-[11.5px]">
                    <span
                      className="inline-flex items-center gap-1.5 font-medium min-w-0 truncate"
                      style={{ color: "var(--w-envelope-accent)" }}
                    >
                      {b.direction === "sent" ? (
                        <ArrowUpRight size={12} className="shrink-0" />
                      ) : (
                        <ArrowDownLeft size={12} className="shrink-0" />
                      )}
                      <span className="truncate">
                        {b.direction === "sent" ? "Sent to agent" : `Message from ${b.from}`}
                      </span>
                    </span>
                    <span className="w-mono w-muted text-[11px] shrink-0">{formatTime(b.timestampMs)}</span>
                  </div>
                  <div className="whitespace-pre-wrap break-words leading-relaxed">{b.body}</div>
                </div>
              );
            }

            if (b.kind === "artifact") {
              return (
                <a
                  key={b.key}
                  href={`/api/blobs/${encodeURIComponent(b.blobHash)}?node=${encodeURIComponent(activeSession.owner_node)}`}
                  download={b.name}
                  style={{ ...dimStyle, background: "var(--w-bg-elev)", borderColor: "var(--w-border)" }}
                  className="inline-flex items-center gap-2 px-3 py-1.5 rounded-lg border text-xs hover:border-[var(--w-border-strong)] transition-colors"
                >
                  <Download size={13} className="w-muted" />
                  <span className="font-medium">{b.name}</span>
                  <span className="w-muted w-mono">{formatBytes(b.bytes)}</span>
                </a>
              );
            }

            if (b.kind === "port") {
              return (
                <button
                  key={b.key}
                  type="button"
                  onClick={() => openWorkbench("preview")}
                  style={{
                    ...dimStyle,
                    background: "var(--w-accent-soft)",
                    borderColor: "var(--w-accent-border)",
                    color: "var(--w-accent-text)",
                  }}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full border text-xs font-medium"
                >
                  <Globe size={12} />
                  <span>
                    Preview :{b.port}
                    {b.label ? ` (${b.label})` : ""}
                  </span>
                </button>
              );
            }

            if (b.kind === "error") {
              return (
                <div
                  key={b.key}
                  style={{
                    ...dimStyle,
                    background: "var(--w-red-soft)",
                    color: "var(--w-red)",
                    borderColor: "var(--w-red-border)",
                  }}
                  className="rounded-lg border px-3.5 py-2.5 text-xs whitespace-pre-wrap flex items-start gap-2"
                >
                  <AlertTriangle size={13} className="shrink-0 mt-0.5" />
                  <span className="min-w-0 break-words">{b.message}</span>
                </div>
              );
            }

            return (
              <div key={b.key} style={dimStyle} className="text-xs w-muted text-center py-1">
                {b.text}
              </div>
            );
          })}

          {/* Linked child sessions card strip */}
          {childRows.filter((c) => c.kind === "linked").length > 0 && (
            <div className="pt-2 space-y-2">
              <div className="text-[10.5px] uppercase tracking-[0.07em] w-muted font-semibold">
                Linked Sessions
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                {childRows
                  .filter((c): c is Extract<typeof c, { kind: "linked" }> => c.kind === "linked")
                  .map((c) => (
                    <button
                      key={c.session.session_id}
                      type="button"
                      onClick={() =>
                        openWorkbench("inspect", {
                          inspect: { kind: "linked", sessionId: c.session.session_id },
                        })
                      }
                      className="flex items-center justify-between gap-2 px-3 py-2.5 rounded-lg border text-left hover:border-[var(--w-border-strong)] transition-colors"
                      style={{ background: "var(--w-bg-elev)", borderColor: "var(--w-border)" }}
                    >
                      <div className="flex items-center gap-2 min-w-0">
                        <StatusGlyph
                          kind={
                            c.status === "needs_you"
                              ? "needs_you"
                              : c.status === "error"
                                ? "error"
                                : c.status === "working"
                                  ? "working"
                                  : "done"
                          }
                          size={12}
                        />
                        <div className="min-w-0">
                          <div className="text-xs font-medium truncate">{c.session.title}</div>
                          <div className="text-[11px] w-mono w-muted truncate">
                            @{c.session.owner_name} · {driverShortTag(c.session.driver)}
                          </div>
                        </div>
                      </div>
                      <span className="text-[11px] w-muted shrink-0">Inspect →</span>
                    </button>
                  ))}
              </div>
            </div>
          )}

          {/* Working pulse indicator */}
          {activeSession.state === "running" && (
            <div className="flex items-center gap-2 text-xs w-muted py-1.5">
              <Loader2 size={13} className="w-spin" style={{ color: "var(--w-green)" }} />
              <span>{driverLabel} is working…</span>
            </div>
          )}

          {/* Calm Run Receipt Footer */}
          {usage.turns > 0 && activeSession.state !== "running" && (
            <div
              className="flex items-center justify-between gap-2 pt-3 mt-2 border-t text-[11px] w-mono w-muted"
              style={{ borderColor: "var(--w-border)" }}
            >
              <span className="truncate" title={activeSession.model || undefined}>
                {driverLabel}
                {displayModel ? ` · ${displayModel}` : ""}
              </span>
              <span className="shrink-0">
                {usage.input + usage.output > 0 &&
                  `${formatTokensCompact(usage.input)} in · ${formatTokensCompact(usage.output)} out`}
                {usage.costUsd > 0 && ` · $${usage.costUsd.toFixed(3)}`}
              </span>
            </div>
          )}
        </div>
      </div>

      {/* Floating Jump to Latest button */}
      {!pinnedBottom && (
        <button
          type="button"
          onClick={() => {
            setPinnedBottom(true);
            if (scrollRef.current) {
              scrollRef.current.scrollTo({ top: scrollRef.current.scrollHeight, behavior: "smooth" });
            }
          }}
          className="absolute bottom-3 left-1/2 -translate-x-1/2 w-btn w-btn-sm rounded-full z-20"
          style={{
            background: "var(--w-bg-panel)",
            borderColor: "var(--w-border-strong)",
            boxShadow: "var(--w-shadow)",
          }}
        >
          <ArrowDown size={12} />
          <span>Jump to latest</span>
        </button>
      )}

      {/* Dormant Approval Dock */}
      <ApprovalDock session={activeSession} approvals={approvals} />
    </div>
  );
}
