import { ModelOptions } from "../work/ModelFields";
import { MessageText } from "../work/MessageText";
import { SearchReturn, useMessageJump } from "../work/MessageSearch";
import { useResponseField } from "../work/responses";
import { agentFile } from "../work/locations";
import { agentTitle } from "../work/model";
import { reportOrigin, reportState, type Assignment } from "../work/assignments";
import { useDelivery, supported } from "../work/delivery";
import { useBlobImage } from "./useBlobImage";
import { tabState } from "../utils/storage";
import { splitDetails } from "../work/feedback";
import { useReading } from "../work/reading";
import { useSearchHighlight } from "../work/searchHighlight";
import { useWork } from "../work/context";
import React, { useEffect, useMemo, useState } from "react";
import {
  copyText,
  driverShortTag,
  formatBytes,
  formatTime,
  formatTokensCompact,
  formatToolDisplayName,
} from "../api";
import { useStore } from "../store";
import type {
  AgentEnvelope,
  ApprovalDecision,
  BlobAttachment,
  CompactionPhase,
  EventRecord,
  InteractiveQuestion,
  PendingApproval,
  SessionSummary,
} from "../types";
import { buildEditInlineDiff, renderMarkdownHtml } from "../utils/highlight";
import { nativeSource } from "../utils/native";
import type { NativeSubagent } from "../types";
import { computeSessionUsage, extractNativeSubagents, isSubagentToolName } from "../utils/inbox";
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
  | { key: string; kind: "assistant"; text: string; timestampMs: number; showHeader: boolean }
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
      agent?: NativeSubagent;
    }
  | {
      key: string;
      kind: "tool_group";
      checks: boolean;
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
  | {
      key: string;
      kind: "envelope";
      envelope: AgentEnvelope;
      direction: "sent" | "received";
      from: string;
      body: string;
      timestampMs: number;
    }
  | {
      key: string;
      kind: "artifact";
      name: string;
      blobHash: string;
      mime: string;
      bytes: number;
      timestampMs: number;
    }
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
  if (name === "inspect_workspace") return "Workspace status";
  if (!input || typeof input !== "object") return "";
  // Prefer the actual job or finding over the first key (often a request ID).
  const tool = name.split("__").pop();
  const fields = tool === "wisp_delegate" ? [input.role, input.objective]
    : tool === "wisp_report" ? [input.status, input.summary]
    : tool === "wisp_identify" ? [input.name, input.purpose]
    : null;
  if (fields) return fields.filter((s) => typeof s === "string").join(" · ").replace(/\s+/g, " ").trim();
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
          envelope: env,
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
            sourceLabel: !k.source?.label || ["web", "operator"].includes(k.source.label) ? "You" : k.source.label,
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
      case "session_state_changed": {
        if (k.reason === "daemon_restarted_mid_turn") {
          raw.push({
            key: "restart:" + ev.seq,
            kind: "system_notice",
            category: "warning",
            title: "Turn interrupted by a host restart",
            body: "Pending approvals expired. Check the last actions before asking the agent to continue.",
            timestampMs: ev.timestamp_ms,
          });
          needAssistantHeader = true;
        }
        break;
      }
      case "system_notice": {
        if (k.category === "model") break; // Kept in the model picker.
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
          envelope: k.envelope,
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

  // Cluster only related routine calls. A failed or still-running command
  // remains visible as its own event, and every individual result is retained.
  const routine = (b: TimelineBlock) => {
    if (b.kind !== "tool" || b.isError) return;
    if (isExploreTool(b.name, b.toolKind)) return "explore";
    if (b.name === "Wisp command" && b.output !== null) return "checks";
  };
  const folded: TimelineBlock[] = [];
  let i = 0;
  while (i < raw.length) {
    const b = raw[i];
    const category = routine(b);
    if (category) {
      let j = i + 1;
      while (j < raw.length) {
        const next = raw[j];
        if (routine(next) === category) {
          j++;
        } else {
          break;
        }
      }
      if (j - i >= 2) {
        const tools = raw.slice(i, j) as Extract<TimelineBlock, { kind: "tool" }>[];
        folded.push({ key: `exp:${tools[0].key}`, kind: "tool_group", checks: category === "checks", tools });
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
  const { url, error, retry, failed } = useBlobImage(ownerNode, attachment);
  if (error) {
    return (
      <button type="button" className="w-btn" onClick={retry} title={error}>
        Retry image · {attachment.name}
      </button>
    );
  }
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
      <img
        src={url}
        alt={attachment.name}
        onError={failed}
        loading="lazy"
        className="max-h-20 max-w-44 object-contain block"
      />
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
      window.setTimeout(() => transport.releaseBlobUrl?.(url), 30_000);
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
      className="inline-flex items-center gap-2 px-3 py-1.5 rounded-lg border text-xs hover:border-[var(--w-border-strong)] transition-colors"
    >
      <Download size={13} className="w-muted" />
      <span className="font-medium">{busy ? "Fetching…" : name}</span>
      <span className="w-muted w-mono">{formatBytes(bytes)}</span>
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
  const [selected, setSelected] = useResponseField<Record<string, string[]>>(approval, "selection", () => {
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
  const [otherText, setOtherText] = useResponseField<Record<string, string>>(approval, "answers", {});
  const [useOther, setUseOther] = useResponseField<Record<string, boolean>>(approval, "other", {});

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
    if (busy) return;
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
    <form onSubmit={handleSubmit} className="space-y-3 response-questions">
      <div className="flex items-center gap-2">
        <Sparkles size={14} style={{ color: "var(--w-accent-text)", flexShrink: 0 }} />
        <div className="text-xs font-semibold">
          Agent question
          {approval.summary && !questions.some((q) => q.prompt === approval.summary)
            ? " · " + approval.summary
            : ""}
        </div>
      </div>

      <div className="space-y-3 response-list">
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
                        aria-pressed={active}
                        disabled={busy}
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
                      disabled={busy}
                      aria-pressed={otherActive}
                      className="w-btn w-btn-ghost w-btn-sm shrink-0"
                    >
                      {otherActive ? "Other" : "+ Other…"}
                    </button>
                  )}
                  {otherActive && (
                    <input
                      type="text"
                      aria-label={"Answer · " + q.prompt}
                      disabled={busy}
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
        <button
          type="submit"
          disabled={
            busy || questions.some((q) => (useOther[q.id] || !q.options.length) && !otherText[q.id]?.trim())
          }
          className="w-btn w-btn-primary w-btn-sm"
        >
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
  const [feedbackOpen, setFeedbackOpen] = useResponseField(approval, "requestChanges", false);
  const [feedback, setFeedback] = useResponseField(approval, "feedback", "");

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
          className="flex flex-wrap items-center gap-2"
        >
          <input
            type="text"
            aria-label="Plan feedback"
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

  const [values, setValues] = useResponseField<Record<string, unknown>>(approval, "form", () => {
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

function ApprovalPreview({ approval, workspace }: { approval: PendingApproval; workspace: string }) {
  const args = approval.args;
  const diff = useMemo(() => args && typeof args === "object"
    ? buildEditInlineDiff(args as Record<string, unknown>, undefined, true) : null, [args]);
  if (!args || typeof args !== "object") return null;
  if ("command" in args) {
    const cmd = typeof args.command === "string" ? args.command
      : Array.isArray(args.command) ? JSON.stringify(args.command) : "";
    if (cmd) return <div className="w-approval-edit" role="region" aria-label="Proposed command">
      <pre tabIndex={0} className="w-approval-code w-mono whitespace-pre-wrap p-2.5">{cmd}</pre>
      {"cwd" in args && typeof args.cwd === "string" && <div className="px-2 pb-2 w-muted">{args.cwd}</div>}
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
  const [override, setOverride] = useState<{ from: string; to: string }>();
  const origin = JSON.stringify([session.session_id, session.model, session.effort, session.generation]);
  const model = override?.from === origin ? override.to : (session.model ?? "");
  useEffect(() => setOverride(undefined), [origin]);
  const driver = getPeerDrivers(session.owner_node).find((d) => d.name === session.driver);
  const prompt = events.findLast((e) => e.kind.type === "prompt_accepted")?.kind;
  // A received agent message must never be re-sent as an operator instruction.
  if (
    prompt?.type !== "prompt_accepted" ||
    prompt.source.session_id ||
    prompt.source.label === "Wisp follow-up" ||
    !["operator", "web"].includes(prompt.source.label) ||
    parseInjectedEnvelopePrompt(prompt.text) ||
    session.pending_approvals
  )
    return null;
  const options = driver?.models ?? [];
  async function retry() {
    if (busy || prompt?.type !== "prompt_accepted") return;
    setBusy(true);
    try {
      if (model !== (session.model ?? "")) {
        await updateSessionConfig(session.session_id, { model: model || null });
      } else if (!model && session.driver === "codex") {
        // Refresh an automatic choice after login or account changes.
        await updateSessionConfig(session.session_id, { model: null });
      }
      await sendPrompt(session.session_id, prompt.text, "follow_up", prompt.attachments);
    } catch (err) {
      showToast((err as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="mt-3 flex flex-wrap gap-2 items-center text-[var(--w-text)]">
      {options.length > 0 && (
        <select
          aria-label="Retry model"
          className="w-input min-w-0 max-w-full"
          disabled={busy}
          value={model}
          onChange={(e) => setOverride({ from: origin, to: e.target.value })}
        >
          <ModelOptions agent={driver} model={session.model} />
        </select>
      )}
      <button type="button" className="w-btn w-btn-primary" disabled={busy} onClick={retry}>
        {busy ? "Retrying…" : "Retry prompt"}
      </button>
    </div>
  );
}

function PermissionActions({
  approval,
  disabled,
  decide,
}: {
  approval: PendingApproval;
  disabled: boolean;
  decide: (decision: ApprovalDecision) => Promise<void>;
}) {
  const [more, expand] = useResponseField(approval, "options", false);
  const [note, write] = useResponseField(approval, "reason", "");
  return (
    <div className="permission-actions">
      <div className="flex items-center gap-1.5 flex-wrap">
        <button
          type="button"
          disabled={disabled}
          onClick={() => decide({ type: "allow_once" })}
          className="w-btn w-btn-primary w-btn-sm"
        >
          Allow once
        </button>
        <button
          type="button"
          disabled={disabled}
          onClick={() => decide({ type: "deny", reason: note.trim() || null })}
          className="w-btn w-btn-danger w-btn-sm"
        >
          {note.trim() ? "Deny with note" : "Deny"}
        </button>
        <button
          type="button"
          className="w-btn w-btn-ghost w-btn-sm"
          aria-expanded={more}
          onClick={() => expand(!more)}
        >
          {more ? "Less" : "More"}
          <ChevronDown size={13} />
        </button>
      </div>
      {more && (
        <div className="space-y-2.5 pt-2">
          <label>
            Reason for denying <small className="w-muted">Optional</small>
            <textarea
              className="w-input"
              value={note}
              disabled={disabled}
              rows={2}
              onChange={(e) => write(e.target.value)}
              placeholder="Tell the agent what to change…"
            />
          </label>
          <p className="task-sub">
            The agent CLI may reuse a session permission for similar requests until this session ends.
          </p>
          <button
            type="button"
            disabled={disabled || !!note.trim()}
            className="w-btn w-btn-sm"
            onClick={() => decide({ type: "allow_session" })}
          >
            Allow for session
          </button>
        </div>
      )}
    </div>
  );
}

function permissionPurpose(a: PendingApproval) {
  const args = a.args as Record<string, unknown> | null;
  if (typeof args?.description === "string" && args.description.trim()) return args.description;
  const summary = a.summary?.trim() || "";
  if (typeof args?.command === "string" && summary.replace(/^Run shell command:\s*/i, "") === args.command.trim())
    return "";
  return summary;
}

export function ApprovalDock({ session, approvals, standalone }: { session: SessionSummary; approvals: PendingApproval[]; standalone?: boolean }) {
  const [error, setError] = useState("");
  const { resolveApproval, showToast } = useStore();
  const { readOnly, machines, errors } = useWork();
  const offline = errors.has(session.owner_node);
  const locked =
    offline || readOnly(session.owner_node) || machines.get(session.owner_node)?.access?.approve === false;
  const [rawOpenId, setRawOpenId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  if (approvals.length === 0) return null;

  const act = async (approvalId: string, decision: ApprovalDecision) => {
    if (locked || busyId) return;
    setError("");
    setBusyId(approvalId);
    try {
      await resolveApproval(session.session_id, approvalId, decision);
    } catch (err) {
      if (standalone) setError((err as Error).message);
      else showToast((err as Error).message);
    } finally {
      setBusyId(null);
    }
  };

  const hasInteractiveOnly = approvals.every(
    (a) => a.prompt_kind && a.prompt_kind.kind !== "tool_permission"
  );

  return (
    <div
      id={standalone ? undefined : "approval-dock"}
      className={"permission-group px-4 py-2.5 space-y-2 border-t shrink-0" + (standalone ? " standalone" : "")}
      style={{
        borderColor: hasInteractiveOnly ? "var(--w-accent-border)" : "var(--w-amber-border)",
        background: hasInteractiveOnly ? "var(--w-accent-soft)" : "var(--w-amber-soft)",
      }}
    >
      {error && <p role="alert">{error}</p>}
      {locked && (
        <p className="read-only">
          {offline ? "Reconnect to " + session.owner_name + " to respond." : "View only · Approval access required"}
        </p>
      )}
      {approvals.map((a) => {
        const pk = a.prompt_kind;
        const borderCol =
          pk && pk.kind !== "tool_permission" ? "var(--w-accent-border)" : "var(--w-amber-border)";

        return (
          <div
            key={a.approval_id}
            className="permission-entry max-w-[760px] mx-auto rounded-lg border p-3 space-y-2"
            style={{ background: "var(--w-bg-panel)", borderColor: borderCol }}
          >
            {pk?.kind === "questions" ? (
              <QuestionsApprovalCard
                approval={a}
                questions={pk.questions}
                busy={locked || !!busyId}
                onResolve={(d) => act(a.approval_id, d)}
              />
            ) : pk?.kind === "plan_review" ? (
              <PlanReviewCard
                approval={a}
                planMarkdown={pk.plan_markdown}
                busy={locked || !!busyId}
                onResolve={(d) => act(a.approval_id, d)}
              />
            ) : pk?.kind === "form" ? (
              <SchemaFormCard
                approval={a}
                title={pk.title}
                schema={pk.schema}
                busy={locked || !!busyId}
                onResolve={(d) => act(a.approval_id, d)}
              />
            ) : (
              <>
                <div className="flex items-start justify-between gap-2">
                  <div className="flex items-start gap-2 min-w-0">
                    <ShieldAlert size={15} style={{ color: "var(--w-amber)", marginTop: 2, flexShrink: 0 }} />
                    <div className="min-w-0">
                      <div className="text-xs font-semibold">
                        Allow <span className="w-mono">{a.tool}</span>?
                      </div>
                    </div>
                  </div>
                  <button
                    type="button"
                    aria-expanded={rawOpenId === a.approval_id}
                    onClick={() => setRawOpenId(rawOpenId === a.approval_id ? null : a.approval_id)}
                    className="w-btn w-btn-ghost w-btn-xs shrink-0"
                  >
                    {rawOpenId === a.approval_id ? "Hide JSON" : "Raw JSON"}
                  </button>
                </div>

                {permissionPurpose(a) && <p className="w-text-secondary">{permissionPurpose(a)}</p>}
                <ApprovalPreview approval={a} workspace={session.workspace_path} />
                {rawOpenId === a.approval_id && (
                  <pre
                    className="text-[11.5px] w-mono p-2.5 rounded whitespace-pre-wrap [overflow-wrap:anywhere] overflow-auto max-h-40 border"
                    style={{ background: "var(--w-code-bg)", borderColor: "var(--w-border)" }}
                  >
                    {JSON.stringify(a.args, null, 2)}
                  </pre>
                )}

                <PermissionActions
                  approval={a}
                  disabled={locked || !!busyId}
                  decide={(d) => act(a.approval_id, d)}
                />
              </>
            )}
          </div>
        );
      })}
    </div>
  );
}

const MessageBody = React.memo(function MessageBody({
  text,
  fileLinks,
}: {
  text: string;
  fileLinks: boolean;
}) {
  return (
    <div
      data-message-text
      className="w-prose"
      dangerouslySetInnerHTML={{ __html: renderMarkdownHtml(text, fileLinks) }}
    />
  );
});

function ExchangeLink({
  envelope,
  session,
  job,
}: {
  envelope: AgentEnvelope;
  session: SessionSummary;
  job?: Assignment;
}) {
  const { open, machines } = useWork();
  const { sessions, selectSession, closeWorkbench } = useStore();
  if ((machines.get(session.owner_node)?.work_version ?? 0) < 12) return null;
  const sent = envelope.from.session_id === session.session_id;
  const target = sent && envelope.to.kind === "session" ? envelope.to.session_id : envelope.from.session_id;
  const peer = target && sessions.get(target);
  const result = envelope.assignment?.kind === "result";
  const assigned = envelope.msg_id.startsWith("asn_") || result || envelope.assignment?.kind === "steer";
  return (
    <div className="flex items-center flex-wrap gap-x-4">
      {job && (
        <button className="exchange-link" onClick={() => open({ kind: "report", id: job.id })}>
          {job.report.evidence.length ? "Report & checks" : "View report"} <ChevronRight size={13} />
        </button>
      )}
      <button
        className="exchange-link"
        onClick={() => open({ kind: "exchange", session: session.session_id, message: envelope.msg_id })}
      >
        {envelope.workspace_ref ? "Patch & checks" : "View exchange"} <ChevronRight size={13} />
      </button>
      {assigned && peer && !peer.archived_at_ms && (
        <button
          className="exchange-link"
          title={agentTitle(peer, machines.get(peer.owner_node)) + " · " + peer.owner_name}
          onClick={() => {
            if (window.innerWidth < 768) closeWorkbench();
            void selectSession(peer.session_id);
          }}
        >
          {sent === result ? "Open requester" : "Open worker"} <ChevronRight size={13} />
        </button>
      )}
    </div>
  );
}

export function Timeline({ compactMobile = false }: { compactMobile?: boolean }) {
  const {
    activeSession,
    sessions,
    eventsBySession,
    toolDeltasBySession,
    approvalsBySession,
    openWorkbench,
    threadSearchOpen,
    threadSearchQuery,
    setThreadSearchOpen,
    setThreadSearchQuery,
  } = useStore();

  const { open, readOnly: viewer, current, machines, jump, assignments } = useWork();
  const reports = useMemo(() => new Map(assignments.map((job) => [job.id, job])), [assignments]);
  const { reveal } = useDelivery();
  const { showToast } = useStore();
  const primaryWorkspace = current?.workspaces.find(
    (w) => w.node === activeSession?.owner_node && w.path === activeSession.workspace_path
  );
  const navigate = (raw: string, tab: "files" | "diff") => {
    if (!activeSession || !current) return;
    const file = agentFile(activeSession, current.workspaces, raw);
    if (!file) return showToast("This file is outside the agent’s attached workspaces.");
    const { workspace, path, line } = file;
    if (tab === "diff" && !supported(machines.get(workspace.node)?.work_version)) {
      if (workspace === primaryWorkspace) openWorkbench("diff", { focusFile: path });
      else showToast("Update the host to review changes in another workspace.");
      return;
    }
    reveal({ tab, id: workspace.id, path, line });
  };
  const expandKey = "wisp.expanded." + activeSession?.session_id;
  const [expandedKeys, setExpandedKeys] = useState<Set<string>>(() => {
    try {
      return new Set(JSON.parse(tabState.getItem(expandKey) || "[]"));
    } catch {
      return new Set();
    }
  });
  useEffect(() => {
    try {
      tabState.setItem(expandKey, JSON.stringify([...expandedKeys].slice(-100)));
    } catch {}
  }, [expandedKeys, expandKey]);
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

  const blocks = useMemo(() => {
    const agents = new Map<string, NativeSubagent[]>();
    for (const agent of extractNativeSubagents(sessionId, events)) {
      const list = agents.get(agent.callId) || [];
      list.push(agent);
      agents.set(agent.callId, list);
    }
    return buildTimelineBlocks(events).flatMap<TimelineBlock>((block) => {
      if (block.kind !== "tool" || !isSubagentToolName(block.name, block.toolKind)) return [block];
      // Only the first operation on a provider thread gets a card.
      return (agents.get(block.callId) || []).map((agent) => ({
        ...block,
        key: block.key + ":" + agent.id,
        agent,
      }));
    });
  }, [sessionId, events]);
  const failure = activeSession?.state === "failed" ? blocks.findLast((b) => b.kind === "error") : null;
  const usage = useMemo(() => computeSessionUsage(events, activeSession), [events, activeSession]);
  const searchTerm = threadSearchOpen ? threadSearchQuery.trim().toLowerCase() : "";
  const matchingKeys = useMemo(() => {
    if (!searchTerm) return null;
    const set = new Set<string>();
    for (const b of blocks) {
      let text = "";
      if (b.kind === "user" || b.kind === "assistant" || b.kind === "reasoning") text = b.text;
      else if (b.kind === "tool") text = `${b.name} ${summarizeToolInput(b.name, b.input)} ${formatToolVal(b.output)}`;
      else if (b.kind === "tool_group") text = b.tools.map((t) => summarizeToolInput(t.name, t.input)).join(" ");
      else if (b.kind === "error") text = b.message;
      else if (b.kind === "envelope") text = b.body;
      else if (b.kind === "system_notice") text = `${b.title || ""} ${b.body}`;
      else if (b.kind === "compaction") text = b.summary || "compacted";
      if (text.toLowerCase().includes(searchTerm)) set.add(b.key);
    }
    return set;
  }, [blocks, searchTerm]);

  const reading = useReading(sessionId, blocks, matchingKeys);
  const anchor = useMessageJump(sessionId, blocks, reading.jump);
  const { scrollRef, onScroll, pinned: pinnedBottom } = reading;
  useSearchHighlight(scrollRef, anchor || reading.current, anchor ? jump?.panel.query?.trim() : searchTerm);
  const renderBlock = (b: TimelineBlock): React.ReactNode => {
    if (!activeSession) return null;
    const dimmed = matchingKeys !== null && !matchingKeys.has(b.key);
    const dimStyle = dimmed ? { opacity: 0.56 } : undefined;

    /* User prompt card + rendered attached image thumbnails */
    if (b.kind === "user") {
      const watch = b.sourceLabel === "Wisp follow-up" && b.text.startsWith("[Wisp follow-up ");
      const separator = "\n[Follow-up details]\n";
      const marker = watch ? b.text.lastIndexOf(separator) : -1;
      const end = watch && marker < 0 ? b.text.indexOf("\n{") : marker;
      const context = end < 0 ? splitDetails(b.text) : {
        text: b.text.slice(b.text.indexOf("\n") + 1, end),
        details: b.text.slice(end + (marker < 0 ? 1 : separator.length)),
        count: 1,
      };
      return (
        <div
          key={b.key}
          style={{
            ...dimStyle,
            background: "var(--w-bg-elev)",
            borderColor: "var(--w-border)",
          }}
          className="rounded-lg border px-4 py-3 space-y-2"
        >
          <div className="flex items-center justify-between gap-2 text-[11.5px]">
            <span className="font-medium w-muted">{b.sourceLabel || "you"}</span>
            <span className="w-mono w-muted text-[11px]">{formatTime(b.timestampMs)}</span>
          </div>
          {b.attachments.length > 0 && (
            <div className="flex items-center gap-2 flex-wrap">
              {b.attachments.map((att) =>
                att.mime.startsWith("image/") ? (
                  <BlobImageThumb
                    key={att.blob_hash}
                    attachment={att}
                    ownerNode={activeSession.owner_node}
                    onOpen={(url, name) => setLightbox({ url, name })}
                  />
                ) : (
                  <ArtifactLink
                    key={att.blob_hash}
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
            <div data-message-text className="text-[14px] leading-[1.6] whitespace-pre-wrap break-words">
              {context ? (
                <>
                  {context.text}
                  <details
                    className="prompt-context"
                    open={!!searchTerm && context.details.toLowerCase().includes(searchTerm)}
                  >
                    <summary>{watch ? "Follow-up details" : "Checkout details"}{context.count > 1 ? " · " + context.count : ""}</summary>
                    <div>{context.details}</div>
                  </details>
                </>
              ) : (
                <MessageText text={b.text} />
              )}
            </div>
          )}
        </div>
      );
    }

    /* Left-aligned editorial assistant response */
    if (b.kind === "assistant") {
      return (
        <div key={b.key} style={dimStyle} className="space-y-1.5 pt-0.5">
          {b.showHeader && (
            <div className="flex items-center justify-between gap-2 text-[11.5px]">
              <span className="font-semibold w-text-secondary tracking-[-0.005em]">{driverLabel}</span>
              <span className="w-mono w-muted text-[11px]">{formatTime(b.timestampMs)}</span>
            </div>
          )}
          <MessageBody text={b.text} fileLinks={!!primaryWorkspace} />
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
            <span className="text-[11px] w-mono">{open ? "hide" : `${b.text.length} chars`}</span>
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
                {b.phase === "started" ? `Compacting context${trig}…` : `Context compacted${tokenShift}${trig}`}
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
              {typeof b.utilization === "number" ? ` (${Math.round(b.utilization * 100)}%)` : ""}
            </span>
          </span>
          {b.resetsAtMs && <span className="w-mono text-[11px] shrink-0">resets {formatTime(b.resetsAtMs)}</span>}
        </div>
      );
    }

    /* System Notice (retries, info, warnings) */
    if (b.kind === "system_notice") {
      if (b.category === "workspace_suggestion" && b.title && activeSession) {
        const suggestion = { session_id: activeSession.session_id, name: b.title, reason: b.body };
        return (
          <div className="workspace-hint" key={b.key}>
            <strong>Suggested workspace · {b.title}</strong>
            <p>{b.body}</p>
            {!viewer(activeSession.owner_node) && (
              <button className="w-btn" onClick={() => open({ kind: "attach", suggestion })}>
                Choose folder
              </button>
            )}
          </div>
        );
      }
      const isWarn = b.category.toLowerCase().includes("warn") || b.category.toLowerCase().includes("retry");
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

    /* Routine tools, with drill-down into individual calls */
    if (b.kind === "tool_group") {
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
            aria-expanded={open}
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
                {b.checks
                  ? b.tools.length + " commands passed"
                  : (stillRunning ? "Exploring " : "Explored ") + b.tools.length + " files & searches"}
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
              {b.tools.map(renderBlock)}
            </div>
          )}
        </div>
      );
    }

    /* Tool invocation card */
    if (b.kind === "tool") {
      if (isSubagentToolName(b.name, b.toolKind)) {
        const subTitle =
          b.agent?.title ||
          String(b.input.description || b.input.title || b.input.role || b.name || "Subagent");
        const status = b.agent?.status === "running" ? "working" : b.agent?.status || "done";
        const inside = nativeSource(activeSession.driver);
        return (
          <button
            key={b.key}
            type="button"
            style={{
              ...dimStyle,
              background: "var(--w-bg-elev)",
              borderColor: "var(--w-border)",
            }}
            aria-label={subTitle + " · " + inside + " · " + status + " subagent · Inspect"}
            onClick={() =>
              openWorkbench("inspect", {
                inspect: {
                  kind: "subagent",
                  parentSessionId: activeSession.session_id,
                  callId: b.callId,
                  threadId: b.agent?.threadId,
                },
              })
            }
            className="flex items-center justify-between gap-2 w-full text-left px-3.5 py-2.5 rounded-lg border hover:border-[var(--w-border-strong)] transition-colors"
          >
            <div className="flex items-center gap-2 min-w-0">
              <CornerDownRight size={13} className="w-muted shrink-0" />
              <StatusGlyph kind={status} size={13} />
              <span className="text-xs font-medium truncate">{subTitle}</span>
              <span className="text-[11px] w-mono w-muted shrink-0">{inside}</span>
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
                  onClick={() => navigate(editDiff.filePath, "diff")}
                  className="text-[11px] w-muted hover:text-[var(--w-text)] inline-flex items-center gap-1 transition-colors"
                  title="View in Diff panel"
                >
                  <FileCode2 size={11} />
                  <span>Diff</span>
                </button>
              )}
              {duration && <span className="text-[10.5px] w-mono w-muted hidden sm:inline">{duration}</span>}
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
                  background: running ? "var(--w-green-soft)" : b.isError ? "var(--w-red-soft)" : "transparent",
                  color: b.isError && !running ? "var(--w-red)" : "var(--w-accent-text)",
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
                    ln.kind === "add" ? "w-diff-row-add" : ln.kind === "del" ? "w-diff-row-del" : "w-muted"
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
                  {running ? liveDelta || "(running…)" : formatToolVal(b.output) || "(no output)"}
                </pre>
              )}
            </div>
          )}
        </div>
      );
    }

    /* Cross-agent envelope card */
    if (b.kind === "envelope") {
      const to = b.envelope.to.kind === "session" && sessions.get(b.envelope.to.session_id);
      const assignment = b.envelope.msg_id.startsWith("asn_");
      const report = b.envelope.assignment?.kind === "result";
      const steer = b.envelope.assignment?.kind === "steer";
      const sender = b.envelope.from.session_id && sessions.get(b.envelope.from.session_id);
      const label = (s: SessionSummary) => agentTitle(s, machines.get(s.owner_node)) + " · " + s.owner_name;
      const from =
        sender &&
        sender.owner_node === b.envelope.from.node &&
        (assignment || report || steer || machines.get(sender.owner_node)?.agent_names?.[sender.session_id])
          ? label(sender)
          : b.from;
      const prefix = report && sender ? sender.title + " · " : "";
      const job = report && b.envelope.correlation_id ? reports.get(b.envelope.correlation_id) : undefined;
      const original =
        b.direction === "received" && prefix && b.body.startsWith(prefix)
          ? b.body.slice(prefix.length)
          : b.body;
      // The exchange retains the original envelope, including full run IDs.
      // For a corresponding report, show its current shared decision and a
      // link to the actual check instead of reprinting identifiers as prose.
      const linked = job && job.report.summary && original.includes(job.report.summary) ? job : undefined;
      const text = linked
        ? [
            linked.role + " · " + reportState(linked, reportOrigin(linked, reports)),
            linked.report.summary,
            ...linked.report.evidence.map(
              (e) => "Recorded check · " + (e.exit_code == null ? "No exit code" : "Exit " + e.exit_code)
            ),
          ].join("\n")
        : original;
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
                {b.direction === "sent"
                  ? to
                    ? (assignment ? "Assigned to " : report ? "Report to " : steer ? "Steer to " : "To ") + label(to)
                    : "Sent to agent"
                  : (assignment ? "Assignment from " : report ? "Report from " : steer ? "Steer from " : "Message from ") + from}
              </span>
            </span>
            <span className="w-mono w-muted text-[11px] shrink-0">{formatTime(b.timestampMs)}</span>
          </div>
          <div data-message-text className="whitespace-pre-wrap break-words leading-relaxed">
            <MessageText text={text} />
          </div>
          <ExchangeLink envelope={b.envelope} session={activeSession} job={job} />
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
      return (
        <button
          key={b.key}
          type="button"
          onClick={() =>
            reveal({ tab: "preview", id: primaryWorkspace?.id || activeSession.session_id, port: b.port })
          }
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
    const file = (e.target as HTMLElement)?.closest<HTMLElement>("[data-wisp-file]")?.dataset.wispFile;
    if (file) {
      navigate(file, "files");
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

  const driverLabel =
    machines.get(activeSession.owner_node)?.agent_names?.[activeSession.session_id] ||
    driverShortTag(activeSession.driver);
  const hasUsage = !!(usage.input || usage.output || usage.cacheRead || usage.costUsd);

  return (
    <div className="relative flex flex-col flex-1 min-h-0">
      <SearchReturn found={!!anchor} />
      {/* Scoped ⌘F thread search bar */}
      {threadSearchOpen && (
        <div
          className="thread-search flex items-center gap-2 px-4 py-2 border-b text-xs shrink-0"
          style={{ background: "var(--w-bg-elev)", borderColor: "var(--w-border)" }}
        >
          <Search size={13} className="w-muted" />
          <input
            type="text"
            value={threadSearchQuery}
            onChange={(e) => setThreadSearchQuery(e.target.value)}
            placeholder="Find in conversation"
            aria-label="Find in conversation"
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                reading.find(e.shiftKey ? -1 : 1);
              }
              if (e.key === "Escape") {
                setThreadSearchOpen(false);
                setThreadSearchQuery("");
              }
            }}
            className="flex-1 bg-transparent border-0 w-unstyled-input text-xs"
            autoFocus
          />
          {matchingKeys && (
            <>
              <span role="status" className="w-muted">
                {reading.count}
              </span>
              <button
                type="button"
                className="nav-icon"
                aria-label="Previous match"
                onClick={() => reading.find(-1)}
              >
                <ChevronDown size={15} className="rotate-180" />
              </button>
              <button type="button" className="nav-icon" aria-label="Next match" onClick={() => reading.find(1)}>
                <ChevronDown size={15} />
              </button>
            </>
          )}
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
          role="region"
          aria-label="Conversation"
          tabIndex={0}
          onScroll={onScroll}
          style={{ overflowAnchor: pinnedBottom ? "none" : "auto" }}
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

            {reading.first > 0 && (
              <button type="button" className="w-btn load-conversation" onClick={() => reading.page(-1)}>
                Earlier messages
              </button>
            )}
            {reading.visible.map((b) => (
              <div
                data-event={b.key}
                data-kind={b.kind}
                key={b.key}
                className={b.key === reading.current || b.key === anchor ? "current-match" : undefined}
              >
                {renderBlock(b)}
              </div>
            ))}
            {reading.end < blocks.length && (
              <button type="button" className="w-btn load-conversation" onClick={() => reading.page(1)}>
                Later messages
              </button>
            )}

            {/* Working pulse indicator */}
            {activeSession.state === "running" && (
              <div className="flex items-center gap-2 text-xs w-muted py-1.5">
                <Loader2 size={13} className="w-spin" style={{ color: "var(--w-green)" }} />
                <span>{driverLabel} is working…</span>
              </div>
            )}

            {/* Calm Run Receipt Footer */}
            {hasUsage && activeSession.state !== "running" && (
              <div
                className="flex items-center justify-between gap-2 pt-3 mt-2 border-t text-[11px] w-mono w-muted"
                style={{ borderColor: "var(--w-border)" }}
              >
                <span className="truncate">{driverShortTag(activeSession.driver)} · Session usage</span>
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
            onClick={reading.latest}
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
      {compactMobile && approvals.length ? (
        <button
          type="button"
          className="mobile-decision"
          onClick={() => open({ kind: "decision", id: approvals[0].approval_id })}
        >
          <AlertTriangle size={16} />
          <span className="truncate">{approvals[0].summary || approvals[0].tool}</span>
          <strong>{approvals[0].prompt_kind?.kind === "questions" ? "Answer" : "Review"}</strong>
          <ChevronRight size={15} />
        </button>
      ) : (
        <ApprovalDock session={activeSession} approvals={approvals} />
      )}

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
