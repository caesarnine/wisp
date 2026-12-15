import { useMemo } from "react";
import { useStore } from "../store";
import { formatRepoName } from "../api";
import { buildInboxEntries, buildMachineGroups, hasFilters, matchesSession } from "../utils/inbox";
import { useWork } from "./context";

export function useSessionFilters() {
  const { filterQuery, filterRepo, filterMachine } = useStore();
  const { machines, groups } = useWork();
  return useMemo(() => ({
    query: filterQuery, repo: filterRepo, machine: filterMachine, machines, groups,
  }), [filterQuery, filterRepo, filterMachine, machines, groups]);
}

export function useVisibleDecisions() {
  const { pending } = useWork();
  const { info } = useStore();
  const filters = useSessionFilters();
  return useMemo(() => pending.filter(({ session: s }) => matchesSession(s,
    formatRepoName(s.workspace_path, s.repo_url, s.owner_node === info?.node_id ? info?.cwd : null), filters)),
    [pending, info, filters]);
}

export function useInbox() {
  const { sessions, eventsBySession, unreadDoneIds, info, hostPeers } = useStore();
  const filters = useSessionFilters();
  const decisions = useVisibleDecisions();
  const displayed = useMemo(() => new Set(decisions.map(d => d.session.session_id)), [decisions]);
  return useMemo(() => ({
    decisions,
    inbox: buildInboxEntries(sessions, eventsBySession, unreadDoneIds, filters, displayed, info?.node_id, info?.cwd),
    machineGroups: buildMachineGroups(sessions, eventsBySession, unreadDoneIds, hostPeers, filters, info?.node_id, info?.cwd),
    filtered: hasFilters(filters),
  }), [sessions, eventsBySession, unreadDoneIds, hostPeers, filters, info?.node_id, info?.cwd, displayed, decisions]);
}
