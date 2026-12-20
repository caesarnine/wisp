import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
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
import { inlineImage } from "../utils/files";
import { usePortals } from "../portals/context";
import { agentName, CONTEXT_PREFIX, portalStatus, sentReport, type Portal } from "../portals/model";
import { Avatar, PortalGlyph } from "../portals/Shared";
import { compactInvitations, isApp, references, type WorkerOffer } from "../portals/links";
import { PortalCard } from "../portals/PortalCard";
import type {
  ApprovalDecision,
  BlobAttachment,
  CompactionPhase,
  EventRecord,
  InteractiveQuestion,
  PendingApproval,
  SessionSummary,
} from "../types";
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
  Info,
  Loader2,
  Minimize2,
  Search,
  ShieldAlert,
  Sparkles,
  StatusGlyph,
  X,
} from "./Icons";

type TimelineBlock =
  | {
      key: string;
      kind: "user";
      text: string;
      sourceLabel: string;
      attachments: BlobAttachment[];
      timestampMs: number;
    }
  | { key: string; kind: "assistant"; text: string; timestampMs: number; showHeader: boolean; linkedHtml?: string; suggestions?: string[] }
  | { key: string; kind: "reasoning"; text: string; timestampMs: number }
  | {
      key: string;
      kind: "tool";
      callId: string;
      name: string;
      toolKind?: string | null;
      input: Record<string, unknown>;
      output: unknown | null;
      isError: boolean;
      timestampMs: number;
      finishedAtMs?: number | null;
      childToolCount: number;
    }
  | {
      key: string;
      kind: "explore_cluster";
      tools: Extract<TimelineBlock, { kind: "tool" }>[];
    }
  | {
      key: string;
      kind: "compaction";
      phase: CompactionPhase;
      trigger?: string | null;
      tokensBefore?: number | null;
      tokensAfter?: number | null;
      summary?: string | null;
      timestampMs: number;
    }
  | {
      key: string;
      kind: "rate_limit";
      status: string;
      message?: string | null;
      resetsAtMs?: number | null;
      utilization?: number | null;
      timestampMs: number;
    }
  | {
      key: string;
      kind: "system_notice";
      category: string;
      title?: string | null;
      body: string;
      timestampMs: number;
    }
  | { key: string; kind: "envelope"; direction: "sent" | "received"; from: string; source?: {session_id?: string | null; node: string}; body: string; timestampMs: number }
  | { key: string; kind: "artifact"; name: string; blobHash: string; mime: string; bytes: number; timestampMs: number }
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

function isExploreTool(name: string, toolKind?: string | null): boolean {
  if (toolKind === "read" || toolKind === "search" || toolKind === "fetch") return true;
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
    if (/^(?:msg_|ses_|call_)?[0-9a-f-]{20,}$/i.test(val)) {
      val = `${val.slice(0, 14)}…`;
    }
    return `${keys[0]}=${val.slice(0, 64)}`;
  }
  return name;
}

function extractExitCode(val: unknown): number | null {
  if (!val || typeof val !== "object") return null;
  const o = val as Record<string, unknown>;
  const raw = o.exit_code ?? o.exitCode;
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  return null;
}

function extractToolOutputImages(val: unknown): Array<{ src: string; alt: string }> {
  const out: Array<{ src: string; alt: string }> = [];
  const visit = (item: unknown) => {
    if (!item || typeof item !== "object") return;
    if (Array.isArray(item)) {
      for (const el of item) visit(el);
      return;
    }
    const o = item as Record<string, unknown>;
    if (o.type === "image") {
      if (typeof o.data === "string" && o.data.length > 0) {
        const mime = String(o.mimeType || o.mime_type || o.media_type || "image/png");
        const src = o.data.startsWith("data:") ? o.data : `data:${mime};base64,${o.data}`;
        out.push({ src, alt: String(o.name || "Tool image") });
      } else if (o.source && typeof o.source === "object") {
        const srcObj = o.source as Record<string, unknown>;
        if (typeof srcObj.data === "string") {
          const mime = String(srcObj.media_type || "image/png");
          out.push({ src: `data:${mime};base64,${srcObj.data}`, alt: "Tool image" });
        }
      }
    } else if (Array.isArray(o.content)) {
      visit(o.content);
    }
  };
  visit(val);
  return out;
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
    if (typeof o.text === "string") return o.text;
  }
  try {
    return JSON.stringify(val, null, 2);
  } catch {
    return String(val);
  }
}

