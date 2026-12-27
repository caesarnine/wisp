import { useEffect, useMemo, useState } from "react";
import {
  ArrowUpRight,
  Check,
  ChevronRight,
  CircleCheck,
  Ellipsis,
  GitFork,
  House,
  Inbox,
  LoaderCircle,
  Monitor,
  PanelLeft,
  Plus,
  Search,
  SquarePen,
  Users,
} from "lucide-react";
import { useStore } from "../store";
import { deviceState } from "../utils/storage";
import { Composer } from "../components/Composer";
import { Sidebar } from "../components/Sidebar";
import { WispLogo } from "../components/Icons";
import { useLead } from "./Leads";
import { Portrait, managerRole } from "./Manager";
import { useRecipients } from "./recipients";
import { useWork } from "./context";
import { Coverage, DecisionForm } from "./Reports";
import { useOpenAttention } from "./Navigation";
import { Settings } from "./Settings";
import type { Attention } from "./model";
import { participantName, responsibility, summarize } from "./briefing";
import { reportOwner, type AssignmentRow } from "./assignments";

function Stamp({ at }: { at: number }) {
  const { nowMs } = useStore();
  const min = (nowMs - at) / 60000;
  const date = new Date(at);
  return (
    <time dateTime={date.toISOString()} title={date.toLocaleString()}>
      {min < -1 || min > 1440
        ? date.toLocaleDateString(undefined, { month: "short", day: "numeric" })
        : min < 1
          ? "Now"
          : min < 60
            ? Math.floor(min) + "m"
            : Math.floor(min / 60) + "h"}
    </time>
  );
}

function FailureActions({ item }: { item: Attention }) {
  const { transport, showToast } = useStore();
  const { machines, errors, refresh, open, readOnly } = useWork();
  const [busy, wait] = useState(false);
  const [error, fail] = useState("");
  const visit = useOpenAttention();
  const { session, workspace, acknowledgment: ack } = item;
  const node = workspace?.node || session.owner_node;
  const machine = machines.get(node);
  const editable = !errors.has(node) && !readOnly(node) && session.owner_node === node;
  async function acknowledge() {
    if (!ack || busy) return;
    wait(true);
    fail("");
    try {
      await transport.work(node, {
        op: "acknowledge",
        session_id: session.session_id,
        checkout_id: workspace?.id,
        key: ack.key,
        expected: ack.revision,
        acknowledged: !ack.acknowledged,
      });
      showToast(ack.acknowledged ? "Reopened" : "Acknowledged · Original result kept");
    } catch (err) {
      fail((err as Error).message);
    } finally {
      await refresh(node);
      wait(false);
    }
  }
  return (
    <div className="inline-decision">
      <button className="w-btn w-btn-sm" onClick={() => visit(item)}>
        {item.source === "command" ? "Review check" : item.source === "ci" ? "Review CI" : "Investigate"}
        <ArrowUpRight size={14} />
      </button>
      {ack && editable && machine?.access?.manage && (
        <button className="w-btn w-btn-ghost" onClick={acknowledge} disabled={busy}>
          {ack.acknowledged ? "Reopen" : "Acknowledge"}
        </button>
      )}
      {!ack?.acknowledged && editable && (machine?.work_version || 0) >= 13 && (
        <button
          className="w-btn w-btn-ghost"
          onClick={() => open({ kind: "direct", id: session.session_id })}
        >
          Delegate
        </button>
      )}
      {error && <p role="alert">{error}</p>}
    </div>
  );
}

