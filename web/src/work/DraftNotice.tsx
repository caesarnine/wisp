import { useStore } from "../store";
import { useWork } from "./context";
import { draftFor, type DraftBuffer, type Draft } from "./drafts";
import type { InlineDiffComment } from "../types";

export function preview(d: Draft, route = "") {
  return (
    [
      route,
      d.title,
      d.text,
      ...d.attachments.map((a) => a.name),
      ...d.comments.map((c) => c.file + ":" + c.line + " " + c.note),
      Object.keys(d.viewed).length ? Object.keys(d.viewed).length + " files viewed" : "",
    ]
      .filter(Boolean)
      .join("\n") || "Empty draft"
  );
}
export function DraftNotice({ buffer }: { buffer: DraftBuffer }) {
  const { value, conflict, error, outbox, sending, failure } = buffer.snapshot();
  const { sessions, peers } = useStore();
  function describe({ address: a }: Draft) {
    if (!a) return value.address || conflict?.address ? "To this conversation" : "";
    const host = peers.get(a.node)?.label || a.node.slice(0, 9);
    if (a.type === "spawn")
      return [
        "New worker on " + host,
        a.worker?.driver,
        a.worker?.model || "Automatic",
        a.worker?.effort,
        a.worker?.mode,
      ]
        .filter(Boolean)
        .join(" · ");
    const target = sessions.get(a.session);
    return [
      a.from_agent ? "From this agent" : "From me",
      "to " + (a.address?.name || target?.title || "agent") + " on " + host,
      a.session.slice(-8),
      a.patch ? "Includes changes" : "Text only",
    ].join(" · ");
  }
  if (outbox && !sending)
    return (
      <div role="alert" className="draft-alert">
        <strong>Delivery unknown</strong>
        <p>Check the conversation before sending again. {failure}</p>
        <button type="button" className="w-btn" onClick={() => void buffer.checkQueue()}>
          Check again
        </button>
        <button type="button" className="w-btn" onClick={() => buffer.resumeEditing()}>
          Keep editing
        </button>
      </div>
    );
  if (conflict)
    return (
      <div className="draft-alert" role="alert">
        <strong>Draft changed on another device</strong>
        <details>
          <summary>Compare drafts</summary>
          <span>This device</span>
          <pre>{preview(value, describe(value))}</pre>
          <span>Other device</span>
          <pre>{preview(conflict, describe(conflict))}</pre>
        </details>
        <button type="button" className="w-btn" onClick={() => buffer.choose(true)}>
          Keep mine
        </button>
        <button type="button" className="w-btn" onClick={() => buffer.choose(false)}>
          Use other draft
        </button>
      </div>
    );
  if (error)
    return (
      <div className="draft-alert" role="alert">
        <strong>Draft hasn’t synced</strong> {error}{" "}
        <button type="button" className="w-btn" onClick={() => void buffer.sync()}>
          Reconnect
        </button>
      </div>
    );
  if (failure)
    return (
      <div className="draft-alert" role="alert">
        {failure}
      </div>
    );
  return null;
}

export function useAgentNotes() {
  const { transport, sessions, showToast } = useStore();
  const { machines, readOnly } = useWork();
  return async (sessionId: string, text: string, comments: Omit<InlineDiffComment, "id">[] = []) => {
    const node = sessions.get(sessionId)?.owner_node;
    if (!node || readOnly(node) || machines.get(node)?.access?.prompt === false) {
      showToast("No prompt access for this agent.");
      return false;
    }
    const buffer = draftFor(transport, node, sessionId, "agent", (machines.get(node)?.work_version ?? 0) >= 2);
    await buffer.refresh();
    const { value, conflict, sending, outbox } = buffer.snapshot();
    if (value.address || conflict || sending || outbox) {
      showToast("Resolve the existing draft in this conversation first.");
      return false;
    }
    if (text) buffer.append(text);
    if (comments.length)
      buffer.edit({
        comments: [...value.comments, ...comments.map((c, i) => ({ ...c, id: "comment-" + Date.now() + "-" + i }))],
      });
    return true;
  };
}