function formatDurationMs(startMs: number, endMs: number | null | undefined): string | null {
  if (!endMs || endMs < startMs) return null;
  const ms = endMs - startMs;
  if (ms < 1000) return `${ms}ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const m = Math.floor(sec / 60);
  const s = Math.round(sec % 60);
  return `${m}m${s}s`;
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
          source: env.from,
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
            attachments: Array.isArray(k.attachments) ? k.attachments : [],
            timestampMs: ev.timestamp_ms,
          });
        }
        break;
      }
      case "message_delta": {
        // Filter child subagent text out of main timeline (rendered inside InspectPanel)
        if (k.parent_call_id) break;
        const blockKind = k.channel === "reasoning" ? "reasoning" : "assistant";
        const prev = raw[raw.length - 1];
        // An async question is a complete message. Keep later progress out
        // of the question, even when it follows with no tool call in between.
        const suggestions = k.suggested_replies?.length ? k.suggested_replies : undefined;
        if (prev && prev.kind === blockKind && !suggestions &&
            !(prev.kind === "assistant" && (prev.suggestions || needAssistantHeader))) {
          prev.text += k.text;
        } else if (blockKind === "assistant") {
          raw.push({
            key: `assistant:${ev.seq}`,
            kind: "assistant",
            text: k.text,
            suggestions,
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
        if (k.parent_call_id) {
          const parent = toolByCall.get(k.parent_call_id);
          if (parent) parent.childToolCount += 1;
          break;
        }
        const blk: Extract<TimelineBlock, { kind: "tool" }> = {
          key: `t:${ev.seq}:${k.call_id}`,
          kind: "tool",
          callId: k.call_id,
          name: k.name,
          toolKind: k.tool_kind,
          input: k.input || {},
          output: null,
          isError: false,
          timestampMs: ev.timestamp_ms,
          finishedAtMs: null,
          childToolCount: 0,
        };
        toolByCall.set(k.call_id, blk);
        raw.push(blk);
        prevSignificantType = "tool_call_started";
        break;
      }
      case "tool_call_output": {
        if (k.parent_call_id) break;
        const hit = toolByCall.get(k.call_id);
        if (hit) {
          hit.output = k.output;
          hit.isError = k.is_error;
          hit.finishedAtMs = ev.timestamp_ms;
        }
        break;
      }
      case "compaction_event": {
        // Update an immediately preceding "started" compaction divider in place when completed/failed
        const last = raw[raw.length - 1];
        if (last && last.kind === "compaction" && last.phase === "started" && k.phase !== "started") {
          last.phase = k.phase;
          last.trigger = k.trigger || last.trigger;
          last.tokensBefore = k.tokens_before ?? last.tokensBefore;
          last.tokensAfter = k.tokens_after ?? last.tokensAfter;
          last.summary = k.summary ?? last.summary;
          last.timestampMs = ev.timestamp_ms;
        } else {
          raw.push({
            key: `cmp:${ev.seq}`,
            kind: "compaction",
            phase: k.phase,
            trigger: k.trigger,
            tokensBefore: k.tokens_before,
            tokensAfter: k.tokens_after,
            summary: k.summary,
            timestampMs: ev.timestamp_ms,
          });
        }
        needAssistantHeader = true;
        break;
      }
      case "rate_limit_notice": {
        raw.push({
          key: `rl:${ev.seq}`,
          kind: "rate_limit",
          status: k.status,
          message: k.message,
          resetsAtMs: k.resets_at_ms,
          utilization: k.utilization,
          timestampMs: ev.timestamp_ms,
        });
        break;
      }
      case "system_notice": {
        raw.push({
          key: `sn:${ev.seq}`,
          kind: "system_notice",
          category: k.category,
          title: k.title,
          body: k.body,
          timestampMs: ev.timestamp_ms,
        });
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
          mime: k.mime,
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
      case "error": {
        // Older Codex sessions can contain both notifications for the same failure.
        const last = raw.at(-1);
        if (last?.kind === "error" && last.message === k.message) break;
        raw.push({
          key: `err:${ev.seq}`,
          kind: "error",
          message: k.message,
          timestampMs: ev.timestamp_ms,
        });
        prevSignificantType = "error";
        break;
      }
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
    if (b.kind === "tool" && !b.isError && isExploreTool(b.name, b.toolKind)) {
      let j = i + 1;
      while (j < raw.length) {
        const next = raw[j];
        if (next.kind === "tool" && !next.isError && isExploreTool(next.name, next.toolKind)) {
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

/* Transport-aware image thumbnail (works over HTTP and zero-knowledge Browser Iroh) */
function BlobImageThumb({
  attachment,
  ownerNode,
  onOpen,
}: {
  attachment: BlobAttachment;
  ownerNode: string;
  onOpen: (url: string, name: string) => void;
}) {
  const { transport } = useStore();
  const [url, setUrl] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    transport
      .resolveBlobUrl(attachment.blob_hash, ownerNode, attachment.mime)
      .then((u) => {
        if (alive) setUrl(u);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [attachment.blob_hash, attachment.mime, ownerNode, transport]);

  if (!url) {
    return (
      <div
        className="w-20 h-20 rounded-lg border flex items-center justify-center text-[10px] w-muted"
        style={{ background: "var(--w-bg)", borderColor: "var(--w-border)" }}
      >
        Loading…
      </div>
    );
  }

  return (
    <button
      type="button"
      onClick={() => onOpen(url, attachment.name)}
      className="group relative rounded-lg overflow-hidden border hover:border-[var(--w-border-strong)] transition-colors"
      style={{ borderColor: "var(--w-border)", background: "var(--w-bg)" }}
      title={`${attachment.name} (${formatBytes(attachment.bytes)}) — click to enlarge`}
    >
      <img src={url} alt={attachment.name} className="max-h-20 max-w-44 object-contain block" />
      <span
        className="absolute bottom-0 inset-x-0 px-1.5 py-0.5 text-[10px] truncate opacity-0 group-hover:opacity-100 transition-opacity"
        style={{ background: "rgba(0,0,0,0.65)", color: "#fff" }}
      >
        {attachment.name}
      </span>
    </button>
  );
}

/* Transport-aware artifact download link */
export function ArtifactLink({
  name,
  blobHash,
  mime,
  bytes,
  ownerNode,
  dimStyle,
}: {
  name: string;
  blobHash: string;
  mime: string;
  bytes: number;
  ownerNode: string;
  dimStyle?: React.CSSProperties;
}) {
  const { transport, showToast } = useStore();
  const [busy, setBusy] = useState(false);

  const handleClick = async (e: React.MouseEvent) => {
    if (transport.mode === "http") return;
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    try {
      const url = await transport.resolveBlobUrl(blobHash, ownerNode, mime);
      const a = document.createElement("a");
      a.href = url;
      a.download = name;
      a.click();
    } catch (err) {
      showToast(`Download failed: ${(err as Error).message}`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <a
      href={
        transport.mode === "http"
          ? `/api/blobs/${encodeURIComponent(blobHash)}?node=${encodeURIComponent(ownerNode)}`
          : "#"
      }
      download={name}
      onClick={handleClick}
      style={{ ...dimStyle, background: "var(--w-bg-elev)", borderColor: "var(--w-border)" }}
      title={name}
      className="inline-flex min-w-0 max-w-full items-center gap-2 px-3 py-1.5 rounded-lg border text-xs hover:border-[var(--w-border-strong)] transition-colors"
    >
      <Download size={13} className="w-muted" />
      <span className="font-medium truncate">{busy ? "Fetching…" : name}</span>
      <span className="w-muted w-mono shrink-0">{formatBytes(bytes)}</span>
    </a>
  );
}

/* Interactive Questions Card (Claude AskUserQuestion / Codex requestUserInput / Pi select) */
function QuestionsApprovalCard({
  approval,
  questions,
  busy,
  onResolve,
}: {
  approval: PendingApproval;
  questions: InteractiveQuestion[];
  busy: boolean;
  onResolve: (decision: ApprovalDecision) => Promise<void>;
}) {
  const [selected, setSelected] = useState<Record<string, string[]>>(() => {
    const init: Record<string, string[]> = {};
    for (const q of questions) {
      if (q.options.length > 0 && !q.multi_select) {
        init[q.id] = [q.options[0].label];
      } else {
        init[q.id] = [];
      }
    }
    return init;
  });
  const [otherText, setOtherText] = useState<Record<string, string>>({});
  const [useOther, setUseOther] = useState<Record<string, boolean>>({});

  const toggleOption = (q: InteractiveQuestion, label: string) => {
    if (q.multi_select) {
      setSelected((prev) => {
        const cur = prev[q.id] || [];
        const has = cur.includes(label);
        return { ...prev, [q.id]: has ? cur.filter((x) => x !== label) : [...cur, label] };
      });
    } else {
      setUseOther((prev) => ({ ...prev, [q.id]: false }));
      setSelected((prev) => ({ ...prev, [q.id]: [label] }));
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const answers: Record<string, string> = {};
    for (const q of questions) {
      const picks = [...(selected[q.id] || [])];
      const custom = (otherText[q.id] || "").trim();
      if (useOther[q.id] && custom) {
        if (q.multi_select) picks.push(custom);
        else {
          answers[q.id] = custom;
          continue;
        }
      } else if (q.options.length === 0 && custom) {
        answers[q.id] = custom;
        continue;
      }
      answers[q.id] = picks.join(", ");
    }
    await onResolve({ type: "submit", answers, persist_session: false });
  };

  return (
    <form onSubmit={handleSubmit} className="space-y-3">
      <div className="flex items-center gap-2">
        <Sparkles size={14} style={{ color: "var(--w-accent-text)", flexShrink: 0 }} />
        <div className="text-xs font-semibold">Agent question · {approval.summary || approval.tool}</div>
      </div>

      <div className="space-y-3 max-h-72 overflow-y-auto pr-1">
        {questions.map((q) => {
          const cur = selected[q.id] || [];
          const otherActive = Boolean(useOther[q.id]) || q.options.length === 0;
          return (
            <div key={q.id} className="space-y-1.5">
              <div className="flex items-center gap-2 flex-wrap">
                {q.header && (
                  <span
                    className="px-1.5 py-0.5 rounded text-[10.5px] font-medium border"
                    style={{ background: "var(--w-bg-elev)", borderColor: "var(--w-border)", color: "var(--w-muted)" }}
                  >
                    {q.header}
                  </span>
                )}
                <span className="text-xs font-medium">{q.prompt}</span>
              </div>

              {q.options.length > 0 && (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
                  {q.options.map((opt) => {
                    const active = cur.includes(opt.label) && !(otherActive && !q.multi_select);
                    return (
                      <button
                        key={opt.label}
                        type="button"
                        onClick={() => toggleOption(q, opt.label)}
                        className="flex items-start gap-2 px-2.5 py-2 rounded-lg border text-left transition-colors"
                        style={{
                          background: active ? "var(--w-accent-soft)" : "var(--w-bg-elev)",
                          borderColor: active ? "var(--w-accent-border)" : "var(--w-border)",
                        }}
                      >
                        <span
                          className="w-3.5 h-3.5 mt-0.5 rounded-full border flex items-center justify-center shrink-0"
                          style={{
                            borderRadius: q.multi_select ? 4 : 999,
                            borderColor: active ? "var(--w-accent)" : "var(--w-border-strong)",
                            background: active ? "var(--w-accent)" : "transparent",
                            color: "#fff",
                          }}
                        >
                          {active && <Check size={9} />}
                        </span>
                        <span className="min-w-0">
                          <span className="block text-xs font-medium">{opt.label}</span>
                          {opt.description && (
                            <span className="block text-[11px] w-muted leading-snug mt-0.5">{opt.description}</span>
                          )}
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}

              {(q.allow_other !== false || q.options.length === 0) && (
                <div className="flex items-center gap-2">
                  {q.options.length > 0 && (
                    <button
                      type="button"
                      onClick={() => {
                        setUseOther((prev) => ({ ...prev, [q.id]: !prev[q.id] }));
                        if (!q.multi_select) setSelected((prev) => ({ ...prev, [q.id]: [] }));
                      }}
                      className="text-[11.5px] w-muted hover:text-[var(--w-text)] shrink-0"
                    >
                      {otherActive ? "Other:" : "+ Other…"}
                    </button>
                  )}
                  {otherActive && (
                    <input
                      type="text"
                      value={otherText[q.id] || ""}
                      onChange={(e) => setOtherText((prev) => ({ ...prev, [q.id]: e.target.value }))}
                      placeholder="Type your response…"
                      className="w-input h-7 text-xs flex-1"
                    />
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>

      <div className="flex items-center gap-1.5 pt-1">
        <button type="submit" disabled={busy} className="w-btn w-btn-primary w-btn-sm">
          Submit answers
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => onResolve({ type: "deny", reason: "Dismissed by user" })}
          className="w-btn w-btn-ghost w-btn-sm"
        >
          Dismiss
        </button>
      </div>
    </form>
  );
}

/* Plan Review Approval Card (Claude ExitPlanMode) */
function PlanReviewCard({
  approval,
  planMarkdown,
  busy,
  onResolve,
}: {
  approval: PendingApproval;
  planMarkdown: string;
  busy: boolean;
  onResolve: (decision: ApprovalDecision) => Promise<void>;
}) {
  const [feedbackOpen, setFeedbackOpen] = useState(false);
  const [feedback, setFeedback] = useState("");

  return (
    <div className="space-y-2.5">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Sparkles size={14} style={{ color: "var(--w-accent-text)", flexShrink: 0 }} />
          <span className="text-xs font-semibold">Plan ready for review</span>
        </div>
        <span className="text-[11px] w-mono w-muted">{approval.tool}</span>
      </div>

      {planMarkdown && (
        <div
          className="rounded-lg border p-3 max-h-60 overflow-y-auto w-prose text-[12.5px]"
          style={{ background: "var(--w-bg)", borderColor: "var(--w-border)" }}
          dangerouslySetInnerHTML={{ __html: renderMarkdownHtml(planMarkdown) }}
        />
      )}

      {feedbackOpen ? (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            onResolve({ type: "deny", reason: feedback.trim() || "Please revise the plan" });
          }}
          className="flex items-center gap-2"
        >
          <input
            type="text"
            value={feedback}
            onChange={(e) => setFeedback(e.target.value)}
            placeholder="Describe what to change in the plan…"
            className="w-input h-7 text-xs flex-1"
            autoFocus
          />
          <button type="submit" disabled={busy} className="w-btn w-btn-primary w-btn-sm">
            Send feedback
          </button>
          <button type="button" onClick={() => setFeedbackOpen(false)} className="w-btn w-btn-ghost w-btn-sm">
            Cancel
          </button>
        </form>
      ) : (
        <div className="flex items-center gap-1.5 flex-wrap">
          <button
            type="button"
            disabled={busy}
            onClick={() => onResolve({ type: "allow_once" })}
            className="w-btn w-btn-primary w-btn-sm"
          >
            Approve & Implement
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => onResolve({ type: "allow_session" })}
            className="w-btn w-btn-sm"
          >
            Approve (Accept Edits)
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => setFeedbackOpen(true)}
            className="w-btn w-btn-ghost w-btn-sm"
          >
            Request changes…
          </button>
        </div>
      )}
    </div>
  );
}

/* JSON-Schema Form Card (MCP / ACP / Pi elicitation) */
function SchemaFormCard({
  approval,
  title,
  schema,
  busy,
  onResolve,
}: {
  approval: PendingApproval;
  title?: string | null;
  schema: Record<string, unknown>;
  busy: boolean;
  onResolve: (decision: ApprovalDecision) => Promise<void>;
}) {
  const properties = (schema?.properties && typeof schema.properties === "object"
    ? schema.properties
    : {}) as Record<string, Record<string, unknown>>;
  const required = new Set(Array.isArray(schema?.required) ? (schema.required as string[]) : []);
  const fieldKeys = Object.keys(properties);

  const [values, setValues] = useState<Record<string, unknown>>(() => {
    const init: Record<string, unknown> = {};
    for (const k of fieldKeys) {
      const def = properties[k]?.default;
      if (def !== undefined) init[k] = def;
      else if (properties[k]?.type === "boolean") init[k] = false;
      else if (Array.isArray(properties[k]?.enum) && (properties[k].enum as unknown[]).length > 0) {
        init[k] = (properties[k].enum as unknown[])[0];
      } else init[k] = "";
    }
    return init;
  });

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const out: Record<string, unknown> = {};
    for (const k of fieldKeys) {
      const spec = properties[k] || {};
      const v = values[k];
      if (spec.type === "number" || spec.type === "integer") {
        const n = Number(v);
        out[k] = Number.isFinite(n) ? n : v;
      } else {
        out[k] = v;
      }
    }
    await onResolve({ type: "submit", answers: out, persist_session: false });
  };

  return (
    <form onSubmit={handleSubmit} className="space-y-2.5">
      <div className="flex items-center gap-2">
        <Info size={14} style={{ color: "var(--w-accent-text)", flexShrink: 0 }} />
        <span className="text-xs font-semibold">{title || approval.summary || approval.tool}</span>
      </div>

      <div className="space-y-2 max-h-60 overflow-y-auto pr-1">
        {fieldKeys.map((key) => {
          const spec = properties[key] || {};
          const label = String(spec.title || key);
          const desc = typeof spec.description === "string" ? spec.description : null;
          const enumVals = Array.isArray(spec.enum) ? spec.enum : null;
          const isBool = spec.type === "boolean";
          const isNum = spec.type === "number" || spec.type === "integer";

          return (
            <div key={key} className="space-y-1">
              {isBool ? (
                <label className="flex items-center gap-2 text-xs cursor-pointer">
                  <input
                    type="checkbox"
                    checked={Boolean(values[key])}
                    onChange={(e) => setValues((p) => ({ ...p, [key]: e.target.checked }))}
                  />
                  <span className="font-medium">{label}</span>
                  {desc && <span className="w-muted">— {desc}</span>}
                </label>
              ) : (
                <>
                  <label className="block text-xs font-medium">
                    {label}
                    {required.has(key) && <span style={{ color: "var(--w-amber)" }}> *</span>}
                  </label>
                  {desc && <div className="text-[11px] w-muted">{desc}</div>}
                  {enumVals ? (
                    <select
                      value={String(values[key] ?? "")}
                      onChange={(e) => setValues((p) => ({ ...p, [key]: e.target.value }))}
                      className="w-input h-8 text-xs"
                    >
                      {enumVals.map((ev) => (
                        <option key={String(ev)} value={String(ev)}>
                          {String(ev)}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <input
                      type={isNum ? "number" : "text"}
                      required={required.has(key)}
                      value={String(values[key] ?? "")}
                      onChange={(e) => setValues((p) => ({ ...p, [key]: e.target.value }))}
                      className="w-input h-8 text-xs"
                    />
                  )}
                </>
              )}
            </div>
          );
        })}
      </div>

      <div className="flex items-center gap-1.5 pt-1">
        <button type="submit" disabled={busy} className="w-btn w-btn-primary w-btn-sm">
          Submit
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => onResolve({ type: "deny", reason: "Cancelled by user" })}
          className="w-btn w-btn-ghost w-btn-sm"
        >
          Cancel
        </button>
      </div>
    </form>
  );
}

function ApprovalPreview({ approval, workspace, workspaceShown }: { approval: PendingApproval; workspace: string; workspaceShown?: boolean }) {
  const args = approval.args;
  const diff = useMemo(() => args && typeof args === "object"
    ? buildEditInlineDiff(args as Record<string, unknown>, undefined, true) : null, [args]);
  if (!args || typeof args !== "object") return null;
  if ("command" in args) {
    const cmd = typeof args.command === "string" ? args.command
      : Array.isArray(args.command) ? JSON.stringify(args.command) : "";
    if (cmd) return <div className="w-approval-edit" role="region" aria-label="Proposed command">
      <pre tabIndex={0} className="w-approval-code w-mono whitespace-pre-wrap p-2.5">{cmd}</pre>
      {"cwd" in args && typeof args.cwd === "string" && (!workspaceShown || args.cwd !== workspace) && <div className="px-2 pb-2 w-muted">{args.cwd}</div>}
    </div>;
  }
  if (!diff) return null;
  const prefix = workspace.replace(/\/$/, "") + "/";
  const path = diff.filePath.startsWith(prefix) ? diff.filePath.slice(prefix.length) : diff.filePath;
  const replaceAll = "replace_all" in args && args.replace_all === true;
  return <div className="w-approval-edit" role="region" aria-label="Proposed changes">
    {(path !== approval.summary || replaceAll) && <div className="px-2 py-1.5 font-medium w-text-secondary">
      {path}{replaceAll ? " · Replace all matches" : ""}
    </div>}
    <div className="w-approval-code w-mono" tabIndex={0}>
      {diff.lines.map(({kind, text}, i) =>
        <div key={i} className={"w-diff-row-" + kind}>
          <span aria-hidden="true">{kind === "del" ? "−" : kind === "add" ? "+" : " "}</span>
          <span>{text}</span>
        </div>)}
    </div>
  </div>;
}

function MigrationNote({ text }: { text: string }) {
  // Keep diagnostics and historical notes available, including fallback reasons.
  const moved = /^Session migrated from '(.+?)' to '(.+?)' \(gen \d+\)/.exec(text);
  let summary = "";
  if (moved) summary = "Moved from " + moved[1] + " to " + moved[2];
  else if (text.startsWith("Materialized git worktree at ")) summary = "Received workspace changes";
  else if (text.startsWith("Isolated git worktree created at ")) summary = "Created isolated workspace";
  if (!summary) return <span>{text}</span>;
  const resumed = text.includes("native session restored");
  return <details className="w-transfer">
    <summary>{summary}{resumed ? " · Session restored" : moved ? " · Checkpoint" : ""}</summary>
    <div>{text}</div>
  </details>;
}

function RetryTurn({ session, events }: { session: SessionSummary; events: EventRecord[] }) {
  const { getPeerDrivers, updateSessionConfig, sendPrompt, showToast } = useStore();
  const [busy, setBusy] = useState(false);
  const [model, setModel] = useState(session.model ?? "");
  const driver = getPeerDrivers(session.owner_node).find(d => d.name === session.driver);
  const prompt = events.findLast(e => e.kind.type === "prompt_accepted")?.kind;
  // A received agent message must never be re-sent as an operator instruction.
  if (prompt?.type !== "prompt_accepted" || prompt.source.session_id ||
    prompt.source.label !== "operator" || parseInjectedEnvelopePrompt(prompt.text) || session.pending_approvals) return null;
  const options = driver?.models ?? [];
  const automatic = options.find(m => m.is_default);
  async function retry() {
    if (busy || prompt?.type !== "prompt_accepted") return;
    setBusy(true);
    try {
      if (model !== (session.model ?? "")) {
        await updateSessionConfig(session.session_id, { model: model || null, effort: null });
      } else if (!model && session.driver === "codex") {
        // Refresh an automatic choice after login or account changes.
        await updateSessionConfig(session.session_id, { model: null });
      }
      await sendPrompt(session.session_id, prompt.text, "follow_up", prompt.attachments);
    } catch (err) {
      showToast((err as Error).message);
    } finally { setBusy(false); }
  }
  return <div className="mt-3 flex flex-wrap gap-2 items-center text-[var(--w-text)]">
    {options.length > 0 && <select aria-label="Retry model" className="w-input min-w-0 max-w-full"
      disabled={busy} value={model} onChange={e => setModel(e.target.value)}>
      <option value="">Automatic{automatic ? " · " + formatModelDisplay(driver, automatic.id) : ""}</option>
      {session.model && !options.some(m => m.id === session.model) && <option value={session.model}>{session.model}</option>}
      {options.map(m => <option key={m.id} value={m.id}>{formatModelDisplay(driver, m.id)}</option>)}
    </select>}
    <button type="button" className="w-btn w-btn-primary" disabled={busy} onClick={retry}>
      {busy ? "Retrying…" : "Retry prompt"}
    </button>
  </div>;
}

export function ApprovalDock({
  session,
  approvals,
  standalone,
}: {
  session: SessionSummary;
  approvals: PendingApproval[];
  standalone?: boolean;
}) {
  const [error, setError] = useState("");
  const { resolveApproval, showToast } = useStore();
  const [denyNoteId, setDenyNoteId] = useState<string | null>(null);
  const [denyReason, setDenyReason] = useState("");
  const [rawOpenId, setRawOpenId] = useState<string | null>(null);
  const [moreId, setMoreId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  if (approvals.length === 0) return null;

  const act = async (approvalId: string, decision: ApprovalDecision) => {
    setBusyId(approvalId);
    try {
      await resolveApproval(session.session_id, approvalId, decision);
      setDenyNoteId(null);
      setDenyReason("");
    } catch (err) {
      if (standalone) setError((err as Error).message);
      else showToast(`Approval failed: ${(err as Error).message}`);
    } finally {
      setBusyId(null);
    }
  };

  const hasInteractiveOnly = approvals.every(
    (a) => a.prompt_kind && a.prompt_kind.kind !== "tool_permission",
  );

  return (
    <div
      id={standalone ? undefined : "approval-dock"}
      className={standalone ? "wi-review-dock" : "px-4 py-2.5 space-y-2 border-t shrink-0"}
      style={{
        borderColor: hasInteractiveOnly ? "var(--w-accent-border)" : "var(--w-amber-border)",
        background: hasInteractiveOnly ? "var(--w-accent-soft)" : "var(--w-amber-soft)",
      }}
    >
      {error && <p role="alert">{error}</p>}
      {approvals.map((a) => {
        const pk = a.prompt_kind;
        const cmd = a.args && typeof a.args === "object" && "command" in a.args ? a.args.command : null;
        const repeatsCommand =
          typeof cmd === "string" &&
          cmd.length > 0 &&
          (a.summary === cmd || a.summary === "Run shell command: " + cmd);
        const borderCol =
          pk && pk.kind !== "tool_permission" ? "var(--w-accent-border)" : "var(--w-amber-border)";

        return (
          <div
            key={a.approval_id}
            className={standalone ? "space-y-3" : "max-w-[760px] mx-auto rounded-lg border p-3 space-y-2"}
            style={{ background: "var(--w-bg-panel)", borderColor: borderCol }}
          >
            {pk?.kind === "questions" ? (
              <QuestionsApprovalCard
                approval={a}
                questions={pk.questions}
                busy={busyId === a.approval_id}
                onResolve={(d) => act(a.approval_id, d)}
              />
            ) : pk?.kind === "plan_review" ? (
              <PlanReviewCard
                approval={a}
                planMarkdown={pk.plan_markdown}
                busy={busyId === a.approval_id}
                onResolve={(d) => act(a.approval_id, d)}
              />
            ) : pk?.kind === "form" ? (
              <SchemaFormCard
                approval={a}
                title={pk.title}
                schema={pk.schema}
                busy={busyId === a.approval_id}
                onResolve={(d) => act(a.approval_id, d)}
              />
            ) : (
              <>
                <div className="flex items-start justify-between gap-2">
                  <div className="flex items-start gap-2 min-w-0">
                    <ShieldAlert size={15} style={{ color: "var(--w-amber)", marginTop: 2, flexShrink: 0 }} />
                    <div className="min-w-0">
                      <div className="text-xs font-semibold">
                        {standalone ? "Permission for " : "Approval requested · "}
                        <span className="w-mono">{a.tool}</span>
                      </div>
                      {!repeatsCommand && (
                        <div className="text-xs w-text-secondary break-words">{a.summary}</div>
                      )}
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

                <ApprovalPreview
                  approval={a}
                  workspace={session.workspace_path}
                  workspaceShown={standalone}
                />
                {rawOpenId === a.approval_id && (
                  <pre
                    className="text-[11.5px] w-mono p-2.5 rounded whitespace-pre-wrap [overflow-wrap:anywhere] overflow-auto max-h-40 border"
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
                    <button
                      type="submit"
                      disabled={busyId === a.approval_id}
                      className="w-btn w-btn-danger w-btn-sm"
                    >
                      Deny
                    </button>
                    <button
                      type="button"
                      onClick={() => setDenyNoteId(null)}
                      className="w-btn w-btn-ghost w-btn-sm"
                    >
                      Cancel
                    </button>
                  </form>
                ) : (
                  <div className="flex items-center gap-1.5 flex-wrap wi-review-actions">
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
                      onClick={() => act(a.approval_id, { type: "deny", reason: null })}
                      className="w-btn w-btn-danger w-btn-sm"
                    >
                      Deny
                    </button>
                    {standalone && (
                      <button
                        type="button"
                        className="w-btn w-btn-ghost w-btn-sm"
                        aria-expanded={moreId === a.approval_id}
                        onClick={() => setMoreId(moreId === a.approval_id ? null : a.approval_id)}
                      >
                        {moreId === a.approval_id ? "Less" : "More…"}
                      </button>
                    )}
                    {(!standalone || moreId === a.approval_id) && (
                      <div className={"flex items-center gap-1.5 flex-wrap" + (standalone ? " w-full" : "")}>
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
                          onClick={() => setDenyNoteId(a.approval_id)}
                          className="w-btn w-btn-ghost w-btn-sm"
                        >
                          Deny with note…
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </>
            )}
          </div>
        );
      })}
    </div>
  );
}

// An envelope can offer its sender's own app. Free-form host names,
// arbitrary Markdown from other sessions and earlier turns aren't proof.
function workerOffer(item: TimelineBlock): WorkerOffer | undefined {
  if (item.kind !== "envelope" || item.direction !== "received" || !item.source?.session_id) return;
  const ref = references(item.body).at(-1);
  if (ref?.kind === "worker-app" && ref.id === item.source.session_id && ref.port)
    return { sid: ref.id, node: item.source.node, port: ref.port };
}

// Keep the underlying events intact for search and the full session view.
function chatBlocks(
  original: TimelineBlock[],
  portals: Portal[],
  sid: string,
  resolve: ReturnType<typeof usePortals>["localDestination"],
  questionKey?: string,
) {
  const items = compactInvitations(original);
  // A continuing turn can scroll the question and choices out of sight.
  // Keep it next to the composer until answered, grouping the intervening
  // activity together. Full session and search retain original chronology.
  if (questionKey && items.at(-1)?.key !== questionKey) {
    const index = items.findIndex(item => item.key === questionKey);
    if (index >= 0) items.push(...items.splice(index, 1));
  }
  type ChatBlock =
    | TimelineBlock
    | { key: string; kind: "worker-app"; sid: string; node: string; port: number }
    | { key: string; kind: "portal"; portal: Portal; updated?: boolean }
    | { key: string; kind: "activity"; count: number; failed: number };
  const out: ChatBlock[] = [];
  // A failed probe followed by more successful work belongs in the
  // activity summary. Keep the last failure expanded if work stops there.
  // Never group across a message, notice, or other visible event.
  const earlierFailures = new Set<string>();
  let laterSuccess = false;
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    if (item.kind === "tool") {
      if (item.isError && laterSuccess) earlierFailures.add(item.key);
      if (!item.isError && item.finishedAtMs != null) laterSuccess = true;
    } else if (item.kind === "explore_cluster") {
      if (item.tools.some(t => t.finishedAtMs != null)) laterSuccess = true;
    } else if (item.kind !== "reasoning") laterSuccess = false;
  }
  const lastMention = new Map<string, string>();
  const offers = new Map<string, Extract<ChatBlock, { kind: "worker-app" }>>();
  const offered = new Map<string, string>();
  const inline = new Map<string, string>();
  const current: WorkerOffer[] = [];
  let request: ReturnType<typeof sentReport>;
  const replies = new Map<string, NonNullable<typeof request>>();
  for (const item of items) {
    if (item.kind === "user") {
      request = sentReport(item.text);
      current.length = 0;
    }
    const offer = workerOffer(item);
    if (offer) {
      current.push(offer);
      const key = offer.sid + ":" + offer.port;
      offered.set(key, item.key);
      offers.set(item.key, { key: "offer:" + key, kind: "worker-app", ...offer });
    }
    if (item.kind !== "assistant") continue;
    if (current.length) {
      // Use the same host resolution for display and click. The lead's
      // repeated address replaces the offer only when it resolves uniquely.
      inline.set(
        item.key,
        renderMarkdownHtml(item.text, (uri) => {
          const dest = resolve(sid, uri, item.text, current);
          if (dest?.kind !== "worker") return;
          const id = dest.worker.session_id;
          offered.delete(id + ":" + dest.port);
          for (const p of portals)
            if (p.session_id === id && p.app_port === dest.port) lastMention.set(p.id, item.key);
          return dest.worker.owner_name;
        }),
      );
    }
    if (request) {
      lastMention.set(request.id, item.key);
      replies.set(item.key, request);
    }
    for (const link of references(item.text)) {
      if (isApp(link)) lastMention.set(link.id, item.key);
      else if (link.kind === "worker-app") {
        offered.delete(link.id + ":" + link.port);
        for (const p of portals)
          if (p.session_id === link.id && p.app_port === link.port) lastMention.set(p.id, item.key);
      }
    }
  }
  // Keep exactly one live result, anchored to the latest reply about its
  // app. Every earlier link still reopens the same view.
  const pending: Portal[] = [];
  const live = new Map<string, Portal[]>();
  for (const p of portals.slice().reverse()) {
    const key = p.session_id + ":" + p.app_port;
    const at = lastMention.get(p.id) || offered.get(key);
    offered.delete(key);
    if (!at) pending.push(p);
    // Keep the device picker available while the selected view is loading.
    // A report from a different device must never supply the selected view's data.
    else if (
      !lastMention.has(p.id) ||
      replies.get(at)?.id === p.id ||
      p.report ||
      p.component ||
      p.views?.some((view) => view.report) ||
      portalStatus(p).tone === "warn"
    ) {
      const list = live.get(at) || [];
      list.push(p);
      live.set(at, list);
    }
  }
  const addPortal = () => {
    const portal = pending.shift()!;
    out.push({ key: portal.id, kind: "portal", portal });
  };
  for (const item of items) {
    if (item.kind === "user") {
      while (pending.length && pending[0].created_at_ms < item.timestampMs) addPortal();
    }
    if (
      item.kind === "reasoning" ||
      item.kind === "explore_cluster" ||
      item.kind === "envelope" ||
      (item.kind === "tool" && (!item.isError || earlierFailures.has(item.key)))
    ) {
      const count = item.kind === "explore_cluster" ? item.tools.length : 1;
      const failed = item.kind === "tool" && item.isError ? 1 : 0;
      const prev = out.at(-1);
      if (prev?.kind === "activity") {
        prev.count += count;
        prev.failed += failed;
      } else out.push({ kind: "activity", key: item.key, count, failed });
    } else if (item.kind === "assistant" && inline.has(item.key)) {
      out.push({ ...item, linkedHtml: inline.get(item.key) });
    } else out.push(item);
    const offer = offers.get(item.key);
    if (offer && offered.get(offer.sid + ":" + offer.port) === item.key) out.push(offer);
    for (const portal of live.get(item.key) || []) {
      const sent = replies.get(item.key);
      const updated =
        sent?.id === portal.id &&
        sent.view === portal.viewer?.view_id &&
        sent.version < portal.version &&
        !!portal.report;
      out.push({ key: portal.id, kind: "portal", portal, updated });
    }
  }
  while (pending.length) addPortal();
  return out;
}

const readingPositions = new Map<string, number>();

function SuggestedReplies({ session, options }: { session: SessionSummary; options: string[] }) {
  const { sendPrompt, showToast } = useStore();
  const [sending, setSending] = useState<number | null>(null);
  const answer = async (index: number) => {
    if (sending !== null) return;
    setSending(index);
    try {
      // Send only the visible answer to the asking session. Leave the
      // operator's draft, files, queue mode and approval decisions alone.
      await sendPrompt(session.session_id, options[index], session.state === "running" ? "steer" : "follow_up");
    } catch (error) {
      setSending(null);
      showToast((error as Error).message || "Couldn’t send your reply.");
    }
  };
  return (
    <div className="wc-suggestions" role="group" aria-label={`Reply to ${agentName(session.driver)}`}>
      {options.map((label, index) => (
        <button key={index} className="wc-outline" type="button" disabled={sending !== null} onClick={() => void answer(index)}>
          <span>{label}</span>
          {sending === index ? <Loader2 className="animate-spin" size={14}/> : <CornerDownRight size={14}/>}
        </button>
      ))}
    </div>
  );
}

export function Timeline({ compactMobile = false, chat = false }: { compactMobile?: boolean; chat?:boolean }) {
  const { portals, open, show, goSession, direct, openLink, openLocal, localDestination, openChatLocal, openWorkerApp, lead, home } = usePortals();
  const {
    setPaletteOpen,
    activeSession,
    sessions,
    eventsBySession,
    toolDeltasBySession,
    approvalsBySession,
    getPeerDrivers,
    openWorkbench,
    threadSearchOpen,
    threadSearchQuery,
    setThreadSearchOpen,
    setThreadSearchQuery,
  } = useStore();

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const positionKey = (chat ? "chat:" : "full:") + activeSession?.session_id;
  const [pinnedBottom, setPinnedBottom] = useState(() => !readingPositions.has(positionKey));
  const [expandedKeys, setExpandedKeys] = useState<Set<string>>(() => new Set());
  const [toolTabByKey, setToolTabByKey] = useState<Record<string, "output" | "input">>({});
  const [lightbox, setLightbox] = useState<{ url: string; name: string } | null>(null);

  useEffect(() => {
    if (!lightbox) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setLightbox(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [lightbox]);

  const sessionId = activeSession?.session_id || "";
  const events = eventsBySession.get(sessionId) || [];
  const toolDeltas = toolDeltasBySession.get(sessionId);
  const approvals = approvalsBySession.get(sessionId) || [];

  const items = useMemo(() => buildTimelineBlocks(events), [events]);
  // Any operator reply (including one on another device) retires the choices.
  const lastQuestionOrReply = chat && !threadSearchOpen && !activeSession?.archived_at_ms &&
    (activeSession?.state === "running" || activeSession?.state === "idle")
      ? items.findLast(b => b.kind === "user" || (b.kind === "assistant" && b.suggestions))
      : undefined;
  const questionKey = lastQuestionOrReply?.kind === "assistant" ? lastQuestionOrReply.key : undefined;
  const blocks = useMemo(() => chat && !threadSearchOpen
    ? chatBlocks(
        items,
        portals.filter(p => p.session_id === sessionId || sessions.get(p.session_id)?.parent_session_id === sessionId),
        sessionId, localDestination, questionKey,
      )
    : items, [chat, threadSearchOpen, items, portals, sessionId, sessions, lead, questionKey]);
  const failure = activeSession?.state === "failed" ? blocks.findLast(b => b.kind === "error") : null;
  const usage = useMemo(() => computeSessionUsage(events, activeSession), [events, activeSession]);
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
      else if (b.kind === "system_notice") text = `${b.title || ""} ${b.body}`;
      else if (b.kind === "compaction") text = b.summary || "compacted";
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
  }, [events.length, blocks.length, toolDeltas, pinnedBottom, sessionId]);

  // A portal can change height without adding a transcript event. Keep the
  // latest message visible through that change or a mobile keyboard resize.
  useEffect(() => {
    const el = scrollRef.current;
    if (!chat || !el || !pinnedBottom) return;
    const observer = new ResizeObserver(() => { el.scrollTop = el.scrollHeight; });
    observer.observe(el);
    const content = el.querySelector(".wc-messages");
    if (content) observer.observe(content);
    return () => observer.disconnect();
  }, [chat, pinnedBottom, sessionId]);

  useLayoutEffect(() => {
    const last = readingPositions.get(positionKey);
    const el = scrollRef.current;
    if (last != null && el) el.scrollTop = last;
    setPinnedBottom(last == null);
    setExpandedKeys(new Set());
    setToolTabByKey({});
  }, [positionKey]);

  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (!el.clientHeight) return;
    setPinnedBottom(dist < 64);
    readingPositions.delete(positionKey);
    if (dist >= 64) {
      readingPositions.set(positionKey, el.scrollTop);
      if (readingPositions.size > 80) readingPositions.delete(readingPositions.keys().next().value!);
    }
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
    const anchor = (e.target as HTMLElement)?.closest<HTMLElement>("button[data-loopback],a[href]");
    const uri = anchor?.dataset.loopback || anchor?.getAttribute("href");
    const replyKey = uri && anchor?.closest<HTMLElement>("[data-reply]")?.dataset.reply;
    if (uri) {
      const index = items.findIndex((item) => item.key === replyKey);
      const reply = items[index];
      const offers: WorkerOffer[] = [];
      for (let i = index - 1; i >= 0 && items[i].kind !== "user"; --i) {
        const offer = workerOffer(items[i]);
        if (offer) offers.push(offer);
      }
      if (openChatLocal(sessionId, uri, e.shiftKey, reply?.kind === "assistant" ? reply.text : "", offers)) {
        e.preventDefault();
        return;
      }
    }
    const live = (e.target as HTMLElement)?.closest<HTMLButtonElement>("button[data-live][data-target]");
    if (live) {
      if (live.dataset.live === "worker-app") openWorkerApp(live.dataset.target!, Number(live.dataset.port), e.shiftKey);
      else openLink(live.dataset.live!, live.dataset.target!, e.shiftKey);
      return;
    }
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

  const workers = chat && !direct ? [...sessions.values()].filter(s =>
    s.thread_id === activeSession.thread_id && s.session_id !== sessionId && !s.archived_at_ms && s.state !== "moved" &&
    !items.some(item => item.kind==="assistant" && item.text.includes("](wisp://session/"+s.session_id+")"))
  ) : [];
  const parentId = direct && activeSession.parent_session_id;
  const parent = parentId ? sessions.get(parentId) : undefined;
  const initial = parentId && items.find(item=>item.kind==="user");
  const brief = parentId && `\n\n[Delegated by Wisp] When finished or blocked, use wisp_send once with target_session="${parentId}" to report your result or blocker to the lead. Keep it brief. Omit secrets and private data. Do not attach the workspace.`;
  const delegation = brief && initial && "text" in initial &&
    [brief + " For a running web app include app_port in wisp_send.", brief].find((suffix) => initial.text.endsWith(suffix));
  const lastReply = workers.length ? blocks.findLast(b=>b.kind==="assistant" && b.showHeader) : null;
  const driverLabel = chat ? agentName(activeSession.driver) : driverShortTag(activeSession.driver);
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

      {/* Main scrolling editorial thread + Floating Jump to Latest anchored above ApprovalDock */}
      <div className="relative flex-1 min-h-0 flex flex-col">
        <div
          ref={scrollRef}
          onScroll={onScroll}
          onClick={handleProseClick}
          className={`flex-1 overflow-y-auto ${compactMobile ? "px-3.5 py-4" : "px-6 py-6"}`}
        >
        <div className={chat ? "wc-messages" : "max-w-[760px] mx-auto space-y-4"}>
          {chat && blocks.length === 0 && <div className="wc-empty-chat">
            <Avatar driver={activeSession.driver}/>
            <h2>{driverLabel} <span>@{activeSession.owner_name}</span></h2>
            {direct ? <p>Messages here go directly to {driverLabel} on @{activeSession.owner_name}.</p> : <>
              <p>Ask me to work across your projects or connect an app.</p>
              <button className="wc-soft" onClick={() => open({kind:"new"})}><PortalGlyph size={16}/>Open a portal</button>
            </>}
          </div>}
          {!chat && blocks.length === 0 && (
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

            if (b.kind === "worker-app") {
              const worker = sessions.get(b.sid);
              if (worker?.owner_node !== b.node || worker?.parent_session_id !== sessionId || worker.archived_at_ms || worker.state === "moved") return null;
              return <button key={b.key} className="wc-soft wi-offer" onClick={(e) => openWorkerApp(b.sid, b.port, e.shiftKey)}>
                <PortalGlyph size={16}/>Open app <span>@{worker.owner_name} · :{b.port}</span><ChevronRight size={14}/>
              </button>;
            }
            if (b.kind === "portal") return <PortalCard key={b.key} portal={b.portal} updated={b.updated}/>;
            if (b.kind === "activity") return <button type="button" key={b.key} className="wc-activity" onClick={() => goSession(activeSession, true)}>
              {b.count === 1 ? "View activity" : `${b.count} steps`}
              {b.failed > 0 && ` · ${b.failed} failed`}<ChevronRight size={13}/>
            </button>;

            /* User prompt card + rendered attached image thumbnails */
            if (b.kind === "user") {
              // Only collapse our exact appended routing instruction, and
              // only on a delegated session's first message. Full sessions
              // always have the original prompt and the complete activity.
              if (initial===b && delegation && b.text.endsWith(delegation) && !b.attachments.length) {
                return <div className="wl-brief" key={b.key} style={dimStyle}>
                  {parent ? <button onClick={()=>parent.session_id===lead?.session_id ? home() : goSession(parent)}>
                    <Avatar driver={parent.driver}/>From {agentName(parent.driver)} @{parent.owner_name}<ChevronRight size={13}/>
                  </button>:<small>Delegated task</small>}
                  <p>{b.text.slice(0,-delegation.length)}</p>
                </div>;
              }
              const [message, context] = chat ? b.text.split(CONTEXT_PREFIX, 2) : [b.text];
              const sent = context && sentReport(b.text);
              const source = context?.match(/^Portal (.+?) \(portal_[\w-]+\) on /)?.[1]
                || context?.match(/^Session (.+?) · /)?.[1]
                || context?.match(/^Terminal (.+?) on @/)?.[1];
              return (
                <div
                  key={b.key}
                  style={{
                    ...dimStyle,
                    background: "var(--w-bg-elev)",
                    borderColor: "var(--w-border)",
                  }}
                  className={chat ? "wc-bubble" : "rounded-lg border px-4 py-3 space-y-2"}
                >
                  {!chat && <div className="flex items-center justify-between gap-2 text-[11.5px]">
                    <span className="font-medium w-muted">{b.sourceLabel || "you"}</span>
                    <span className="w-mono w-muted text-[11px]">{formatTime(b.timestampMs)}</span>
                  </div>}
                  {b.attachments.length > 0 && (
                    <div className="flex items-center gap-2 flex-wrap">
                      {b.attachments.map((att, index) =>
                        inlineImage(att.mime) ? (
                          <BlobImageThumb
                            key={`${att.blob_hash}-${index}`}
                            attachment={att}
                            ownerNode={activeSession.owner_node}
                            onOpen={(url, name) => setLightbox({ url, name })}
                          />
                        ) : (
                          <ArtifactLink
                            key={`${att.blob_hash}-${index}`}
                            name={att.name}
                            blobHash={att.blob_hash}
                            mime={att.mime}
                            bytes={att.bytes}
                            ownerNode={activeSession.owner_node}
                          />
                        )
                      )}
                    </div>
                  )}
                  {b.text && (
                    <div className="text-[14px] leading-[1.6] whitespace-pre-wrap break-words">
                      {message}
                    </div>
                  )}
                  {context && (
                    <details className="wc-attached">
                      <summary>
                        Attached context{source && " · " + source}{sent && " · " + sent.device}
                        {sent && <span className="wi-observation">{sent.detail || sent.title}</span>}
                      </summary>
                      <div>{context}</div>
                    </details>
                  )}
                </div>
              );
            }

            /* Left-aligned editorial assistant response */
            if (b.kind === "assistant") {
              const choices = b.key === questionKey ? b.suggestions : undefined;
              const suffix = choices?.map(label => "\n- " + label).join("");
              const question = suffix && b.text.endsWith(suffix) ? b.text.slice(0, -suffix.length) : null;
              return (
                <div key={b.key} style={dimStyle} className="space-y-1.5 pt-0.5">
                  {chat && b.showHeader && <div className="wc-author">
                    <button onClick={() => direct ? goSession(activeSession, true) : open({kind:"lead"})}><Avatar driver={activeSession.driver}/>{driverLabel}</button>
                    {b===lastReply && <><i className="wc-divider"/><button onClick={() => workers.length===1 ? goSession(workers[0]) : setPaletteOpen(true)}>
                      <span className="wc-av-stack">{workers.slice(0,3).map(w => <Avatar key={w.session_id} driver={w.driver}/>)}</span>
                      <span className="truncate">{workers.length === 1 ? workers[0].title : `${workers.length} sessions`}</span><ChevronRight size={12}/>
                    </button></>}
                  </div>}
                  {!chat && b.showHeader && (
                    <div className="flex items-center justify-between gap-2 text-[11.5px]">
                      <span className="font-semibold w-text-secondary tracking-[-0.005em]">
                        {driverLabel}
                      </span>
                      <span className="w-mono w-muted text-[11px]">{formatTime(b.timestampMs)}</span>
                    </div>
                  )}
                  <div
                    className="w-prose"
                    data-reply={b.key}
                    dangerouslySetInnerHTML={{ __html: question ? renderMarkdownHtml(question) : b.linkedHtml ?? renderMarkdownHtml(b.text) }}
                  />
                  {question && choices && <SuggestedReplies key={sessionId + b.key} session={activeSession} options={choices}/>}
                </div>
              );
            }

            /* Collapsible Reasoning card */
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

            /* Inline Compaction Boundary Divider */
            if (b.kind === "compaction") {
              const open = expandedKeys.has(b.key);
              const tokenShift =
                b.tokensBefore && b.tokensAfter
                  ? ` · ${formatTokensCompact(b.tokensBefore)} → ${formatTokensCompact(b.tokensAfter)}`
                  : b.tokensBefore
                    ? ` · from ${formatTokensCompact(b.tokensBefore)}`
                    : "";
              const trig = b.trigger ? ` (${b.trigger})` : "";

              if (b.phase === "failed") {
                return (
                  <div
                    key={b.key}
                    style={{
                      ...dimStyle,
                      background: "var(--w-amber-soft)",
                      borderColor: "var(--w-amber-border)",
                      color: "var(--w-amber)",
                    }}
                    className="rounded-lg border px-3 py-2 text-xs flex items-center gap-2"
                  >
                    <AlertTriangle size={13} className="shrink-0" />
                    <span>Context compaction failed{b.summary ? `: ${b.summary}` : ""}</span>
                  </div>
                );
              }

              return (
                <div key={b.key} style={dimStyle} className="py-1.5 space-y-1.5">
                  <div className="flex items-center gap-3">
                    <span className="flex-1 h-px" style={{ background: "var(--w-border)" }} />
                    <button
                      type="button"
                      disabled={!b.summary}
                      onClick={() => b.summary && toggleExpand(b.key)}
                      className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full border text-[11px] w-mono w-muted hover:text-[var(--w-text)] disabled:cursor-default transition-colors"
                      style={{ background: "var(--w-bg-elev)", borderColor: "var(--w-border)" }}
                    >
                      {b.phase === "started" ? (
                        <Loader2 size={11} className="w-spin" style={{ color: "var(--w-accent)" }} />
                      ) : (
                        <Minimize2 size={11} className="w-muted" />
                      )}
                      <span>
                        {b.phase === "started"
                          ? `Compacting context${trig}…`
                          : `Context compacted${tokenShift}${trig}`}
                      </span>
                      {b.summary && (open ? <ChevronDown size={11} /> : <ChevronRight size={11} />)}
                    </button>
                    <span className="flex-1 h-px" style={{ background: "var(--w-border)" }} />
                  </div>
                  {open && b.summary && (
                    <div
                      className="rounded-lg border px-3.5 py-2.5 text-xs w-text-secondary whitespace-pre-wrap leading-relaxed"
                      style={{ background: "var(--w-bg-elev)", borderColor: "var(--w-border)" }}
                    >
                      {b.summary}
                    </div>
                  )}
                </div>
              );
            }

            /* Rate-limit Notice Banner */
            if (b.kind === "rate_limit") {
              const isHard =
                b.status.toLowerCase().includes("reject") ||
                b.status.toLowerCase().includes("limit") ||
                (typeof b.utilization === "number" && b.utilization >= 0.95);
              return (
                <div
                  key={b.key}
                  style={{
                    ...dimStyle,
                    background: isHard ? "var(--w-red-soft)" : "var(--w-amber-soft)",
                    borderColor: isHard ? "var(--w-red-border)" : "var(--w-amber-border)",
                    color: isHard ? "var(--w-red)" : "var(--w-amber)",
                  }}
                  className="rounded-lg border px-3.5 py-2 text-xs flex items-center justify-between gap-2 flex-wrap"
                >
                  <span className="flex items-center gap-2 min-w-0">
                    <AlertTriangle size={13} className="shrink-0" />
                    <span className="truncate">
                      {b.message || `Rate limit: ${b.status}`}
                      {typeof b.utilization === "number"
                        ? ` (${Math.round(b.utilization * 100)}%)`
                        : ""}
                    </span>
                  </span>
                  {b.resetsAtMs && (
                    <span className="w-mono text-[11px] shrink-0">
                      resets {formatTime(b.resetsAtMs)}
                    </span>
                  )}
                </div>
              );
            }

            /* System Notice (retries, info, warnings) */
            if (b.kind === "system_notice") {
              const isWarn =
                b.category.toLowerCase().includes("warn") || b.category.toLowerCase().includes("retry");
              return (
                <div
                  key={b.key}
                  style={{
                    ...dimStyle,
                    background: isWarn ? "var(--w-amber-soft)" : "var(--w-bg-elev)",
                    borderColor: isWarn ? "var(--w-amber-border)" : "var(--w-border)",
                    color: isWarn ? "var(--w-amber)" : "var(--w-text-secondary)",
                  }}
                  className="rounded-lg border px-3 py-2 text-xs flex items-start gap-2"
                >
                  {isWarn ? (
                    <AlertTriangle size={13} className="shrink-0 mt-0.5" />
                  ) : (
                    <Info size={13} className="shrink-0 mt-0.5 w-muted" />
                  )}
                  <div className="min-w-0 space-y-0.5">
                    {b.title && <div className="font-medium">{b.title}</div>}
                    <div className="whitespace-pre-wrap break-words">{b.body}</div>
                  </div>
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
                      style={{ color: "var(--w-green)", opacity: stillRunning ? 1 : 0.8 }}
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
              if (isSubagentToolName(b.name, b.toolKind)) {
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
                      <span className="text-[11px] w-mono w-muted shrink-0">
                        subagent{b.childToolCount > 0 ? ` · ${b.childToolCount} tools` : ""}
                      </span>
                    </div>
                    <span className="text-[11.5px] w-muted shrink-0">Inspect →</span>
                  </button>
                );
              }

              const editDiff = buildEditInlineDiff(b.input, b.output);
              const open = expandedKeys.has(b.key);
              const activeToolTab = toolTabByKey[b.key] || "output";
              const summary = summarizeToolInput(b.name, b.input);
              const running = b.output === null;
              const liveDelta = running ? toolDeltas?.get(b.callId) || "" : "";
              const liveTailLines = liveDelta ? liveDelta.split("\n").slice(-6).join("\n") : "";
              const toolFmt = formatToolDisplayName(b.name);
              const duration = formatDurationMs(b.timestampMs, b.finishedAtMs);
              const exitCode = extractExitCode(b.output);
              const outputImages = b.output ? extractToolOutputImages(b.output) : [];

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
                      {duration && (
                        <span className="text-[10.5px] w-mono w-muted hidden sm:inline">{duration}</span>
                      )}
                      {exitCode !== null && !running && (
                        <span
                          className="text-[10.5px] w-mono px-1 py-0.2 rounded"
                          style={{
                            color: exitCode === 0 ? "var(--w-muted)" : "var(--w-red)",
                            background: exitCode === 0 ? "transparent" : "var(--w-red-soft)",
                          }}
                        >
                          exit {exitCode}
                        </span>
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

                  {/* Live streaming output tail while tool is executing */}
                  {running && liveTailLines && (
                    <pre
                      className="text-[11px] w-mono px-3 py-2 border-t overflow-x-auto max-h-32 whitespace-pre-wrap break-all m-0 w-muted"
                      style={{ background: "var(--w-code-bg)", borderColor: "var(--w-border)" }}
                    >
                      {liveTailLines}
                    </pre>
                  )}

                  {editDiff && (
                    <div
                      className="border-t overflow-hidden text-[11.5px] w-mono"
                      style={{ borderColor: "var(--w-border)", background: "var(--w-code-bg)" }}
                    >
                      {editDiff.lines.slice(0, open ? 48 : 8).map((ln, idx) => (
                        <div
                          key={idx}
                          className={`px-3 py-0.5 truncate ${
                            ln.kind === "add"
                              ? "w-diff-row-add"
                              : ln.kind === "del"
                                ? "w-diff-row-del"
                                : "w-muted"
                          }`}
                        >
                          <span
                            className="select-none mr-2 font-medium"
                            style={{
                              color:
                                ln.kind === "add"
                                  ? "var(--w-diff-add-ink)"
                                  : ln.kind === "del"
                                    ? "var(--w-diff-del-ink)"
                                    : "var(--w-muted)",
                            }}
                          >
                            {ln.kind === "add" ? "+" : ln.kind === "del" ? "-" : " "}
                          </span>
                          {ln.text}
                        </div>
                      ))}
                    </div>
                  )}

                  {outputImages.length > 0 && (
                    <div
                      className="flex items-center gap-2 flex-wrap px-3 py-2 border-t"
                      style={{ borderColor: "var(--w-border)", background: "var(--w-code-bg)" }}
                    >
                      {outputImages.map((im, idx) => (
                        <button
                          key={idx}
                          type="button"
                          onClick={() => setLightbox({ url: im.src, name: im.alt })}
                          className="rounded-lg overflow-hidden border hover:border-[var(--w-border-strong)]"
                          style={{ borderColor: "var(--w-border)" }}
                        >
                          <img src={im.src} alt={im.alt} className="max-h-40 max-w-[260px] object-contain block" />
                        </button>
                      ))}
                    </div>
                  )}

                  {/* Expanded Input + Output inspector */}
                  {open && (
                    <div className="border-t" style={{ borderColor: "var(--w-border)", background: "var(--w-code-bg)" }}>
                      <div
                        className="flex items-center justify-between px-3 py-1 border-b text-[11px]"
                        style={{ borderColor: "var(--w-border)", background: "var(--w-bg-elev)" }}
                      >
                        <div className="flex items-center gap-1">
                          <button
                            type="button"
                            onClick={() => setToolTabByKey((p) => ({ ...p, [b.key]: "output" }))}
                            className="px-2 py-0.5 rounded font-medium"
                            style={{
                              background: activeToolTab === "output" ? "var(--w-bg-active)" : "transparent",
                              color: activeToolTab === "output" ? "var(--w-text)" : "var(--w-muted)",
                            }}
                          >
                            Output
                          </button>
                          <button
                            type="button"
                            onClick={() => setToolTabByKey((p) => ({ ...p, [b.key]: "input" }))}
                            className="px-2 py-0.5 rounded font-medium"
                            style={{
                              background: activeToolTab === "input" ? "var(--w-bg-active)" : "transparent",
                              color: activeToolTab === "input" ? "var(--w-text)" : "var(--w-muted)",
                            }}
                          >
                            Input
                          </button>
                        </div>
                        <span className="w-mono w-muted">{formatTime(b.timestampMs)}</span>
                      </div>

                      {activeToolTab === "input" ? (
                        <pre className="text-[11.5px] w-mono px-3 py-2.5 overflow-x-auto max-h-72 whitespace-pre-wrap break-all m-0 w-text-secondary">
                          {JSON.stringify(b.input, null, 2)}
                        </pre>
                      ) : (
                        <pre
                          className="text-[11.5px] w-mono px-3 py-2.5 overflow-x-auto max-h-72 whitespace-pre-wrap break-all m-0"
                          style={{
                            color: b.isError ? "var(--w-red)" : "var(--w-text-secondary)",
                          }}
                        >
                          {running
                            ? liveDelta || "(running…)"
                            : formatToolVal(b.output) || "(no output)"}
                        </pre>
                      )}
                    </div>
                  )}
                </div>
              );
            }

            /* Cross-agent envelope card */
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
                <ArtifactLink
                  key={b.key}
                  name={b.name}
                  blobHash={b.blobHash}
                  mime={b.mime}
                  bytes={b.bytes}
                  ownerNode={activeSession.owner_node}
                  dimStyle={dimStyle}
                />
              );
            }

            if (b.kind === "port") {
              const preview = () => {
                openLocal(sessionId, "localhost:" + b.port);
              };
              return (
                <button
                  key={b.key}
                  type="button"
                  onClick={preview}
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
                  <div className="min-w-0 [overflow-wrap:anywhere]">
                    {failure === b && <strong className="block mb-1">Turn failed</strong>}
                    {b.message}
                    {failure === b && <RetryTurn key={sessionId} session={activeSession} events={events} />}
                  </div>
                </div>
              );
            }

            return (
              <div key={b.key} style={dimStyle} className="text-xs w-muted text-center py-1">
                <MigrationNote text={b.text} />
              </div>
            );
          })}

          {/* Linked child sessions card strip */}
          {!chat && childRows.filter((c) => c.kind === "linked").length > 0 && (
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
          {!chat && usage.turns > 0 && activeSession.state !== "running" && (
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
                {usage.cacheRead > 0 && ` · ${formatTokensCompact(usage.cacheRead)} cached`}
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
      </div>

      {/* Dormant Approval & Interactive Prompt Dock */}
      <ApprovalDock session={activeSession} approvals={approvals} />

      {/* Image Lightbox */}
      {lightbox && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={lightbox.name}
          className="fixed inset-0 z-50 flex flex-col items-center justify-center p-6 w-backdrop"
          onClick={() => setLightbox(null)}
        >
          <div
            className="max-w-[92vw] max-h-[86vh] flex flex-col items-center gap-2.5"
            onClick={(e) => e.stopPropagation()}
          >
            <img
              src={lightbox.url}
              alt={lightbox.name}
              className="max-w-full max-h-[80vh] rounded-lg border object-contain"
              style={{ borderColor: "var(--w-border-strong)", background: "var(--w-bg-panel)" }}
            />
            <div
              className="flex items-center gap-3 text-xs px-3 py-1.5 rounded-full border"
              style={{
                background: "var(--w-bg-panel)",
                borderColor: "var(--w-border-strong)",
                boxShadow: "var(--w-shadow)",
              }}
            >
              <span className="w-mono">{lightbox.name}</span>
              <button type="button" onClick={() => setLightbox(null)} className="w-btn w-btn-xs">
                Close
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
