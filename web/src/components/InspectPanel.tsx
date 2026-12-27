import { useAgentNotes } from "../work/DraftNotice";
import React, { useEffect, useMemo, useState } from "react";
import { driverShortTag, formatTime, formatToolDisplayName } from "../api";
import { useStore } from "../store";
import type { EventRecord } from "../types";
import { renderMarkdownHtml } from "../utils/highlight";
import { nativeSource } from "../utils/native";
import { extractNativeSubagents } from "../utils/inbox";
import { AlertTriangle, ArrowUp, ArrowUpRight, Check, CornerDownRight, Loader2, StatusGlyph } from "./Icons";

function summarizeChildToolInput(input: Record<string, unknown>): string {
  if (typeof input.command === "string" || typeof input.cmd === "string") {
    return `$ ${String(input.command || input.cmd).split("\n")[0].slice(0, 72)}`;
  }
  if (typeof input.file_path === "string" || typeof input.path === "string") {
    return String(input.file_path || input.path);
  }
  if (typeof input.pattern === "string" || typeof input.query === "string") {
    return `"${String(input.pattern || input.query).slice(0, 60)}"`;
  }
  return "";
}

export function InspectPanel() {
  const {
    transport,
    inspectTarget,
    openWorkbench,
    sessions,
    eventsBySession,
    selectSession,
    sendPrompt,
    closeWorkbench,
    showToast,
  } = useStore();

  const addNotes = useAgentNotes();
  const [directInput, setDirectInput] = useState("");
  const [sending, setSending] = useState(false);
  const [linkedEvents, setLinkedEvents] = useState<EventRecord[]>([]);

  // Fetch events for linked child session if we don't already have them
  useEffect(() => {
    if (!inspectTarget || inspectTarget.kind !== "linked") return;
    const cached = eventsBySession.get(inspectTarget.sessionId);
    if (cached && cached.length > 0) {
      setLinkedEvents(cached);
      return;
    }
    transport
      .listEvents(inspectTarget.sessionId, 0)
      .then((evs) => setLinkedEvents(Array.isArray(evs) ? evs : []))
      .catch(() => {});
  }, [inspectTarget, eventsBySession, transport]);

  const agents = useMemo(() => {
    if (!inspectTarget || inspectTarget.kind !== "subagent") return [];
    return extractNativeSubagents(
      inspectTarget.parentSessionId,
      eventsBySession.get(inspectTarget.parentSessionId) || []
    );
  }, [inspectTarget, eventsBySession]);

  if (!inspectTarget) {
    return (
      <div className="flex-1 flex items-center justify-center p-6 text-xs w-muted text-center">
        Select any subagent or linked child session to inspect its output here.
      </div>
    );
  }

  if (inspectTarget.kind === "subagent") {
    const subagent = agents.find((s) =>
      inspectTarget.threadId
        ? s.threadId === inspectTarget.threadId
        : s.callIds.includes(inspectTarget.callId)
    );
    const inside = nativeSource(sessions.get(inspectTarget.parentSessionId)?.driver);
    const visit = (callId: string) =>
      openWorkbench("inspect", {
        inspect: { kind: "subagent", parentSessionId: inspectTarget.parentSessionId, callId },
      });
    if (!subagent) {
      return <div className="p-4 text-xs w-muted">Subagent trace not found.</div>;
    }

    const statusKind =
      subagent.status === "running" ? "working" : subagent.status === "error" ? "error" : "done";

    // Aggregate child events scoped to this subagent via parent_call_id
    const childSteps: Array<
      | { kind: "tool"; callId: string; name: string; summary: string; done: boolean; isError: boolean }
      | { kind: "text"; text: string }
    > = [];
    const childToolsById = new Map<
      string,
      { kind: "tool"; callId: string; name: string; summary: string; done: boolean; isError: boolean }
    >();
    for (const cev of subagent.childEvents || []) {
      const ck = cev.kind;
      if (ck.type === "tool_call_started") {
        const fmt = formatToolDisplayName(ck.name);
        const item = {
          kind: "tool" as const,
          callId: ck.call_id,
          name: fmt.prefix ? `${fmt.prefix} · ${fmt.label}` : fmt.label,
          summary: summarizeChildToolInput(ck.input || {}),
          done: false,
          isError: false,
        };
        childToolsById.set(ck.call_id, item);
        childSteps.push(item);
      } else if (ck.type === "tool_call_output") {
        const hit = childToolsById.get(ck.call_id);
        if (hit) {
          hit.done = true;
          hit.isError = ck.is_error;
        }
      } else if (ck.type === "message_delta" && ck.channel === "assistant") {
        const prev = childSteps[childSteps.length - 1];
        if (prev && prev.kind === "text") prev.text += ck.text;
        else childSteps.push({ kind: "text", text: ck.text });
      }
    }

    return (
      <div className="flex flex-col flex-1 min-h-0">
        <div
          className="px-3.5 py-2.5 border-b space-y-1 shrink-0"
          style={{ borderColor: "var(--w-border)", background: "var(--w-bg-elev)" }}
        >
          <div className="flex items-center gap-2">
            <StatusGlyph kind={statusKind} size={13} />
            <span className="text-xs font-semibold truncate flex-1">{subagent.title}</span>
            <span
              className="px-1.5 py-[1px] rounded-full text-[10.5px] w-mono border"
              style={{ background: "var(--w-bg-surface)", borderColor: "var(--w-border)", color: "var(--w-muted)" }}
            >
              subagent · {subagent.agentType}
            </span>
          </div>
          <div className="text-[11px] w-muted">
            {inside} · Read-only · {statusKind} · Started {formatTime(subagent.startedAtMs)}
          </div>
        </div>

        <div className="flex-1 overflow-y-auto p-3.5 space-y-4">
          {subagent.parentCallId && agents.some((s) => s.callId === subagent.parentCallId) && (
            <button className="w-btn w-btn-sm" onClick={() => visit(subagent.parentCallId!)}>
              ↑ Parent subagent
            </button>
          )}
          {subagent.prompt && (
            <div className="space-y-1">
              <div className="text-[11px] uppercase tracking-wider w-muted font-medium">Assigned task</div>
              <div
                className="rounded-lg border p-2.5 text-xs whitespace-pre-wrap leading-relaxed"
                style={{ background: "var(--w-bg-panel)", borderColor: "var(--w-border)" }}
              >
                {subagent.prompt}
              </div>
            </div>
          )}

          {childSteps.length > 0 && (
            <div className="space-y-1.5">
              <div className="text-[11px] uppercase tracking-wider w-muted font-medium">
                Subagent Activity ({childSteps.filter((s) => s.kind === "tool").length} tools)
              </div>
              <div className="space-y-1">
                {childSteps.map((step, idx) =>
                  step.kind === "tool" &&
                  agents.some((s) => s.parentCallId === subagent.callId && s.callId === step.callId) ? (
                    <button
                      key={step.callId}
                      className="w-btn w-btn-sm w-full"
                      onClick={() => visit(step.callId)}
                    >
                      <CornerDownRight size={14} />
                      <span className="truncate">
                        {agents.find((s) => s.callId === step.callId)?.title}
                      </span>{" "}
                      · Inspect
                    </button>
                  ) : step.kind === "tool" ? (
                    <div
                      key={`${step.callId}:${idx}`}
                      className="flex items-center gap-2 px-2.5 py-1.5 rounded-md border text-[11.5px] w-mono"
                      style={{
                        background: "var(--w-bg-elev)",
                        borderColor: step.isError ? "var(--w-red-border)" : "var(--w-border)",
                      }}
                    >
                      {!step.done ? (
                        <Loader2 size={11} className="w-spin shrink-0" style={{ color: "var(--w-green)" }} />
                      ) : step.isError ? (
                        <AlertTriangle size={11} className="shrink-0" style={{ color: "var(--w-red)" }} />
                      ) : (
                        <Check size={11} className="shrink-0" style={{ color: "var(--w-green)" }} />
                      )}
                      <span className="font-medium shrink-0">{step.name}</span>
                      {step.summary && <span className="w-muted truncate">{step.summary}</span>}
                    </div>
                  ) : (
                    <div
                      key={`txt:${idx}`}
                      className="w-prose text-[12.5px] px-1"
                      dangerouslySetInnerHTML={{ __html: renderMarkdownHtml(step.text) }}
                    />
                  )
                )}
              </div>
            </div>
          )}

          <div className="space-y-1">
            <div className="text-[11px] uppercase tracking-wider w-muted font-medium">
              {subagent.status === "running" ? "Live status" : "Result"}
            </div>
            {subagent.output ? (
              <div
                className="rounded-lg border p-3 w-prose text-[13px]"
                style={{ background: "var(--w-bg-input)", borderColor: "var(--w-border)" }}
                dangerouslySetInnerHTML={{ __html: renderMarkdownHtml(subagent.output) }}
              />
            ) : (
              <div className="text-xs w-muted py-3">
                {subagent.status === "running"
                  ? "Last reported running. Check with the parent for an update."
                  : "The provider returned no text for this worker."}
              </div>
            )}
          </div>
        </div>

        <div
          className="px-3.5 py-2.5 border-t flex items-center justify-between gap-2 shrink-0"
          style={{ borderColor: "var(--w-border)", background: "var(--w-bg-elev)" }}
        >
          <span className="text-[11px] w-muted">Instructions go through the parent.</span>
          <button
            type="button"
            onClick={async () => {
              if (!(await addNotes(inspectTarget.parentSessionId, `Regarding subagent "${subagent.title}": `)))
                return;
              closeWorkbench();
              showToast("Draft ready in parent composer");
            }}
            className="w-btn w-btn-primary w-btn-sm"
          >
            <CornerDownRight size={12} />
            <span>Draft to parent</span>
          </button>
        </div>
      </div>
    );
  }

  // Case 2: Linked Session (wisp_spawn) -> direct message + open full view
  const linked = sessions.get(inspectTarget.sessionId);
  if (!linked) {
    return <div className="p-4 text-xs w-muted">Linked session no longer exists.</div>;
  }

  const events = eventsBySession.get(linked.session_id) || linkedEvents;
  const messages: { role: "user" | "assistant" | "error"; text: string }[] = [];
  for (const ev of events) {
    if (ev.kind.type === "prompt_accepted") {
      messages.push({ role: "user", text: ev.kind.text });
    } else if (ev.kind.type === "message_delta" && ev.kind.channel === "assistant") {
      const prev = messages[messages.length - 1];
      if (prev && prev.role === "assistant") prev.text += ev.kind.text;
      else messages.push({ role: "assistant", text: ev.kind.text });
    } else if (ev.kind.type === "error") {
      messages.push({ role: "error", text: ev.kind.message });
    }
  }

  const handleDirectSend = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!directInput.trim() || sending) return;
    setSending(true);
    try {
      await sendPrompt(linked.session_id, directInput.trim());
      setDirectInput("");
      showToast(`Sent to ${linked.title}`);
    } catch (err) {
      showToast(`Send failed: ${(err as Error).message}`);
    } finally {
      setSending(false);
    }
  };

  const glyphKind =
    linked.pending_approvals > 0 || linked.state === "waiting_approval"
      ? "needs_you"
      : linked.state === "failed"
        ? "error"
        : linked.state === "running"
          ? "working"
          : "done";

  return (
    <div className="flex flex-col flex-1 min-h-0">
      <div
        className="px-3.5 py-2.5 border-b flex items-center justify-between gap-2 shrink-0"
        style={{ borderColor: "var(--w-border)", background: "var(--w-bg-elev)" }}
      >
        <div className="min-w-0">
          <div className="flex items-center gap-1.5">
            <StatusGlyph kind={glyphKind} size={13} />
            <span className="text-xs font-semibold truncate">{linked.title}</span>
          </div>
          <div className="text-[11px] w-mono w-muted">
            ⇄ @{linked.owner_name} · {driverShortTag(linked.driver)}
          </div>
        </div>
        <button
          type="button"
          onClick={() => {
            selectSession(linked.session_id);
          }}
          className="w-btn w-btn-sm shrink-0"
        >
          <span>Full view</span>
          <ArrowUpRight size={12} />
        </button>
      </div>

      <div className="flex-1 overflow-y-auto p-3.5 space-y-3">
        {messages.length === 0 && (
          <div className="text-xs w-muted text-center py-6">
            {linked.last_summary || "No output yet."}
          </div>
        )}
        {messages.map((m, idx) =>
          m.role === "user" ? (
            <div
              key={idx}
              className="rounded-lg px-3 py-2 text-xs whitespace-pre-wrap leading-relaxed border"
              style={{ background: "var(--w-bg-elev)", borderColor: "var(--w-border)" }}
            >
              {m.text}
            </div>
          ) : m.role === "error" ? (
            <div
              key={idx}
              className="rounded-lg border px-2.5 py-1.5 text-xs"
              style={{ background: "var(--w-red-soft)", borderColor: "var(--w-red-border)", color: "var(--w-red)" }}
            >
              {m.text}
            </div>
          ) : (
            <div
              key={idx}
              className="w-prose text-[13px]"
              dangerouslySetInnerHTML={{ __html: renderMarkdownHtml(m.text) }}
            />
          )
        )}
      </div>

      <form
        onSubmit={handleDirectSend}
        className="px-3 py-2 border-t flex items-center gap-1.5 shrink-0"
        style={{ borderColor: "var(--w-border)", background: "var(--w-bg-elev)" }}
      >
        <input
          type="text"
          value={directInput}
          onChange={(e) => setDirectInput(e.target.value)}
          placeholder={`Message ${linked.title} directly…`}
          className="w-input h-8 text-xs flex-1"
        />
        <button type="submit" disabled={sending || !directInput.trim()} className="w-btn w-btn-primary w-btn-sm h-8">
          <ArrowUp size={12} />
        </button>
      </form>
    </div>
  );
}
