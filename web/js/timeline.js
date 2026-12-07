// Keyed incremental timeline renderer, exploration folding, inline Edit diffs, thread strip & ⌘F search.
import {
  computeSessionUsage,
  copyText,
  el,
  escapeHtml,
  formatBytes,
  formatPermissionModeLabel,
  formatStateLabel,
  formatTime,
  formatTokensCompact,
  formatWorkspaceTail,
  hooks,
  isSessionUnreadDone,
  showToast,
  state,
} from "./state.js";
import {
  buildEditDiffText,
  inspectWorkspaceBlob,
  renderCompactDiffHtml,
  renderDiffLinesHtml,
  renderMarkdown,
} from "./markdown.js";

export function extractLoopbackPorts(text) {
  if (!text) return [];
  const regex = /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0):(\d{2,5})(\/[^\s)`"'<>]*)?/gi;
  const seen = new Map();
  let match;
  while ((match = regex.exec(text)) !== null) {
    const port = Number(match[1]);
    if (port >= 1 && port <= 65535 && !seen.has(port)) {
      seen.set(port, { port, subpath: match[2] || "/", label: null });
    }
  }
  return Array.from(seen.values());
}

export function collectSessionPorts(sessionId) {
  const events = state.eventsBySession.get(sessionId) || [];
  const session = state.sessions.get(sessionId);
  const byPort = new Map();

  if (session && Array.isArray(state.tunnels)) {
    for (const t of state.tunnels) {
      if (
        t.node_id === session.owner_node ||
        (session.owner_name && t.node_name === session.owner_name)
      ) {
        byPort.set(t.remote_port, {
          port: t.remote_port,
          subpath: "/",
          label: t.label || null,
          activeTunnel: true,
        });
      }
    }
  }

  let accAssistant = "";
  for (const ev of events) {
    const k = ev.kind;
    if (k.type === "port_exposed") {
      const prev = byPort.get(k.port);
      byPort.set(k.port, {
        port: k.port,
        subpath: "/",
        label: k.label || (prev && prev.label) || null,
        explicit: true,
        activeTunnel: prev ? prev.activeTunnel : false,
      });
    } else if (k.type === "message_delta" && k.channel === "assistant") {
      accAssistant += k.text;
    } else if (k.type === "turn_completed") {
      for (const hit of extractLoopbackPorts(accAssistant)) {
        if (!byPort.has(hit.port)) byPort.set(hit.port, hit);
      }
      accAssistant = "";
    }
  }
  for (const hit of extractLoopbackPorts(accAssistant)) {
    if (!byPort.has(hit.port)) byPort.set(hit.port, hit);
  }
  return Array.from(byPort.values());
}

export function updateQuickChipsVisibility(session) {
  const chips = el("quick-chips");
  if (!chips || !session) return;
  const events = state.eventsBySession.get(session.session_id) || [];
  // Keep demo quick-chips visible on mock sessions until user has tried an approval flow
  const triedApproval = events.some(
    (ev) => ev.kind && ev.kind.type === "approval_requested"
  );
  chips.classList.toggle("hidden", session.driver !== "mock" || triedApproval);
}

function summarizeToolCall(name, input) {
  if (!input || typeof input !== "object") return "";
  const lower = String(name || "").toLowerCase();
  if (input.command || input.cmd) {
    const cmd = String(input.command || input.cmd).split("\n")[0].trim();
    return `$ ${cmd}`;
  }
  if (input.path || input.file_path || input.file) {
    return String(input.path || input.file_path || input.file);
  }
  if (input.pattern || input.query) {
    const q = String(input.pattern || input.query);
    return input.directory ? `"${q}" in ${input.directory}` : `"${q}"`;
  }
  if (lower.includes("port") && input.port) {
    return `:${input.port}${input.label ? ` (${input.label})` : ""}`;
  }
  const keys = Object.keys(input);
  if (keys.length === 0) return "";
  const firstVal = input[keys[0]];
  if (typeof firstVal === "string") return `${keys[0]}=${firstVal.slice(0, 64)}`;
  return "";
}

function formatToolPayload(val) {
  if (val === null || val === undefined) return "";
  if (typeof val === "string") return val;
  if (typeof val === "object") {
    if (
      typeof val.stdout === "string" ||
      typeof val.stderr === "string" ||
      typeof val.aggregatedOutput === "string"
    ) {
      const parts = [];
      const out = typeof val.stdout === "string" ? val.stdout : val.aggregatedOutput;
      if (out) parts.push(out);
      if (val.stderr) parts.push(`[stderr]\n${val.stderr}`);
      const code = val.exit_code !== undefined ? val.exit_code : val.exitCode;
      if (code !== undefined && code !== null) parts.push(`exit ${code}`);
      return parts.join("\n").trim() || "(no output)";
    }
    if (typeof val.output === "string") return val.output;
    if (typeof val.command === "string") {
      return val.cwd ? `$ ${val.command}\n# cwd: ${val.cwd}` : `$ ${val.command}`;
    }
  }
  return JSON.stringify(val, null, 2);
}

function isReadOnlyExploreTool(name) {
  const n = String(name || "").trim().toLowerCase();
  if (!n || n.startsWith("wisp_") || n.includes("mcp")) return false;
  return (
    n === "read" ||
    n === "read_file" ||
    n === "view" ||
    n === "view_file" ||
    n === "grep" ||
    n === "ripgrep" ||
    n === "search" ||
    n === "grep_search" ||
    n === "glob" ||
    n === "find" ||
    n === "find_by_name" ||
    n === "ls" ||
    n === "list" ||
    n === "list_dir" ||
    n === "websearch" ||
    n === "web_search" ||
    n === "webfetch" ||
    n === "fetch"
  );
}

