import { EnvironmentField, environmentChoice } from "./EnvironmentField";
import type { EnvironmentRef, DelegationLimits } from "./model";
import { useEffect, useState } from "react";
import { ArrowRight, Eye, GitFork, MessageSquare, RefreshCw } from "lucide-react";
import { useStore } from "../store";
import type { SessionSummary } from "../types";
import { useWork } from "./context";
import { agentTitle, validAddress } from "./model";
import { useRecipients } from "./recipients";
import { draftFor, uniqueId, sameContent, type Draft as MessageDraft } from "./drafts";
import { remember, stored } from "./delivery";
import { AgentOptions, emptyChoice, useChoice, type Choice } from "./WorkspacePicker";
import type { Assignment } from "./assignments";

interface Coordination {
  read_projects: boolean;
  message: boolean;
  assign: boolean;
  spawn: boolean;
  control: boolean;
}
interface Snapshot {
  delegation: {
    assignment_id?: string;
    available: number;
    limit: number;
    limits?: DelegationLimits;
    may_reserve_slots?: boolean;
  };
  coordination: Coordination;
}

function useTeam(session: SessionSummary) {
  const { transport } = useStore();
  const [data, setData] = useState<Snapshot>();
  const [error, fail] = useState("");
  const [version, reload] = useState(0);
  const { session_id, generation, owner_node } = session;
  function call<T>(command: Record<string, unknown>) {
    return transport.work<T>(owner_node, { op: "team", session_id, generation, command });
  }
  useEffect(() => {
    let live = true;
    setData(undefined);
    fail("");
    void call<Snapshot>({ action: "snapshot" })
      .then((next) => {
        if (!next.coordination || !next.delegation)
          throw Error("Update Wisp on this machine to direct assignments.");
        if (live) setData(next);
      })
      .catch((err) => {
        if (live) fail(err.message);
      });
    return () => {
      live = false;
    };
  }, [transport, session_id, generation, owner_node, version]);
  return { data, call, error, refresh: () => reload((v) => v + 1) };
}

const grants: [keyof Coordination, string, string][] = [
  ["read_projects", "Read across projects", "Search and read authorized history outside this task."],
  ["message", "Send messages", "Ask, reply, review and publish shared notes."],
  ["assign", "Assign to existing agents", "Delegate objectives to an existing lead or worker."],
  ["spawn", "Start workers", "Start new agents, reserve slots and request Wisp commands where permitted."],
  ["control", "Direct active work", "Steer, stop or withdraw this agent’s own requests."],
];
export function AgentPermissions({ session: s }: { session: SessionSummary }) {
  const { open, machines, readOnly } = useWork();
  const { showToast } = useStore();
  const team = useTeam(s);
  const [draft, change] = useState<Coordination>();
  const [error, fail] = useState("");
  const [busy, wait] = useState(false);
  const value = draft || team.data?.coordination;
  const host = machines.get(s.owner_node);
  const enabled = !readOnly(s.owner_node) && host?.access?.manage && host.access.spawn && host.access.prompt;
  async function save() {
    if (!draft || busy || !team.data || !enabled) return;
    fail("");
    wait(true);
    try {
      await team.call({ action: "permissions", expected: team.data.coordination, value: draft });
      showToast("Wisp permissions saved");
      open(null);
    } catch (err) {
      fail((err as Error).message);
    } finally {
      wait(false);
    }
  }
  return (
    <div className="w-work-body">
      <strong>
        {agentTitle(s, host)} · {s.owner_name}
      </strong>
      <p>
        These limits apply to future Wisp agent tools in this conversation. Provider approvals, machine
        access, active jobs and the four-slot task limit stay in effect.
      </p>
      {value && (
        <>
          <button
            className="w-btn"
            disabled={!enabled || busy}
            onClick={() =>
              change({ read_projects: true, message: false, assign: false, spawn: false, control: false })
            }
          >
            Inspect only across projects
          </button>
          {grants.map(([key, label, detail]) => (
            <label key={key} className="w-work-check">
              <input
                type="checkbox"
                checked={value[key]}
                disabled={!enabled || busy}
                onChange={(e) => change({ ...value, [key]: e.target.checked })}
              />
              <span>
                {label}
                <small className="block w-muted">{detail}</small>
              </span>
            </label>
          ))}
          <p className="w-muted">
            This does not restrict the provider’s own tools, shell or file access. A worker can only delegate
            within the slots its requester reserved.
          </p>
          <button className="w-btn w-btn-primary" disabled={!enabled || !draft || busy} onClick={save}>
            Save agent permissions
          </button>
        </>
      )}
      {!enabled && <p>Changing these limits requires machine management, prompt and spawn access.</p>}
      {(error || team.error) && (
        <p role="alert">
          {error || team.error}{" "}
          <button
            className="w-btn"
            onClick={() => {
              change(undefined);
              fail("");
              team.refresh();
            }}
          >
            Refresh
          </button>
        </p>
      )}
    </div>
  );
}

