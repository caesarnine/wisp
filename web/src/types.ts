export type SessionState =
  | "cold"
  | "idle"
  | "running"
  | "waiting_approval"
  | "migrating"
  | "moved"
  | "failed";

export type PromptMode = "follow_up" | "steer";
export type DriverHealth = "ready" | "needs_auth" | "broken" | "not_installed";
export type PeerRole = "owner" | "server" | "delegate" | "client" | "viewer";

export interface UserSettings {
  default_permission_mode: string;
  default_worktree: boolean;
}

export interface ModelOption {
  id: string;
  label: string;
  description?: string;
  effort_levels?: string[];
  default_effort?: string;
  is_default?: boolean;
}

export interface DriverDescriptor {
  name: string;
  description: string;
  available: boolean;
  structured_events: boolean;
  approvals: boolean;
  mid_turn_steer: boolean;
  native_teleport: boolean;
  health?: DriverHealth;
  version?: string | null;
  binary_path?: string | null;
  status_detail?: string | null;
  install_command?: string | null;
  upgrade_command?: string | null;
  login_command?: string | null;
  models?: ModelOption[];
  effort_levels?: string[];
  permission_modes?: string[];
  supports_custom_model?: boolean;
  supports_compaction?: boolean;
  supports_images?: boolean;
}

export interface DriverUpdateInfo {
  driver: string;
  latest_version?: string | null;
  error?: string | null;
}

export interface NodeInfo {
  node_id: string;
  node_name: string;
  version: string;
  drivers: DriverDescriptor[];
  cwd?: string | null;
  home_dir?: string | null;
  settings: UserSettings;
}

export interface PeerInfo {
  endpoint_id: string;
  label: string;
  role: PeerRole;
  is_local?: boolean;
  online?: boolean;
  addr_json?: string | null;
  drivers?: DriverDescriptor[];
  last_seen_ms?: number | null;
}

export type PlanItemStatus = "pending" | "in_progress" | "completed" | "cancelled";

export interface PlanItem {
  id?: string | null;
  content: string;
  status: PlanItemStatus;
  priority?: string | null;
  active_form?: string | null;
}

export interface PlanSummary {
  completed: number;
  total: number;
  active?: string | null;
}

export type CompactionPhase = "started" | "completed" | "failed";
export type ToolDeltaStream = "stdout" | "stderr" | "output" | "diff" | "progress";

export interface HarnessCommand {
  name: string;
  description?: string | null;
  argument_hint?: string | null;
}

export interface InteractiveQuestionOption {
  label: string;
  description?: string | null;
}

export interface InteractiveQuestion {
  id: string;
  header?: string | null;
  prompt: string;
  options: InteractiveQuestionOption[];
  multi_select?: boolean;
  allow_other?: boolean;
}

export type InteractivePromptKind =
  | { kind: "tool_permission" }
  | { kind: "plan_review"; plan_markdown: string; allowed_prompts?: unknown[] }
  | { kind: "questions"; questions: InteractiveQuestion[] }
  | { kind: "form"; title?: string | null; schema: Record<string, unknown> };

export interface SessionSummary {
  session_id: string;
  thread_id: string;
  title: string;
  generation: number;
  driver: string;
  native_session_id?: string | null;
  model?: string | null;
  effort?: string | null;
  permission_mode?: string | null;
  workspace_path: string;
  repo_url?: string | null;
  state: SessionState;
  moved_to_endpoint?: string | null;
  last_seq: number;
  pending_approvals: number;
  updated_at_ms: number;
  owner_node: string;
  owner_name: string;
  parent_session_id?: string | null;
  archived_at_ms?: number | null;
  last_summary?: string | null;
  turn_started_at_ms?: number | null;
  context_tokens?: number | null;
  context_window?: number | null;
  total_cost_usd?: number | null;
  plan_summary?: PlanSummary | null;
}

export interface TokenUsage {
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens?: number | null;
  cache_creation_tokens?: number | null;
  reasoning_tokens?: number | null;
  context_tokens?: number | null;
  context_window?: number | null;
  cost_usd?: number | null;
}

export interface ActorRef {
  node: string;
  session_id?: string | null;
  label: string;
}

export interface BlobAttachment {
  name: string;
  blob_hash: string;
  mime: string;
  bytes: number;
}

export interface WorkspaceDeltaRef {
  revision: string;
  source_node: string;
  kind: string;
  repo_url?: string | null;
  base_commit?: string | null;
  blob_hash: string;
  bytes: number;
}