function isSearchToolName(name) {
  const n = String(name || "").toLowerCase();
  return n.includes("grep") || n.includes("glob") || n.includes("search") || n.includes("find");
}

function summarizeExploreCluster(tools) {
  let reads = 0;
  let searches = 0;
  let lists = 0;
  let running = 0;
  for (const t of tools) {
    if (t.output === null) running++;
    const n = String(t.name || "").toLowerCase();
    if (isSearchToolName(n)) searches++;
    else if (n === "ls" || n.startsWith("list")) lists++;
    else reads++;
  }
  const bits = [];
  if (reads > 0) bits.push(`${reads} file${reads === 1 ? "" : "s"}`);
  if (searches > 0) bits.push(`${searches} search${searches === 1 ? "" : "es"}`);
  if (lists > 0) bits.push(`${lists} dir${lists === 1 ? "" : "s"}`);
  const verb = running > 0 ? "Exploring" : "Explored";
  return `${verb} ${bits.join(" · ") || `${tools.length} items`}`;
}

function foldExploreToolClusters(rawBlocks) {
  const out = [];
  let i = 0;
  while (i < rawBlocks.length) {
    const b = rawBlocks[i];
    if (b.kind === "tool" && !b.is_error && isReadOnlyExploreTool(b.name)) {
      let j = i + 1;
      while (
        j < rawBlocks.length &&
        rawBlocks[j].kind === "tool" &&
        !rawBlocks[j].is_error &&
        isReadOnlyExploreTool(rawBlocks[j].name)
      ) {
        j++;
      }
      if (j - i >= 2) {
        const group = rawBlocks.slice(i, j);
        out.push({
          key: `explore:${group[0].seq}`,
          kind: "explore_cluster",
          tools: group,
        });
        i = j;
        continue;
      }
    }
    out.push(b);
    i++;
  }
  return out;
}
function isLifecycleNoiseEvent(kind) {
  return (
    kind.type === "session_state_changed" ||
    kind.type === "approval_requested" ||
    kind.type === "approval_resolved" ||
    kind.type === "native_session_bound"
  );
}

function formatLifecycleLine(ev) {
  const k = ev.kind;
  switch (k.type) {
    case "session_state_changed": {
      const reason = k.reason ? ` (${k.reason})` : "";
      return `Status: ${formatStateLabel(k.state)}${reason}`;
    }
    case "approval_requested":
      return `Approval requested · ${k.tool}: ${k.summary}`;
    case "approval_resolved":
      return `Approval ${k.decision.type.replace("_", " ")} by ${k.resolved_by}`;
    case "native_session_bound":
      return `Connected ${k.driver} session`;
    default:
      return k.type.replaceAll("_", " ");
  }
}

function parseInjectedEnvelopePrompt(text) {
  const s = String(text || "");
  if (!s.startsWith("[Message from ")) return null;
  const nl = s.indexOf("\n");
  const firstLine = nl === -1 ? s : s.slice(0, nl);
  if (!firstLine.endsWith("]")) return null;
  const body = nl === -1 ? "" : s.slice(nl + 1);
  const msgIdMatch = firstLine.match(/\bmsg_id:\s*([^,)\]]+)/);
  const fromSessionMatch = firstLine.match(/\bfrom_session:\s*([^,)\]]+)/);
  return {
    firstLine,
    body: body.trim(),
    msgId: msgIdMatch ? msgIdMatch[1].trim() : null,
    fromSessionId: fromSessionMatch ? fromSessionMatch[1].trim() : null,
  };
}

function cleanStandaloneEnvelopePrompt(text) {
  const s = String(text || "");
  if (!s.startsWith("[Message from ")) return s;
  const nl = s.indexOf("\n");
  const firstLine = nl === -1 ? s : s.slice(0, nl);
  if (!firstLine.endsWith("]")) return s;
  const cleanedHeader = firstLine.replace(
    /\s*\((?:msg_id|from_session|correlation_id):[^)]*\)(?=\]$)/,
    ""
  );
  if (nl === -1) return cleanedHeader;
  return `${cleanedHeader}\n${s.slice(nl + 1)}`;
}

