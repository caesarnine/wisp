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
  WorkspaceDeltaRef,
  WorkspaceDiffStatus,
  WsServerMessage,
} from "../types";

export type TransportMode = "http" | "iroh";

export interface PtyCallbacks {
  onOpen?: () => void;
  onControl?: (writable: boolean) => void;
  onDisconnect?: () => void;
  onOutput: (data: string) => void;
  onExited: (code: number) => void;
  onError: (message: string) => void;
}

export interface PtyConnection {
  sendInput: (data: string) => void;
  resize: (cols: number, rows: number) => void;
  close: () => void;
}

export interface SpawnSessionRequest {
  thread_id?: string | null;
  workspace_delta?: WorkspaceDeltaRef | null;
  node_id?: string | null;
  title?: string | null;
  driver: string;
  model?: string | null;
  effort?: string | null;
  permission_mode?: string | null;
  workspace: { path: string; repo_url?: string | null };
  initial_prompt?: string | null;
  isolate_worktree?: boolean;
  branch?: string | null;
  parent_session_id?: string | null;
}

export interface PairedIrohNode {
  endpoint_id: string;
  node_name: string;
  addr_json: string;
  role: PeerRole;
  paired_at_ms: number;
  connected: boolean;
  last_error?: string | null;
}

export interface IrohTransportExtras {
  getClientEndpointId(): Promise<string>;
  isEphemeralKey(): boolean;
  getKeyStorageIssue(): string | null;
  setEphemeralKey(ephemeral: boolean): Promise<void>;
  getPairedNodes(): PairedIrohNode[];
  onPairedNodesChange(cb: (nodes: PairedIrohNode[]) => void): () => void;
  pairWithTicket(ticket: string, label?: string): Promise<PairedIrohNode>;
  forgetPairedNode(endpointId: string): Promise<void>;
  resetIdentity(): Promise<void>;
  reconnectAll(): Promise<void>;
  setVisible(visible: boolean): Promise<void>;
}

export interface WispTransport {
  readonly mode: TransportMode;
  work<T>(nodeId: string, action: Record<string, unknown>): Promise<T>;
  readonly iroh?: IrohTransportExtras;

  /* Control-plane queries */
  getAuthStatus(): Promise<RemoteAuthStatus | null>;
  getInfo(): Promise<NodeInfo>;
  listPeers(): Promise<PeerInfo[]>;
  listSessions(): Promise<SessionSummary[]>;
  listEvents(sessionId: string, afterSeq: number): Promise<EventRecord[]>;
  listApprovals(sessionId: string): Promise<PendingApproval[]>;
  listTunnels(): Promise<PortTunnelInfo[]>;
  listLanPeers(): Promise<{ peers: DiscoveredLanPeer[]; pending_requests: PendingLanPairRequest[] }>;
  getDiff(sessionId: string, scope: "working" | "branch"): Promise<WorkspaceDiffStatus>;
  listWorkspaceFiles(sessionId: string, query: string): Promise<{ files: string[]; truncated?: boolean }>;

  /* Session mutations */
  spawnSession(req: SpawnSessionRequest): Promise<SessionSummary>;
  sendPrompt(
    sessionId: string,
    text: string,
    mode: PromptMode,
    attachments?: BlobAttachment[]
  ): Promise<EventRecord | void>;
  compactSession(sessionId: string, instructions?: string | null): Promise<void>;
  interruptSession(sessionId: string): Promise<void>;
  hibernateSession(sessionId: string): Promise<SessionSummary>;
  archiveSession(sessionId: string, archived: boolean): Promise<SessionSummary>;
  deleteSession(sessionId: string): Promise<void>;
  renameSession(sessionId: string, title: string): Promise<SessionSummary>;
  updateSessionConfig(
    sessionId: string,
    patch: { model?: string | null; effort?: string | null; permission_mode?: string | null }
  ): Promise<SessionSummary>;
  resolveApproval(sessionId: string, approvalId: string, decision: ApprovalDecision): Promise<void>;
  forkSession(
    sessionId: string,
    body: {
      title?: string | null;
      override_driver?: string | null;
      model?: string | null;
      effort?: string | null;
      permission_mode?: string | null;
    }
  ): Promise<SessionSummary>;
  moveSession(
    sessionId: string,
    body: { target_node: string; workspace_hint?: string | null }
  ): Promise<{ target_node_name: string; tier1_teleported?: boolean }>;
  drainSessions(body: {
    target_node: string;
    workspace_hint?: string | null;
  }): Promise<{ moved: unknown[]; failed: { session_id: string; title: string; error: string }[]; target_node_name: string }>;
  sendEnvelope(body: {
    from_session_id: string;
    to_session_id: string;
    body: string;
    attach_workspace?: boolean;
    priority?: "normal" | "interrupt";
  }): Promise<unknown>;
  publishArtifact(sessionId: string, path: string): Promise<BlobAttachment>;

