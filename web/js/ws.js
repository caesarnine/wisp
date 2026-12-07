// Live WebSocket stream with exponential backoff, offline banner, and full resync on reconnect.
import {
  api,
  el,
  hooks,
  markSessionSeen,
  seedLastSeenIfAbsent,
  showToast,
  state,
} from "./state.js";
import { fireApprovalNotification } from "./approvals.js";
import { handleSessionDeleted } from "./sessions.js";

function setOfflineBanner(visible, text = "Connection lost — reconnecting…") {
  const banner = el("offline-banner");
  const label = el("offline-banner-text");
  if (label) label.textContent = text;
  if (banner) banner.classList.toggle("hidden", !visible);
}

async function resyncAfterReconnect() {
  try {
    const auth = await api("/api/auth/status");
    state.auth = auth;
    if (!auth.authenticated) {
      el("auth-gate")?.classList.remove("hidden");
      return;
    }
    const [sessions] = await Promise.all([
      api("/api/sessions"),
      hooks.refreshPeers().catch(() => {}),
      hooks.refreshLanPeers().catch(() => {}),
    ]);
    const validIds = new Set();
    for (const s of sessions) {
      validIds.add(s.session_id);
      seedLastSeenIfAbsent(s);
      state.sessions.set(s.session_id, s);
    }
    for (const sid of Array.from(state.sessions.keys())) {
      if (!validIds.has(sid)) handleSessionDeleted(sid);
    }
    hooks.renderSessionList();
    hooks.renderAttentionInbox();
    if (state.activeSessionId && state.sessions.has(state.activeSessionId)) {
      const existing = state.eventsBySession.get(state.activeSessionId) || [];
      const afterSeq = existing.length ? existing[existing.length - 1].seq : 0;
      const missed = await api(
        `/api/sessions/${state.activeSessionId}/events?after_seq=${afterSeq}`
      );
      hooks.mergeEvents(state.activeSessionId, missed);
      await hooks.refreshApprovals(state.activeSessionId);
      hooks.renderActiveHeader();
      hooks.renderTimeline();
    }
  } catch {
    // will retry on next reconnect
  }
}