function buildTimelineBlocks(events, activeSession) {
  const blocks = [];
  const blocksByTurn = new Map();
  const toolBlocks = new Map();
  const seenEnvelopeMsgIds = new Set();
  const pendingEnvelopes = [];
  let currentAssistant = null;
  let lastSignificant = null;
  let prevSignificantType = null;

  for (const ev of events) {
    const k = ev.kind;
    switch (k.type) {
      case "message_delta": {
        let block =
          currentAssistant && currentAssistant.turn_id === k.turn_id
            ? currentAssistant
            : null;
        if (!block) {
          block = {
            key: `turn:${k.turn_id}:${ev.seq}`,
            kind: "assistant",
            turn_id: k.turn_id,
            seq: ev.seq,
            ts: ev.timestamp_ms,
            reasoning: "",
            assistant: "",
            usage: null,
            stop_reason: null,
          };
          if (!blocksByTurn.has(k.turn_id)) blocksByTurn.set(k.turn_id, []);
          blocksByTurn.get(k.turn_id).push(block);
          blocks.push(block);
          currentAssistant = block;
        }
        if (k.channel === "reasoning") block.reasoning += k.text;
        else block.assistant += k.text;
        lastSignificant = "assistant";
        prevSignificantType = "message_delta";
        break;
      }
      case "turn_completed": {
        const turnList = blocksByTurn.get(k.turn_id);
        if (turnList && turnList.length > 0) {
          for (let i = 0; i < turnList.length - 1; i++) {
            if (!turnList[i].stop_reason) turnList[i].stop_reason = "tool_use";
          }
          const last = turnList[turnList.length - 1];
          last.usage = k.usage;
          last.stop_reason = k.stop_reason;
        }
        if (currentAssistant && currentAssistant.turn_id === k.turn_id) {
          currentAssistant = null;
        }
        lastSignificant = "turn_completed";
        break;
      }
      case "tool_call_started": {
        if (currentAssistant && !currentAssistant.stop_reason) {
          currentAssistant.stop_reason = "tool_use";
        }
        currentAssistant = null;
        const tb = {
          key: `tool:${k.call_id}`,
          kind: "tool",
          call_id: k.call_id,
          name: k.name,
          input: k.input,
          output: null,
          is_error: false,
          seq: ev.seq,
        };
        toolBlocks.set(k.call_id, tb);
        blocks.push(tb);
        lastSignificant = "tool";
        prevSignificantType = "tool_call_started";
        break;
      }
      case "tool_call_output": {
        const tb = toolBlocks.get(k.call_id);
        if (tb) {
          tb.output = k.output;
          tb.is_error = k.is_error;
        }
        lastSignificant = "tool_output";
        break;
      }
      default: {
        if (isLifecycleNoiseEvent(k)) {
          const prev = blocks[blocks.length - 1];
          if (prev && prev.kind === "lifecycle") {
            prev.events.push(ev);
          } else {
            blocks.push({
              key: `life:${ev.seq}`,
              kind: "lifecycle",
              events: [ev],
            });
          }
        } else if (k.type === "envelope_received") {
          currentAssistant = null;
          const env = k.envelope || {};
          if (env.msg_id) seenEnvelopeMsgIds.add(env.msg_id);
          pendingEnvelopes.push({
            msgId: env.msg_id || null,
            fromSessionId: (env.from && env.from.session_id) || null,
            fromLabel: (env.from && env.from.label) || "",
            body: String(env.body || "").trim(),
          });
          blocks.push({ key: `ev:${ev.seq}`, kind: "event", ev });
          lastSignificant = "prompt";
          prevSignificantType = "envelope_received";
        } else if (k.type === "prompt_accepted") {
          const parsedEnv = parseInjectedEnvelopePrompt(k.text);
          const srcSessionId = (k.source && k.source.session_id) || null;
          const srcLabel = (k.source && k.source.label) || "";
          const rawTrim = String(k.text || "").trim();

          let suppressDuplicate = false;
          if (parsedEnv && parsedEnv.msgId && seenEnvelopeMsgIds.has(parsedEnv.msgId)) {
            suppressDuplicate = true;
            const idx = pendingEnvelopes.findIndex((e) => e.msgId === parsedEnv.msgId);
            if (idx !== -1) pendingEnvelopes.splice(idx, 1);
          } else if (srcSessionId || parsedEnv) {
            const candidateBody = parsedEnv ? parsedEnv.body : rawTrim;
            const candidateFromSid =
              srcSessionId || (parsedEnv && parsedEnv.fromSessionId) || null;
            const matchIdx = pendingEnvelopes.findIndex((e) => {
              const bodyMatch =
                e.body.length > 0 &&
                (candidateBody === e.body || candidateBody.startsWith(e.body));
              const sidMatch = Boolean(candidateFromSid && e.fromSessionId === candidateFromSid);
              const labelMatch = Boolean(srcLabel && e.fromLabel === srcLabel);
              return (
                (sidMatch && (bodyMatch || prevSignificantType === "envelope_received")) ||
                (Boolean(parsedEnv) && bodyMatch && (sidMatch || labelMatch || !e.fromSessionId)) ||
                (Boolean(srcSessionId) && prevSignificantType === "envelope_received")
              );
            });
            if (matchIdx !== -1) {
              suppressDuplicate = true;
              pendingEnvelopes.splice(matchIdx, 1);
            }
          }

          currentAssistant = null;
          lastSignificant = "prompt";
          prevSignificantType = "prompt_accepted";
          if (!suppressDuplicate) {
            blocks.push({ key: `ev:${ev.seq}`, kind: "event", ev });
          }
        } else {
          currentAssistant = null;
          blocks.push({ key: `ev:${ev.seq}`, kind: "event", ev });
          if (k.type !== "migration_note") {
            prevSignificantType = k.type;
          }
        }
      }
    }
  }

  // Show an animated thinking indicator while the agent is running before the first token arrives
  if (
    activeSession &&
    activeSession.state === "running" &&
    !currentAssistant &&
    lastSignificant !== "turn_completed"
  ) {
    const label = activeSession.driver === "mock" ? "demo" : activeSession.driver || "agent";
    blocks.push({
      key: "thinking:live",
      kind: "thinking",
      driver: label,
    });
  }

  return foldExploreToolClusters(blocks);
}

function blockFingerprint(b, driverLabel) {
  if (b.kind === "assistant") {
    const costKey = b.usage && typeof b.usage.cost_usd === "number" ? b.usage.cost_usd.toFixed(4) : "";
    return `${driverLabel}:${b.assistant.length}:${b.reasoning.length}:${b.stop_reason || ""}:${b.usage ? b.usage.output_tokens : ""}:${costKey}`;
  }
  if (b.kind === "tool") {
    return `${b.output === null ? "run" : b.is_error ? "err" : "ok"}:${b.output ? JSON.stringify(b.output).length : 0}`;
  }
  if (b.kind === "explore_cluster") {
    const done = b.tools.filter((t) => t.output !== null).length;
    return `${b.tools.length}:${done}`;
  }
  if (b.kind === "lifecycle") {
    return String(b.events.length);
  }
  if (b.kind === "thinking") {
    return `thinking:${b.driver}`;
  }
  return String(b.ev.seq);
}

