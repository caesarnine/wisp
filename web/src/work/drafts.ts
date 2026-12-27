import type { Choice } from "./WorkspacePicker";
import type { NamedAddress } from "./model";
import { tabState } from "../utils/storage";
import { useEffect, useSyncExternalStore } from "react";
import type { BlobAttachment, InlineDiffComment, PromptMode } from "../types";
import type { WispTransport } from "../transport";

export type Scope = "agent" | "working" | "staged" | "branch" | "commit" | "pull_request";
export type DraftAddress =
  | {
      type: "session";
      node: string;
      session: string;
      generation: number;
      from_agent: boolean;
      patch: boolean;
      address?: NamedAddress;
    }
  | { type: "spawn"; node: string; worker?: Choice & { nonce: string } };
export interface Draft {
  address?: DraftAddress;
  version: number;
  text: string;
  title: string;
  attachments: BlobAttachment[];
  comments: InlineDiffComment[];
  viewed: Record<string, string>;
}
const empty = (version = 0): Draft => ({
  version,
  text: "",
  title: "",
  attachments: [],
  comments: [],
  viewed: {},
});
interface FollowUp {
  id: string;
  text: string;
  attachments: BlobAttachment[];
}
interface Queue {
  pending: FollowUp[];
  receipts: {
    id: string;
    status: "sending" | "failed" | "accepted" | "canceled";
    message?: string;
    seq?: number;
  }[];
}
interface DraftState {
  value: Draft;
  dirty: boolean;
  conflict?: Draft;
  error?: string;
  loading: boolean;
  queue: Queue;
  outbox?: { id: string; version: number };
  sending?: boolean;
  outcome?: string;
  failure?: string;
}

export const uniqueId = () =>
  Array.from(crypto.getRandomValues(new Uint32Array(4)), (i) => i.toString(36)).join("_");
// JSON object order and omitted optional line fields can differ between
// a browser draft and a host receipt. Attachment and note order is meaningful.
export function sameContent(a: Draft, b: Draft) {
  return (
    a.text === b.text &&
    a.title === b.title &&
    a.address?.type === b.address?.type &&
    a.address?.node === b.address?.node &&
    (a.address?.type !== "spawn" ||
      (b.address?.type === "spawn" &&
        a.address.worker?.nonce === b.address.worker?.nonce &&
        a.address.worker?.driver === b.address.worker?.driver &&
        a.address.worker?.model === b.address.worker?.model &&
        a.address.worker?.effort === b.address.worker?.effort &&
        a.address.worker?.mode === b.address.worker?.mode)) &&
    (a.address?.type !== "session" ||
      (b.address?.type === "session" &&
        a.address.session === b.address.session &&
        a.address.generation === b.address.generation &&
        a.address.from_agent === b.address.from_agent &&
        a.address.address?.identity_id === b.address.address?.identity_id &&
        a.address.address?.name === b.address.address?.name &&
        a.address.address?.scope === b.address.address?.scope &&
        a.address.address?.preferred === b.address.address?.preferred &&
        a.address.address?.generation === b.address.address?.generation &&
        a.address.patch === b.address.patch)) &&
    a.attachments.length === b.attachments.length &&
    a.attachments.every((file, i) => {
      const other = b.attachments[i];
      return (
        file.blob_hash === other.blob_hash &&
        file.name === other.name &&
        file.mime === other.mime &&
        file.bytes === other.bytes
      );
    }) &&
    a.comments.length === b.comments.length &&
    a.comments.every((comment, i) => {
      const other = b.comments[i];
      return (
        comment.file === other.file &&
        comment.side === other.side &&
        comment.line === other.line &&
        comment.id === other.id &&
        comment.note === other.note &&
        comment.snippet === other.snippet &&
        (comment.start ?? null) === (other.start ?? null) &&
        (comment.version ?? "") === (other.version ?? "")
      );
    }) &&
    Object.keys(a.viewed).length === Object.keys(b.viewed).length &&
    Object.entries(a.viewed).every(([path, stamp]) => b.viewed[path] === stamp)
  );
}
const books = new WeakMap<WispTransport, Map<string, DraftBuffer>>();