export interface AgentEnvelope {
  msg_id: string;
  thread_id: string;
  correlation_id?: string | null;
  from: ActorRef;
  to:
    | { kind: "session"; session_id: string }
    | { kind: "role"; node?: string | null; driver: string; alias?: string | null };
  priority: "normal" | "interrupt";
  body: string;
  workspace_ref?: WorkspaceDeltaRef | null;
  attachments?: BlobAttachment[];
  hop_count: number;
  expires_at_ms: number;
}

export type ApprovalDecision =
  | { type: "allow_once" }
  | { type: "allow_session" }
  | { type: "deny"; reason?: string | null }
  | { type: "submit"; answers: unknown; persist_session?: boolean };

export type EventKind =
  | {
      type: "session_created";
      title: string;
      driver: string;
      workspace: { path: string; repo_url?: string | null };
      forked_from?: string | null;
      model?: string | null;
      effort?: string | null;
      permission_mode?: string | null;
    }
  | {
      type: "session_config_updated";
      model?: string | null;
      effort?: string | null;
      permission_mode?: string | null;
    }
  | { type: "native_session_bound"; driver: string; native_id: string }
  | { type: "session_state_changed"; state: SessionState; reason?: string | null }
  | {
      type: "prompt_accepted";
      source: ActorRef;
      text: string;
      mode: PromptMode;
      attachments?: BlobAttachment[];
    }
  | {
      type: "message_delta";
      turn_id: string;
      channel: "assistant" | "reasoning";
      text: string;
      parent_call_id?: string | null;
    }
  | { type: "turn_completed"; turn_id: string; usage?: TokenUsage | null; stop_reason: string }
  | {
      type: "tool_call_started";
      call_id: string;
      name: string;
      input: Record<string, unknown>;
      parent_call_id?: string | null;
      tool_kind?: string | null;
    }
  | {
      type: "tool_call_delta";
      call_id: string;
      stream: ToolDeltaStream;
      chunk: string;
      replace?: boolean;
    }
  | {
      type: "tool_call_output";
      call_id: string;
      output: unknown;
      is_error: boolean;
      parent_call_id?: string | null;
    }
  | {
      type: "approval_requested";
      approval_id: string;
      vendor_request_id: string;
      tool: string;
      summary: string;
      args: unknown;
      prompt_kind?: InteractivePromptKind | null;
    }
  | {
      type: "approval_resolved";
      approval_id: string;
      decision: ApprovalDecision;
      resolved_by: string;
    }
  | {
      type: "plan_updated";
      explanation?: string | null;
      items: PlanItem[];
    }
  | {
      type: "compaction_event";
      phase: CompactionPhase;
      trigger?: string | null;
      tokens_before?: number | null;
      tokens_after?: number | null;
      summary?: string | null;
    }
  | {
      type: "context_usage_updated";
      usage: TokenUsage;
    }
  | {
      type: "rate_limit_notice";
      status: string;
      message?: string | null;
      resets_at_ms?: number | null;
      utilization?: number | null;
    }
  | {
      type: "system_notice";
      category: string;
      title?: string | null;
      body: string;
    }
  | {
      type: "commands_updated";
      commands: HarnessCommand[];
    }
  | { type: "envelope_sent"; envelope: AgentEnvelope }
  | { type: "envelope_received"; envelope: AgentEnvelope }
  | { type: "thread_budget_reached"; thread_id: string; limit: string }
  | { type: "artifact_published"; name: string; blob_hash: string; mime: string; bytes: number }
  | { type: "port_exposed"; port: number; label?: string | null; protocol?: string }
  | { type: "session_migrated"; from_node: string; to_node: string; new_generation: number }
  | { type: "migration_note"; text: string }
  | { type: "error"; message: string };

export interface EventRecord {
  session_id: string;
  thread_id: string;
  generation: number;
  seq: number;
  timestamp_ms: number;
  kind: EventKind;
  raw_payload?: unknown;
}

export interface PendingApproval {
  approval_id: string;
  session_id: string;
  vendor_request_id: string;
  tool: string;
  summary: string;
  args: unknown;
  prompt_kind?: InteractivePromptKind | null;
  event_seq: number;
  created_at_ms: number;
}

export interface WorkspaceFileChange {
  path: string;
  status: string;
  staged: boolean;
  insertions: number;
  deletions: number;
}