function flashCopyFeedback(btn, text, toastLabel) {
  copyText(text, toastLabel, { silent: true }).then((ok) => {
    if (!ok) return;
    const prev = btn.textContent;
    btn.textContent = "Copied ✓";
    btn.classList.add("is-copied");
    clearTimeout(btn._copyT);
    btn._copyT = setTimeout(() => {
      btn.textContent = prev;
      btn.classList.remove("is-copied");
    }, 1500);
  });
}

function patchAssistantEntry(wrap, b, driverLabel) {
  const costStr =
    b.usage && typeof b.usage.cost_usd === "number" && b.usage.cost_usd > 0
      ? ` · $${b.usage.cost_usd.toFixed(3)}`
      : "";
  const usageStr = b.usage
    ? `${formatTokensCompact(b.usage.input_tokens)}↑ ${formatTokensCompact(b.usage.output_tokens)}↓${costStr}`
    : null;
  const statusStr = b.stop_reason ? null : "working…";
  const footerParts = [formatTime(b.ts), usageStr, statusStr].filter(Boolean);

  if (!wrap.firstElementChild) {
    wrap.innerHTML = `
      <article class="entry-assistant">
        <div class="entry-meta">
          <span class="entry-role"></span>
          <span style="display:inline-flex;align-items:center;gap:8px;">
            <span class="assistant-footer"></span>
            <button type="button" class="text-btn entry-copy-btn" title="Copy response">Copy</button>
          </span>
        </div>
        <details class="reasoning-details hidden">
          <summary>Reasoning</summary>
          <div class="reasoning-body"></div>
        </details>
        <div class="md-content"></div>
        <div class="port-pills hidden"></div>
      </article>
    `;
  }

  wrap.querySelector(".entry-role").textContent = driverLabel;
  wrap.querySelector(".assistant-footer").textContent = footerParts.join(" · ");

  const copyRespBtn = wrap.querySelector(".entry-copy-btn");
  if (copyRespBtn) {
    copyRespBtn.classList.toggle("hidden", !b.assistant);
    copyRespBtn.onclick = () => flashCopyFeedback(copyRespBtn, b.assistant || "", "Response copied");
  }

  const rBox = wrap.querySelector(".reasoning-details");
  if (b.reasoning) {
    rBox.classList.remove("hidden");
    rBox.querySelector(".reasoning-body").textContent = b.reasoning;
  } else {
    rBox.classList.add("hidden");
  }

  const mdEl = wrap.querySelector(".md-content");
  mdEl.innerHTML = b.assistant
    ? renderMarkdown(b.assistant)
    : b.reasoning
      ? ""
      : `<span class="mono-subtle">…</span>`;

  mdEl.querySelectorAll(".btn-copy-code").forEach((btn) => {
    btn.onclick = () => flashCopyFeedback(btn, btn.dataset.code || "", "Code copied");
  });

  const pillBar = wrap.querySelector(".port-pills");
  const detected = extractLoopbackPorts(b.assistant);
  if (detected.length > 0) {
    const active = state.sessions.get(state.activeSessionId);
    const ownerNode = active ? active.owner_node : "";
    const ownerName = (active && active.owner_name) || "local";
    pillBar.classList.remove("hidden");
    pillBar.innerHTML = "";
    for (const p of detected) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "port-pill";
      btn.textContent = `↗ Preview @${ownerName}:${p.port}${p.subpath !== "/" ? p.subpath : ""}`;
      btn.onclick = () => hooks.openRemotePreview(ownerNode, ownerName, p.port, p.subpath);
      pillBar.appendChild(btn);
    }
  } else {
    pillBar.classList.add("hidden");
  }
}

function patchToolEntry(wrap, b) {
  const wasOpen = wrap.querySelector("details") ? wrap.querySelector("details").open : false;
  const statusText = b.output === null ? "running…" : b.is_error ? "error" : "ok";
  const statusCls = b.output === null ? "" : b.is_error ? "error" : "ok";
  const argPreview = summarizeToolCall(b.name, b.input);
  const editDiff = buildEditDiffText(b.name, b.input);
  const inputFmt = formatToolPayload(b.input);
  const outputFmt = b.output !== null ? formatToolPayload(b.output) : null;

  const statBadge =
    editDiff && (editDiff.insertions || editDiff.deletions)
      ? `<span class="change-stats">${editDiff.insertions ? `<span class="stat-ins">+${editDiff.insertions}</span>` : ""}${editDiff.deletions ? `<span class="stat-del">-${editDiff.deletions}</span>` : ""}</span>`
      : "";

  const bodySection = editDiff
    ? `
      <div class="tool-diff-box">
        <div class="tool-diff-bar">
          <span class="tool-section-label">Patch preview</span>
          <button type="button" class="text-btn btn-open-in-changes" data-diff-path="${escapeHtml(editDiff.path)}">Open in Changes →</button>
        </div>
        ${renderCompactDiffHtml(editDiff.diff, { maxLines: 26 })}
      </div>
      ${
        outputFmt !== null
          ? `<div><div class="tool-section-label">Output</div><pre class="tool-pre">${escapeHtml(outputFmt)}</pre></div>`
          : ""
      }
    `
    : `
      <div>
        <div class="tool-section-label">Input</div>
        <pre class="tool-pre">${escapeHtml(inputFmt)}</pre>
      </div>
      ${
        outputFmt !== null
          ? `<div><div class="tool-section-label">Output</div><pre class="tool-pre">${escapeHtml(outputFmt)}</pre></div>`
          : ""
      }
    `;

  wrap.innerHTML = `
    <details class="entry-tool ${editDiff ? "entry-tool-edit" : ""}" ${wasOpen ? "open" : ""}>
      <summary>
        <span class="tool-summary-left">
          <span class="tool-name-tag">${escapeHtml(b.name)}</span>
          <span class="tool-arg-preview">${escapeHtml(argPreview)}</span>
        </span>
        <span class="tool-summary-right">
          ${statBadge}
          <span class="tool-status ${statusCls}">${statusText}</span>
        </span>
      </summary>
      <div class="tool-body">
        ${bodySection}
      </div>
    </details>
  `;

  const openBtn = wrap.querySelector(".btn-open-in-changes");
  if (openBtn) {
    openBtn.onclick = (e) => {
      e.preventDefault();
      e.stopPropagation();
      hooks.openFileInChanges(openBtn.dataset.diffPath || null);
    };
  }
}