// A session keeps its identity when ownership moves. Index tab-local
// backups by session while keeping the actual drafts isolated per host.
const changes = new EventTarget();
const pendingKey = (id: string) => "wisp.pending.agent." + id;
const pendingList = (id: string) => tabState.getItem(pendingKey(id)) || "[]";
function parseNodes(list: string): string[] {
  try {
    const value = JSON.parse(list);
    if (Array.isArray(value)) return value.filter((node) => typeof node === "string" && node);
  } catch {
    /* Ignore invalid local preferences. */
  }
  return [];
}
function markPending(id: string, node: string, hasBackup: boolean) {
  const key = pendingKey(id);
  const list = new Set(parseNodes(pendingList(id)));
  if (list.has(node) === hasBackup) return;
  if (hasBackup) list.add(node);
  else list.delete(node);
  if (list.size) tabState.setItem(key, JSON.stringify([...list]));
  else tabState.removeItem(key);
  changes.dispatchEvent(new Event(key));
}
export function usePreviousDrafts(buffer: DraftBuffer) {
  const key = pendingKey(buffer.id);
  const list = useSyncExternalStore(
    (notify) => {
      changes.addEventListener(key, notify);
      return () => changes.removeEventListener(key, notify);
    },
    () => pendingList(buffer.id)
  );
  return parseNodes(list).filter((node) => node !== buffer.node);
}

