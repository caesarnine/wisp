import { deviceState } from "./utils/storage";
import type { DriverDescriptor, PeerInfo, SessionState } from "./types";

export async function api<T = unknown>(path: string, options: RequestInit = {}): Promise<T> {
  const res = await fetch(path, {
    headers: {
      "Content-Type": "application/json",
      ...(options.headers || {}),
    },
    ...options,
  });
  if (!res.ok) {
    let msg = `HTTP ${res.status}`;
    try {
      const body = await res.json();
      if (body && typeof body.error === "string") msg = body.error;
    } catch {
      // non-json error body
    }
    throw new Error(msg);
  }
  if (res.status === 204) return null as T;
  return (await res.json()) as T;
}

export function isLocalhostOrigin(): boolean {
  const h = window.location.hostname;
  return h === "localhost" || h === "127.0.0.1" || h === "::1" || h === "[::1]";
}

export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand("copy");
      ta.remove();
      return ok;
    } catch {
      return false;
    }
  }
}

export function formatTime(ms: number | null | undefined): string {
  if (!ms) return "";
  try {
    return new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  } catch {
    return "";
  }
}

export function formatRelativeTime(ms: number | null | undefined, nowMs = Date.now()): string {
  if (!ms) return "";
  const diffSec = Math.max(0, Math.floor((nowMs - ms) / 1000));
  if (diffSec < 45) return "now";
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h`;
  const days = Math.floor(hrs / 24);
  return `${days}d`;
}

export function formatElapsed(startMs: number | null | undefined, nowMs = Date.now()): string {
  if (!startMs) return "";
  const sec = Math.max(0, Math.floor((nowMs - startMs) / 1000));
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  if (m < 60) return `${m}m ${String(s).padStart(2, "0")}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let n = bytes;
  let u = 0;
  while (n >= 1024 && u < units.length - 1) {
    n /= 1024;
    u++;
  }
  return `${n >= 10 || u === 0 ? Math.round(n) : n.toFixed(1)} ${units[u]}`;
}

export function formatTokensCompact(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

function normalizePathSegments(raw: string | null | undefined): string[] {
  if (!raw) return [];
  const normalized = raw.trim().replace(/\\/g, "/");
  if (!normalized) return [];
  const out: string[] = [];
  for (const seg of normalized.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (out.length > 0) out.pop();
      continue;
    }
    out.push(seg);
  }
  return out;
}

export function formatWorkspaceTail(path: string | null | undefined): string {
  const parts = normalizePathSegments(path);
  if (parts.length === 0) return "";
  if (parts.length <= 2) return parts.join("/");
  return `${parts[parts.length - 2]}/${parts[parts.length - 1]}`;
}

function repoFromPath(rawPath: string | null | undefined): string {
  const parts = normalizePathSegments(rawPath);
  if (parts.length === 0) return "";
  // Strip `.wisp-worktrees/<name>` to group worktrees under their parent repo
  const wtIdx = parts.indexOf(".wisp-worktrees");
  const candidate = wtIdx > 0 ? parts[wtIdx - 1] : parts[parts.length - 1];
  if (!candidate || candidate === "." || candidate === ".." || candidate === "~") return "";
  if (parts.at(-2) === "workspaces" && /^(?:mig_ses_|spawn_|wt_)/.test(candidate)) return "Isolated workspace";
  return candidate;
}

export function formatRepoName(
  workspacePath: string | null | undefined,
  repoUrl?: string | null,
  fallbackCwd?: string | null
): string {
  if (repoUrl) {
    const clean = repoUrl.trim().replace(/\.git$/, "").replace(/\/+$/, "");
    const tail = clean.split(/[/:]/).filter((s) => Boolean(s) && s !== "." && s !== "..").pop();
    if (tail) return tail;
  }
  return repoFromPath(workspacePath) || repoFromPath(fallbackCwd) || "";
}

export function formatStateLabel(st: SessionState): string {
  switch (st) {
    case "running":
      return "Working";
    case "waiting_approval":
      return "Needs approval";
    case "idle":
      return "Idle";
    case "cold":
      return "Paused";
    case "migrating":
      return "Moving";
    case "moved":
      return "Moved";
    case "failed":
      return "Failed";
  }
}

