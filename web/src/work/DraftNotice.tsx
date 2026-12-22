import { useStore } from "../store";
import { useWork } from "./context";
import { draftFor, type DraftBuffer, type Draft } from "./drafts";
import type { InlineDiffComment } from "../types";

export function preview(d: Draft) {
  return (
    [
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
          <pre>{preview(value)}</pre>
          <span>Other device</span>
          <pre>{preview(conflict)}</pre>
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