// Keep the write buffer alive after closing a panel. Each client owns its
// unsaved edits. Host state can only advance via a compare-and-swap.
export class DraftBuffer {
  private state: DraftState;
  private listeners = new Set<() => void>();
  private writing?: Promise<void>;
  private reading?: Promise<void>;
  private timer?: number;
  private queueGeneration = 0;
  private syncing = false;
  private loaded = false;
  private typedBeforeLoad = false;
  constructor(
    private transport: WispTransport,
    private key: string,
    readonly node: string,
    readonly id: string,
    readonly scope: Scope
  ) {
    let backup: Partial<DraftState> = {};
    try {
      backup = JSON.parse(tabState.getItem(key) || "{}");
    } catch {
      /* Storage is optional. */
    }
    this.state = { value: empty(), dirty: false, loading: false, queue: { pending: [], receipts: [] }, ...backup };
  }
  snapshot = () => this.state;
  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };
  private update(patch: Partial<DraftState>) {
    const hadBackup = !!(this.state.dirty || this.state.outbox);
    this.state = { ...this.state, ...patch };
    const { value, dirty, outbox } = this.state;
    try {
      if (dirty || outbox) tabState.setItem(this.key, JSON.stringify({ value, dirty, outbox }));
      else tabState.removeItem(this.key);
      if (this.scope === "agent" && hadBackup !== !!(dirty || outbox)) markPending(this.id, this.node, !hadBackup);
    } catch {
      /* Keep the in-memory copy even without storage. */
    }
    this.listeners.forEach((fn) => fn());
  }
  enable() {
    this.syncing = true;
  }
  // Retire a reviewed backup without sending anything to its former owner.
  dropLocal(expected: Draft) {
    if (this.writing || this.state.sending || this.state.value !== expected) return false;
    window.clearTimeout(this.timer);
    this.loaded = false;
    this.typedBeforeLoad = false;
    this.update({
      value: empty(),
      dirty: false,
      outbox: undefined,
      conflict: undefined,
      error: undefined,
      failure: undefined,
    });
    return true;
  }
  private request(value?: Draft) {
    return this.transport.work<Draft>(this.node, { op: "draft", scope: this.scope, id: this.id, value });
  }
  private schedule() {
    window.clearTimeout(this.timer);
    if (this.syncing) this.timer = window.setTimeout(() => void this.flush(), 300);
  }
  edit(patch: Partial<Omit<Draft, "version">>) {
    if (this.state.sending || this.state.outbox) return false;
    if (!this.loaded && !this.state.dirty && sameContent(this.state.value, empty())) this.typedBeforeLoad = true;
    this.update({ value: { ...this.state.value, ...patch }, dirty: true, failure: undefined, outcome: undefined });
    this.schedule();
    return true;
  }
  append(text: string) {
    const prior = this.state.value.text;
    return this.edit({ text: (prior ? prior.trimEnd() + "\n" : "") + text });
  }
  choose(useMine: boolean) {
    const { conflict, value } = this.state;
    if (!conflict) return;
    this.update({
      value: useMine ? { ...value, version: conflict.version } : conflict,
      dirty: useMine,
      conflict: undefined,
      error: undefined,
    });
    if (useMine) void this.flush();
  }
  private adopt(remote: Draft) {
    const { value, dirty } = this.state;
    if (!dirty || sameContent(remote, value)) {
      this.update({ value: remote, dirty: false, conflict: undefined, error: undefined });
    } else if (!this.loaded && this.typedBeforeLoad && sameContent(remote, empty())) {
      // A sent prompt leaves an empty draft with a nonzero version. When a
      // user types during that initial read, the empty base is identical.
      // A restored backup or a remote edit still needs a real comparison.
      this.update({ value: { ...value, version: remote.version }, error: undefined });
      this.schedule();
    } else if (remote.version !== value.version) {
      this.update({ conflict: remote, error: undefined });
    } else {
      this.update({ error: undefined });
      this.schedule();
    }
    this.loaded = true;
  }
  async refresh() {
    if (!this.syncing || this.state.outbox || this.state.sending || this.writing) return;
    if (this.reading) return this.reading;
    if (!this.loaded) this.update({ loading: true });
    this.reading = this.request()
      .then((remote) => this.adopt(remote))
      .catch((err) => this.update({ error: String(err.message) }))
      .finally(() => {
        this.reading = undefined;
        if (this.state.loading) this.update({ loading: false });
      });
    return this.reading;
  }
  async flush(): Promise<boolean> {
    if (!this.syncing) return true;
    if (this.reading) await this.reading;
    if (this.writing) await this.writing;
    if (this.state.conflict || this.state.outbox) return false;
    if (!this.state.dirty) return true;
    if (this.writing) return this.flush();
    const sent = this.state.value;
    this.writing = this.request(sent)
      .then((saved) => {
        // An edit made during the round trip is still dirty.
        const value = this.state.value;
        if (sent === value) this.update({ value: saved, dirty: false, error: undefined });
        else this.update({ value: { ...value, version: saved.version }, error: undefined });
        this.loaded = true;
      })
      .catch(async (err) => {
        this.update({ error: err.message });
        // An unacknowledged write may have landed. Read back, never blindly
        // overwrite a newer revision from another client.
        try {
          const remote = await this.request();
          if (sameContent(remote, sent) && remote.version === sent.version + 1) {
            this.update({
              value: { ...this.state.value, version: remote.version },
              dirty: this.state.value !== sent,
              error: undefined,
            });
          } else if (remote.version !== sent.version) this.adopt(remote);
        } catch {
          /* keep unsaved state until the connection returns */
        }
      })
      .finally(() => {
        this.writing = undefined;
      });
    await this.writing;
    if (this.state.dirty && !this.state.error && !this.state.conflict) return this.flush();
    return !this.state.dirty;
  }
  private async queueOp(command: Record<string, unknown>) {
    const generation = ++this.queueGeneration;
    const queue = await this.transport.work<Queue>(this.node, { op: "prompt", session_id: this.id, command });
    if (generation === this.queueGeneration) this.update({ queue });
    return queue;
  }
  private resolve(queue: Queue) {
    const { outbox } = this.state;
    if (!outbox) return;
    const receipt = queue.receipts.find((r) => r.id === outbox.id);
    if (receipt?.status === "failed" || receipt?.status === "canceled") {
      this.update({ outbox: undefined, failure: receipt.message || "Follow-up canceled." });
    } else if (receipt?.status === "accepted" || queue.pending.some((p) => p.id === outbox.id)) {
      this.update({
        value: empty(outbox.version + 1),
        outbox: undefined,
        dirty: false,
        outcome: receipt ? "Accepted" : "Queued",
        failure: undefined,
        error: undefined,
      });
    }
  }
  async checkQueue() {
    if (!this.syncing || this.scope !== "agent" || this.state.sending) return;
    try {
      const queue = await this.queueOp({ action: "list" });
      this.resolve(queue);
    } catch {
      /* The draft remains visible offline. */
    }
  }
  async changeQueue(action: "steer" | "resume" | "cancel", id: string) {
    const result = await this.queueOp({ action, id });
    const receipt = result.receipts.find((r) => r.id === id);
    if (receipt?.status === "failed") throw new Error(receipt.message);
    if (action === "cancel" && receipt?.status !== "canceled")
      throw new Error("Already claimed by the agent. Check the conversation.");
    return receipt;
  }
  async sync() {
    if (this.state.sending || !this.syncing) return;
    await Promise.all([this.checkQueue(), this.refresh()]);
    if (!this.state.outbox && this.state.dirty && !this.state.conflict && !this.state.error) await this.flush();
  }
  resumeEditing() {
    this.update({ outbox: undefined, dirty: true, failure: undefined });
    void this.refresh();
  }
  // Only an explicit user send calls this method. Reconnection only checks
  // the receipt. Keep the exact original draft until the host acknowledges.
  async send(text: string, mode: PromptMode) {
    if (this.state.outbox || this.state.sending || this.state.conflict) return false;
    const captured = this.state.value;
    this.update({ sending: true, failure: undefined, outcome: undefined });
    try {
      if (!(await this.flush())) return false;
      if (!sameContent(captured, this.state.value)) {
        this.update({ failure: "Draft changed before sending. Review it first." });
        return false;
      }
      const version = this.state.value.version;
      const id = uniqueId();
      this.update({ outbox: { id, version } });
      if (this.syncing) {
        const result = await this.queueOp({
          action: "submit",
          id,
          text,
          mode,
          attachments: captured.attachments,
          draft_version: version,
        });
        this.resolve(result);
      } else {
        await this.transport.sendPrompt(this.id, text, mode, captured.attachments);
        this.update({ value: empty(), dirty: false, outbox: undefined, outcome: "Accepted" });
      }
    } catch (err) {
      this.update({ failure: (err as Error).message });
      if (this.syncing && this.state.outbox) {
        try {
          this.resolve(await this.queueOp({ action: "list" }));
        } catch {
          /* user can check again */
        }
      }
    } finally {
      this.update({ sending: false });
    }
    return !!this.state.outcome;
  }
}

