import { useState, useSyncExternalStore } from "react";
import { useStore } from "../store";
import { uploadFiles } from "../utils/files";
import { useWork } from "./context";
import { draftFor, sameContent, uniqueId, usePreviousDrafts, type DraftBuffer } from "./drafts";
import { preview } from "./DraftNotice";
import type { BlobAttachment } from "../types";

// Backups belong to this tab. Fetch from the former owner only after the user
// explicitly asks to copy the draft and its missing attachments.
function PreviousDraft({ current, old }: { current: DraftBuffer; old: DraftBuffer }) {
  const { transport, showToast } = useStore();
  const { machines } = useWork();
  const prior = useSyncExternalStore(old.subscribe, old.snapshot);
  const active = useSyncExternalStore(current.subscribe, current.snapshot);
  const [busy, setBusy] = useState(false);
  const [problem, fail] = useState("");
  const [discard, ask] = useState(false);
  const from = machines.get(old.node)?.name || old.node.slice(0, 10);
  const to = machines.get(current.node)?.name || current.node.slice(0, 10);
  if (!prior.dirty && !prior.outbox) return null;
  const { value } = active;
  const other = prior.value;
  const same = sameContent(value, other);
  const attachments = other.attachments.filter(
    (file) => !value.attachments.some((f) => f.blob_hash === file.blob_hash && f.name === file.name)
  );
  const copy = async (file: BlobAttachment) => {
    const url = await transport.resolveBlobUrl(file.blob_hash, old.node, file.mime);
    try {
      const result = await fetch(url);
      if (!result.ok) throw new Error("Reconnect to " + from + " to retrieve " + file.name + ".");
      const blob = await result.blob();
      if (blob.size !== file.bytes) throw new Error("The size of " + file.name + " changed.");
      const [uploaded] = await uploadFiles(transport, current.node, [
        { id: uniqueId(), file: new File([blob], file.name, { type: file.mime }) },
      ]);
      if (uploaded.blob_hash !== file.blob_hash) throw new Error("Could not verify " + file.name + ".");
      return uploaded;
    } finally {
      transport.releaseBlobUrl?.(url);
    }
  };
  function forget() {
    if (!old.dropLocal(other)) fail("The earlier draft changed. Review it again.");
  }
  async function recover() {
    if (busy) return;
    setBusy(true);
    fail("");
    ask(false);
    try {
      if (attachments.length + value.attachments.length > 12)
        throw new Error("Remove an attachment first. Drafts hold up to 12 files.");
      const added: BlobAttachment[] = [];
      for (const file of attachments) added.push(await copy(file));
      await current.refresh();
      const latest = current.snapshot();
      if (!sameContent(latest.value, value) || latest.conflict || latest.error || old.snapshot().value !== other)
        throw new Error("Check both drafts again before combining them.");
      if (!same) {
        const text = [value.text, other.text === value.text ? "" : other.text].filter(Boolean).join("\n\n");
        const comments = other.comments.filter(
          (c) => !value.comments.some((existing) => existing.id === c.id && existing.note === c.note)
        );
        if (
          !current.edit({
            text,
            comments: [...value.comments, ...comments],
            attachments: [...value.attachments, ...added],
          })
        )
          throw new Error("Resolve the current message before editing.");
      }
      if (!(await current.flush()))
        throw new Error("The earlier draft is still here. Check the current draft before trying again.");
      forget();
      showToast("Draft saved on " + to + ". Review it before sending.");
    } catch (e) {
      fail((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="draft-alert" role="status">
      <strong>Local draft from {from}</strong>
      <p>
        {prior.outbox
          ? "Delivery was unconfirmed. Check the conversation first."
          : "This device had unsynced edits when the agent moved."}
      </p>
      <details>
        <summary>Compare drafts</summary>
        <span>Earlier copy · {from}</span>
        <pre>{preview(other)}</pre>
        <span>Current draft · {to}</span>
        <pre>{preview(value)}</pre>
      </details>
      {!!attachments.length && (
        <p>
          Recovering copies {attachments.map((a) => a.name).join(", ")} to {to}.
        </p>
      )}
      {problem && <p role="alert">{problem}</p>}
      {discard ? (
        <>
          <p>Discard this device’s earlier copy? The current draft stays unchanged.</p>
          <button className="w-btn" type="button" onClick={() => ask(false)}>
            Cancel
          </button>
          <button className="w-btn" type="button" onClick={forget}>
            Discard earlier copy
          </button>
        </>
      ) : (
        <>
          <button
            type="button"
            className="w-btn"
            onClick={recover}
            disabled={
              busy || active.loading || active.sending || !!active.outbox || !!active.conflict || prior.sending
            }
          >
            {busy ? "Saving…" : same ? "Keep current draft" : "Add to draft"}
          </button>
          <button type="button" className="w-btn" onClick={() => ask(true)} disabled={busy || prior.sending}>
            Discard…
          </button>
        </>
      )}
    </div>
  );
}

export function MovedDrafts({ current }: { current: DraftBuffer }) {
  const { transport } = useStore();
  const nodes = usePreviousDrafts(current);
  return (
    <>
      {nodes.map((node) => (
        <PreviousDraft key={node} current={current} old={draftFor(transport, node, current.id, "agent", false)} />
      ))}
    </>
  );
}
