import type { NamedAddress } from "./model";
import type { SessionSummary, WorkbenchTab } from "../types";
import type { WispTransport } from "../transport";

export type MessageHit = {
  session_id: string;
  node: string;
  seq: number;
  at_ms: number;
  role: "user" | "follow_up" | "assistant" | "sent" | "received";
  author?: string;
  msg_id?: string;
  excerpt: string;
};
export type SearchBatch = { items: MessageHit[]; before?: [number, number]; busy?: boolean; error?: string };
export type MessageSearchPanel = {
  kind: "messages";
  query?: string;
  host?: string;
  ask?: MessageHit;
  focus?: string;
  scroll?: number;
  // Only held while looking at a result. Never stored in browser history.
  pages?: Map<string, SearchBatch>;
};
export type MessageJump = {
  origin: string | null;
  tool?: WorkbenchTab;
  hit: MessageHit;
  panel: MessageSearchPanel;
};

export type ContactReceipt = { msg_id?: string; status: string; message?: string };
type Queue = { pending: { id: string }[]; receipts: (ContactReceipt & { id: string })[] };
export function messageKey(m: MessageHit) {
  return { user: "u", follow_up: "u", assistant: "assistant", sent: "es", received: "er" }[m.role] + ":" + m.seq;
}

// The sender owns an agent-to-agent receipt. Reading it must still work
// when the other machine disconnects or loses access after delivery.
export function outgoingReceipt(transport: WispTransport, from: SessionSummary, id: string) {
  return transport.work<ContactReceipt>(from.owner_node, {
    op: "contact",
    session_id: from.session_id,
    request_id: id,
  });
}

export type ContactOptions = { address?: NamedAddress; text: string; version?: number; revision?: string; interrupt?: boolean };

// A new operator prompt never acknowledges or replaces the recipient's draft.
// Without a payload both routes only read a receipt, even after a lost response.
export async function contact(
  transport: WispTransport,
  to: SessionSummary,
  from: SessionSummary | undefined,
  id: string,
  send?: ContactOptions
): Promise<ContactReceipt> {
  if (from && !send) return outgoingReceipt(transport, from, id);
  if (from)
    return transport.work<ContactReceipt>(from.owner_node, {
      op: "contact",
      session_id: from.session_id,
      request_id: id,
      message: send && {
        target_session: to.session_id,
        address: send.address,
        generation: from.generation,
        draft_version: send.version,
        target_generation: to.generation,
        target_node: to.owner_node,
        body: send.text,
        attach_workspace: !!send.revision,
        revision: send.revision,
        interrupt: send.interrupt,
      },
    });
  const result = await transport.work<Queue>(to.owner_node, {
    op: "prompt",
    session_id: to.session_id,
    command: send ? { action: "submit", mode: "follow_up", id, text: send.text, address: send.address } : { action: "list" },
  });
  if (result.pending.some((item) => item.id === id)) return { status: "queued" };
  return result.receipts.find((r) => r.id === id) || { status: "unknown" };
}