function patchExploreClusterEntry(wrap, b) {
  const wasOpen = wrap.querySelector("details") ? wrap.querySelector("details").open : false;
  const label = summarizeExploreCluster(b.tools);
  const stillRunning = b.tools.some((t) => t.output === null);
  const rowsHtml = b.tools
    .map((t) => {
      const arg = summarizeToolCall(t.name, t.input);
      const st = t.output === null ? "running…" : "ok";
      return `
        <div class="explore-item">
          <span class="explore-item-name">${escapeHtml(t.name)}</span>
          <span class="explore-item-arg truncate" title="${escapeHtml(arg)}">${escapeHtml(arg)}</span>
          <span class="tool-status ${t.output === null ? "" : "ok"}">${st}</span>
        </div>
      `;
    })
    .join("");

  wrap.innerHTML = `
    <details class="entry-tool-cluster" ${wasOpen ? "open" : ""}>
      <summary>
        <span class="tool-summary-left">
          <span class="explore-label">${escapeHtml(label)}</span>
        </span>
        <span class="tool-status ${stillRunning ? "" : "ok"}">${stillRunning ? "running…" : `${b.tools.length} calls`}</span>
      </summary>
      <div class="explore-list">${rowsHtml}</div>
    </details>
  `;
}

function patchLifecycleEntry(wrap, b) {
  const wasOpen = wrap.querySelector("details") ? wrap.querySelector("details").open : false;
  const count = b.events.length;
  const last = b.events[count - 1];
  const label = count === 1 ? formatLifecycleLine(last) : `${count} status updates`;
  const rows = b.events.map((ev) => `<div>${escapeHtml(formatLifecycleLine(ev))}</div>`).join("");
  wrap.innerHTML = `
    <details class="entry-lifecycle" ${wasOpen ? "open" : ""}>
      <summary>${escapeHtml(label)}</summary>
      <div class="lifecycle-list">${rows}</div>
    </details>
  `;
}

function patchThinkingEntry(wrap, b) {
  wrap.innerHTML = `
    <div class="thinking-indicator">
      <span class="thinking-dots"><span></span><span></span><span></span></span>
      <span>${escapeHtml(b.driver)} is working…</span>
    </div>
  `;
}