export function AttentionRow({ item }: { item: Attention }) {
  const { machines, assignments } = useWork();
  const jump = useOpenAttention();
  const { session, group, report } = item;
  const byId = useMemo(() => new Map(assignments.map((a) => [a.id, a])), [assignments]);
  const manager = report && responsibility(report, byId, machines);
  const owner = report ? reportOwner(report) : undefined;
  const name = owner
    ? participantName(owner, machines)
    : machines.get(session.owner_node)?.agent_names?.[session.session_id] || session.title;
  const label = manager?.label || group.task.project || group.task.title;
  const host = owner ? machines.get(owner.node)?.name || owner.node.slice(0, 8) : session.owner_name;
  const title = item.execution
    ? item.execution.name
    : item.kind === "approval"
      ? "Permission requested"
      : item.kind === "failure"
        ? item.source === "ci"
          ? "CI"
          : item.source === "command"
            ? "Check failed"
            : "Interrupted or failed"
        : "";
  return (
    <article className="action-row" data-kind={item.kind} data-id={item.id}>
      <button className="action-detail" onClick={() => jump(item)}>
        <span className="action-line">
          <Portrait index={manager?.avatar ?? 2} size={20} />
          <strong>{label}</strong>
          <span className="action-source">{[label !== name && name, host].filter(Boolean).join(" · ")}</span>
          <Stamp at={item.at} />
        </span>
        <span className="action-title">
          {title && <span>{title} · </span>}
          {item.title}
        </span>
      </button>
      {report ? (
        <DecisionForm key={report.id + ":" + report.report.version} job={report} inline />
      ) : item.kind === "failure" || item.acknowledgment ? (
        <FailureActions item={item} />
      ) : (
        <button className="w-btn w-btn-sm" onClick={() => jump(item)}>
          {item.kind === "approval" ? "Review request" : "Open"}
          <ArrowUpRight size={14} />
        </button>
      )}
    </article>
  );
}

function Result({ job }: { job: AssignmentRow }) {
  const { open, machines, assignments } = useWork();
  const manager = responsibility(job, new Map(assignments.map((a) => [a.id, a])), machines);
  const owner = reportOwner(job);
  const evidence = job.report.evidence;
  return (
    <button className="activity-row" onClick={() => open({ kind: "report", id: job.id })}>
      <CircleCheck size={17} />
      <span>
        <strong>
          {[manager.label, participantName(owner, machines), job.role || job.objective]
            .filter((n, i, a) => a.indexOf(n) === i)
            .join(" · ")}
        </strong>
        <small>{job.report.summary || job.objective}</small>
        <small>
          {evidence.length
            ? evidence.filter((r) => r.exit_code === 0).length +
              " of " +
              evidence.length +
              " recorded checks passed"
            : "Agent report · no recorded checks"}
        </small>
      </span>
      <Stamp at={job.report.updated_at_ms} />
      <ChevronRight size={16} />
    </button>
  );
}
function Block({
  label,
  count,
  children,
  limit = 3,
}: {
  label: string;
  count: number;
  children: React.ReactNode[];
  limit?: number;
}) {
  const [all, show] = useState(false);
  if (!count) return null;
  return (
    <section className="home-block" aria-label={label}>
      <h2>
        {label} <span>{count}</span>
        {count > limit && (
          <button className="w-btn w-btn-ghost w-btn-xs" onClick={() => show(!all)}>
            {all ? "Show less" : "Show all"}
          </button>
        )}
      </h2>
      {all ? children : children.slice(0, limit)}
    </section>
  );
}

function ManagerShortcuts() {
  const { leads } = useRecipients(undefined, false);
  const { selectSession } = useStore();
  const { machines, errors } = useWork();
  if (!leads.length) return null;
  const names = new Map<string, number>();
  for (const lead of leads) {
    const name = lead.address?.name || lead.session.title;
    names.set(name, (names.get(name) || 0) + 1);
  }
  return (
    <nav className="quick-managers" aria-label="Open a Manager">
      {leads.map(({ session: s, key, address }) => {
        const host = machines.get(s.owner_node);
        const role = managerRole(host, s);
        const name = address?.name || s.title;
        return (
          <button
            key={key}
            title={name + " · " + (host?.name || s.owner_name)}
            onClick={() => void selectSession(s.session_id)}
          >
            <Portrait index={role?.settings?.avatar ?? (role?.personal ? 0 : 1)} size={22} />
            <span>
              {name}
              {(names.get(name) || 0) > 1 && " · " + (host?.name || s.owner_name)}
              {errors.has(s.owner_node) && " · Offline"}
            </span>
          </button>
        );
      })}
    </nav>
  );
}

