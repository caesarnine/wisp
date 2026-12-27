import { api } from "../api";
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
import type { PtyCallbacks, PtyConnection, SpawnSessionRequest, WispTransport } from "./types";

function openWsPty(url: string, cb: PtyCallbacks): PtyConnection {
  const ws = new WebSocket(url);
  let ended = false;
  ws.onopen = () => cb.onOpen?.();
  ws.onmessage = (evt) => {
    try {
      const msg = JSON.parse(String(evt.data));
      if (msg.type === "output" && typeof msg.data === "string") {
        cb.onOutput(msg.data);
      } else if (msg.type === "control") {
        cb.onControl?.(!!msg.writable);
      } else if (msg.type === "exited") {
        ended = true;
        cb.onExited(Number(msg.code ?? 0));
      } else if (msg.type === "error") {
        ended = true;
        cb.onError(String(msg.message || "Terminal error"));
      }
    } catch {
      cb.onOutput(String(evt.data));
    }
  };
  ws.onerror = () => cb.onError("Terminal connection error");
  ws.onclose = () => {
    if (!ended) {
      if (cb.onDisconnect) cb.onDisconnect();
      else cb.onExited(0);
    }
  };
  return {
    sendInput(data: string) {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "input", data }));
      }
    },
    resize(cols: number, rows: number) {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "resize", cols, rows }));
      }
    },
    close() {
      ended = true;
      try {
        ws.close();
      } catch {
        // ignore
      }
    },
  };
}

export class HttpTransport implements WispTransport {
  readonly mode = "http" as const;

  private ws: WebSocket | null = null;
  private retryTimer: number | null = null;
  private retryDelay = 1000;
  private closedByCaller = false;

  getAuthStatus(): Promise<RemoteAuthStatus | null> {
    return api<RemoteAuthStatus>("/api/auth/status").catch(() => null);
  }

  work<T>(nodeId: string, action: Record<string, unknown>) {
    return api<T>("/api/work", { method: "POST", body: JSON.stringify({node_id: nodeId, action}) });
  }

  getInfo(): Promise<NodeInfo> {
    return api<NodeInfo>("/api/info");
  }

  listPeers(): Promise<PeerInfo[]> {
    return api<PeerInfo[]>("/api/peers");
  }

  listSessions(): Promise<SessionSummary[]> {
    return api<SessionSummary[]>("/api/sessions");
  }

  listEvents(sessionId: string, afterSeq: number): Promise<EventRecord[]> {
    return api<EventRecord[]>(
      `/api/sessions/${encodeURIComponent(sessionId)}/events?after_seq=${afterSeq}`
    );
  }

  listApprovals(sessionId: string): Promise<PendingApproval[]> {
    return api<PendingApproval[]>(
      `/api/sessions/${encodeURIComponent(sessionId)}/approvals`
    );
  }

  listTunnels(): Promise<PortTunnelInfo[]> {
    return api<PortTunnelInfo[]>("/api/tunnels");
  }

  listLanPeers(): Promise<{ peers: DiscoveredLanPeer[]; pending_requests: PendingLanPairRequest[] }> {
    return api<{ peers: DiscoveredLanPeer[]; pending_requests: PendingLanPairRequest[] }>(
      "/api/lan/peers"
    );
  }

  getDiff(sessionId: string, scope: "working" | "branch"): Promise<WorkspaceDiffStatus> {
    return api<WorkspaceDiffStatus>(
      `/api/sessions/${encodeURIComponent(sessionId)}/diff?scope=${encodeURIComponent(scope)}`
    );
  }

