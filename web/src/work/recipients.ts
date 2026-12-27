import { useStore } from "../store";
import type { SessionSummary } from "../types";
import { useWork } from "./context";
import { agentTitle, resolveLead, type NamedAddress } from "./model";

export interface Recipient {
  key: string;
  title: string;
  session: SessionSummary;
  address?: NamedAddress;
}
export function useRecipients(source?: SessionSummary, includeOthers = true) {
  const { groups, projects, machines } = useWork();
  const { sessions } = useStore();
  const leads: Recipient[] = [];
  const others: Recipient[] = [];
  const add = (host: string, scope: string, label: string) => {
    const m = machines.get(host);
    const { session: s, address, name } = resolveLead(m, scope, sessions, groups);
    if (s && address && s.session_id !== source?.session_id)
      leads.push({
        key: host + "/" + scope + "/" + s.session_id,
        title: label + " · " + name + " · " + s.owner_name,
        session: s,
        address,
      });
  };
  for (const p of projects) if (!p.legacy) add(p.owner, "project:" + p.id, p.label || p.name);
  for (const m of machines.values()) add(m.node_id, "personal", "Coordinator");
  const used = new Set(leads.map((l) => l.session.session_id));
  if (includeOthers)
    for (const s of sessions.values()) {
      if (
        s.session_id === source?.session_id ||
        used.has(s.session_id) ||
        s.archived_at_ms ||
        groups.get(s.thread_id)?.task.archived ||
        s.state === "migrating" ||
        s.state === "moved"
      )
        continue;
      others.push({
        key: s.session_id,
        title: agentTitle(s, machines.get(s.owner_node)) + " · " + s.owner_name,
        session: s,
      });
    }
  others.sort((a, b) => a.title.localeCompare(b.title));
  return { leads, others };
}