interface Submission {
  request: Record<string, unknown>;
  draftKey: string;
  original?: MessageDraft;
}

interface Draft {
  key: string;
  node: string;
  objective: string;
  acceptance: string;
  choice: Choice;
  slots: number;
  checkout?: string;
  environment?: EnvironmentRef;
  role?: string;
}
export function DirectWork({
  source,
  initial,
  followup,
  scope,
}: {
  source: SessionSummary;
  initial?: string;
  followup?: Assignment;
  scope?: string;
}) {
  const { groups, open, machines, launchHosts, errors, refresh, readOnly } = useWork();
  const { showToast, transport, selectSession, closeWorkbench, setMobileNewSheetOpen } = useStore();
  const team = useTeam(source);
  const { leads, others } = useRecipients(source);
  const targets = [...leads, ...others];
  const sourceName = agentTitle(source, machines.get(source.owner_node));
  const sourceKey = "wisp.direct." + source.owner_node + "." + source.session_id + "." + source.generation;
  const buffer = draftFor(transport, source.owner_node, source.session_id, "agent", true);
  // A message explicitly addressed in the composer and a standalone
  // assignment are independent drafts. Do not restore one over the other.
  const [original] = useState(() => (initial ? buffer.snapshot().value : undefined));
  useEffect(() => {
    if (original) void buffer.flush();
  }, [buffer, original]);
  const pinned =
    original?.address?.type === "session" && original.address.session === initial
      ? original.address
      : undefined;
  const modeKey = initial
    ? sourceKey + ".message." + initial + "." + (scope || "")
    : sourceKey + (followup ? ".followup." + followup.id : "");
  const initialTarget = targets.find(
    (t) => t.session.session_id === initial && (!scope || t.address?.scope === scope)
  );
  const [draft, write] = useState<Draft>(() => {
    const blank = {
      key: initialTarget?.key || "",
      node: source.owner_node,
      objective:
        original?.text ||
        (followup
          ? "Follow up on “" +
            followup.role +
            "”. " +
            followup.objective +
            "\n\nPrevious report (" +
            followup.id +
            ")\n" +
            followup.report.summary
          : ""),
      acceptance: followup?.acceptance || "",
      choice: emptyChoice,
      slots: 0,
    };
    if (initial) return blank;
    return stored(modeKey, blank);
  });
  const [action, choose] = useState<"ask" | "assign" | "inspect">("assign");
  const [asMe, sender] = useState(false);
  const [pending, hold] = useState(() => stored<Submission | undefined>(sourceKey + ".pending", undefined));
  const [busy, wait] = useState(false);
  const [error, fail] = useState("");
  const [checked, check] = useState(false);
  const [receipt, show] = useState<Assignment>();
  const worker = draft.key === "worker";
  const target = targets.find((t) => t.key === draft.key);
  const s = target?.session;
  const changed =
    !!initial &&
    (!pinned ||
      !s ||
      pinned.node !== s.owner_node ||
      pinned.generation !== s.generation ||
      (!!pinned.address && !validAddress(s.session_id, pinned.address, machines.get(s.owner_node))));
  const node = worker ? draft.node : s?.owner_node || "";
  const host = machines.get(node);
  const current = machines.get(source.owner_node);
  const group = groups.get(source.thread_id);
  const recipe = worker
    ? host?.environments?.items.find(
        (e) => e.id === draft.environment?.id && e.revision === draft.environment?.revision
      )
    : undefined;
  const options = useChoice(node, recipe ? environmentChoice(recipe) : draft.choice);
  const known = worker
    ? !!options.agent && (!draft.environment || (!!recipe && !!current?.environment_version))
    : !!s;
  const caps = team.data?.coordination;
  const budget = team.data?.delegation;
  const enabled =
    !readOnly(source.owner_node) && current?.access?.manage && current.access.spawn && current.access.prompt;
  const restricted = s && host?.restricted_inboxes?.includes(s.session_id);
  const missing = !!node && (!host || errors.has(node));
  const allowed = budget?.limits?.machines;
  const denied = !!node && !!allowed && !allowed.includes(node);
  const recipes = budget?.limits?.environments;
  const deniedRecipe =
    worker && !!recipes && !recipes.some((r) => r.node === node && r.id === draft.environment?.id);
  const canSend = known && !denied && !missing && !readOnly(node) && host?.access?.prompt;
  const isBusy = s && (s.state === "running" || s.state === "waiting_approval");
  const allowance = budget?.available || 0;
  const canAssign =
    !changed &&
    enabled &&
    canSend &&
    !deniedRecipe &&
    !restricted &&
    !isBusy &&
    (worker ? caps?.spawn && host?.access?.spawn : caps?.assign) &&
    allowance > draft.slots &&
    (draft.slots === 0 || (caps?.spawn && budget?.may_reserve_slots !== false)) &&
    !!draft.objective.trim();
  const destination = worker
    ? "New " + (options.agent?.name || "worker") + " · " + host?.name
    : target?.title;
  function update(patch: Partial<Draft>) {
    const next = { ...draft, ...patch };
    write(next);
    if (!initial) remember(modeKey, next);
    fail("");
  }
  function visit(id: string) {
    open(null);
    setMobileNewSheetOpen(false);
    closeWorkbench();
    void selectSession(id);
  }
  async function ask() {
    if (!s || !target || !canSend || busy) return;
    wait(true);
    fail("");
    try {
      if (target.address && !validAddress(s.session_id, target.address, host))
        throw Error("The lead changed. Choose the recipient again.");
      await buffer.sync();
      const state = buffer.snapshot();
      if (
        state.conflict ||
        state.outbox ||
        state.error ||
        state.value.address ||
        state.value.attachments.length ||
        state.value.comments.length ||
        state.value.text.trim()
      )
        throw Error("This conversation has a draft. Finish it before addressing a new question.");
      if (
        !buffer.edit({
          address: {
            type: "session",
            node,
            session: s.session_id,
            generation: s.generation,
            from_agent: !asMe,
            address: target.address,
            patch: false,
          },
        }) ||
        !(await buffer.flush())
      )
        throw Error("The draft could not be synced. Check the conversation.");
      visit(source.session_id);
      requestAnimationFrame(() =>
        document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message agent"]')?.focus()
      );
    } catch (err) {
      fail((err as Error).message);
    } finally {
      wait(false);
    }
  }
  function keep(next?: Submission) {
    remember(sourceKey + ".pending", next);
    hold(next);
  }
  async function confirm(row: Assignment, submission: Submission) {
    const { original: sent, draftKey } = submission;
    show(row);
    keep();
    remember(draftKey, undefined);
    remember(draftKey + ".retry", undefined);
    if (sent && row.worker) {
      await buffer.sync();
      const current = buffer.snapshot();
      if (
        !current.error &&
        !current.conflict &&
        !current.dirty &&
        current.value.version === sent.version &&
        sameContent(sent, current.value) &&
        buffer.edit({ text: "", address: undefined })
      ) {
        if (!(await buffer.flush()))
          showToast("Assignment recorded. Check the conversation draft before sending.");
      } else showToast("Assignment recorded. Your newer message draft was kept.");
    }
    await Promise.all(
      [...new Set([source.owner_node, row.worker?.node || node])].filter(Boolean).map(refresh)
    );
  }
  async function inspect(submission: Submission) {
    wait(true);
    fail("");
    try {
      const found = await team.call<Assignment | null>({
        action: "direct_receipt",
        request: submission.request,
      });
      if (found) await confirm(found, submission);
      else {
        check(true);
        fail("No receipt yet. Check the requester before creating another assignment.");
      }
    } catch (err) {
      check(true);
      fail((err as Error).message);
    } finally {
      wait(false);
    }
  }
  async function send() {
    if (busy || pending || !canAssign || !budget) return;
    fail("");
    wait(true);
    try {
      let sent: MessageDraft | undefined;
      if (original) {
        if (!(await buffer.flush())) throw Error("Save the addressed draft before assigning.");
        await buffer.sync();
        const state = buffer.snapshot();
        if (
          state.error ||
          state.conflict ||
          state.sending ||
          state.outbox ||
          state.dirty ||
          !sameContent(state.value, original)
        ) {
          throw Error("This draft changed on another device. Review the conversation first.");
        }
        sent = state.value;
      }
      const form = {
        node,
        role:
          (worker && draft.role?.trim()) ||
          Array.from(draft.objective.trim().split("\n")[0].replace(/\s+/g, " ")).slice(0, 38).join(""),
        objective: draft.objective.trim(),
        acceptance: draft.acceptance.trim(),
        slots: draft.slots,
        parent_id: budget.assignment_id,
        ...(worker
          ? recipe
            ? { environment: draft.environment }
            : {
                driver: options.agent?.name,
                model: draft.choice.model || null,
                effort: draft.choice.effort || null,
                permission_mode: options.mode || null,
                checkout_id: draft.checkout || null,
              }
          : {
              session: s?.session_id,
              generation: s?.generation,
              address: pinned ? pinned.address : target?.address,
            }),
      };
      const previous = stored<{ id: string; content: string } | undefined>(modeKey + ".retry", undefined);
      const content = JSON.stringify(form);
      const id = sent
        ? "message_" + source.generation + "_" + sent.version
        : previous?.content === content
          ? previous.id
          : uniqueId();
      const request = { ...form, request_id: id };
      const submission = { request, draftKey: modeKey, original: sent };
      remember(modeKey + ".retry", { id, content });
      keep(submission);
      try {
        await confirm(await team.call<Assignment>({ action: "direct", request }), submission);
      } catch (err) {
        await inspect(submission);
        fail((err as Error).message);
      }
    } catch (err) {
      fail((err as Error).message);
    } finally {
      wait(false);
    }
  }
  if (receipt)
    return (
      <div className="w-work-body">
        <h3>
          {receipt.role} · {receipt.report.phase}
        </h3>
        <p>
          {receipt.worker
            ? "Assigned to " +
              receipt.worker.title +
              " · " +
              (machines.get(receipt.worker.node)?.name || receipt.worker.node.slice(0, 9))
            : "Worker not confirmed"}
        </p>
        {receipt.report.summary && <p>{receipt.report.summary}</p>}
        <button className="w-btn w-btn-primary" onClick={() => open({ kind: "report", id: receipt.id })}>
          View assignment
        </button>
        <button className="w-btn" onClick={() => visit(source.session_id)}>
          Return to {sourceName}
        </button>
      </div>
    );
  if (pending)
    return (
      <div className="w-work-body">
        <strong>{busy ? "Checking the requester…" : "Assignment not confirmed"}</strong>
        {error && <p role="alert">{error}</p>}
        <button disabled={busy} className="w-btn" onClick={() => inspect(pending)}>
          <RefreshCw size={14} /> Check assignment
        </button>
        {checked && (
          <button
            className="w-btn"
            onClick={() => {
              keep();
              check(false);
              fail("");
              team.refresh();
            }}
          >
            Return to draft
          </button>
        )}
      </div>
    );
  return (
    <div className="w-work-body">
      <div className="report-actions">
        <strong>
          {sourceName} · {source.owner_name}
        </strong>
        <button
          className="w-btn w-btn-ghost"
          onClick={() => open({ kind: "coordination", id: source.session_id })}
        >
          Agent permissions
        </button>
      </div>
      {initial ? (
        <p className="w-muted">
          This turns your addressed message into a tracked assignment from {sourceName}. A confirmed
          assignment clears the original draft. No separate message is sent.
        </p>
      ) : (
        <div className="lead-tabs direct-tabs">
          <button className="w-btn" aria-pressed={action === "inspect"} onClick={() => choose("inspect")}>
            <Eye size={14} /> Inspect
          </button>
          <button className="w-btn" aria-pressed={action === "ask"} onClick={() => choose("ask")}>
            <MessageSquare size={14} /> Ask
          </button>
          <button className="w-btn" aria-pressed={action === "assign"} onClick={() => choose("assign")}>
            <GitFork size={14} /> Assign
          </button>
        </div>
      )}
      <label>
        Recipient
        <select
          className="w-input"
          aria-label="Recipient"
          disabled={!!initial || busy}
          value={draft.key}
          onChange={(e) => update({ key: e.target.value, checkout: "" })}
        >
          <option value="">Choose an agent</option>
          {leads.length > 0 && (
            <optgroup label="Leads">
              {leads.map((t) => (
                <option value={t.key} key={t.key}>
                  {t.title}
                </option>
              ))}
            </optgroup>
          )}
          {others.length > 0 && (
            <optgroup label="Other conversations">
              {others.map((t) => (
                <option value={t.key} key={t.key}>
                  {t.title}
                </option>
              ))}
            </optgroup>
          )}
          {action === "assign" && <option value="worker">Start a new worker…</option>}
        </select>
      </label>
      {changed && (
        <p role="alert">The addressed agent changed. Close this dialog and choose the recipient again.</p>
      )}
      {!initial && draft.key && !worker && !target && (
        <p role="alert">The previous recipient is unavailable. Choose another agent.</p>
      )}
      {missing && <p role="alert">Reconnect to the destination machine to confirm its state.</p>}
      {restricted && action !== "inspect" && (
        <p className="w-muted">Replies only. You can still ask as yourself.</p>
      )}
      {action === "inspect" && (
        <>
          <p>Open the conversation and its history. No message is sent and the agent stays asleep.</p>
          <button className="w-btn w-btn-primary" disabled={!s} onClick={() => s && visit(s.session_id)}>
            Open conversation
          </button>
        </>
      )}
      {action === "ask" && (
        <>
          <label>
            From
            <select
              aria-label="From"
              className="w-input"
              value={asMe ? "me" : "agent"}
              onChange={(e) => sender(e.target.value === "me")}
            >
              <option value="agent">{sourceName}</option>
              <option value="me">Me</option>
            </select>
          </label>
          <p>
            {asMe ? "The answer stays with the recipient." : "The answer comes back to " + sourceName + "."}{" "}
            Review your message before sending.
          </p>
          <button
            className="w-btn w-btn-primary"
            onClick={ask}
            disabled={!s || busy || !canSend || (!asMe && (restricted || !caps?.message))}
          >
            Compose question
          </button>
        </>
      )}
      {action === "assign" && (
        <>
          {worker && (
            <>
              <label>
                Machine
                <select
                  aria-label="Machine"
                  className="w-input"
                  value={node}
                  onChange={(e) =>
                    update({
                      node: e.target.value,
                      choice: emptyChoice,
                      checkout: "",
                      environment: undefined,
                    })
                  }
                >
                  {launchHosts.map((p) => (
                    <option
                      value={p.endpoint_id}
                      key={p.endpoint_id}
                      disabled={!!allowed && !allowed.includes(p.endpoint_id)}
                    >
                      {machines.get(p.endpoint_id)?.name || p.label}
                    </option>
                  ))}
                </select>
              </label>
              {!!current?.environment_version && (
                <EnvironmentField
                  node={node}
                  allowed={recipes?.filter((r) => r.node === node).map((r) => r.id)}
                  value={draft.environment}
                  onChange={(e) =>
                    update({
                      environment: e ? { id: e.id, revision: e.revision } : undefined,
                      checkout: "",
                      choice: emptyChoice,
                    })
                  }
                />
              )}
              {deniedRecipe && <p role="status">Choose an allowed environment for a new worker.</p>}
              {!recipes && !draft.environment && (
                <>
                  <AgentOptions node={node} value={draft.choice} onChange={(choice) => update({ choice })} />
                  <label>
                    Worker folder
                    <select
                      aria-label="Worker folder"
                      className="w-input"
                      value={draft.checkout || ""}
                      onChange={(e) => update({ checkout: e.target.value })}
                    >
                      <option value="">Private scratch</option>
                      {group?.workspaces
                        .filter((w) => w.node === node && host?.checkouts?.[w.id])
                        .map((w) => (
                          <option key={w.id} value={w.id}>
                            Isolated worktree · {w.path}
                          </option>
                        ))}
                    </select>
                  </label>
                </>
              )}
              <label>
                {"Worker role "}
                <input
                  aria-label="Worker role"
                  className="w-input"
                  value={draft.role || ""}
                  placeholder="Use the objective"
                  maxLength={100}
                  onChange={(e) => update({ role: e.target.value })}
                />
              </label>
            </>
          )}
          {isBusy && <p role="status">This agent is busy. Wait for the current turn or ask a follow-up.</p>}
          <label>
            Objective
            <textarea
              aria-label="Assignment objective"
              className="w-input"
              placeholder="What should this agent do?"
              rows={3}
              value={draft.objective}
              onChange={(e) => update({ objective: e.target.value })}
            />
          </label>
          <label>
            Expected result
            <input
              className="w-input"
              placeholder="A report, a recorded check, a decision…"
              value={draft.acceptance}
              onChange={(e) => update({ acceptance: e.target.value })}
            />
          </label>
          <label>
            Additional workers
            <select
              className="w-input"
              aria-label="Additional workers"
              value={draft.slots}
              onChange={(e) => update({ slots: Number(e.target.value) })}
            >
              {[0, 1, 2, 3].map((n) => (
                <option
                  key={n}
                  value={n}
                  disabled={n >= allowance || (!!n && (!caps?.spawn || budget?.may_reserve_slots === false))}
                >
                  {n || "None"}
                </option>
              ))}
            </select>
            <span className="task-sub">
              {budget
                ? allowance +
                  " of " +
                  budget.limit +
                  " slots available. This job uses " +
                  (draft.slots + 1) +
                  "."
                : "Checking delegation allowance…"}
            </span>
          </label>
          {denied && <p role="alert">The Manager does not allow work on this machine.</p>}
          {budget && allowance <= draft.slots && (
            <p role="status">
              {budget.limit === 0
                ? "No delegation is allowed for this conversation."
                : allowance === 0
                  ? "All delegation slots are in use. Wait for a worker or reduce reservations."
                  : "Choose fewer additional workers."}{" "}
              <button type="button" className="w-btn w-btn-xs" onClick={team.refresh}>
                Refresh slots
              </button>
            </p>
          )}
          {destination && (
            <p className="direct-summary">
              {sourceName} <ArrowRight size={14} /> {destination}
              <br />
              Starts work and returns the report to {sourceName}.
            </p>
          )}
          {(!enabled || (caps && !(worker ? caps.spawn : caps.assign))) && (
            <p role="alert">The requesting agent or host does not allow this assignment.</p>
          )}
          <button disabled={!canAssign || busy} className="w-btn w-btn-primary" onClick={send}>
            Assign work
          </button>
        </>
      )}
      {(team.error || error) && <p role="alert">{error || team.error}</p>}
    </div>
  );
}
