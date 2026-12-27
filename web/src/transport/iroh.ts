import { BlobUrls } from "./blobUrls";
import { version as clientVersion } from "../../package.json";
import type {
  ApprovalDecision,
  BlobAttachment,
  DiscoveredLanPeer,
  DriverDescriptor,
  DriverUpdateInfo,
  EventRecord,
  MobilePairLink,
  NodeInfo,
  PeerInfo,
  PeerRole,
  PendingApproval,
  PendingLanPairRequest,
  PortTunnelInfo,
  PromptMode,
  RemoteAuthStatus,
  SessionSummary,
  UserSettings,
  WebPairLink,
  WorkspaceDiffStatus,
  WsServerMessage,
} from "../types";
import {
  getKeyStorageIssue,
  loadIdentity,
  rotateSecretKeyAndClearNodes,
  updatePairedNode,
  switchEphemeralMode,
} from "./keyStore";
import type {
  IrohTransportExtras,
  PairedIrohNode,
  PtyCallbacks,
  PtyConnection,
  SpawnSessionRequest,
  WispTransport,
} from "./types";

interface RpcResponseEnvelope {
  type: string;
  message?: string;
  info?: NodeInfo;
  sessions?: SessionSummary[];
  session?: SessionSummary;
  events?: EventRecord[];
  event?: EventRecord;
  approvals?: PendingApproval[];
  drivers?: DriverDescriptor[];
  updates?: DriverUpdateInfo[];
  peers?: PeerInfo[];
  settings?: UserSettings;
  attachment?: BlobAttachment;
  status?: WorkspaceDiffStatus;
  result?: unknown;
  ack?: { target_node_name: string; tier1_teleported?: boolean };
  report?: { moved: unknown[]; failed: { session_id: string; title: string; error: string }[]; target_node_name: string };
}

export interface DecodedTicketPreview {
  raw: string;
  endpoint_id: string;
  node_name: string;
  role: PeerRole;
  expires_at_ms: number;
  relay_url?: string | null;
}

function base64UrlToUtf8(b64u: string): string {
  const padded = b64u.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (b64u.length % 4)) % 4);
  const bin = atob(padded);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

/**
 * Pure-JS synchronous preview decoder for `wisp1_...` and compact `wisp2_...` tickets
 * (and `#join=...` links). Allows instant zero-network confirmation UI before dialing.
 */
export function parseTicketPreview(rawInput: string): DecodedTicketPreview | null {
  try {
    const trimmed = rawInput.trim();
    let token = trimmed;
    const hashIdx = trimmed.indexOf("#join=");
    if (hashIdx >= 0) {
      token = trimmed.slice(hashIdx + 6).split("&")[0].trim();
    } else {
      const m = trimmed.match(/\b(wisp[12]_[A-Za-z0-9_-]+)\b/);
      if (m) token = m[1];
    }

    if (token.startsWith("wisp2_")) {
      const c = JSON.parse(base64UrlToUtf8(token.slice(6))) as {
        i?: string;
        n?: string;
        r?: string;
        o?: string;
        e?: number;
      };
      if (!c.i || !c.n) return null;
      return {
        raw: token,
        endpoint_id: c.i,
        node_name: c.n,
        role: (c.o as PeerRole) || "client",
        expires_at_ms: Number(c.e || 0),
        relay_url: c.r || null,
      };
    }

    if (token.startsWith("wisp1_")) {
      const t = JSON.parse(base64UrlToUtf8(token.slice(6))) as {
        endpoint_id?: string;
        node_name?: string;
        role?: PeerRole;
        expires_at_ms?: number;
        addr_json?: string;
      };
      if (!t.endpoint_id || !t.node_name) return null;
      let relayUrl: string | null = null;
      try {
        const parsed = JSON.parse(t.addr_json || "{}") as { addrs?: Array<{ Relay?: string }> };
        relayUrl = parsed.addrs?.find((a) => typeof a.Relay === "string")?.Relay || null;
      } catch {
        // ignore
      }
      return {
        raw: token,
        endpoint_id: t.endpoint_id,
        node_name: t.node_name,
        role: t.role || "client",
        expires_at_ms: Number(t.expires_at_ms || 0),
        relay_url: relayUrl,
      };
    }
    return null;
  } catch {
    return null;
  }
}

function defaultBrowserLabel(): string {
  const ua = typeof navigator !== "undefined" ? navigator.userAgent : "";
  const browser = /Edg\//.test(ua)
    ? "Edge"
    : /Chrome\//.test(ua)
      ? "Chrome"
      : /Firefox\//.test(ua)
        ? "Firefox"
        : /Safari\//.test(ua)
          ? "Safari"
          : "Browser";
  const os = /iPhone|iPad/.test(ua)
    ? "iOS"
    : /Android/.test(ua)
      ? "Android"
      : /Macintosh|Mac OS/.test(ua)
        ? "macOS"
        : /Windows/.test(ua)
          ? "Windows"
          : /Linux/.test(ua)
            ? "Linux"
            : "Web";
  return `${browser} on ${os}`;
}

interface PendingWorkerCall {
  resolve: (val: unknown) => void;
  reject: (err: Error) => void;
}