export function formatPermissionLabel(mode: string | null | undefined): string {
  const m = (mode || "").trim().toLowerCase();
  switch (m) {
    case "auto":
      return "Auto";
    case "accept_edits":
      return "Accept edits";
    case "ask":
      return "Ask";
    case "plan":
      return "Plan";
    case "bypass":
      return "Full access";
    default:
      return m ? m.replace(/_/g, " ") : "Default";
  }
}

export function formatPermissionDesc(mode: string, driver?: string): string {
  if (driver === "pi") return "Pi manages its own tools. Wisp cannot limit writes or commands.";
  if (driver === "codex") {
    if (mode === "auto") return "Codex automatically reviews requests outside the writable workspace.";
    if (mode === "ask") return "Codex can edit the workspace. You review requests for broader access.";
    if (mode === "plan") return "Use the read-only sandbox for planning.";
    if (mode === "bypass") return "Disable the Codex sandbox and approvals.";
  }
  if (driver === "claude") {
    if (mode === "auto") return "Claude reviews actions automatically under its Auto mode rules.";
    if (mode === "ask") return "Review Claude’s permission requests. Existing allow rules still apply.";
    if (mode === "bypass") return "Skip Claude’s permission checks.";
  }
  switch (mode.trim().toLowerCase()) {
    case "auto":
      return "Use the agent’s automatic approval policy. Some requests may still pause.";
    case "accept_edits":
      return "Auto-approve file edits, ask before shell commands";
    case "ask":
      return "Review actions when the agent requests permission.";
    case "plan":
      return "Use the agent’s planning mode.";
    case "bypass":
      return "Skip all permission checks (unrestricted)";
    default:
      return "Custom agent mode";
  }
}

export function formatEffortLabel(level: string | null | undefined): string {
  if (!level) return "Default";
  const clean = level.trim().toLowerCase();
  if (clean === "xhigh") return "Extra high";
  if (clean === "max") return "Max";
  return clean.charAt(0).toUpperCase() + clean.slice(1);
}

export function humanizeModelId(rawId: string | null | undefined): string {
  const raw = (rawId || "").trim();
  if (!raw) return "Default";

  // Strip Bedrock/Vertex/OpenRouter region & provider prefixes (e.g. "global.anthropic.", "us.anthropic.", "openai/")
  let s = raw
    .replace(/^(?:(?:global|us|eu|ap|apac|au|ca|jp|me|sa)\.)+/i, "")
    .replace(/^(?:(?:anthropic|openai|google|meta|deepseek|xai|mistral|cohere|amazon|bedrock|vertex|openrouter|azure)[./:])+/i, "");

  // Strip trailing provider revisions (:0, -v1, -v1:0), 8-digit date stamps (-20250929), and -latest
  s = s
    .replace(/-v\d+(?::\d+)?$/i, "")
    .replace(/:\d+$/, "")
    .replace(/-\d{8}$/, "")
    .replace(/-latest$/i, "");

  // Claude 4+ format: claude-opus-4-6, claude-sonnet-4-5, claude-haiku-4-5
  const claudeNew = s.match(/^claude-(opus|sonnet|haiku|fable)-(\d+)(?:[-.](\d+))?(?:-(.+))?$/i);
  if (claudeNew) {
    const tier = claudeNew[1].charAt(0).toUpperCase() + claudeNew[1].slice(1).toLowerCase();
    const ver = claudeNew[3] ? `${claudeNew[2]}.${claudeNew[3]}` : claudeNew[2];
    const extra = claudeNew[4] ? ` ${claudeNew[4].replace(/-/g, " ")}` : "";
    return `Claude ${tier} ${ver}${extra}`.trim();
  }

  // Claude 3.x format: claude-3-7-sonnet, claude-3-5-haiku
  const claudeLegacy = s.match(/^claude-(\d+)(?:[-.](\d+))?-(opus|sonnet|haiku|fable)(?:-(.+))?$/i);
  if (claudeLegacy) {
    const ver = claudeLegacy[2] ? `${claudeLegacy[1]}.${claudeLegacy[2]}` : claudeLegacy[1];
    const tier = claudeLegacy[3].charAt(0).toUpperCase() + claudeLegacy[3].slice(1).toLowerCase();
    return `Claude ${ver} ${tier}`;
  }

  // OpenAI GPT family: gpt-5.4, gpt-5.3-codex, gpt-4o-mini
  const gptMatch = s.match(/^gpt-([0-9a-z.]+)(?:-(.+))?$/i);
  if (gptMatch) {
    const ver = gptMatch[1];
    const rest = gptMatch[2]
      ? ` ${gptMatch[2]
          .split("-")
          .map((w) => (w.length <= 2 ? w.toLowerCase() : w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()))
          .join(" ")}`
      : "";
    return `GPT-${ver}${rest}`;
  }

  // OpenAI o-series: o3, o3-mini, o4-mini
  if (/^o\d+(?:-[a-z0-9]+)*$/i.test(s)) {
    return s.toLowerCase();
  }

  // Gemini Pro Orchestrator (Antigravity)
  if (/^gemini-pro-orchestrator(?:-(.+))?$/i.test(s)) {
    const m = s.match(/^gemini-pro-orchestrator(?:-(.+))?$/i);
    const suffix = m?.[1]
      ? ` ${m[1]
          .split("-")
          .map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
          .join(" ")}`
      : "";
    return `Gemini Pro Orchestrator${suffix}`;
  }

  // Gemini family: gemini-2.5-pro, gemini-3-flash, gemini-4-neon
  const geminiMatch = s.match(/^gemini-(\d+(?:[.-]\d+)?)(?:-(.+))?$/i);
  if (geminiMatch) {
    const ver = geminiMatch[1].replace(/-/g, ".");
    const rest = geminiMatch[2]
      ? ` ${geminiMatch[2]
          .split("-")
          .map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
          .join(" ")}`
      : "";
    return `Gemini ${ver}${rest}`;
  }

  // DeepSeek family
  const deepseekMatch = s.match(/^deepseek-(.+)$/i);
  if (deepseekMatch) {
    return `DeepSeek ${deepseekMatch[1].toUpperCase()}`;
  }

  // Generic cleanup: return stripped model slug if shorter & clean
  return s || raw;
}