function renderEventEntry(wrap, ev) {
  const k = ev.kind;
  if (k.type === "prompt_accepted") {
    const modeLabel = k.mode === "steer" ? " · steer" : "";
    const displayText = cleanStandaloneEnvelopePrompt(k.text);
    wrap.innerHTML = `
      <article class="entry-prompt">
        <div class="entry-meta">
          <span class="entry-role">${escapeHtml(k.source.label === "operator" ? "you" : k.source.label)}${modeLabel}</span>
          <span>${formatTime(ev.timestamp_ms)}</span>
        </div>
        <div class="entry-text">${escapeHtml(displayText)}</div>
      </article>
    `;
    return;
  }

  if (k.type === "envelope_sent" || k.type === "envelope_received") {
    const isSent = k.type === "envelope_sent";
    const env = k.envelope;
    const peerSessionId = isSent ? env.to && env.to.session_id : env.from && env.from.session_id;
    const peerSession = peerSessionId ? state.sessions.get(peerSessionId) : null;
    const peerDisplay = peerSession
      ? `@${peerSession.owner_name || "local"} / ${peerSession.title}`
      : isSent
        ? (env.to && (env.to.session_id || env.to.node)) || "session"
        : env.from.label;

    const dirLabel = isSent ? `→ Sent to ${peerDisplay}` : `← From ${peerDisplay}`;

    wrap.innerHTML = `
      <article class="entry-envelope">
        <div class="entry-meta">
          <span class="entry-role">${escapeHtml(dirLabel)}</span>
          <span class="envelope-meta-right">${formatTime(ev.timestamp_ms)}</span>
        </div>
        <div class="entry-text">${escapeHtml(env.body)}</div>
      </article>
    `;

    const art = wrap.querySelector(".entry-envelope");
    if (peerSession && peerSession.session_id !== state.activeSessionId) {
      const jump = document.createElement("button");
      jump.type = "button";
      jump.className = "peer-jump-btn";
      jump.textContent = `Open @${peerSession.owner_name || "local"} / ${peerSession.title} →`;
      jump.onclick = () => hooks.selectSession(peerSession.session_id);
      wrap.querySelector(".envelope-meta-right").appendChild(jump);
    }

    if (env.workspace_ref) {
      const wsRef = env.workspace_ref;
      const bar = document.createElement("div");
      bar.className = "delta-bar";
      const rawHref = `/api/blobs/${encodeURIComponent(wsRef.blob_hash)}?node=${encodeURIComponent(wsRef.source_node || "")}`;
      bar.innerHTML = `
        <span class="mono-subtle">
          Attached workspace changes · ${formatBytes(wsRef.bytes)} ·
          <a href="${rawHref}" target="_blank" rel="noopener">Download</a>
        </span>
      `;
      const inspectBtn = document.createElement("button");
      inspectBtn.type = "button";
      inspectBtn.className = "btn btn-ghost btn-xs";
      inspectBtn.textContent = "▸ View diff";

      const diffPanel = document.createElement("div");
      diffPanel.className = "inline-diff-panel hidden";

      inspectBtn.onclick = async () => {
        if (!diffPanel.classList.contains("hidden")) {
          diffPanel.classList.add("hidden");
          inspectBtn.textContent = "▸ View diff";
          return;
        }
        inspectBtn.textContent = "Loading…";
        try {
          const info = await inspectWorkspaceBlob(wsRef.blob_hash, wsRef.source_node);
          diffPanel.innerHTML = "";
          if (info.manifest) {
            const head = document.createElement("div");
            head.className = "code-block-header";
            const branch = info.manifest.branch || "HEAD";
            const commit = (info.manifest.base_commit || "").slice(0, 8);
            const untrackedCount = (info.untracked || []).length;
            head.innerHTML = `<span>${escapeHtml(branch)} @ ${escapeHtml(commit)}${untrackedCount ? ` · +${untrackedCount} new files` : ""}</span>`;
            diffPanel.appendChild(head);
          }
          const pre = document.createElement("pre");
          pre.className = "inline-diff-pre";
          if (info.patch && info.patch.trim()) {
            pre.innerHTML = renderDiffLinesHtml(info.patch);
          } else if (info.untracked && info.untracked.length > 0) {
            pre.textContent = `New files included:\n${info.untracked.map((f) => `+ ${f}`).join("\n")}`;
          } else if (info.text) {
            pre.textContent = info.text;
          } else {
            pre.textContent = "(No uncommitted changes)";
          }
          diffPanel.appendChild(pre);
          diffPanel.classList.remove("hidden");
          inspectBtn.textContent = "▾ Hide diff";
        } catch (err) {
          inspectBtn.textContent = "▸ View diff";
          showToast(err.message);
        }
      };

      bar.appendChild(inspectBtn);
      art.appendChild(bar);
      art.appendChild(diffPanel);
    }
    return;
  }

  if (k.type === "artifact_published") {
    const active = state.sessions.get(state.activeSessionId);
    const ownerNode = active ? active.owner_node : "";
    const href = `/api/blobs/${encodeURIComponent(k.blob_hash)}?node=${encodeURIComponent(ownerNode)}`;
    wrap.innerHTML = `<div class="entry-system">Shared file <a href="${href}" target="_blank" rel="noopener"><strong>${escapeHtml(k.name)}</strong></a> (${formatBytes(k.bytes)})</div>`;
    return;
  }

  if (k.type === "port_exposed") {
    const active = state.sessions.get(state.activeSessionId);
    const ownerNode = active ? active.owner_node : "";
    const ownerName = (active && active.owner_name) || "local";
    const lbl = k.label ? ` · ${escapeHtml(k.label)}` : "";
    wrap.innerHTML = `
      <div class="entry-port-card">
        <div>
          <strong>Preview ready</strong>
          <span class="mono-subtle"> · @${escapeHtml(ownerName)}:${k.port}${lbl}</span>
        </div>
      </div>
    `;
    const openBtn = document.createElement("button");
    openBtn.type = "button";
    openBtn.className = "btn btn-primary btn-xs";
    openBtn.textContent = `Open :${k.port}`;
    openBtn.onclick = () => hooks.openRemotePreview(ownerNode, ownerName, k.port, "/");
    wrap.querySelector(".entry-port-card").appendChild(openBtn);
    return;
  }

  if (k.type === "session_migrated") {
    const fromLabel =
      (state.peers.get(k.from_node) && state.peers.get(k.from_node).label) ||
      String(k.from_node || "").slice(0, 8);
    const toLabel =
      (state.peers.get(k.to_node) && state.peers.get(k.to_node).label) ||
      String(k.to_node || "").slice(0, 8);
    wrap.innerHTML = `
      <div class="entry-handoff">
        <span class="entry-handoff-pill">Moved @${escapeHtml(fromLabel)} → @${escapeHtml(toLabel)}</span>
      </div>
    `;
    return;
  }

  if (k.type === "migration_note") {
    const text = String(k.text || "");
    const clean = text
      .replace(/^Tier-1 native state teleported:\s*/i, "Transferred full context: ")
      .replace(/^Tier-2 replay:\s*/i, "");
    wrap.innerHTML = `<div class="entry-system">${escapeHtml(clean)}</div>`;
    return;
  }

  if (k.type === "error") {
    wrap.innerHTML = `<div class="entry-error">Error: ${escapeHtml(k.message)}</div>`;
    return;
  }

  if (k.type === "session_created") {
    const cfgBits = [
      k.model,
      k.effort ? `${k.effort} effort` : null,
      k.permission_mode ? `review: ${formatPermissionModeLabel(k.permission_mode)}` : null,
    ]
      .filter(Boolean)
      .join(" · ");
    const cfgStr = cfgBits ? ` (${escapeHtml(cfgBits)})` : "";
    wrap.innerHTML = `<div class="entry-system">Session started · <code>${escapeHtml(k.driver)}</code>${cfgStr} · ${escapeHtml(formatWorkspaceTail(k.workspace.path))}</div>`;
    return;
  }

  if (k.type === "session_config_updated") {
    const modelLabel = k.model ? `<code>${escapeHtml(k.model)}</code>` : "default model";
    const effortLabel = k.effort ? `<code>${escapeHtml(k.effort)}</code> effort` : "default effort";
    const modeLabel = k.permission_mode
      ? `review: <code>${escapeHtml(formatPermissionModeLabel(k.permission_mode))}</code>`
      : "default review";
    wrap.innerHTML = `<div class="entry-system">Config updated · ${modelLabel} · ${effortLabel} · ${modeLabel}</div>`;
    return;
  }

  wrap.innerHTML = `<div class="entry-system">${escapeHtml(k.type.replaceAll("_", " "))}</div>`;
}

