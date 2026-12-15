import React from "react";
import { driverShortTag, formatStateLabel } from "../api";
import { useStore } from "../store";
import { getLatestActivityLabel, type InboxGroupEntry } from "../utils/inbox";

export function SessionPreview({ entry, inMachineView }: { entry: InboxGroupEntry; inMachineView: boolean }) {
  const { session, bucket, parentSession, repoName } = entry;
  const { eventsBySession } = useStore();
  const activity = bucket === "working"
    ? getLatestActivityLabel(session, eventsBySession.get(session.session_id) ?? [])
    : session.last_summary;
  const subtitle = activity || repoName || formatStateLabel(session.state).toLowerCase();
  const host = <span className="w-mono shrink-0 truncate max-w-[55%] text-[10.5px]">
    {!inMachineView && `@${session.owner_name} · `}{driverShortTag(session.driver)}
  </span>;
  const parent = parentSession && <span className="block truncate" title={parentSession.title}>↳ {parentSession.title}</span>;
  const ready = bucket === "ready";
  return <span className="w-full min-w-0 pl-5 w-muted text-[11.5px] max-sm:text-[12.5px]">
    {ready && <span className="line-clamp-2 [overflow-wrap:anywhere] mb-0.5" title={subtitle}>{subtitle}</span>}
    <span className="flex items-center gap-1.5">
      {ready ? parent : <span className="truncate flex-1">{inMachineView && parentSession ? parent : subtitle}</span>}
      {host}
    </span>
    {!ready && !inMachineView && parent}
  </span>;
}