function readVisit() {
  try {
    const loaded = JSON.parse(deviceState.getItem("wisp.home.visits") || "{}");
    if (loaded && typeof loaded === "object" && !Array.isArray(loaded))
      return loaded as Record<string, number>;
  } catch {
    /* An older visit cannot suppress an action. */
  }
  return {};
}

export function Home({ mobile = false }: { mobile?: boolean }) {
  const {
    hostPeers,
    sidebarCollapsed,
    setSidebarCollapsed,
    sessionsLoaded,
    selectSession,
    setPaletteOpen,
    setConnectModal,
    filterQuery,
    setFilterQuery,
  } = useStore();
  const {
    machines,
    attention,
    acknowledged,
    matching,
    groups,
    assignments,
    page,
    navigate,
    errors,
    open,
    readOnly,
    start,
    launchHosts,
  } = useWork();
  const personal = useLead();
  const inbox = page === "inbox";
  const [since] = useState(readVisit);
  const [allUpdates, setAllUpdates] = useState(false);
  const { recent, seen, working } = useMemo(
    () => summarize(groups, assignments, attention, machines, since),
    [groups, assignments, attention, machines, since]
  );
  useEffect(() => {
    if (inbox || !sessionsLoaded) return;
    function record() {
      if (document.visibilityState !== "visible") return;
      const last = readVisit();
      let changed = false;
      for (const [node, at] of seen)
        if (!errors.has(node) && machines.has(node) && at > (last[node] || 0)) {
          last[node] = at;
          changed = true;
        }
      if (changed) deviceState.setItem("wisp.home.visits", JSON.stringify(last));
    }
    record();
    document.addEventListener("visibilitychange", record);
    return () => document.removeEventListener("visibilitychange", record);
  }, [seen, sessionsLoaded, inbox, errors, machines]);
  const list = inbox ? matching : attention;
  const needs = list.filter((a) => a.kind !== "result" && a.kind !== "review");
  const updates = list.filter((a) => a.kind === "result").reverse();
  const reviews = list.filter((item) => item.kind === "review").reverse();
  const closed = inbox
    ? assignments
        .filter(
          (a) =>
            a.decision?.resolved &&
            (!filterQuery ||
              [a.role, a.objective, a.report.summary]
                .join(" ")
                .toLowerCase()
                .includes(filterQuery.toLowerCase()))
        )
        .sort((a, b) => b.decision!.at_ms - a.decision!.at_ms)
    : [];
  const dismissed = acknowledged.filter(
    (a) =>
      !filterQuery || [a.title, a.session.title].join(" ").toLowerCase().includes(filterQuery.toLowerCase())
  );
  const empty = sessionsLoaded && !groups.size && !assignments.length && !needs.length;
  const waiting = !sessionsLoaded || assignments.some((a) => a.checkingDecision);
  const ready =
    personal.session &&
    !personal.state &&
    !readOnly(personal.node) &&
    personal.machine?.access?.prompt !== false;
  const online = hostPeers.filter((p) => (p.is_local || p.online) && !errors.has(p.endpoint_id)).length;
  const newManager = () => open({ kind: "manager" });
  const prioritizeActions = mobile && (needs.length > 0 || reviews.length > 0);
  const digest = !inbox && !empty && (
    <div className="digest">
      <h2>{Object.keys(since).length ? "Since your last visit" : "Latest across projects"}</h2>
      {recent.slice(0, allUpdates ? recent.length : 2).map((row) => (
        <button
          key={row.job || row.session}
          onClick={() => (row.job ? open({ kind: "report", id: row.job }) : void selectSession(row.session!))}
        >
          <strong>{row.label}</strong> {row.summary}
        </button>
      ))}
      {recent.length > 2 && (
        <button
          className="more-updates"
          aria-expanded={allUpdates}
          onClick={() => setAllUpdates(!allUpdates)}
        >
          {allUpdates ? "Show less" : "Show " + (recent.length - 2) + " more"}
        </button>
      )}
      {!recent.length && !waiting && (
        <p>
          {needs.length + reviews.length
            ? needs.length +
              reviews.length +
              (needs.length + reviews.length === 1
                ? " item needs your attention."
                : " items need your attention.")
            : working.length
              ? "Work is in progress. No new results yet."
              : "No new results in the available conversations."}
        </p>
      )}
    </div>
  );
  return (
    <div className="home-page">
      <header className="page-head">
        {mobile ? (
          <WispLogo size={24} />
        ) : (
          sidebarCollapsed && (
            <button className="nav-icon" aria-label="Show sidebar" onClick={() => setSidebarCollapsed(false)}>
              <PanelLeft size={17} />
            </button>
          )
        )}
        <h1>{inbox ? "Inbox" : "Home"}</h1>
        {mobile && (
          <button className="nav-icon" aria-label="Search" onClick={() => setPaletteOpen(true)}>
            <Search size={18} />
          </button>
        )}
        {inbox ? (
          <button className="w-btn w-btn-ghost" onClick={() => open({ kind: "work" })}>
            <GitFork size={15} />
            Assignments
          </button>
        ) : (
          <button className="w-btn w-btn-ghost" onClick={() => open({ kind: "machines" })}>
            <Monitor size={15} />
            {online < hostPeers.length
              ? online + " of " + hostPeers.length + " online"
              : online + (online === 1 ? " machine" : " machines")}
          </button>
        )}
      </header>
      <div className="home-scroll" key={page}>
        <div className="home-content">
          <Coverage />
          {waiting && (
            <p className="w-muted" role="status">
              Checking machines and decisions…
            </p>
          )}
          {inbox && (
            <input
              type="search"
              className="w-input"
              placeholder="Search inbox"
              aria-label="Search inbox"
              value={filterQuery}
              onChange={(e) => setFilterQuery(e.target.value)}
            />
          )}
          {empty && !inbox ? (
            <div className="first-steps">
              <Portrait index={0} size={42} />
              <h2>
                {hostPeers.length ? "Who should manage your first project?" : "Connect your first machine"}
              </h2>
              <p>
                {hostPeers.length
                  ? "Give a Manager a name and a folder. It will keep its instructions and work across conversations."
                  : "Pair a computer where your agents and repositories live."}
              </p>
              <div className="inline-decision">
                {launchHosts.length ? (
                  <>
                    <button className="w-btn w-btn-primary" onClick={newManager}>
                      <Plus size={16} />
                      Create Manager
                    </button>
                    <button className="w-btn" onClick={() => start()}>
                      <SquarePen size={16} />
                      Start a task
                    </button>
                  </>
                ) : (
                  <button className="w-btn" onClick={() => open({ kind: "machines" })}>
                    Connect a machine
                  </button>
                )}
              </div>
              <button className="w-btn w-btn-ghost" onClick={() => setConnectModal({ tab: "agents" })}>
                Check installed agents <ChevronRight size={15} />
              </button>
            </div>
          ) : (
            <>
              {!inbox && mobile && <ManagerShortcuts />}
              {!prioritizeActions && digest}
              <Block label="Needs you" count={needs.length} limit={inbox ? 20 : 3}>
                {needs.map((a) => (
                  <AttentionRow key={a.kind + a.id} item={a} />
                ))}
              </Block>
              <Block label="Ready for review" count={reviews.length} limit={inbox ? 20 : 3}>
                {reviews.map((a) =>
                  a.report ? <Result key={a.id} job={a.report} /> : <AttentionRow key={a.id} item={a} />
                )}
              </Block>
              {inbox ? (
                <>
                  <Block label="Unread updates" count={updates.length} limit={10}>
                    {updates.map((a) => (
                      <AttentionRow key={a.id} item={a} />
                    ))}
                  </Block>
                  {(closed.length > 0 || dismissed.length > 0) && (
                    <details className="finished-inbox">
                      <summary>Resolved & reviewed · {closed.length + dismissed.length}</summary>
                      {dismissed.map((a) => (
                        <AttentionRow key={a.id} item={a} />
                      ))}
                      <Block label="Past decisions" count={closed.length} limit={10}>
                        {closed.map((a) => (
                          <button
                            className="activity-row"
                            key={a.id}
                            onClick={() => open({ kind: "report", id: a.id })}
                          >
                            <Check size={15} />
                            <span>
                              <strong>
                                {a.role} ·{" "}
                                {a.report.phase === "completed"
                                  ? "Reviewed"
                                  : a.decision?.delivery === "accepted"
                                    ? "Reply accepted"
                                    : "Resolved"}
                              </strong>
                              <small>{a.report.summary}</small>
                            </span>
                            <Stamp at={a.decision!.at_ms} />
                          </button>
                        ))}
                      </Block>
                    </details>
                  )}
                  {!waiting && !list.length && !reviews.length && (
                    <p className="blank-inbox">
                      <Check size={18} />
                      {filterQuery ? "No matches" : "No open items on connected machines"}
                    </p>
                  )}
                </>
              ) : (
                <>
                  {prioritizeActions && recent.length > 0 && digest}
                  <Block label="In progress" count={working.length} limit={4}>
                    {working.map(({ session: s, phase }) => (
                      <button
                        className="activity-row"
                        key={s.session_id}
                        onClick={() =>
                          phase
                            ? open({ kind: "execution", id: s.session_id })
                            : void selectSession(s.session_id)
                        }
                      >
                        <LoaderCircle size={16} className="w-spin" />
                        <span>
                          <strong>
                            {machines.get(s.owner_node)?.agent_names?.[s.session_id] || s.title}
                          </strong>
                          <small>
                            {machines.get(s.owner_node)?.name || s.owner_name} ·{" "}
                            {errors.has(s.owner_node) ? "Last known state" : phase || s.driver}
                          </small>
                        </span>
                        <ChevronRight size={16} />
                      </button>
                    ))}
                  </Block>
                  {updates.length > 0 && (
                    <button className="nav-link update-link" onClick={() => navigate("inbox")}>
                      <Inbox size={16} />
                      {updates.length} unread {updates.length === 1 ? "update" : "updates"}
                      <ChevronRight size={14} />
                    </button>
                  )}
                </>
              )}
            </>
          )}
        </div>
      </div>
      {!inbox && !empty && sessionsLoaded && (
        <div className="personal-dock">
          {ready && personal.session ? (
            <Composer key={personal.session.session_id} recipient={personal.session} mobile={mobile} />
          ) : (
            <div className="personal-actions">
              <button
                className="w-btn"
                onClick={() =>
                  personal.state === "Set up"
                    ? open({ kind: "manager", personal: true })
                    : open({ kind: "lead" })
                }
              >
                <Portrait size={18} />
                {personal.state === "Set up"
                  ? "Set up a personal Manager"
                  : (personal.name || "Personal Manager") + " · " + (personal.state || "Read only")}
              </button>
              <button className="w-btn w-btn-ghost" disabled={!launchHosts.length} onClick={() => start()}>
                <SquarePen size={15} />
                Start a task
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export function MobileLanding() {
  const { page, navigate, attention } = useWork();
  const count = attention.filter((a) => a.kind !== "result").length;
  return (
    <main className="phone-landing">
      {page === "managers" ? (
        <Sidebar mobile />
      ) : page === "more" ? (
        <div className="home-page">
          <header className="page-head">
            <h1>More</h1>
          </header>
          <div className="home-scroll">
            <Settings mobile />
          </div>
        </div>
      ) : (
        <Home mobile />
      )}
      <nav className="tab-bar" aria-label="Main">
        {(
          [
            ["home", "Home", House],
            ["managers", "Managers", Users],
            ["inbox", "Inbox", Inbox],
            ["more", "More", Ellipsis],
          ] as const
        ).map(([id, label, Icon]) => (
          <button key={id} aria-current={page === id ? "page" : undefined} onClick={() => navigate(id)}>
            <Icon size={20} />
            {label}
            {id === "inbox" && count > 0 && <span>{count}</span>}
          </button>
        ))}
      </nav>
    </main>
  );
}