export function updateScrollToLatestBtn() {
  const container = el("timeline");
  const btn = el("btn-scroll-latest");
  if (!container || !btn) return;
  const dist = container.scrollHeight - container.scrollTop - container.clientHeight;
  btn.classList.toggle("hidden", dist < 140);
}

export function scrollTimelineToBottom() {
  const container = el("timeline");
  if (!container) return;
  container.scrollTop = container.scrollHeight;
  updateScrollToLatestBtn();
}

export function scheduleTimelineRender() {
  if (state.timelineRaf) return;
  state.timelineRaf = requestAnimationFrame(() => {
    state.timelineRaf = null;
    renderTimeline();
  });
}

export function renderTimeline() {
  const container = el("timeline");
  if (!container) return;
  const sid = state.activeSessionId;
  const events = state.eventsBySession.get(sid) || [];
  const activeSession = state.sessions.get(sid);
  const driverLabel = activeSession
    ? activeSession.driver === "mock"
      ? "demo"
      : activeSession.driver
    : "agent";

  const wasNearBottom =
    container.scrollHeight - container.scrollTop - container.clientHeight < 90;

  if (state.timelineSessionId !== sid) {
    container.innerHTML = "";
    state.timelineSessionId = sid;
  }

  const blocks = buildTimelineBlocks(events, activeSession);
  const existingByKey = new Map();
  for (const child of Array.from(container.children)) {
    if (child.dataset.blockKey) existingByKey.set(child.dataset.blockKey, child);
  }

  const keepKeys = new Set();
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    keepKeys.add(b.key);
    const fp = blockFingerprint(b, driverLabel);
    let node = existingByKey.get(b.key);
    const isNew = !node;
    if (!node) {
      node = document.createElement("div");
      node.className = "entry";
      node.dataset.blockKey = b.key;
    }

    if (isNew || node.dataset.fp !== fp) {
      node.dataset.fp = fp;
      if (b.kind === "assistant") patchAssistantEntry(node, b, driverLabel);
      else if (b.kind === "tool") patchToolEntry(node, b);
      else if (b.kind === "explore_cluster") patchExploreClusterEntry(node, b);
      else if (b.kind === "lifecycle") patchLifecycleEntry(node, b);
      else if (b.kind === "thinking") patchThinkingEntry(node, b);
      else renderEventEntry(node, b.ev);
    }

    const currentAtIdx = container.children[i];
    if (currentAtIdx !== node) {
      container.insertBefore(node, currentAtIdx || null);
    }
  }

  for (const child of Array.from(container.children)) {
    if (!keepKeys.has(child.dataset.blockKey)) {
      child.remove();
    }
  }

  if (activeSession) updateQuickChipsVisibility(activeSession);
  updateSessionUsageHeader(sid);
  renderThreadStrip();
  hooks.updatePreviewButtonBadge();

  if (state.threadSearch.open && state.threadSearch.query) {
    applyThreadSearch(state.threadSearch.query, { preserveIndex: true });
  }

  if (wasNearBottom) {
    container.scrollTop = container.scrollHeight;
  }
  updateScrollToLatestBtn();
}

export function updateSessionUsageHeader(sessionId) {
  const tag = el("active-usage-tag");
  const sep = el("active-usage-sep");
  if (!tag || !sep) return;
  if (!sessionId) {
    tag.classList.add("hidden");
    sep.classList.add("hidden");
    return;
  }
  const u = computeSessionUsage(sessionId);
  if (!u.hasUsage) {
    tag.classList.add("hidden");
    sep.classList.add("hidden");
    return;
  }
  const tokStr = `${formatTokensCompact(u.total)} tok`;
  const costStr = u.cost > 0 ? ` · $${u.cost.toFixed(3)}` : "";
  tag.textContent = `${tokStr}${costStr}`;
  tag.title = `Session total: ${u.input.toLocaleString()} input + ${u.output.toLocaleString()} output tokens${u.cost > 0 ? ` ($${u.cost.toFixed(4)})` : ""}`;
  tag.classList.remove("hidden");
  sep.classList.remove("hidden");
}

