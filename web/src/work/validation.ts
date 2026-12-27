import type { Check, HostedCheck, Load, Pull, Summary } from "./delivery";

export const checkName = (r: Check) =>
  r.execution
    ? r.name === "Custom"
      ? "Setup"
      : "Verification"
    : r.inputs.length > 1
      ? "Integration · " + r.name
      : r.name;

export const failedCI = (check: HostedCheck) =>
  ["FAILURE", "ERROR", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE"].includes(check.status);

// Hosted results only describe the PR head. Keep skipped, pending and
// unknown conclusions distinct from both success and a local test exit.
export function hostedSummary(checks: HostedCheck[]) {
  if (!checks.length) return "No reported checks";
  const counts = { failed: 0, pending: 0, passed: 0, skipped: 0, neutral: 0, unknown: 0 };
  for (const c of checks) {
    if (failedCI(c)) counts.failed++;
    else if (c.status === "SUCCESS") counts.passed++;
    else if (["PENDING", "EXPECTED", "WAITING", "QUEUED", "IN_PROGRESS", "REQUESTED"].includes(c.status))
      counts.pending++;
    else if (c.status === "SKIPPED") counts.skipped++;
    else if (c.status === "NEUTRAL") counts.neutral++;
    else counts.unknown++;
  }
  return Object.entries(counts)
    .filter(([, n]) => n)
    .map(([state, n]) => n + " " + state)
    .join(" · ");
}

export function pullRevision(pr: Pull, status: Load | undefined, offline: boolean) {
  if (!pr.head || offline || status?.error || !status?.data?.head || status.data.warning) return "Unverified";
  if (status.busy || status.invalidated) return "Checking";
  if (pr.head !== status.data.head || status.data.files.length) return "Different";
  return "Matches";
}

export function freshness(check: Check, states: Map<string, Load>, errors: Map<string, string>) {
  if (check.status === "running") return "Running";
  let unchecked = false,
    refreshing = false;
  for (const input of check.inputs) {
    const status = states.get(input.id);
    const current = status?.data?.revision;
    if (!input.revision || !current || status?.error || errors.has(check.node)) unchecked = true;
    else if (input.revision !== current) return "Stale";
    else if (status?.busy || status?.invalidated) refreshing = true;
  }
  if (check.status === "unknown" || !check.inputs.length || unchecked) return "Unverified";
  return refreshing ? "Checking" : "Current";
}
export function recentChecks(summary?: Summary) {
  const seen = new Set<string>();
  return (
    summary?.validation?.items.filter((r) => {
      if (r.preview) return false;
      // The working directory and input order affect WISP_INPUT_n.
      const id = JSON.stringify([
        r.execution,
        r.name,
        (r.execution || r.name === "Custom") && r.command,
        r.inputs.map((i) => i.id),
      ]);
      if (seen.has(id)) return false;
      seen.add(id);
      return true;
    }) || []
  );
}

// A command run on a received worktree proves something about that copy.
// Separately check the original patch, every input and the current source.
export function checkRelation(
  run: Check,
  receipt: {
    transfer?: string;
    workspace?: { id: string };
    snapshot?: { revision?: string; warning?: string };
    current?: Record<string, string | null>;
    error?: string;
  },
  transferredRevision: string,
  sourceChanged?: boolean | null
) {
  const received = receipt.snapshot?.revision;
  const input = run.inputs.find((i) => i.id === receipt.workspace?.id);
  if (
    !transferredRevision ||
    receipt.transfer !== transferredRevision ||
    receipt.error ||
    !received ||
    !input?.revision ||
    receipt.snapshot?.warning ||
    run.preview
  )
    return "Unverified revision";
  if (input.revision !== received) return "Different revision";
  if (run.inputs.some((i) => i.revision && receipt.current?.[i.id] && receipt.current[i.id] !== i.revision))
    return "Stale";
  if (run.inputs.some((i) => !i.revision || i.warning || !receipt.current?.[i.id]) || run.status === "unknown")
    return "Unverified revision";
  if (run.status === "running") return "In progress";
  if (run.exit_code == null) return "No recorded exit";
  if (sourceChanged === true) return "Source changed";
  return sourceChanged === false ? "Matches sent patch" : "Matches received patch · source unverified";
}