export function connectWs() {
  clearTimeout(state.wsRetryTimer);
  if (state.ws) {
    try {
      state.ws.onclose = null;
      state.ws.close();
    } catch {
      // ignore
    }
  }

  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  const ws = new WebSocket(`${proto}//${location.host}/ws`);
  state.ws = ws;

  ws.onopen = () => {
    if (state.ws !== ws) return;
    const wasReconnect = state.wsEverOpened;
    state.wsEverOpened = true;
    state.wsConnected = true;
    state.wsRetryDelayMs = 1000;

    const badge = el("conn-badge");
    if (badge) badge.className = "conn-indicator online";
    if (el("conn-label")) el("conn-label").textContent = "live";
    setOfflineBanner(false);

    ws.send(JSON.stringify({ type: "subscribe_all" }));
    if (wasReconnect) {
      resyncAfterReconnect();
    }
  };

  ws.onmessage = (msg) => {
    if (state.ws !== ws) return;
    let frame;
    try {
      frame = JSON.parse(msg.data);
    } catch {
      return;
    }
    if (frame.type === "session_updated") {
      const next = frame.session;
      const prev = state.sessions.get(next.session_id);
      const activelyViewing =
        next.session_id === state.activeSessionId && document.visibilityState === "visible";

      if (activelyViewing) {
        markSessionSeen(next.session_id, next.last_seq);
      } else if (
        prev &&
        (prev.state === "running" || prev.state === "waiting_approval") &&
        next.state === "idle" &&
        next.pending_approvals === 0
      ) {
        state.unreadDoneIds.add(next.session_id);
      } else if (prev && prev.state !== "failed" && next.state === "failed") {
        fireApprovalNotification({
          title: `Session failed · ${next.title}`,
          body: `@${next.owner_name || "local"} (${next.driver}) needs attention`,
          sessionId: next.session_id,
        });
      }

      state.sessions.set(next.session_id, next);
      hooks.renderSessionList();
      hooks.renderThreadStrip();
      hooks.renderAttentionInbox();
      if (next.session_id === state.activeSessionId) {
        hooks.renderActiveHeader();
        hooks.scheduleTimelineRender();
      }
    } else if (frame.type === "session_deleted") {
      handleSessionDeleted(frame.session_id);
    } else if (frame.type === "peer_updated") {
      state.peers.set(frame.peer.endpoint_id, frame.peer);
      hooks.renderPeers();
      hooks.renderLanPeers();
      hooks.renderHarnessesPanel();
      hooks.updateComposerState();
    } else if (frame.type === "client_paired") {
      hooks.flashClientPairedBanner(frame.client);
      showToast(`Device paired: ${frame.client.label}`);
      hooks.refreshAuthStatus().then(() => {
        if (el("modal-connect")?.open && state.connectTab === "phone") {
          hooks.generateMobilePairQr();
        }
      });
    } else if (frame.type === "lan_peer_discovered") {
      state.lanPeers = [
        ...state.lanPeers.filter((p) => p.endpoint_id !== frame.peer.endpoint_id),
        frame.peer,
      ];
      hooks.renderLanPeers();
    } else if (frame.type === "lan_pair_requested") {
      state.lanPendingRequests = [
        ...state.lanPendingRequests.filter((r) => r.request_id !== frame.request.request_id),
        frame.request,
      ];
      hooks.renderLanPendingRequests();
      hooks.renderLanPeers();
      if (frame.request.direction === "incoming") {
        showToast(
          `@${frame.request.remote_name} wants to pair (code ${frame.request.sas_code})`,
          {
            label: "Review",
            onClick: () => hooks.openConnectModal("nodes"),
          }
        );
      }
    } else if (frame.type === "lan_pair_resolved") {
      state.lanPendingRequests = state.lanPendingRequests.filter(
        (r) => r.request_id !== frame.request_id
      );
      hooks.renderLanPendingRequests();
      hooks.refreshPeers().catch(() => {});
      hooks.refreshLanPeers().catch(() => {});
      if (frame.approved) {
        api("/api/sessions")
          .then((sessions) => {
            for (const s of sessions) state.sessions.set(s.session_id, s);
            hooks.renderSessionList();
            hooks.renderAttentionInbox();
          })
          .catch(() => {});
        showToast(`Paired with @${frame.peer_label || "machine"}`);
      }
    } else if (frame.type === "drivers_updated") {
      if (state.info) {
        state.info.drivers = frame.drivers;
        const localPeer = state.peers.get(state.info.node_id);
        if (localPeer) localPeer.drivers = frame.drivers;
      }
      hooks.renderDrivers();
      hooks.renderPeers();
      hooks.renderHarnessesPanel();
    } else if (frame.type === "event") {
      const ev = frame.event;
      hooks.mergeEvents(ev.session_id, [ev]);
      const activelyViewing =
        ev.session_id === state.activeSessionId && document.visibilityState === "visible";
      if (activelyViewing) {
        markSessionSeen(ev.session_id, ev.seq);
      }
      if (ev.session_id === state.activeSessionId) {
        hooks.scheduleTimelineRender();
      }
      if (ev.kind.type === "approval_requested") {
        hooks.refreshApprovals(ev.session_id);
        const aprId = ev.kind.approval_id;
        if (aprId && !state.seenApprovalIds.has(aprId)) {
          state.seenApprovalIds.add(aprId);
          const sess = state.sessions.get(ev.session_id);
          const sessTitle = sess
            ? `@${sess.owner_name || "local"} / ${sess.title}`
            : ev.session_id;
          fireApprovalNotification({
            title: `Approval needed · ${ev.kind.tool}`,
            body: `${sessTitle}: ${ev.kind.summary || ""}`,
            sessionId: ev.session_id,
          });
        }
      } else if (ev.kind.type === "approval_resolved") {
        hooks.refreshApprovals(ev.session_id);
      } else if (ev.kind.type === "turn_completed") {
        if (!activelyViewing) {
          state.unreadDoneIds.add(ev.session_id);
          hooks.renderSessionList();
          hooks.renderThreadStrip();
          hooks.renderAttentionInbox();
          const sess = state.sessions.get(ev.session_id);
          if (sess && ev.kind.stop_reason !== "interrupted") {
            fireApprovalNotification({
              title: `Finished · ${sess.title}`,
              body: `@${sess.owner_name || "local"} (${sess.driver}) is ready for review`,
              sessionId: ev.session_id,
            });
          }
        }
        if (ev.session_id === state.activeSessionId) {
          hooks.refreshSessionChanges(ev.session_id, {
            silent: !(state.preview.open && state.workbenchTab === "changes"),
          });
        }
      }
    }
  };

  ws.onclose = () => {
    if (state.ws !== ws) return;
    state.wsConnected = false;
    const badge = el("conn-badge");
    if (badge) badge.className = "conn-indicator offline";
    if (el("conn-label")) el("conn-label").textContent = "offline";

    const delay = state.wsRetryDelayMs;
    const secs = Math.max(1, Math.round(delay / 1000));
    setOfflineBanner(true, `Connection lost — retrying in ${secs}s…`);
    state.wsRetryDelayMs = Math.min(15000, Math.round(delay * 2));
    state.wsRetryTimer = setTimeout(connectWs, delay);
  };
}

export function wireWsEvents() {
  const retryBtn = el("btn-retry-ws");
  if (retryBtn) {
    retryBtn.onclick = () => {
      state.wsRetryDelayMs = 1000;
      setOfflineBanner(true, "Reconnecting…");
      connectWs();
    };
  }
}