export function renderThreadStrip() {
  const strip = el("thread-strip");
  if (!strip) return;
  const active = state.sessions.get(state.activeSessionId);
  if (!active || !active.thread_id) {
    strip.classList.add("hidden");
    strip.innerHTML = "";
    return;
  }
  const peers = Array.from(state.sessions.values())
    .filter((s) => s.thread_id === active.thread_id && s.state !== "moved")
    .sort((a, b) => a.session_id.localeCompare(b.session_id));

  if (peers.length < 2) {
    strip.classList.add("hidden");
    strip.innerHTML = "";
    return;
  }

  strip.classList.remove("hidden");
  strip.innerHTML = `<span class="thread-strip-label">Thread</span>`;
  const pillsWrap = document.createElement("div");
  pillsWrap.className = "thread-strip-peers";

  peers.forEach((p, idx) => {
    if (idx > 0) {
      const arrow = document.createElement("span");
      arrow.className = "thread-strip-link";
      arrow.textContent = "↔";
      pillsWrap.appendChild(arrow);
    }
    const isAct = p.session_id === active.session_id;
    const unread = isSessionUnreadDone(p);
    const dotCls = unread ? "dot-unread" : `dot-${p.state}`;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `thread-peer-pill ${isAct ? "active" : ""}`;
    btn.title = `Switch to @${p.owner_name || "local"} / ${p.title} (${p.driver} · ${formatStateLabel(p.state)})`;
    btn.innerHTML = `
      <span class="dot-state ${dotCls}"></span>
      <span class="thread-peer-name">@${escapeHtml(p.owner_name || "local")}/${escapeHtml(p.title)}</span>
      <span class="thread-peer-drv">${escapeHtml(p.driver)}</span>
    `;
    btn.onclick = () => {
      if (!isAct) hooks.selectSession(p.session_id);
    };
    pillsWrap.appendChild(btn);
  });

  strip.appendChild(pillsWrap);
}

// ── Scoped In-Thread / Diff Search (⌘F) ─────────────────────────────────────

function clearSearchHighlights() {
  document.querySelectorAll(".search-hit-node").forEach((n) => {
    n.classList.remove("search-hit-node", "search-hit-active");
  });
}

function focusSearchMatch(idx) {
  const matches = state.threadSearch.matches;
  const countEl = el("thread-search-count");
  if (!matches.length) {
    if (countEl) countEl.textContent = "0/0";
    return;
  }
  const wrapped = ((idx % matches.length) + matches.length) % matches.length;
  state.threadSearch.activeIdx = wrapped;
  matches.forEach((n, i) => n.classList.toggle("search-hit-active", i === wrapped));
  const target = matches[wrapped];
  // Auto-open collapsed <details> containing the match
  let cur = target.parentElement;
  while (cur) {
    if (cur.tagName === "DETAILS" && !cur.open) cur.open = true;
    cur = cur.parentElement;
  }
  target.scrollIntoView({ block: "center", behavior: "smooth" });
  if (countEl) countEl.textContent = `${wrapped + 1}/${matches.length}`;
}

export function applyThreadSearch(rawQuery, { preserveIndex = false } = {}) {
  clearSearchHighlights();
  const q = String(rawQuery || "").trim().toLowerCase();
  state.threadSearch.query = q;
  state.threadSearch.matches = [];
  if (!q) {
    if (el("thread-search-count")) el("thread-search-count").textContent = "0/0";
    return;
  }

  const hits = [];
  const timeline = el("timeline");
  if (timeline) {
    timeline.querySelectorAll(".entry").forEach((entry) => {
      if ((entry.textContent || "").toLowerCase().includes(q)) {
        entry.classList.add("search-hit-node");
        hits.push(entry);
      }
    });
  }
  if (state.preview.open && state.workbenchTab === "changes") {
    const diffView = el("changes-diff-view");
    if (diffView) {
      diffView.querySelectorAll(".sdiff-row, .sdiff-split-row").forEach((row) => {
        if ((row.textContent || "").toLowerCase().includes(q)) {
          row.classList.add("search-hit-node");
          hits.push(row);
        }
      });
    }
  }

  state.threadSearch.matches = hits;
  if (hits.length === 0) {
    if (el("thread-search-count")) el("thread-search-count").textContent = "0/0";
    return;
  }
  const nextIdx = preserveIndex
    ? Math.min(state.threadSearch.activeIdx, hits.length - 1)
    : 0;
  focusSearchMatch(nextIdx);
}

export function openThreadSearch() {
  const bar = el("thread-search-bar");
  const inp = el("thread-search-input");
  if (!bar || !inp) return;
  state.threadSearch.open = true;
  bar.classList.remove("hidden");
  inp.focus();
  inp.select();
  if (inp.value.trim()) applyThreadSearch(inp.value);
}

export function closeThreadSearch() {
  const bar = el("thread-search-bar");
  state.threadSearch.open = false;
  state.threadSearch.query = "";
  state.threadSearch.matches = [];
  clearSearchHighlights();
  if (bar) bar.classList.add("hidden");
}

export function wireTimelineEvents() {
  const container = el("timeline");
  if (container) {
    container.addEventListener("scroll", updateScrollToLatestBtn, { passive: true });
  }
  const btn = el("btn-scroll-latest");
  if (btn) {
    btn.onclick = () => scrollTimelineToBottom();
  }

  const searchInp = el("thread-search-input");
  if (searchInp) {
    searchInp.oninput = (e) => applyThreadSearch(e.target.value);
    searchInp.onkeydown = (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        closeThreadSearch();
      } else if (e.key === "Enter") {
        e.preventDefault();
        focusSearchMatch(state.threadSearch.activeIdx + (e.shiftKey ? -1 : 1));
      }
    };
  }
  const prevBtn = el("btn-search-prev");
  if (prevBtn) prevBtn.onclick = () => focusSearchMatch(state.threadSearch.activeIdx - 1);
  const nextBtn = el("btn-search-next");
  if (nextBtn) nextBtn.onclick = () => focusSearchMatch(state.threadSearch.activeIdx + 1);
  const closeBtn = el("btn-search-close");
  if (closeBtn) closeBtn.onclick = () => closeThreadSearch();
}
