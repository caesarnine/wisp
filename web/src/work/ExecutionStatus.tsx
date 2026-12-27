import { environmentNotice } from "./model";
import { Boxes, ChevronRight, CircleAlert, ListChecks } from "lucide-react";
import { useWork } from "./context";
import type { SessionSummary } from "../types";

export function ExecutionStatus({ session }: { session: SessionSummary }) {
  const { machines, errors, open } = useWork();
  const host = machines.get(session.owner_node);
  const run = host?.executions?.[session.session_id];
  if (!run || run.generation !== session.generation) return null;
  const notice = environmentNotice(host, run);
  const attention = !!notice || ["setup_failed", "needs_input", "interrupted"].includes(run.state);
  const Icon = attention ? CircleAlert : run.verified_at_ms ? ListChecks : Boxes;
  const text =
    notice ||
    (run.state === "monitoring"
      ? "Watching PR #" + run.pr?.number + " · Stop monitoring to send"
      : run.reason);
  return (
    <button
      className="execution-status"
      data-state={attention ? "attention" : run.state}
      onClick={() => open({ kind: "execution", id: run.id })}
    >
      <span className="sr-only">Execution details · </span>
      <Icon size={15} />
      <strong>{run.name}</strong>
      <span>
        {errors.has(session.owner_node) ? "Offline · " : ""}
        {text}
      </span>
      <ChevronRight size={15} />
    </button>
  );
}
