/// <reference lib="webworker" />

import initWasm, {
  WispIrohClient,
  parse_pairing_ticket,
  type PtyHandle,
  type SubscriptionHandle,
} from "../wasm/wisp_wasm";

declare const self: DedicatedWorkerGlobalScope;

type WorkerRequest =
  | { id: number; op: "init"; secretKey: Uint8Array; customRelay?: string | null }
  | { id: number; op: "parseTicket"; raw: string }
  | { id: number; op: "pairTicket"; raw: string; label: string }
  | { id: number; op: "callRpc"; endpointId: string; addrJson?: string | null; reqJson: string }
  | { id: number; op: "fetchBlob"; endpointId: string; addrJson?: string | null; hash: string }
  | { id: number; op: "subscribeNode"; endpointId: string; addrJson?: string | null }
  | { id: number; op: "unsubscribeNode"; endpointId: string }
  | { id: number; op: "openPty"; ptyId: string; endpointId: string; addrJson?: string | null; reqJson: string }
  | { id: number; op: "ptyInput"; ptyId: string; data: string }
  | { id: number; op: "ptyResize"; ptyId: string; cols: number; rows: number }
  | { id: number; op: "ptyClose"; ptyId: string }
  | { id: number; op: "activity"; visible: boolean }
  | { id: number; op: "resetConnections" };

let wasmReady: Promise<unknown> | null = null;
let client: WispIrohClient | null = null;

interface SubState {
  endpointId: string;
  addrJson?: string | null;
  active: boolean;
  handle: SubscriptionHandle | null;
  retryTimer: ReturnType<typeof setTimeout> | null;
  attempt: number;
  connecting: boolean;
  generation: number;
}

let visible = true;
const subscriptions = new Map<string, SubState>();
const ptys = new Map<string, PtyHandle>();

async function ensureWasm(): Promise<void> {
  if (!wasmReady) {
    wasmReady = initWasm();
  }
  await wasmReady;
}

function postReply(id: number, ok: boolean, value?: unknown, error?: string, transfer?: Transferable[]) {
  const payload = ok ? { type: "reply", id, ok: true, value } : { type: "reply", id, ok: false, error };
  if (transfer && transfer.length > 0) {
    self.postMessage(payload, transfer);
  } else {
    self.postMessage(payload);
  }
}

function postNodeStatus(endpointId: string, connected: boolean, error?: string | null) {
  self.postMessage({
    type: "node_status",
    endpointId,
    connected,
    error: error || null,
  });
}

async function runSubscribeLoop(state: SubState) {
  if (!state.active || !client || !visible || state.connecting || state.handle) return;
  state.connecting = true;
  const generation = ++state.generation;
  const current = () => state.active && state.generation === generation;
  try {
    const handle = await client.subscribe(
      state.endpointId,
      state.addrJson || undefined,
      (jsonStr: string) => {
        if (!current()) return;
        try {
          const msg = JSON.parse(jsonStr);
          self.postMessage({ type: "ws_event", endpointId: state.endpointId, msg });
        } catch {
          // ignore malformed frame
        }
      },
      (reason: string | null) => {
        if (!current()) return;
        state.generation++;
        state.connecting = false;
        state.handle = null;
        postNodeStatus(state.endpointId, false, reason || "stream closed");
        scheduleResubscribe(state);
      }
    );

    if (!current()) {
      handle.close();
      return;
    }

    state.connecting = false;
    state.handle = handle;
    state.attempt = 0;
    postNodeStatus(state.endpointId, true, null);
  } catch (err) {
    if (!current()) return;
    state.connecting = false;
    const msg = err instanceof Error ? err.message : String(err);
    postNodeStatus(state.endpointId, false, msg);
    scheduleResubscribe(state);
  }
}

function scheduleResubscribe(state: SubState) {
  if (!state.active || !visible) return;
  if (state.retryTimer) {
    clearTimeout(state.retryTimer);
    state.retryTimer = null;
  }
  const delayMs = Math.min(15_000, 1000 * Math.pow(2, Math.min(state.attempt, 4)));
  state.attempt += 1;
  state.retryTimer = setTimeout(() => {
    state.retryTimer = null;
    void runSubscribeLoop(state);
  }, delayMs);
}

function stopSubscription(endpointId: string) {
  const st = subscriptions.get(endpointId);
  if (!st) return;
  st.active = false;
  if (st.retryTimer) {
    clearTimeout(st.retryTimer);
    st.retryTimer = null;
  }
  if (st.handle) {
    try {
      st.handle.close();
    } catch {
      // ignore
    }
    st.handle = null;
  }
  subscriptions.delete(endpointId);
}