export function draftFor(transport: WispTransport, node: string, id: string, scope: Scope, shared: boolean) {
  const key = ["wisp.draft", node, id, scope].join(".");
  let booksForClient = books.get(transport);
  if (!booksForClient) books.set(transport, (booksForClient = new Map()));
  let buffer = booksForClient.get(key);
  if (!buffer) {
    buffer = new DraftBuffer(transport, key, node, id, scope);
    booksForClient.set(key, buffer);
  }
  if (shared) buffer.enable();
  return buffer;
}

export function useDraft(transport: WispTransport, node: string, id: string, scope: Scope, enabled: boolean) {
  const buffer = draftFor(transport, node, id, scope, enabled);
  const state = useSyncExternalStore(buffer.subscribe, buffer.snapshot);
  useEffect(() => {
    if (!id || !enabled) return;
    const sync = () => {
      if (!document.hidden) void buffer.sync();
      else void buffer.flush();
    };
    const tick = () => {
      if (!document.hidden) void buffer.sync();
    };
    tick();
    let connected = transport.iroh?.getPairedNodes().find((p) => p.endpoint_id === node)?.connected;
    const unsubscribe = transport.iroh?.onPairedNodesChange((nodes) => {
      const online = nodes.find((p) => p.endpoint_id === node)?.connected;
      if (online && !connected) tick();
      connected = online;
    });
    const timer = window.setInterval(tick, 15000);
    window.addEventListener("online", sync);
    window.addEventListener("focus", sync);
    document.addEventListener("visibilitychange", sync);
    return () => {
      unsubscribe?.();
      window.clearInterval(timer);
      window.removeEventListener("online", sync);
      window.removeEventListener("focus", sync);
      document.removeEventListener("visibilitychange", sync);
    };
  }, [buffer, id, enabled]);
  return { ...state, buffer };
}