  listWorkspaceFiles(sessionId: string, query: string): Promise<{ files: string[]; truncated?: boolean }> {
    return api<{ files: string[]; truncated?: boolean }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/files?q=${encodeURIComponent(query)}`
    );
  }

  spawnSession(req: SpawnSessionRequest): Promise<SessionSummary> {
    return api<SessionSummary>("/api/sessions", {
      method: "POST",
      body: JSON.stringify(req),
    });
  }

  sendPrompt(
    sessionId: string,
    text: string,
    mode: PromptMode,
    attachments?: BlobAttachment[]
  ): Promise<EventRecord> {
    return api<EventRecord>(`/api/sessions/${encodeURIComponent(sessionId)}/prompt`, {
      method: "POST",
      body: JSON.stringify({
        text,
        mode,
        attachments: attachments && attachments.length > 0 ? attachments : undefined,
      }),
    });
  }

  async compactSession(sessionId: string, instructions?: string | null): Promise<void> {
    await api(`/api/sessions/${encodeURIComponent(sessionId)}/compact`, {
      method: "POST",
      body: JSON.stringify({ instructions: instructions || null }),
    });
  }

  async interruptSession(sessionId: string): Promise<void> {
    await api(`/api/sessions/${encodeURIComponent(sessionId)}/interrupt`, { method: "POST" });
  }

  hibernateSession(sessionId: string): Promise<SessionSummary> {
    return api<SessionSummary>(`/api/sessions/${encodeURIComponent(sessionId)}/hibernate`, {
      method: "POST",
    });
  }

  archiveSession(sessionId: string, archived: boolean): Promise<SessionSummary> {
    return api<SessionSummary>(`/api/sessions/${encodeURIComponent(sessionId)}/archive`, {
      method: "POST",
      body: JSON.stringify({ archived }),
    });
  }

  async deleteSession(sessionId: string): Promise<void> {
    await api(`/api/sessions/${encodeURIComponent(sessionId)}`, { method: "DELETE" });
  }

  renameSession(sessionId: string, title: string): Promise<SessionSummary> {
    return api<SessionSummary>(`/api/sessions/${encodeURIComponent(sessionId)}`, {
      method: "PATCH",
      body: JSON.stringify({ title }),
    });
  }

  updateSessionConfig(
    sessionId: string,
    patch: { model?: string | null; effort?: string | null; permission_mode?: string | null }
  ): Promise<SessionSummary> {
    return api<SessionSummary>(`/api/sessions/${encodeURIComponent(sessionId)}/config`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    });
  }

  async resolveApproval(
    sessionId: string,
    approvalId: string,
    decision: ApprovalDecision
  ): Promise<void> {
    await api(
      `/api/sessions/${encodeURIComponent(sessionId)}/approvals/${encodeURIComponent(approvalId)}`,
      {
        method: "POST",
        body: JSON.stringify({ decision }),
      }
    );
  }

  forkSession(
    sessionId: string,
    body: {
      title?: string | null;
      override_driver?: string | null;
      model?: string | null;
      effort?: string | null;
      permission_mode?: string | null;
    }
  ): Promise<SessionSummary> {
    return api<SessionSummary>(`/api/sessions/${encodeURIComponent(sessionId)}/fork`, {
      method: "POST",
      body: JSON.stringify(body),
    });
  }

  moveSession(
    sessionId: string,
    body: { target_node: string; workspace_hint?: string | null }
  ): Promise<{ target_node_name: string; tier1_teleported?: boolean }> {
    return api(`/api/sessions/${encodeURIComponent(sessionId)}/move`, {
      method: "POST",
      body: JSON.stringify(body),
    });
  }

  drainSessions(body: {
    target_node: string;
    workspace_hint?: string | null;
  }): Promise<{ moved: unknown[]; failed: { session_id: string; title: string; error: string }[]; target_node_name: string }> {
    return api("/api/drain", {
      method: "POST",
      body: JSON.stringify(body),
    });
  }

  sendEnvelope(body: {
    from_session_id: string;
    to_session_id: string;
    body: string;
    attach_workspace?: boolean;
    priority?: "normal" | "interrupt";
  }): Promise<unknown> {
    return api("/api/envelopes", {
      method: "POST",
      body: JSON.stringify(body),
    });
  }

  publishArtifact(sessionId: string, path: string): Promise<BlobAttachment> {
    return api<BlobAttachment>(`/api/sessions/${encodeURIComponent(sessionId)}/artifacts`, {
      method: "POST",
      body: JSON.stringify({ path }),
    });
  }

  commitWorkspace(
    sessionId: string,
    message: string,
    paths: string[]
  ): Promise<{ commit_hash: string; summary: string }> {
    return api(`/api/sessions/${encodeURIComponent(sessionId)}/commit`, {
      method: "POST",
      body: JSON.stringify({ message, paths }),
    });
  }

  async revertFile(sessionId: string, path: string): Promise<void> {
    await api(`/api/sessions/${encodeURIComponent(sessionId)}/revert`, {
      method: "POST",
      body: JSON.stringify({ path }),
    });
  }

  pushWorkspace(sessionId: string): Promise<{ summary: string }> {
    return api(`/api/sessions/${encodeURIComponent(sessionId)}/push`, { method: "POST" });
  }

  pullBackWorkspace(
    sessionId: string,
    targetPath?: string | null
  ): Promise<{ files_changed: number; patch_bytes: number; applied_to: string }> {
    return api(`/api/sessions/${encodeURIComponent(sessionId)}/pull-back`, {
      method: "POST",
      body: JSON.stringify({ target_path: targetPath || null }),
    });
  }

  createPullRequest(
    sessionId: string,
    body: { title: string; body?: string | null; draft?: boolean }
  ): Promise<{ url: string }> {
    return api(`/api/sessions/${encodeURIComponent(sessionId)}/pr`, {
      method: "POST",
      body: JSON.stringify(body),
    });
  }

  openInEditor(sessionId: string, editor?: string): Promise<{ editor: string }> {
    return api(`/api/sessions/${encodeURIComponent(sessionId)}/open-editor`, {
      method: "POST",
      body: JSON.stringify(editor ? { editor } : {}),
    });
  }

  uploadBlob(name: string, mime: string, dataBase64: string, node?: string | null): Promise<BlobAttachment> {
    return api<BlobAttachment>("/api/blobs", {
      method: "POST",
      body: JSON.stringify({ node, name, mime, data_base64: dataBase64 }),
    });
  }

  async resolveBlobUrl(blobHash: string, ownerNodeId?: string | null): Promise<string> {
    const q = ownerNodeId ? `?node=${encodeURIComponent(ownerNodeId)}` : "";
    return `/api/blobs/${encodeURIComponent(blobHash)}${q}`;
  }

  openTunnel(node: string, remotePort: number, label: string): Promise<PortTunnelInfo> {
    return api<PortTunnelInfo>("/api/tunnels", {
      method: "POST",
      body: JSON.stringify({ node, remote_port: remotePort, label }),
    });
  }

  async closeTunnel(tunnelId: string): Promise<void> {
    await api(`/api/tunnels/${encodeURIComponent(tunnelId)}`, { method: "DELETE" });
  }

  updateGlobalSettings(patch: Partial<UserSettings>): Promise<UserSettings> {
    return api<UserSettings>("/api/settings", {
      method: "PATCH",
      body: JSON.stringify(patch),
    });
  }

  refreshDrivers(nodeId?: string | null): Promise<DriverDescriptor[]> {
    return api<DriverDescriptor[]>("/api/drivers/refresh", {
      method: "POST",
      body: JSON.stringify(nodeId ? { node_id: nodeId } : {}),
    });
  }

  checkDriverUpdates(force: boolean): Promise<DriverUpdateInfo[]> {
    return api<DriverUpdateInfo[]>("/api/drivers/updates", {
      method: force ? "POST" : "GET",
    });
  }

  createPairTicket(
    role: PeerRole,
    ttlSecs: number
  ): Promise<{
    ticket: string;
    join_command: string;
    bootstrap_command: string;
    expires_at_ms: number;
  }> {
    return api("/api/pair", {
      method: "POST",
      body: JSON.stringify({ role, ttl_secs: ttlSecs }),
    });
  }

  createWebPairLink(
    role: PeerRole,
    ttlSecs = 300,
    webAppUrl?: string | null
  ): Promise<WebPairLink> {
    return api<WebPairLink>("/api/pair/web", {
      method: "POST",
      body: JSON.stringify({
        role,
        ttl_secs: ttlSecs,
        web_app_url: webAppUrl || null,
      }),
    });
  }

  joinTicket(ticket: string): Promise<{ label: string }> {
    return api<{ label: string }>("/api/join", {
      method: "POST",
      body: JSON.stringify({ ticket }),
    });
  }

  async revokePeer(endpointId: string): Promise<void> {
    await api(`/api/peers/${encodeURIComponent(endpointId)}`, { method: "DELETE" });
  }

  proposeLanPair(endpointId: string): Promise<{ sas_code: string; remote_name: string }> {
    return api("/api/lan/pair", {
      method: "POST",
      body: JSON.stringify({ endpoint_id: endpointId }),
    });
  }

  approveLanPair(requestId: string): Promise<PeerInfo> {
    return api<PeerInfo>(`/api/lan/pair/${encodeURIComponent(requestId)}/approve`, {
      method: "POST",
    });
  }

  async declineLanPair(requestId: string): Promise<void> {
    await api(`/api/lan/pair/${encodeURIComponent(requestId)}/decline`, { method: "POST" });
  }

  loginWithToken(token: string): Promise<RemoteAuthStatus> {
    return api<RemoteAuthStatus>("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({ token }),
    });
  }

  async logoutRemote(): Promise<void> {
    await api("/api/auth/logout", { method: "POST" });
  }

  toggleRemoteAccess(enable: boolean): Promise<RemoteAuthStatus> {
    return api<RemoteAuthStatus>(enable ? "/api/auth/enable-remote" : "/api/auth/disable-remote", {
      method: "POST",
    });
  }

  createMobilePairLink(origin?: string | null): Promise<MobilePairLink> {
    return api<MobilePairLink>("/api/auth/mobile-link", {
      method: "POST",
      body: JSON.stringify({ origin: origin || null }),
    });
  }

  async revokeHttpClient(clientId: string): Promise<void> {
    await api(`/api/auth/clients/${encodeURIComponent(clientId)}/revoke`, { method: "POST" });
  }

  connectEvents(handlers: {
    onOpen: () => void;
    onClose: () => void;
    onMessage: (msg: WsServerMessage) => void;
  }): () => void {
    this.closedByCaller = false;
    const dial = () => {
      if (this.closedByCaller) return;
      if (this.ws) {
        try {
          this.ws.close();
        } catch {
          // ignore
        }
      }
      const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
      const ws = new WebSocket(`${proto}//${window.location.host}/ws`);
      this.ws = ws;

      ws.onopen = () => {
        if (this.ws !== ws || this.closedByCaller) return;
        this.retryDelay = 1000;
        ws.send(JSON.stringify({ type: "subscribe_all" }));
        handlers.onOpen();
      };

      ws.onmessage = (evt) => {
        if (this.ws !== ws || this.closedByCaller) return;
        try {
          const msg = JSON.parse(String(evt.data)) as WsServerMessage;
          handlers.onMessage(msg);
        } catch {
          // ignore malformed frames
        }
      };

      ws.onclose = () => {
        if (this.ws !== ws || this.closedByCaller) return;
        handlers.onClose();
        if (this.closedByCaller) return;
        const delay = this.retryDelay;
        this.retryDelay = Math.min(10_000, Math.round(delay * 1.6));
        if (this.retryTimer) window.clearTimeout(this.retryTimer);
        this.retryTimer = window.setTimeout(dial, delay);
      };
    };