class IrohWasmTransport implements WispTransport, IrohTransportExtras {
  readonly mode = "iroh" as const;
  readonly iroh: IrohTransportExtras;

  private worker: Worker | null = null;
  private initPromise: Promise<void> | null = null;
  private nextCallId = 1;
  private pending = new Map<number, PendingWorkerCall>();
  private clientEndpointId = "";
  private ephemeral = false;
  private pairedNodes: PairedIrohNode[] = [];
  private nodeListeners = new Set<(nodes: PairedIrohNode[]) => void>();
  private eventHandlers = new Set<{
    onOpen: () => void;
    onClose: () => void;
    onMessage: (msg: WsServerMessage) => void;
  }>();
  private ptyListeners = new Map<string, PtyCallbacks>();
  private ownerGeneration = new Map<string, number>();
  private sessionOwners = new Map<string, string>(); // sessionId -> paired daemon endpointId
  // Session directories are authoritative per machine. If one peer is
  // unreachable, retain its last snapshot in this tab only. Never infer
  // deletion from a partial snapshot or route an action to another node.
  private directories = new Map<string, Map<string, SessionSummary>>();
  private discovery = new Map<string, Promise<RpcResponseEnvelope>>();
  private online = false;
  private blobUrlCache = new BlobUrls();

  constructor() {
    this.iroh = this;
  }

  private notifyNodesChanged() {
    const snapshot = this.pairedNodes.map((n) => ({ ...n }));
    for (const cb of this.nodeListeners) {
      try {
        cb(snapshot);
      } catch {
        // ignore
      }
    }
    const anyOnline = this.pairedNodes.some((n) => n.connected);
    if (this.online === anyOnline) return;
    this.online = anyOnline;
    for (const h of this.eventHandlers) {
      if (anyOnline) h.onOpen();
      else h.onClose();
    }
  }

  private ensureWorker(): Worker {
    if (this.worker) return this.worker;
    const worker = new Worker(new URL("./irohWorker.ts", import.meta.url), { type: "module" });
    worker.onmessage = (ev: MessageEvent) => {
      const msg = ev.data;
      if (!msg || typeof msg !== "object") return;

      if (msg.type === "reply") {
        const entry = this.pending.get(msg.id);
        if (!entry) return;
        this.pending.delete(msg.id);
        if (msg.ok) entry.resolve(msg.value);
        else entry.reject(new Error(msg.error || "Iroh worker call failed"));
        return;
      }

      if (msg.type === "node_status") {
        const node = this.pairedNodes.find((n) => n.endpoint_id === msg.endpointId);
        if (node) {
          if (node.connected === !!msg.connected && (node.last_error || null) === (msg.error || null)) return;
          node.connected = Boolean(msg.connected);
          node.last_error = msg.error || null;
          this.notifyNodesChanged();
        }
        return;
      }

      if (msg.type === "ws_event") {
        if (!this.pairedNodes.some((node) => node.endpoint_id === msg.endpointId)) return;
        const wsMsg = msg.msg as WsServerMessage;
        if (wsMsg?.type === "session_updated" && wsMsg.session) {
          const s = wsMsg.session;
          if (
            (s.owner_node && s.owner_node !== msg.endpointId) ||
            s.generation < (this.ownerGeneration.get(s.session_id) ?? 0)
          )
            return;
          this.ownerGeneration.set(s.session_id, s.generation);
          this.sessionOwners.set(s.session_id, msg.endpointId);
          let rows = this.directories.get(msg.endpointId);
          if (!rows) {
            rows = new Map();
            this.directories.set(msg.endpointId, rows);
          }
          const last = rows.get(s.session_id);
          if (!last || s.generation > last.generation || s.last_seq >= last.last_seq) rows.set(s.session_id, s);
        } else if (wsMsg?.type === "session_deleted") {
          this.directories.get(msg.endpointId)?.delete(wsMsg.session_id);
          if (this.sessionOwners.get(wsMsg.session_id) !== msg.endpointId) return;
          this.sessionOwners.delete(wsMsg.session_id);
          this.ownerGeneration.delete(wsMsg.session_id);
        } else if (wsMsg?.type === "event" && wsMsg.event) {
          if (!this.sessionOwners.has(wsMsg.event.session_id)) {
            this.sessionOwners.set(wsMsg.event.session_id, msg.endpointId);
          }
        }
        for (const h of this.eventHandlers) {
          try {
            h.onMessage(wsMsg);
          } catch {
            // ignore
          }
        }
        return;
      }

      if (msg.type === "pty_frame") {
        const cb = this.ptyListeners.get(msg.ptyId);
        if (!cb) return;
        const f = msg.frame as {
          writable?: boolean;
          type?: string;
          data?: string;
          code?: number;
          message?: string;
        };
        if (f.type === "output" && typeof f.data === "string") {
          cb.onOutput(f.data);
        } else if (f.type === "control") {
          cb.onControl?.(!!f.writable);
        } else if (f.type === "exited") {
          this.ptyListeners.delete(msg.ptyId);
          cb.onExited(typeof f.code === "number" ? f.code : 0);
        } else if (f.type === "error") {
          this.ptyListeners.delete(msg.ptyId);
          cb.onError(f.message || "PTY error");
        } else if (f.type === "close") {
          this.ptyListeners.delete(msg.ptyId);
          if (cb.onDisconnect) cb.onDisconnect();
          else cb.onExited(0);
        }
      }
    };
    worker.onerror = (err) => {
      for (const entry of this.pending.values()) {
        entry.reject(new Error(err.message || "Iroh Web Worker crashed"));
      }
      this.pending.clear();
    };
    this.worker = worker;
    return worker;
  }