function cleanModelLabel(label: string | null | undefined, id?: string): string {
  const raw = (label || id || "").trim();
  if (!raw) return "Default";
  // If a backend/provider descriptor set label to a raw model slug (e.g. "global.anthropic.claude-opus-4-6-v1"),
  // humanize it so composer & mobile chips stay crisp while keeping the raw ID in hover tooltips.
  if (
    !raw.includes(" ") &&
    (/^(?:global|us|eu|ap|apac|anthropic|openai|google|meta|deepseek|xai|bedrock|vertex)[./:]/i.test(raw) ||
      /^(?:claude|gpt|gemini|deepseek)-/i.test(raw))
  ) {
    return humanizeModelId(raw);
  }
  return raw;
}

export function formatModelDisplay(desc: DriverDescriptor | null | undefined, modelId: string | null | undefined): string {
  const chosen = (modelId || "").trim();
  const models = desc?.models || [];
  if (!chosen) {
    const def = models.find((m) => m.is_default);
    return def ? cleanModelLabel(def.label, def.id) : "Default";
  }
  const hit = models.find((m) => m.id === chosen);
  if (hit) return cleanModelLabel(hit.label, hit.id);

  // Also check if stripping provider prefix matches a known descriptor model
  const stripped = chosen
    .replace(/^(?:(?:global|us|eu|ap|apac|au|ca|jp|me|sa)\.)+/i, "")
    .replace(/^(?:(?:anthropic|openai|google|meta|deepseek|xai|mistral|bedrock|vertex|openrouter|azure)[./:])+/i, "")
    .replace(/-v\d+(?::\d+)?$/i, "")
    .replace(/:\d+$/, "");
  const fuzzyHit = models.find((m) => m.id === stripped);
  if (fuzzyHit) return cleanModelLabel(fuzzyHit.label, fuzzyHit.id);

  return humanizeModelId(chosen);
}

export function formatToolDisplayName(rawName: string): {
  prefix: string | null;
  label: string;
  raw: string;
} {
  const raw = (rawName || "").trim();
  const mcp = raw.match(/^mcp__([a-z0-9_-]+?)__(.+)$/i);
  if (mcp) {
    const server = mcp[1];
    let tool = mcp[2];
    const redundantPrefix = `${server.toLowerCase()}_`;
    if (tool.toLowerCase().startsWith(redundantPrefix) && tool.length > redundantPrefix.length) {
      tool = tool.slice(redundantPrefix.length);
    }
    return { prefix: server, label: tool.replace(/_/g, " "), raw };
  }
  return { prefix: null, label: raw, raw };
}