    dial();

    return () => {
      this.closedByCaller = true;
      if (this.retryTimer) window.clearTimeout(this.retryTimer);
      this.retryTimer = null;
      if (this.ws) {
        try {
          this.ws.close();
        } catch {
          // ignore
        }
        this.ws = null;
      }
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
    const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
    const host = window.location.host;
    const url = `${proto}//${host}/ws/terminal/${encodeURIComponent(sessionId)}?cols=${cols}&rows=${rows}`;
    return openWsPty(
      terminalId
        ? url +
            "&terminal_id=" +
            encodeURIComponent(terminalId) +
            "&take_control=" +
            takeControl +
            (viewId ? "&view_id=" + encodeURIComponent(viewId) : "") +
            (nodeId ? "&node_id=" + encodeURIComponent(nodeId) : "")
        : url,
      cb
    );
  }

  openSetupPty(
    opts: { driver: string; action: string; nodeId?: string | null; cols: number; rows: number },
    cb: PtyCallbacks
  ): PtyConnection {
    const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
    const host = window.location.host;
    const params = new URLSearchParams({
      driver: opts.driver,
      action: opts.action,
      cols: String(opts.cols),
      rows: String(opts.rows),
    });
    if (opts.nodeId) params.set("node", opts.nodeId);
    return openWsPty(`${proto}//${host}/ws/setup-shell?${params.toString()}`, cb);
  }
}