export interface WorkspaceDiffStatus {
  workspace_path: string;
  is_git: boolean;
  branch?: string | null;
  head_commit?: string | null;
  ahead: number;
  behind: number;
  files: WorkspaceFileChange[];
  diff: string;
  scope?: string | null;
  base_ref?: string | null;
}

export interface PortTunnelInfo {
  tunnel_id: string;
  node_id: string;
  node_name: string;
  remote_port: number;
  local_port: number;
  local_url: string;
  preview_path: string;
  label?: string | null;
  created_at_ms: number;
}

export interface ReachableOrigin {
  label: string;
  kind: string;
  url: string;
  recommended?: boolean;
}

export interface PairedClientInfo {
  client_id: string;
  label: string;
  user_agent?: string;
  ip?: string;
  paired_at_ms: number;
}

export interface RemoteAuthStatus {
  remote_access_enabled: boolean;
  require_auth_always: boolean;
  authenticated: boolean;
  bind_addr: string;
  public_url?: string | null;
  lan_listener_active: boolean;
  detected_origins: ReachableOrigin[];
  paired_clients: PairedClientInfo[];
}

export interface MobilePairLink {
  pair_url: string;
  bearer_token_preview: string;
  expires_at_ms: number;
  qr_svg: string;
}

export interface WebPairLink {
  ticket: string;
  pair_url: string;
  qr_svg: string;
  node_name: string;
  role: PeerRole;
  expires_at_ms: number;
}

export interface DiscoveredLanPeer {
  endpoint_id: string;
  node_name: string;
  addr_json: string;
  lan_ip: string;
  http_port: number;
  drivers_ready: string[];
  already_paired: boolean;
  last_seen_ms: number;
}

export interface PendingLanPairRequest {
  request_id: string;
  remote_endpoint_id: string;
  remote_name: string;
  sas_code: string;
  direction: "incoming" | "outgoing";
  created_at_ms: number;
  expires_at_ms: number;
}

export type WsServerMessage =
  | { type: "event"; event: EventRecord }
  | { type: "session_updated"; session: SessionSummary }
  | { type: "session_deleted"; session_id: string }
  | { type: "peer_updated"; peer: PeerInfo }
  | { type: "peer_removed"; endpoint_id: string }
  | { type: "replay_complete"; session_id: string; last_seq: number }
  | { type: "client_paired"; client: PairedClientInfo }
  | { type: "lan_peer_discovered"; peer: DiscoveredLanPeer }
  | { type: "lan_pair_requested"; request: PendingLanPairRequest }
  | { type: "lan_pair_resolved"; request_id: string; approved: boolean; peer_label?: string | null }
  | { type: "drivers_updated"; drivers: DriverDescriptor[] }
  | { type: "settings_updated"; settings: UserSettings }
  | { type: "pong" };

/* Frontend UX types */

export type InboxBucket = "needs_you" | "ready" | "working" | "open" | "archived";

export interface NativeSubagent {
  id: string;
  parentSessionId: string;
  callId: string;
  title: string;
  agentType: string;
  prompt: string;
  output: string | null;
  status: "running" | "done" | "error";
  startedAtMs: number;
  seq: number;
  childEvents?: EventRecord[];
}

export type ChildRowItem =
  | { kind: "linked"; session: SessionSummary; status: "needs_you" | "working" | "done" | "error" }
  | { kind: "subagent"; subagent: NativeSubagent };

export type InspectTarget =
  | { kind: "linked"; sessionId: string }
  | { kind: "subagent"; parentSessionId: string; callId: string };

export type WorkbenchTab = "task" | "diff" | "terminal" | "preview" | "inspect";

export interface InlineDiffComment {
  id: string;
  file: string;
  line: number;
  side: "old" | "new";
  snippet: string;
  note: string;
}

export interface PastedImage {
  id: string;
  name: string;
  mime: string;
  dataUrl: string;
  width: number;
  height: number;
  bytes: number;
  uploading?: boolean;
  attachment?: BlobAttachment | null;
  error?: string | null;
}

export interface QueuedPromptItem {
  id: string;
  text: string;
  createdAtMs: number;
}

export type RouteTarget =
  | { type: "session"; sessionId: string; title: string; ownerName: string }
  | { type: "spawn"; endpointId: string; nodeLabel: string };

export interface ToastItem {
  id: number;
  message: string;
  action?: { label: string; onClick: () => void };
}