  /* Git & workspace actions */
  commitWorkspace(
    sessionId: string,
    message: string,
    paths: string[]
  ): Promise<{ commit_hash: string; summary: string }>;
  revertFile(sessionId: string, path: string): Promise<void>;
  pushWorkspace(sessionId: string): Promise<{ summary: string }>;
  pullBackWorkspace(
    sessionId: string,
    targetPath?: string | null
  ): Promise<{ files_changed: number; patch_bytes: number; applied_to: string }>;
  createPullRequest(
    sessionId: string,
    body: { title: string; body?: string | null; draft?: boolean }
  ): Promise<{ url: string }>;
  openInEditor(sessionId: string, editor?: string): Promise<{ editor: string }>;

  /* Blobs */
  uploadBlob(
    name: string,
    mime: string,
    dataBase64: string,
    targetNodeId?: string | null
  ): Promise<BlobAttachment>;
  releaseBlobUrl?(url: string): void;
  resolveBlobUrl(blobHash: string, ownerNodeId?: string | null, mime?: string): Promise<string>;

  /* Tunnels */
  openTunnel(node: string, remotePort: number, label: string): Promise<PortTunnelInfo>;
  closeTunnel(tunnelId: string): Promise<void>;

  /* Settings, drivers & pairing */
  updateGlobalSettings(patch: Partial<UserSettings>): Promise<UserSettings>;
  refreshDrivers(nodeId?: string | null): Promise<DriverDescriptor[]>;
  checkDriverUpdates(force: boolean): Promise<DriverUpdateInfo[]>;
  createPairTicket(role: PeerRole, ttlSecs: number): Promise<{
    ticket: string;
    join_command: string;
    bootstrap_command: string;
    expires_at_ms: number;
  }>;
  createWebPairLink(
    role: PeerRole,
    ttlSecs?: number,
    webAppUrl?: string | null
  ): Promise<WebPairLink>;
  joinTicket(ticket: string): Promise<{ label: string }>;
  revokePeer(endpointId: string): Promise<void>;
  proposeLanPair(endpointId: string): Promise<{ sas_code: string; remote_name: string }>;
  approveLanPair(requestId: string): Promise<PeerInfo>;
  declineLanPair(requestId: string): Promise<void>;

  /* Remote HTTP auth (HTTP mode only; no-ops in Iroh mode) */
  loginWithToken(token: string): Promise<RemoteAuthStatus>;
  logoutRemote(): Promise<void>;
  toggleRemoteAccess(enable: boolean): Promise<RemoteAuthStatus>;
  createMobilePairLink(origin?: string | null): Promise<MobilePairLink>;
  revokeHttpClient(clientId: string): Promise<void>;

  /* Live event stream & PTY */
  connectEvents(handlers: {
    onOpen: () => void;
    onClose: () => void;
    onMessage: (msg: WsServerMessage) => void;
  }): () => void;
  openSessionPty(
    sessionId: string,
    cols: number,
    rows: number,
    cb: PtyCallbacks,
    terminalId?: string,
    takeControl?: boolean,
    nodeId?: string,
    viewId?: string
  ): PtyConnection;
  openSetupPty(
    opts: { driver: string; action: string; nodeId?: string | null; cols: number; rows: number },
    cb: PtyCallbacks
  ): PtyConnection;
}
