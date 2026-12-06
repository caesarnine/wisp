const state = {
  info: null,
  sessions: new Map(),
  activeSessionId: null,
  eventsBySession: new Map(),
  approvalsBySession: new Map(),
  promptMode: "follow_up",
  filter: "",
  ws: null,
};

const el = (id) => document.getElementById(id);

function showToast(msg) {
  const toast = el("toast");
  toast.textContent = msg;
  toast.classList.remove("hidden");
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => toast.classList.add("hidden"), 3000);
}

async function api(path, options = {}) {
  const res = await fetch(path, {
    headers: { "Content-Type": "application/json" },
    ...options,
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  if (!res.ok) {
    throw new Error((data && data.error) || `HTTP ${res.status}`);
  }
  return data;
}

function escapeHtml(str) {
  return String(str)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function formatTime(ms) {
  const d = new Date(ms);
  return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function renderDrivers() {
  if (!state.info) return;
  el("node-name").textContent = `${state.info.node_name} · ${state.info.node_id.slice(0, 12)}`;
  const pills = el("driver-pills");
  pills.innerHTML = "";
  for (const d of state.info.drivers) {
    const span = document.createElement("span");
    span.className = `driver-pill ${d.available ? "" : "unavailable"}`;
    span.title = d.description + (d.available ? " (ready)" : " (binary not on PATH)");
    span.textContent = d.name;
    pills.appendChild(span);
  }

  for (const selectId of ["new-driver", "fork-driver"]) {
    const sel = el(selectId);
    const current = sel.value;
    sel.innerHTML = "";
    for (const d of state.info.drivers) {
      const opt = document.createElement("option");
      opt.value = d.name;
      opt.textContent = `${d.name}${d.available ? "" : " (CLI not found)"}`;
      sel.appendChild(opt);
    }
    if (current) sel.value = current;
  }
}

function renderSessionList() {
  const list = el("session-list");
  const filter = state.filter.trim().toLowerCase();
  const items = Array.from(state.sessions.values())
    .sort((a, b) => b.updated_at_ms - a.updated_at_ms)
    .filter((s) => {
      if (!filter) return true;
      return (
        s.title.toLowerCase().includes(filter) ||
        s.session_id.toLowerCase().includes(filter) ||
        s.driver.toLowerCase().includes(filter)
      );
    });

  list.innerHTML = "";
  if (items.length === 0) {
    const p = document.createElement("p");
    p.className = "mono-subtle";
    p.style.padding = "12px 8px";
    p.textContent = filter ? "No matching sessions." : "No sessions yet.";
    list.appendChild(p);
    return;
  }

  for (const s of items) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `session-item ${s.session_id === state.activeSessionId ? "active" : ""}`;
    btn.onclick = () => selectSession(s.session_id);

    const approvalHtml =
      s.pending_approvals > 0
        ? `<span class="approval-count">${s.pending_approvals} approval</span>`
        : "";

    btn.innerHTML = `
      <div class="session-item-top">
        <span class="session-item-title">${escapeHtml(s.title)}</span>
        ${approvalHtml}
      </div>
      <div class="session-item-meta">
        <span class="dot-state dot-${s.state}"></span>
        <span>${escapeHtml(s.driver)}</span>
        <span>·</span>
        <span>${s.state.replace("_", " ")}</span>
        <span>·</span>
        <span>#${s.last_seq}</span>
      </div>
    `;
    list.appendChild(btn);
  }
}

function renderActiveHeader() {
  const s = state.sessions.get(state.activeSessionId);
  if (!s) {
    el("empty-state").classList.remove("hidden");
    el("session-view").classList.add("hidden");
    return;
  }
  el("empty-state").classList.add("hidden");
  el("session-view").classList.remove("hidden");

  el("active-title").textContent = s.title;
  const pill = el("active-state-pill");
  pill.textContent = s.state.replace("_", " ");
  pill.className = `state-pill state-${s.state}`;
  el("active-driver-tag").textContent = s.driver;
  el("active-id").textContent = s.session_id;
  el("active-gen").textContent = `gen ${s.generation}`;
  el("active-seq").textContent = `seq ${s.last_seq}`;
  el("active-workspace").textContent = s.workspace_path;
  el("active-workspace").title = s.workspace_path;

  const chips = el("quick-chips");
  if (s.driver === "mock") {
    chips.classList.remove("hidden");
  } else {
    chips.classList.add("hidden");
  }
}

function renderTimeline() {
  const container = el("timeline");
  const events = state.eventsBySession.get(state.activeSessionId) || [];
  const wasNearBottom =
    container.scrollHeight - container.scrollTop - container.clientHeight < 90;

  // Coalesce streaming MessageDelta events per turn_id and pair tool starts/outputs
  const blocks = [];
  const turnBlocks = new Map();
  const toolBlocks = new Map();

  for (const ev of events) {
    const k = ev.kind;
    switch (k.type) {
      case "message_delta": {
        let block = turnBlocks.get(k.turn_id);
        if (!block) {
          block = {
            kind: "assistant",
            turn_id: k.turn_id,
            seq: ev.seq,
            ts: ev.timestamp_ms,
            reasoning: "",
            assistant: "",
            usage: null,
            stop_reason: null,
          };
          turnBlocks.set(k.turn_id, block);
          blocks.push(block);
        }
        if (k.channel === "reasoning") block.reasoning += k.text;
        else block.assistant += k.text;
        break;
      }
      case "turn_completed": {
        const block = turnBlocks.get(k.turn_id);
        if (block) {
          block.usage = k.usage;
          block.stop_reason = k.stop_reason;
        }
        break;
      }
      case "tool_call_started": {
        const tb = {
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
        break;
      }
      case "tool_call_output": {
        const tb = toolBlocks.get(k.call_id);
        if (tb) {
          tb.output = k.output;
          tb.is_error = k.is_error;
        }
        break;
      }
      default:
        blocks.push({ kind: "event", ev });
    }
  }

  container.innerHTML = "";
  for (const b of blocks) {
    const wrap = document.createElement("div");
    wrap.className = "entry";

    if (b.kind === "assistant") {
      const reasoningHtml = b.reasoning
        ? `<details class="reasoning-details"><summary>Reasoning trace</summary><div class="reasoning-body">${escapeHtml(b.reasoning)}</div></details>`
        : "";
      const footer = b.usage
        ? `${b.usage.input_tokens} in / ${b.usage.output_tokens} out · ${b.stop_reason || "done"}`
        : b.stop_reason || "streaming…";
      wrap.innerHTML = `
        <article class="entry-assistant">
          <div class="entry-meta">
            <span class="entry-role">agent</span>
            <span>seq #${b.seq} · ${formatTime(b.ts)} · ${escapeHtml(footer)}</span>
          </div>
          ${reasoningHtml}
          <div class="entry-text">${escapeHtml(b.assistant || (b.reasoning ? "" : "…"))}</div>
        </article>
      `;
    } else if (b.kind === "tool") {
      const status = b.output === null ? "running…" : b.is_error ? "error" : "ok";
      const outSection =
        b.output !== null
          ? `<pre>${escapeHtml(JSON.stringify(b.output, null, 2))}</pre>`
          : "";
      wrap.innerHTML = `
        <details class="entry-tool">
          <summary>
            <span>tool · ${escapeHtml(b.name)}</span>
            <span>${status} · #${b.seq}</span>
          </summary>
          <pre>${escapeHtml(JSON.stringify(b.input, null, 2))}</pre>
          ${outSection}
        </details>
      `;
    } else {
      const ev = b.ev;
      const k = ev.kind;
      if (k.type === "prompt_accepted") {
        wrap.innerHTML = `
          <article class="entry-prompt">
            <div class="entry-meta">
              <span class="entry-role">${escapeHtml(k.source.label)} · ${k.mode.replace("_", " ")}</span>
              <span>seq #${ev.seq} · ${formatTime(ev.timestamp_ms)}</span>
            </div>
            <div class="entry-text">${escapeHtml(k.text)}</div>
          </article>
        `;
      } else if (k.type === "envelope_sent" || k.type === "envelope_received") {
        const dir = k.type === "envelope_sent" ? "Sent envelope" : "Received envelope";
        const env = k.envelope;
        wrap.innerHTML = `
          <article class="entry-envelope">
            <div class="entry-meta">
              <span class="entry-role">${dir} · from ${escapeHtml(env.from.label)} (hop ${env.hop_count})</span>
              <span>seq #${ev.seq} · ${formatTime(ev.timestamp_ms)}</span>
            </div>
            <div class="entry-text">${escapeHtml(env.body)}</div>
          </article>
        `;
      } else if (k.type === "error") {
        wrap.innerHTML = `<div class="entry-error">#${ev.seq} Error: ${escapeHtml(k.message)}</div>`;
      } else if (k.type === "approval_requested") {
        wrap.innerHTML = `<div class="entry-system">#${ev.seq} Approval requested for <code>${escapeHtml(k.tool)}</code>: ${escapeHtml(k.summary)}</div>`;
      } else if (k.type === "approval_resolved") {
        wrap.innerHTML = `<div class="entry-system">#${ev.seq} Approval ${escapeHtml(k.decision.type.replace("_", " "))} by ${escapeHtml(k.resolved_by)}</div>`;
      } else if (k.type === "session_state_changed") {
        const reason = k.reason ? ` (${k.reason})` : "";
        wrap.innerHTML = `<div class="entry-system">#${ev.seq} State → ${escapeHtml(k.state.replace("_", " "))}${escapeHtml(reason)}</div>`;
      } else if (k.type === "native_session_bound") {
        wrap.innerHTML = `<div class="entry-system">#${ev.seq} Bound ${escapeHtml(k.driver)} native session <code>${escapeHtml(k.native_id)}</code></div>`;
      } else if (k.type === "migration_note") {
        wrap.innerHTML = `<div class="entry-system">#${ev.seq} ${escapeHtml(k.text)}</div>`;
      } else if (k.type === "session_created") {
        wrap.innerHTML = `<div class="entry-system">#${ev.seq} Session created · driver <code>${escapeHtml(k.driver)}</code> · ${escapeHtml(k.workspace.path)}</div>`;
      } else {
        wrap.innerHTML = `<div class="entry-system">#${ev.seq} ${escapeHtml(k.type)}</div>`;
      }
    }
    container.appendChild(wrap);
  }

  if (wasNearBottom) {
    container.scrollTop = container.scrollHeight;
  }
}

function renderApprovals() {
  const dock = el("approval-dock");
  const list = state.approvalsBySession.get(state.activeSessionId) || [];
  if (list.length === 0) {
    dock.classList.add("hidden");
    dock.innerHTML = "";
    return;
  }

  dock.classList.remove("hidden");
  dock.innerHTML = "";
  for (const apr of list) {
    const card = document.createElement("div");
    card.className = "approval-card";
    card.innerHTML = `
      <div class="approval-top">
        <span class="approval-title">Approval Required · ${escapeHtml(apr.tool)}</span>
        <span class="mono-subtle">${escapeHtml(apr.approval_id)}</span>
      </div>
      <div class="approval-summary">${escapeHtml(apr.summary)}</div>
      <pre class="approval-args">${escapeHtml(JSON.stringify(apr.args, null, 2))}</pre>
      <div class="approval-buttons">
        <button type="button" class="btn btn-primary" data-act="allow_once">Allow Once</button>
        <button type="button" class="btn btn-secondary" data-act="allow_session">Allow Session</button>
        <button type="button" class="btn btn-danger" data-act="deny">Deny</button>
      </div>
    `;
    card.querySelectorAll("button").forEach((b) => {
      b.onclick = () => resolveApproval(apr.session_id, apr.approval_id, b.dataset.act);
    });
    dock.appendChild(card);
  }
}

async function resolveApproval(sessionId, approvalId, action) {
  const decision =
    action === "allow_once"
      ? { type: "allow_once" }
      : action === "allow_session"
        ? { type: "allow_session" }
        : { type: "deny", reason: "Denied from Web UI" };
  try {
    await api(`/api/sessions/${sessionId}/approvals/${approvalId}`, {
      method: "POST",
      body: JSON.stringify({ decision, resolved_by: "web-ui" }),
    });
    await refreshApprovals(sessionId);
  } catch (err) {
    showToast(err.message);
  }
}

async function refreshApprovals(sessionId) {
  const list = await api(`/api/sessions/${sessionId}/approvals`);
  state.approvalsBySession.set(sessionId, list);
  if (sessionId === state.activeSessionId) {
    renderApprovals();
  }
}

async function selectSession(sessionId) {
  state.activeSessionId = sessionId;
  renderSessionList();
  renderActiveHeader();
  renderTimeline();
  renderApprovals();

  try {
    const existing = state.eventsBySession.get(sessionId) || [];
    const afterSeq = existing.length ? existing[existing.length - 1].seq : 0;
    const events = await api(`/api/sessions/${sessionId}/events?after_seq=${afterSeq}`);
    mergeEvents(sessionId, events);
    await refreshApprovals(sessionId);
    if (state.activeSessionId !== sessionId) return;
    renderTimeline();
    renderApprovals();
    el("timeline").scrollTop = el("timeline").scrollHeight;
  } catch (err) {
    showToast(`Failed to load session: ${err.message}`);
  }
}

function mergeEvents(sessionId, incoming) {
  const list = state.eventsBySession.get(sessionId) || [];
  const seen = new Set(list.map((e) => e.seq));
  for (const ev of incoming) {
    if (!seen.has(ev.seq)) {
      list.push(ev);
      seen.add(ev.seq);
    }
  }
  list.sort((a, b) => a.seq - b.seq);
  state.eventsBySession.set(sessionId, list);
}

function connectWs() {
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  const ws = new WebSocket(`${proto}//${location.host}/ws`);
  state.ws = ws;

  ws.onopen = () => {
    const badge = el("conn-badge");
    badge.className = "conn-badge online";
    el("conn-label").textContent = "live";
    ws.send(JSON.stringify({ type: "subscribe_all" }));
  };

  ws.onmessage = (msg) => {
    let frame;
    try {
      frame = JSON.parse(msg.data);
    } catch {
      return;
    }
    if (frame.type === "session_updated") {
      state.sessions.set(frame.session.session_id, frame.session);
      renderSessionList();
      if (frame.session.session_id === state.activeSessionId) {
        renderActiveHeader();
      }
    } else if (frame.type === "event") {
      const ev = frame.event;
      mergeEvents(ev.session_id, [ev]);
      if (ev.session_id === state.activeSessionId) {
        renderTimeline();
      }
      if (
        ev.kind.type === "approval_requested" ||
        ev.kind.type === "approval_resolved"
      ) {
        refreshApprovals(ev.session_id);
      }
    }
  };

  ws.onclose = () => {
    const badge = el("conn-badge");
    badge.className = "conn-badge offline";
    el("conn-label").textContent = "reconnecting";
    setTimeout(connectWs, 1500);
  };
}

async function spawnSession(payload) {
  const summary = await api("/api/sessions", {
    method: "POST",
    body: JSON.stringify(payload),
  });
  state.sessions.set(summary.session_id, summary);
  await selectSession(summary.session_id);
}

function wireEvents() {
  // Theme toggle
  const savedTheme = localStorage.getItem("wisp-theme") || "light";
  document.documentElement.dataset.theme = savedTheme;
  el("theme-toggle").onclick = () => {
    const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
    document.documentElement.dataset.theme = next;
    localStorage.setItem("wisp-theme", next);
  };

  el("session-filter").oninput = (e) => {
    state.filter = e.target.value;
    renderSessionList();
  };

  document.querySelectorAll("[data-close-modal]").forEach((btn) => {
    btn.onclick = () => el(btn.dataset.closeModal).close();
  });

  el("btn-new-session").onclick = () => el("modal-new").showModal();
  el("btn-empty-new").onclick = () => el("modal-new").showModal();
  el("btn-empty-demo").onclick = () =>
    spawnSession({
      title: "Demo Actor",
      driver: "mock",
      workspace: { path: "." },
      initial_prompt: "Inspect the workspace and summarize what wisp can do",
    });

  el("form-new-session").onsubmit = async (e) => {
    e.preventDefault();
    try {
      await spawnSession({
        title: el("new-title").value.trim() || null,
        driver: el("new-driver").value,
        workspace: { path: el("new-workspace").value.trim() || "." },
        initial_prompt: el("new-prompt").value.trim() || null,
      });
      el("new-title").value = "";
      el("new-prompt").value = "";
      el("modal-new").close();
    } catch (err) {
      showToast(err.message);
    }
  };

  // Mode switch
  document.querySelectorAll(".mode-btn").forEach((btn) => {
    btn.onclick = () => {
      state.promptMode = btn.dataset.mode;
      document.querySelectorAll(".mode-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
    };
  });

  // Quick demo chips
  document.querySelectorAll(".chip").forEach((chip) => {
    chip.onclick = () => {
      el("prompt-input").value = chip.dataset.prompt;
      el("composer").requestSubmit();
    };
  });

  // Send prompt
  el("prompt-input").onkeydown = (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
      e.preventDefault();
      el("composer").requestSubmit();
    }
  };

  el("composer").onsubmit = async (e) => {
    e.preventDefault();
    const sid = state.activeSessionId;
    const text = el("prompt-input").value.trim();
    if (!sid || !text) return;
    el("prompt-input").value = "";
    try {
      await api(`/api/sessions/${sid}/prompt`, {
        method: "POST",
        body: JSON.stringify({ text, mode: state.promptMode }),
      });
    } catch (err) {
      showToast(err.message);
    }
  };

  // Header controls
  el("btn-interrupt").onclick = async () => {
    if (!state.activeSessionId) return;
    try {
      await api(`/api/sessions/${state.activeSessionId}/interrupt`, { method: "POST" });
      showToast("Interrupt sent");
    } catch (err) {
      showToast(err.message);
    }
  };

  el("btn-hibernate").onclick = async () => {
    if (!state.activeSessionId) return;
    try {
      await api(`/api/sessions/${state.activeSessionId}/hibernate`, { method: "POST" });
      showToast("Session hibernated (cold). Next prompt will wake it.");
    } catch (err) {
      showToast(err.message);
    }
  };

  el("btn-fork").onclick = () => {
    if (!state.activeSessionId) return;
    const s = state.sessions.get(state.activeSessionId);
    el("fork-title").value = `${s.title} (fork)`;
    el("fork-driver").value = s.driver;
    el("modal-fork").showModal();
  };

  el("form-fork").onsubmit = async (e) => {
    e.preventDefault();
    if (!state.activeSessionId) return;
    try {
      const forked = await api(`/api/sessions/${state.activeSessionId}/fork`, {
        method: "POST",
        body: JSON.stringify({
          title: el("fork-title").value.trim() || null,
          override_driver: el("fork-driver").value,
        }),
      });
      state.sessions.set(forked.session_id, forked);
      el("modal-fork").close();
      await selectSession(forked.session_id);
      showToast(`Forked into ${forked.session_id}`);
    } catch (err) {
      showToast(err.message);
    }
  };

  el("btn-msg-peer").onclick = () => {
    if (!state.activeSessionId) return;
    const sel = el("env-target");
    sel.innerHTML = "";
    const peers = Array.from(state.sessions.values()).filter(
      (s) => s.session_id !== state.activeSessionId
    );
    if (peers.length === 0) {
      showToast("Spawn a second session first to send an inter-agent envelope.");
      return;
    }
    for (const p of peers) {
      const opt = document.createElement("option");
      opt.value = p.session_id;
      opt.textContent = `${p.title} (${p.driver} · ${p.state})`;
      sel.appendChild(opt);
    }
    el("modal-envelope").showModal();
  };

  el("form-envelope").onsubmit = async (e) => {
    e.preventDefault();
    if (!state.activeSessionId) return;
    const targetSession = el("env-target").value;
    const body = el("env-body").value.trim();
    if (!targetSession || !body) return;
    try {
      await api("/api/envelopes", {
        method: "POST",
        body: JSON.stringify({
          from_session_id: state.activeSessionId,
          to_session_id: targetSession,
          body,
        }),
      });
      el("env-body").value = "";
      el("modal-envelope").close();
      showToast(`Dispatched envelope to ${targetSession}`);
    } catch (err) {
      showToast(err.message);
    }
  };
}

async function boot() {
  wireEvents();
  try {
    state.info = await api("/api/info");
    renderDrivers();
    const sessions = await api("/api/sessions");
    for (const s of sessions) {
      state.sessions.set(s.session_id, s);
    }
    renderSessionList();
    if (sessions.length > 0) {
      await selectSession(sessions[0].session_id);
    }
  } catch (err) {
    showToast(`Failed to reach daemon: ${err.message}`);
  }
  connectWs();
}

boot();