  private callWorker<T>(payload: Record<string, unknown>, transfer?: Transferable[]): Promise<T> {
    const worker = this.ensureWorker();
    const id = this.nextCallId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, {
        resolve: resolve as (v: unknown) => void,
        reject,
      });
      if (payload.op === "init") {
        const timer = setTimeout(() => {
          if (this.pending.delete(id)) {
            worker.terminate();
            this.worker = null;
            reject(new Error("The connection worker took too long to start."));
          }
        }, 15000);
        const entry = this.pending.get(id)!;
        this.pending.set(id, {
          resolve: (v) => {
            clearTimeout(timer);
            entry.resolve(v);
          },
          reject: (e) => {
            clearTimeout(timer);
            entry.reject(e);
          },
        });
      }
      if (transfer && transfer.length > 0) {
        worker.postMessage({ ...payload, id }, transfer);
      } else {
        worker.postMessage({ ...payload, id });
      }
    });
  }

  async ensureInitialized(): Promise<void> {
    if (!this.initPromise) {
      this.initPromise = (async () => {
        const { secretKey, storedNodes, ephemeral } = await loadIdentity();
        this.ephemeral = ephemeral;
        this.pairedNodes = storedNodes;
        const customRelay =
          typeof import.meta !== "undefined" && import.meta.env?.VITE_WISP_RELAY_URL
            ? String(import.meta.env.VITE_WISP_RELAY_URL)
            : null;
        const initRes = await this.callWorker<{ endpointId: string }>(
          { op: "init", secretKey, customRelay },
          [secretKey.buffer]
        );
        this.clientEndpointId = initRes.endpointId;
        this.notifyNodesChanged();
        for (const node of this.pairedNodes) {
          void this.callWorker({
            op: "subscribeNode",
            endpointId: node.endpoint_id,
            addrJson: node.addr_json,
          });
        }
      })();
    }
    return this.initPromise;
  }

  private resolveTargetNode(preferredNodeId?: string | null): PairedIrohNode {
    if (preferredNodeId) {
      const exact = this.pairedNodes.find((n) => n.endpoint_id === preferredNodeId);
      if (exact) return exact;
      throw new Error("Pair directly with the selected machine before using it.");
    }
    const online = this.pairedNodes.find((n) => n.connected);
    if (online) return online;
    if (this.pairedNodes.length > 0) return this.pairedNodes[0];
    throw new Error("No paired Wisp machine connected");
  }

  private resolveNodeForSession(sessionId: string): PairedIrohNode {
    const owner = this.sessionOwners.get(sessionId);
    if (!owner) throw new Error("Session owner unknown. Refresh or pair with its machine.");
    return this.resolveTargetNode(owner);
  }

  private async rpc(node: PairedIrohNode, req: Record<string, unknown>): Promise<RpcResponseEnvelope> {
    await this.ensureInitialized();
    if (!node.connected && node.last_error) throw new Error(node.node_name + " is offline.");
    const resp = await this.callWorker<RpcResponseEnvelope>({
      op: "callRpc",
      endpointId: node.endpoint_id,
      addrJson: node.addr_json,
      reqJson: JSON.stringify(req),
    });
    if (resp.type === "error") {
      throw new Error(resp.message || "Remote daemon returned an error");
    }
    return resp;
  }

  /* ---- IrohTransportExtras ---- */

  async getClientEndpointId(): Promise<string> {
    await this.ensureInitialized();
    return this.clientEndpointId;
  }

  isEphemeralKey(): boolean {
    return this.ephemeral;
  }

  async setEphemeralKey(ephemeral: boolean): Promise<void> {
    await switchEphemeralMode(ephemeral, this.pairedNodes);
    this.ephemeral = ephemeral;
  }

  getKeyStorageIssue() {
    return getKeyStorageIssue();
  }

  getPairedNodes(): PairedIrohNode[] {
    return this.pairedNodes.map((n) => ({ ...n }));
  }

  onPairedNodesChange(cb: (nodes: PairedIrohNode[]) => void): () => void {
    this.nodeListeners.add(cb);
    cb(this.getPairedNodes());
    return () => {
      this.nodeListeners.delete(cb);
    };
  }

  async pairWithTicket(ticket: string, label?: string): Promise<PairedIrohNode> {
    await this.ensureInitialized();
    const res = await this.callWorker<{
      endpoint_id: string;
      node_name: string;
      role: PeerRole;
      addr_json: string;
    }>({
      op: "pairTicket",
      raw: ticket.trim(),
      label: label?.trim() || defaultBrowserLabel(),
    });

    const node: PairedIrohNode = {
      endpoint_id: res.endpoint_id,
      node_name: res.node_name,
      addr_json: res.addr_json,
      role: parseTicketPreview(ticket)?.role ?? res.role ?? "client",
      paired_at_ms: Date.now(),
      connected: true,
      last_error: null,
    };

    const idx = this.pairedNodes.findIndex((n) => n.endpoint_id === node.endpoint_id);
    if (idx >= 0) this.pairedNodes[idx] = node;
    else this.pairedNodes.push(node);
    await updatePairedNode(node.endpoint_id, node);
    this.notifyNodesChanged();

    void this.callWorker({
      op: "subscribeNode",
      endpointId: node.endpoint_id,
      addrJson: node.addr_json,
    });

    return { ...node };
  }

  async forgetPairedNode(endpointId: string): Promise<void> {
    await this.ensureInitialized();
    await updatePairedNode(endpointId);
    this.pairedNodes = this.pairedNodes.filter((n) => n.endpoint_id !== endpointId);
    this.directories.delete(endpointId);
    this.discovery.delete(endpointId);
    this.blobUrlCache.clear(endpointId);
    for (const [sid, owner] of Array.from(this.sessionOwners.entries())) {
      if (owner === endpointId) this.sessionOwners.delete(sid);
    }
    void this.callWorker({ op: "unsubscribeNode", endpointId });
    this.notifyNodesChanged();
  }

  async resetIdentity(): Promise<void> {
    const freshKey = await rotateSecretKeyAndClearNodes();
    this.blobUrlCache.clear();
    this.sessionOwners.clear();
    this.directories.clear();
    this.discovery.clear();
    this.ownerGeneration.clear();
    this.pairedNodes = [];
    const customRelay =
      typeof import.meta !== "undefined" && import.meta.env?.VITE_WISP_RELAY_URL
        ? String(import.meta.env.VITE_WISP_RELAY_URL)
        : null;
    const initRes = await this.callWorker<{ endpointId: string }>(
      { op: "init", secretKey: freshKey, customRelay },
      [freshKey.buffer]
    );
    this.clientEndpointId = initRes.endpointId;
    this.notifyNodesChanged();
  }

  async reconnectAll(): Promise<void> {
    await this.ensureInitialized();
    await this.callWorker({ op: "resetConnections" });
  }

  async setVisible(visible: boolean) {
    await this.ensureInitialized();
    await this.callWorker({ op: "activity", visible });
  }

  // A single NodeStatus read supplies both drivers and the session list.
  // Don't block a healthy peer's UI on a sleeping laptop.
  private status(node: PairedIrohNode): Promise<RpcResponseEnvelope> {
    const id = node.endpoint_id;
    if (!node.connected && node.last_error) return Promise.reject(new Error(node.last_error));
    let pending = this.discovery.get(id);
    if (pending) return pending;
    const read = this.rpc(node, { type: "node_status" });
    let timer: ReturnType<typeof setTimeout>;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Waiting for " + node.node_name)), 4500);
    });
    pending = Promise.race([read, timeout]).finally(() => {
      clearTimeout(timer);
      if (this.discovery.get(id) === pending) this.discovery.delete(id);
    });
    this.discovery.set(id, pending);
    return pending;
  }

  /* ---- Control-plane queries ---- */

  async getAuthStatus(): Promise<RemoteAuthStatus | null> {
    await this.ensureInitialized();
    return null;
  }

  async getInfo(): Promise<NodeInfo> {
    await this.ensureInitialized();
    if (this.pairedNodes.length === 0) {
      return {
        node_id: this.clientEndpointId || "browser",
        node_name: "browser",
        version: clientVersion,
        drivers: [],
        settings: {
          default_permission_mode: "auto",
          default_worktree: false,
        },
      };
    }
    const primary = this.resolveTargetNode();
    const resp = await this.status(primary);
    if (!resp.info) throw new Error("Daemon returned empty node_status");
    return resp.info;
  }

  async listPeers(): Promise<PeerInfo[]> {
    await this.ensureInitialized();
    if (this.pairedNodes.length === 0) return [];
    const results = await Promise.allSettled(
      this.pairedNodes.map(async (node) => {
        const [statusRes, peersRes] = await Promise.allSettled([
          this.status(node),
          node.connected
            ? this.rpc(node, { type: "list_peers" })
            : Promise.resolve<RpcResponseEnvelope>({ type: "peers", peers: [] }),
        ]);
        const out: PeerInfo[] = [];
        if (statusRes.status === "fulfilled" && statusRes.value.info) {
          const info = statusRes.value.info;
          out.push({
            endpoint_id: node.endpoint_id,
            label: info.node_name || node.node_name,
            role: "server",
            is_local: false,
            online: true,
            addr_json: node.addr_json,
            drivers: info.drivers || [],
          });
        } else {
          out.push({
            endpoint_id: node.endpoint_id,
            label: node.node_name,
            role: "server",
            is_local: false,
            online: node.connected,
            addr_json: node.addr_json,
            drivers: [],
          });
        }
        if (peersRes.status === "fulfilled" && Array.isArray(peersRes.value.peers)) {
          for (const p of peersRes.value.peers) {
            // Skip self (this browser's own client entry) and normalize is_local -> false
            if (p.endpoint_id === this.clientEndpointId) continue;
            if (this.pairedNodes.some(peer => peer.endpoint_id === p.endpoint_id)) continue;
            out.push({ ...p, label: p.label + " · pair directly", is_local: false, online: false, drivers: [] });
          }
        }
        return out;
      })
    );
    const byId = new Map<string, PeerInfo>();
    for (const r of results) {
      if (r.status !== "fulfilled") continue;
      for (const p of r.value) {
        const prev = byId.get(p.endpoint_id);
        if (
          !prev ||
          (!prev.online && p.online) ||
          ((prev.drivers?.length ?? 0) === 0 && (p.drivers?.length ?? 0) > 0)
        ) {
          byId.set(p.endpoint_id, p);
        }
      }
    }
    return Array.from(byId.values());
  }

  async listSessions(): Promise<SessionSummary[]> {
    await this.ensureInitialized();
    if (this.pairedNodes.length === 0) return [];
    await Promise.allSettled(
      this.pairedNodes.map(async (node) => {
        const id = node.endpoint_id;
        const before = new Map(this.directories.get(id));
        const resp = await this.status(node);
        if (!resp.sessions || !this.pairedNodes.includes(node)) return;
        const rows = new Map<string, SessionSummary>();
        for (const s of resp.sessions) {
          if (s.owner_node && s.owner_node !== id) continue;
          rows.set(s.session_id, { ...s, owner_node: id });
        }
        const live = this.directories.get(id);
        for (const [sid, s] of live || []) {
          const old = rows.get(sid);
          if (
            s !== before.get(sid) &&
            (!old ||
              s.generation > old.generation ||
              (s.generation === old.generation && s.last_seq >= old.last_seq))
          )
            rows.set(sid, s);
        }
        for (const sid of before.keys()) if (!live?.has(sid)) rows.delete(sid);
        this.directories.set(id, rows);
      })
    );
    const byId = new Map<string, SessionSummary>();
    for (const node of this.pairedNodes) {
      for (const s of this.directories.get(node.endpoint_id)?.values() || []) {
        const prev = byId.get(s.session_id);
        if (!prev || s.generation > prev.generation ||
            (s.generation === prev.generation && s.updated_at_ms >= prev.updated_at_ms)) {
          if (s.generation < (this.ownerGeneration.get(s.session_id) ?? 0)) continue;
          this.ownerGeneration.set(s.session_id, s.generation);
          this.sessionOwners.set(s.session_id, s.owner_node);
          byId.set(s.session_id, s);
        }
      }
    }
    return Array.from(byId.values());
  }

  async listEvents(sessionId: string, afterSeq: number): Promise<EventRecord[]> {
    const node = this.resolveNodeForSession(sessionId);
    const resp = await this.rpc(node, {
      type: "list_events",
      session_id: sessionId,
      after_seq: afterSeq,
    });
    return resp.events || [];
  }

  async listApprovals(sessionId: string): Promise<PendingApproval[]> {
    const node = this.resolveNodeForSession(sessionId);
    const resp = await this.rpc(node, {
      type: "list_approvals",
      session_id: sessionId,
    });
    return resp.approvals || [];
  }

  async listTunnels(): Promise<PortTunnelInfo[]> {
    return [];
  }

  async listLanPeers(): Promise<{
    peers: DiscoveredLanPeer[];
    pending_requests: PendingLanPairRequest[];
  }> {
    return { peers: [], pending_requests: [] };
  }

  async getDiff(sessionId: string, scope: "working" | "branch"): Promise<WorkspaceDiffStatus> {
    const node = this.resolveNodeForSession(sessionId);
    const resp = await this.rpc(node, {
      type: "workspace_diff",
      session_id: sessionId,
      scope,
    });
    if (!resp.status) throw new Error("Empty diff response");
    return resp.status;
  }

  async listWorkspaceFiles(
    sessionId: string,
    query: string
  ): Promise<{ files: string[]; truncated?: boolean }> {
    const node = this.resolveNodeForSession(sessionId);
    const resp = await this.rpc(node, {
      type: "workspace_files",
      session_id: sessionId,
      query: query || null,
    });
    return (resp.result as { files: string[]; truncated?: boolean }) || { files: [] };
  }

  /* ---- Session mutations ---- */

  async work<T>(nodeId: string, action: Record<string, unknown>) {
    const resp = await this.rpc(this.resolveTargetNode(nodeId), {type: "work", action});
    return resp.result as T;
  }

  async spawnSession(req: SpawnSessionRequest): Promise<SessionSummary> {
    const node = this.resolveTargetNode(req.node_id);
    const resp = await this.rpc(node, {
      type: "spawn_session",
      thread_id: req.thread_id,
      workspace_delta: req.workspace_delta,
      title: req.title ?? null,
      driver: req.driver,
      model: req.model ?? null,
      effort: req.effort ?? null,
      permission_mode: req.permission_mode ?? null,
      workspace: req.workspace,
      initial_prompt: req.initial_prompt ?? null,
      isolate_worktree: Boolean(req.isolate_worktree),
      branch: req.branch ?? null,
      parent_session_id: req.parent_session_id ?? null,
    });
    if (!resp.session) throw new Error("Spawn returned empty session");
    this.ownerGeneration.set(resp.session.session_id,resp.session.generation);
    this.sessionOwners.set(resp.session.session_id, node.endpoint_id);
    return resp.session;
  }

  async sendPrompt(
    sessionId: string,
    text: string,
    mode: PromptMode,
    attachments: BlobAttachment[] = []
  ): Promise<EventRecord | void> {
    const node = this.resolveNodeForSession(sessionId);
    const resp = await this.rpc(node, {
      type: "send_prompt",
      session_id: sessionId,
      text,
      mode,
      source: "operator",
      attachments,
    });
    return resp.event;
  }

  async compactSession(sessionId: string, instructions?: string | null): Promise<void> {
    const node = this.resolveNodeForSession(sessionId);
    await this.rpc(node, {
      type: "compact_session",
      session_id: sessionId,
      instructions: instructions ?? null,
    });
  }

  async interruptSession(sessionId: string): Promise<void> {
    const node = this.resolveNodeForSession(sessionId);
    await this.rpc(node, { type: "interrupt", session_id: sessionId });
  }

  async hibernateSession(sessionId: string): Promise<SessionSummary> {
    const node = this.resolveNodeForSession(sessionId);
    const resp = await this.rpc(node, { type: "hibernate", session_id: sessionId });
    if (!resp.session) throw new Error("Hibernate returned empty session");
    return resp.session;
  }

  async archiveSession(sessionId: string, archived: boolean): Promise<SessionSummary> {
    const node = this.resolveNodeForSession(sessionId);
    const resp = await this.rpc(node, {
      type: "archive_session",
      session_id: sessionId,
      archived,
    });
    if (!resp.session) throw new Error("Archive returned empty session");
    return resp.session;
  }

  async deleteSession(sessionId: string): Promise<void> {
    const node = this.resolveNodeForSession(sessionId);
    await this.rpc(node, { type: "delete_session", session_id: sessionId });
    this.sessionOwners.delete(sessionId);
  }

  async renameSession(sessionId: string, title: string): Promise<SessionSummary> {
    const node = this.resolveNodeForSession(sessionId);
    const resp = await this.rpc(node, {
      type: "rename_session",
      session_id: sessionId,
      title,
    });
    if (!resp.session) throw new Error("Rename returned empty session");
    return resp.session;
  }

  async updateSessionConfig(
    sessionId: string,
    patch: { model?: string | null; effort?: string | null; permission_mode?: string | null }
  ): Promise<SessionSummary> {
    const node = this.resolveNodeForSession(sessionId);
    const body: Record<string, unknown> = {
      type: "update_session_config",
      session_id: sessionId,
    };
    if ("model" in patch) body.model = patch.model ?? null;
    if ("effort" in patch) body.effort = patch.effort ?? null;
    if ("permission_mode" in patch) body.permission_mode = patch.permission_mode ?? null;
    const resp = await this.rpc(node, body);
    if (!resp.session) throw new Error("Config update returned empty session");
    return resp.session;
  }

  async resolveApproval(
    sessionId: string,
    approvalId: string,
    decision: ApprovalDecision
  ): Promise<void> {
    const node = this.resolveNodeForSession(sessionId);
    await this.rpc(node, {
      type: "resolve_approval",
      session_id: sessionId,
      approval_id: approvalId,
      decision,
      resolved_by: this.clientEndpointId || "browser",
    });
  }

  async forkSession(
    sessionId: string,
    body: {
      title?: string | null;
      override_driver?: string | null;
      model?: string | null;
      effort?: string | null;
      permission_mode?: string | null;
    }
  ): Promise<SessionSummary> {
    const node = this.resolveNodeForSession(sessionId);
    const resp = await this.rpc(node, {
      type: "fork_session",
      source_session_id: sessionId,
      title: body.title ?? null,
      override_driver: body.override_driver ?? null,
      effort: body.effort ?? null,
      permission_mode: body.permission_mode ?? null,
      model: body.model ?? null,
    });
    if (!resp.session) throw new Error("Fork returned empty session");
    this.sessionOwners.set(resp.session.session_id, node.endpoint_id);
    return resp.session;
  }

  async moveSession(
    sessionId: string,
    body: { target_node: string; workspace_hint?: string | null }
  ): Promise<{ target_node_name: string; tier1_teleported?: boolean }> {
    const node = this.resolveNodeForSession(sessionId);
    const resp = await this.rpc(node, {
      type: "request_move",
      session_id: sessionId,
      target_node: body.target_node,
      target_workspace_hint: body.workspace_hint ?? null,
    });
    return resp.ack || { target_node_name: body.target_node };
  }

  async drainSessions(body: {
    target_node: string;
    workspace_hint?: string | null;
  }): Promise<{ moved: unknown[]; failed: { session_id: string; title: string; error: string }[]; target_node_name: string }> {
    const node = this.resolveTargetNode();
    const resp = await this.rpc(node, {
      type: "drain_sessions",
      target_node: body.target_node,
      workspace_hint: body.workspace_hint ?? null,
    });
    return resp.report || { moved: [], failed: [], target_node_name: body.target_node };
  }

  async sendEnvelope(body: {
    from_session_id: string;
    to_session_id: string;
    body: string;
    attach_workspace?: boolean;
    priority?: "normal" | "interrupt";
  }): Promise<unknown> {
    const node = this.resolveNodeForSession(body.from_session_id);
    return this.rpc(node, {
      type: "send_inter_agent_message",
      from_session_id: body.from_session_id,
      to_session_id: body.to_session_id,
      body: body.body,
      attach_workspace: Boolean(body.attach_workspace),
      priority: body.priority || "normal",
    });
  }

  async publishArtifact(sessionId: string, path: string): Promise<BlobAttachment> {
    const node = this.resolveNodeForSession(sessionId);
    const resp = await this.rpc(node, {
      type: "publish_artifact",
      session_id: sessionId,
      path,
    });
    if (!resp.attachment) throw new Error("Publish artifact returned empty attachment");
    return resp.attachment;
  }

  /* ---- Git & workspace actions ---- */

  async commitWorkspace(
    sessionId: string,
    message: string,
    paths: string[]
  ): Promise<{ commit_hash: string; summary: string }> {
    const node = this.resolveNodeForSession(sessionId);
    const resp = await this.rpc(node, {
      type: "workspace_commit",
      session_id: sessionId,
      message,
      paths,
    });
    return (resp.result as { commit_hash: string; summary: string }) || { commit_hash: "", summary: "" };
  }

  async revertFile(sessionId: string, path: string): Promise<void> {
    const node = this.resolveNodeForSession(sessionId);
    await this.rpc(node, {
      type: "workspace_revert",
      session_id: sessionId,
      path,
    });
  }

  async pushWorkspace(sessionId: string): Promise<{ summary: string }> {
    const node = this.resolveNodeForSession(sessionId);
    const resp = await this.rpc(node, {
      type: "workspace_push",
      session_id: sessionId,
    });
    return (resp.result as { summary: string }) || { summary: "Pushed" };
  }

  async pullBackWorkspace(): Promise<{
    files_changed: number;
    patch_bytes: number;
    applied_to: string;
  }> {
    throw new Error("Pull back to local disk is only available from the local Wisp desktop daemon");
  }

  async createPullRequest(
    sessionId: string,
    body: { title: string; body?: string | null; draft?: boolean }
  ): Promise<{ url: string }> {
    const node = this.resolveNodeForSession(sessionId);
    const resp = await this.rpc(node, {
      type: "workspace_pr",
      session_id: sessionId,
      title: body.title,
      body: body.body ?? null,
      draft: Boolean(body.draft),
    });
    return (resp.result as { url: string }) || { url: "" };
  }

  async openInEditor(): Promise<{ editor: string }> {
    throw new Error("Open in local editor is only available from the local Wisp daemon");
  }

  /* ---- Blobs (BLAKE3 verified in WASM) ---- */

  async uploadBlob(
    name: string,
    mime: string,
    dataBase64: string,
    targetNodeId?: string | null
  ): Promise<BlobAttachment> {
    const node = this.resolveTargetNode(targetNodeId);
    const resp = await this.rpc(node, {
      type: "upload_blob",
      name,
      mime,
      data_base64: dataBase64,
    });
    if (!resp.attachment) throw new Error("Upload blob returned empty attachment");
    return resp.attachment;
  }

  async resolveBlobUrl(
    blobHash: string,
    ownerNodeId?: string | null,
    mime = "application/octet-stream"
  ): Promise<string> {
    await this.ensureInitialized();
    const node = this.resolveTargetNode(ownerNodeId);
    return this.blobUrlCache.acquire(node.endpoint_id, blobHash, mime, () =>
      this.callWorker<ArrayBuffer>({
        op: "fetchBlob",
        endpointId: node.endpoint_id,
        addrJson: node.addr_json,
        hash: blobHash,
      })
    );
  }

  releaseBlobUrl(url: string) {
    this.blobUrlCache.release(url);
  }

  /* ---- Tunnels, settings, drivers, pairing ---- */

  async openTunnel(): Promise<PortTunnelInfo> {
    throw new Error("Loopback port forwarding requires the local Wisp daemon or CLI (`wisp forward`)");
  }

  async closeTunnel(): Promise<void> {}

  async updateGlobalSettings(patch: Partial<UserSettings>): Promise<UserSettings> {
    const node = this.resolveTargetNode();
    const cur = (await this.rpc(node, { type: "get_settings" })).settings || {
      default_permission_mode: "auto",
      default_worktree: false,
    };
    const next = { ...cur, ...patch };
    const resp = await this.rpc(node, { type: "update_settings", settings: next });
    return resp.settings || next;
  }

  async refreshDrivers(nodeId?: string | null): Promise<DriverDescriptor[]> {
    const node = this.resolveTargetNode(nodeId);
    const resp = await this.rpc(node, { type: "refresh_drivers" });
    return resp.drivers || [];
  }

  async checkDriverUpdates(force: boolean): Promise<DriverUpdateInfo[]> {
    if (this.pairedNodes.length === 0) return [];
    const node = this.resolveTargetNode();
    const resp = await this.rpc(node, { type: "check_driver_updates", force });
    return resp.updates || [];
  }

  async createPairTicket(): Promise<{
    ticket: string;
    join_command: string;
    bootstrap_command: string;
    expires_at_ms: number;
  }> {
    throw new Error("Generate pairing tickets from a daemon node (`wisp pair` or desktop UI)");
  }

  async createWebPairLink(): Promise<WebPairLink> {
    throw new Error("Generate web pairing links from a daemon node (`wisp pair --web`)");
  }

  async joinTicket(ticket: string): Promise<{ label: string }> {
    const node = await this.pairWithTicket(ticket);
    return { label: node.node_name };
  }

  async revokePeer(endpointId: string): Promise<void> {
    if (this.pairedNodes.some((n) => n.endpoint_id === endpointId)) {
      await this.forgetPairedNode(endpointId);
      return;
    }
    const node = this.resolveTargetNode();
    await this.rpc(node, { type: "revoke_peer", endpoint_id: endpointId });
  }

  async proposeLanPair(): Promise<{ sas_code: string; remote_name: string }> {
    throw new Error("LAN mDNS pairing is only available on the local Wisp daemon");
  }

  async approveLanPair(): Promise<PeerInfo> {
    throw new Error("LAN pairing is only available on the local Wisp daemon");
  }

  async declineLanPair(): Promise<void> {}

  async loginWithToken(): Promise<RemoteAuthStatus> {
    throw new Error("HTTP token login is not used in direct Browser Iroh mode");
  }

  async logoutRemote(): Promise<void> {}

  async toggleRemoteAccess(): Promise<RemoteAuthStatus> {
    throw new Error("HTTP LAN listener is managed on the desktop daemon");
  }

  async createMobilePairLink(): Promise<MobilePairLink> {
    throw new Error("HTTP pairing links are managed on the desktop daemon");
  }

  async revokeHttpClient(): Promise<void> {}

  /* ---- Live event stream & PTY ---- */

  connectEvents(handlers: {
    onOpen: () => void;
    onClose: () => void;
    onMessage: (msg: WsServerMessage) => void;
  }): () => void {
    this.eventHandlers.add(handlers);
    void this.ensureInitialized().then(() => {
      if (this.pairedNodes.some((n) => n.connected)) {
        handlers.onOpen();
      }
    });
    return () => {
      this.eventHandlers.delete(handlers);
    };
  }

  private openPtyInternal(
    node: PairedIrohNode,
    req: Record<string, unknown>,
    cb: PtyCallbacks
  ): PtyConnection {
    const ptyId = `pty_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    this.ptyListeners.set(ptyId, cb);
    let closed = false;

    void this.ensureInitialized()
      .then(() =>
        this.callWorker({
          op: "openPty",
          ptyId,
          endpointId: node.endpoint_id,
          addrJson: node.addr_json,
          reqJson: JSON.stringify(req),
        })
      )
      .then(() => {
        if (!closed) cb.onOpen?.();
        else void this.callWorker({ op: "ptyClose", ptyId }).catch(() => {});
      })
      .catch((err) => {
        if (!closed) {
          this.ptyListeners.delete(ptyId);
          cb.onError(err instanceof Error ? err.message : String(err));
        }
      });

    return {
      sendInput: (data: string) => {
        if (closed) return;
        void this.callWorker({ op: "ptyInput", ptyId, data }).catch(() => {});
      },
      resize: (cols: number, rows: number) => {
        if (closed) return;
        void this.callWorker({ op: "ptyResize", ptyId, cols, rows }).catch(() => {});
      },
      close: () => {
        if (closed) return;
        closed = true;
        this.ptyListeners.delete(ptyId);
        void this.callWorker({ op: "ptyClose", ptyId }).catch(() => {});
      },
    };
  }

  openSessionPty(
    sessionId: string,
    cols: number,
    rows: number,
    cb: PtyCallbacks,
    terminalId?: string,
    takeControl = false,
    nodeId?: string,
    viewId?: string
  ): PtyConnection {
    const node = nodeId ? this.resolveTargetNode(nodeId) : this.resolveNodeForSession(sessionId);
    return this.openPtyInternal(
      node,
      {
        session_id: sessionId,
        terminal_id: terminalId,
        take_control: takeControl,
        view_id: viewId,
        setup_driver: null,
        setup_action: null,
        cols,
        rows,
      },
      cb
    );
  }

  openSetupPty(
    opts: { driver: string; action: string; nodeId?: string | null; cols: number; rows: number },
    cb: PtyCallbacks
  ): PtyConnection {
    const node = this.resolveTargetNode(opts.nodeId);
    return this.openPtyInternal(
      node,
      {
        session_id: "",
        setup_driver: opts.driver,
        setup_action: opts.action,
        cols: opts.cols,
        rows: opts.rows,
      },
      cb
    );
  }
}

export async function createIrohTransport(): Promise<WispTransport> {
  const transport = new IrohWasmTransport();
  await transport.ensureInitialized();
  return transport;
}