self.onmessage = async (ev: MessageEvent<WorkerRequest>) => {
  const req = ev.data;
  try {
    await ensureWasm();

    switch (req.op) {
      case "init": {
        for (const eid of Array.from(subscriptions.keys())) {
          stopSubscription(eid);
        }
        for (const [pid, h] of ptys.entries()) {
          try {
            h.close();
          } catch {
            // ignore
          }
          ptys.delete(pid);
        }
        client = await WispIrohClient.create(req.secretKey, req.customRelay ?? undefined);
        postReply(req.id, true, { endpointId: client.endpoint_id() });
        return;
      }

      case "parseTicket": {
        const parsedJson = parse_pairing_ticket(req.raw);
        postReply(req.id, true, JSON.parse(parsedJson));
        return;
      }

      case "pairTicket": {
        if (!client) throw new Error("Iroh client not initialized");
        const resJson = await client.pair_ticket(req.raw, req.label);
        postReply(req.id, true, JSON.parse(resJson));
        return;
      }

      case "callRpc": {
        if (!client) throw new Error("Iroh client not initialized");
        const respJson = await client.call_rpc(
          req.endpointId,
          req.addrJson ?? undefined,
          req.reqJson
        );
        postReply(req.id, true, JSON.parse(respJson));
        return;
      }

      case "fetchBlob": {
        if (!client) throw new Error("Iroh client not initialized");
        const bytes: Uint8Array = await client.fetch_blob(
          req.endpointId,
          req.addrJson ?? undefined,
          req.hash
        );
        const copy = new Uint8Array(bytes.byteLength);
        copy.set(bytes);
        postReply(req.id, true, copy.buffer, undefined, [copy.buffer]);
        return;
      }

      case "subscribeNode": {
        stopSubscription(req.endpointId);
        const state: SubState = {
          endpointId: req.endpointId,
          addrJson: req.addrJson,
          active: true,
          handle: null,
          retryTimer: null,
          attempt: 0,
          connecting: false,
          generation: 0,
        };
        subscriptions.set(req.endpointId, state);
        void runSubscribeLoop(state);
        postReply(req.id, true, null);
        return;
      }

      case "unsubscribeNode": {
        stopSubscription(req.endpointId);
        postReply(req.id, true, null);
        return;
      }

      case "openPty": {
        if (!client) throw new Error("Iroh client not initialized");
        const existing = ptys.get(req.ptyId);
        if (existing) {
          try {
            existing.close();
          } catch {
            // ignore
          }
          ptys.delete(req.ptyId);
        }
        const handle = await client.open_pty(
          req.endpointId,
          req.addrJson ?? undefined,
          req.reqJson,
          (frameJson: string) => {
            try {
              const frame = JSON.parse(frameJson);
              self.postMessage({ type: "pty_frame", ptyId: req.ptyId, frame });
              if (frame?.type === "exited" || frame?.type === "close") {
                ptys.delete(req.ptyId);
              }
            } catch {
              // ignore
            }
          }
        );
        ptys.set(req.ptyId, handle);
        postReply(req.id, true, null);
        return;
      }

      case "ptyInput": {
        const h = ptys.get(req.ptyId);
        if (h) h.send_input(req.data);
        postReply(req.id, true, null);
        return;
      }

      case "ptyResize": {
        const h = ptys.get(req.ptyId);
        if (h) h.resize(req.cols, req.rows);
        postReply(req.id, true, null);
        return;
      }

      case "ptyClose": {
        const h = ptys.get(req.ptyId);
        if (h) {
          try {
            h.close();
          } catch {
            // ignore
          }
          ptys.delete(req.ptyId);
        }
        postReply(req.id, true, null);
        return;
      }

      case "activity": {
        // Don't tear down an active QUIC stream or PTY on every tab switch.
        // Resume failed subscriptions immediately without a second dial.
        visible = req.visible;
        for (const st of subscriptions.values()) {
          if (st.retryTimer) clearTimeout(st.retryTimer);
          st.retryTimer = null;
          if (visible) void runSubscribeLoop(st);
        }
        postReply(req.id, true, null);
        return;
      }
      case "resetConnections": {
        if (client) {
          await client.reset_connections();
        }
        for (const st of subscriptions.values()) {
          st.generation++;
          st.connecting = false;
          if (st.retryTimer) {
            clearTimeout(st.retryTimer);
            st.retryTimer = null;
          }
          if (st.handle) {
            try {
              st.handle.close();
            } catch {
              // ignore
            }
            st.handle = null;
          }
          st.attempt = 0;
          void runSubscribeLoop(st);
        }
        postReply(req.id, true, null);
        return;
      }
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    postReply(req.id, false, undefined, msg);
  }
};