export function getEffortOptionsFor(
  desc: DriverDescriptor | null | undefined,
  modelId: string | null | undefined
): { levels: string[]; defaultEffort: string | null } {
  const models = desc?.models || [];
  const chosen = (modelId || "").trim();
  const hit = chosen ? models.find((m) => m.id === chosen) : models.find((m) => m.is_default);
  if (hit) {
    // An empty per-model list is omitted from the wire format.
    const levels = hit.effort_levels ?? [];
    return {
      levels,
      defaultEffort: hit.default_effort && levels.includes(hit.default_effort) ? hit.default_effort : null,
    };
  }
  // Only Claude's live "default" row describes Automatic directly. Other
  // providers may report a union across models, including unsupported levels.
  if (!chosen && desc?.name === "claude" && desc.model_source === "cli" && desc.effort_levels?.length) {
    return { levels: desc.effort_levels, defaultEffort: null };
  }
  return { levels: [], defaultEffort: null };
}

export function getPermissionModesFor(desc: DriverDescriptor | null | undefined): string[] {
  if (!desc || desc.name === "pi") return [];
  return desc.permission_modes ?? (desc.approvals ? ["auto", "ask"] : []);
}

export function driverShortTag(driver: string): string {
  switch (driver.toLowerCase()) {
    case "claude":
      return "claude";
    case "codex":
      return "codex";
    case "antigravity":
      return "agy";
    case "pi":
      return "pi";
    case "acp":
      return "acp";
    case "opencode":
      return "opencode";
    case "mock":
      return "demo";
    default:
      return driver;
  }
}

export function peerHostsSessions(peer: Pick<PeerInfo, "role"> | null | undefined): boolean {
  if (!peer) return false;
  return peer.role === "owner" || peer.role === "server" || peer.role === "delegate";
}

export function extractSemver(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const m = raw.match(/(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/);
  return m ? m[1] : null;
}

export function isNewerVersion(currentRaw: string | null | undefined, latestRaw: string | null | undefined): boolean {
  const a = extractSemver(currentRaw);
  const b = extractSemver(latestRaw);
  if (!a || !b) return false;
  const pa = a.split("-")[0].split(".").map(Number);
  const pb = b.split("-")[0].split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    if ((pb[i] || 0) > (pa[i] || 0)) return true;
    if ((pb[i] || 0) < (pa[i] || 0)) return false;
  }
  return false;
}

export function fuzzyScore(haystack: string, query: string): number | null {
  const q = query.trim().toLowerCase();
  if (!q) return 0;
  const h = haystack.toLowerCase();
  const idx = h.indexOf(q);
  if (idx !== -1) return idx;
  let qi = 0;
  let gaps = 0;
  for (let hi = 0; hi < h.length && qi < q.length; hi++) {
    if (h[hi] === q[qi]) {
      qi++;
    } else if (qi > 0) {
      gaps++;
    }
  }
  return qi === q.length ? 100 + gaps : null;
}

export function sortPeers(peers: Iterable<PeerInfo>): PeerInfo[] {
  return Array.from(peers).sort((a, b) => {
    if (Boolean(a.is_local) !== Boolean(b.is_local)) return a.is_local ? -1 : 1;
    if (Boolean(a.online) !== Boolean(b.online)) return a.online ? -1 : 1;
    return (a.label || "").localeCompare(b.label || "");
  });
}

export function pickDefaultDriver(drivers: DriverDescriptor[]): string {
  for (const pref of ["claude", "codex", "antigravity", "pi", "acp"]) {
    const hit = drivers.find((d) => d.name === pref && (d.health ? d.health === "ready" : d.available));
    if (hit) return hit.name;
  }
  const ready = drivers.find((d) => d.name !== "mock" && (d.health ? d.health === "ready" : d.available));
  if (ready) return ready.name;
  const real = drivers.find((d) => d.name !== "mock");
  return real ? real.name : drivers[0]?.name || "claude";
}

export function getRecentFolders(): string[] {
  try {
    const raw = JSON.parse(deviceState.getItem("wisp-recent-folders") || "[]");
    return Array.isArray(raw) ? raw.filter((s): s is string => typeof s === "string" && s.length > 0) : [];
  } catch {
    return [];
  }
}

export function recordRecentFolder(path: string | null | undefined): void {
  const clean = (path || "").trim();
  if (!clean || clean === ".") return;
  const next = [clean, ...getRecentFolders().filter((p) => p !== clean)].slice(0, 6);
  try {
    deviceState.setItem("wisp-recent-folders", JSON.stringify(next));
  } catch {
    // ignore storage errors
  }
}
