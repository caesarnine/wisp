import { useState, useRef, useEffect } from "react";
import { ArrowRight, ChevronRight, Inbox, Send, X } from "lucide-react";
import { useStore } from "../store";
import { formatBytes } from "../api";
import { useLaunch } from "./Launch";
import { AgentOptions, emptyChoice, resolveChoice, useChoice } from "./WorkspacePicker";
import { approvalLabel, modelLabel } from "./ModelFields";
import type { SessionSummary } from "../types";
import { validAddress } from "./model";
import { useWork } from "./context";
import { contact, outgoingReceipt, type ContactReceipt } from "./messages";
import { useBackLayer } from "./back";
import { sameContent, uniqueId, type DraftAddress, type DraftBuffer } from "./drafts";
import { remember, stored, type ChangeFile } from "./delivery";
import { useCurrentView } from "./useCurrentView";

export function AgentActivity({ agents, compact = false }: { agents: SessionSummary[]; compact?: boolean }) {
  const counts = { waiting: 0, failed: 0, running: 0, idle: 0 };
  for (const agent of agents) {
    if (agent.pending_approvals || agent.state === "waiting_approval") counts.waiting++;
    else if (agent.state === "failed") counts.failed++;
    else if (agent.state === "running") counts.running++;
    else counts.idle++;
  }
  const parts = Object.entries(counts).filter(([name, n]) => n && name !== "idle");
  if (!compact && !parts.length) return null;
  const summary = parts.map(([name, n]) => n + " " + name).join(" · ") || agents.length + " agents";
  return (
    <span className="agent-activity" data-attention={!!counts.waiting || !!counts.failed} title={summary}>
      {compact ? (parts.length ? parts[0][1] + " " + parts[0][0] : agents.length + " agents") : summary}
    </span>
  );
}

export function InboxSettings({ session: s }: { session: SessionSummary }) {
  const { machines, refresh, readOnly } = useWork();
  const { transport } = useStore();
  const [busy, wait] = useState(false);
  const [error, fail] = useState("");
  const [expanded, setExpanded] = useState<HTMLDetailsElement | null>(null);
  useEffect(() => {
    if (!expanded) return;
    // Checkout summaries and the lazy team panel can arrive after the user
    // opens the inbox. Keep it in view only until their next interaction.
    const pane = expanded.closest(".w-task-panel");
    const observer = new ResizeObserver(() => {
      if (expanded.open && expanded.isConnected) expanded.scrollIntoView({ block: "nearest" });
    });
    observer.observe(expanded);
    if (pane) for (const section of pane.children) observer.observe(section);
    const stop = () => observer.disconnect();
    const events = ["pointerdown", "wheel", "keydown", "touchmove"];
    for (const type of events) window.addEventListener(type, stop, { passive: true, once: true });
    return () => {
      stop();
      for (const type of events) window.removeEventListener(type, stop);
    };
  }, [expanded]);
  const host = machines.get(s.owner_node);
  if ((host?.work_version || 0) < 12) return null;
  const restricted = host?.restricted_inboxes?.includes(s.session_id) || false;
  const allowed = !readOnly(s.owner_node) && host?.access?.manage !== false;
  async function change() {
    wait(true);
    fail("");
    try {
      await transport.work(s.owner_node, {
        op: "inbox_policy",
        session_id: s.session_id,
        generation: s.generation,
        expected: restricted,
        replies_only: !restricted,
      });
    } catch (e) {
      fail((e as Error).message + " Check the current setting before retrying.");
    } finally {
      await refresh(s.owner_node);
      wait(false);
    }
  }
  return (
    <details
      className="inbox-settings"
      onToggle={(e) => setExpanded(e.currentTarget.open ? e.currentTarget : null)}
    >
      <summary>
        <Inbox size={15} /> Agent inbox{" "}
        <span role="status">{busy ? "Saving…" : restricted ? "Replies only" : "Open"}</span>
        <ChevronRight size={15} />
      </summary>
      <strong>
        {s.title} · {s.owner_name}
      </strong>
      <label className="w-work-check">
        <input
          type="checkbox"
          checked={busy ? !restricted : restricted}
          disabled={!allowed || busy}
          onChange={() => void change()}
        />{" "}
        Replies only
      </label>
      <p>
        Each outgoing message allows one text reply from that agent on that machine for up to 24 hours. New
        requests, files and interrupts are blocked.
      </p>
      <p className="w-muted">
        Applies to future agent messages. Your prompts, pending work and CLI permissions stay the same.
      </p>
      {!allowed && <p className="w-muted">Managing an inbox requires machine management access.</p>}
      {error && <p role="alert">{error}</p>}
    </details>
  );
}

type Pending = { id: string; address: Extract<DraftAddress, { type: "session" }>; version: number };
type Preview = {
  path: string;
  branch?: string;
  head?: string;
  is_git: boolean;
  files: ChangeFile[];
  has_bundle: boolean;
  has_index: boolean;
  confirmation: string;
  bytes: number;
  revision: string;
};

function cryptoNonce() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join(
    ""
  );
}

export function useAddress(buffer: DraftBuffer, recipient?: SessionSummary) {
  const { activeSession, sessions, peers, transport, showToast, selectSession, settings, getPeerDrivers } =
    useStore();
  const source = recipient || activeSession;
  const { machines, readOnly, errors } = useWork();
  const sid = source?.session_id || "";
  const key = "wisp.route." + buffer.node + "." + sid;
  const live = useCurrentView(key);
  const [fallback, setFallback] = useState<DraftAddress>();
  const [pending, setPending] = useState(() => stored<Pending | undefined>(key, undefined));
  const [sending, setSending] = useState(false);
  const [preview, review] = useState("");
  const [failure, fail] = useState("");
  const reviewedDraft = useRef<ReturnType<DraftBuffer["snapshot"]>["value"] | undefined>(undefined);
  const snapshot = buffer.snapshot();
  const value = snapshot.value;
  const host = machines.get(buffer.node);
  const modern = (host?.work_version || 0) >= 12;
  const address = pending?.address || value.address || fallback;
  const agent = address?.type === "session" ? sessions.get(address.session) : undefined;
  const to = address && machines.get(address.node);
  const worker = address?.type === "spawn" ? address.worker : undefined;
  const selected = useChoice(address?.node || "", worker || emptyChoice);
  const launch = useLaunch("worker." + buffer.node + "." + sid, (_, revision) => {
    if (revision != null) clear(revision);
  });
  const restricted = !!agent && to?.restricted_inboxes?.includes(agent.session_id);
  const fromAgent = !!(address?.type === "session" && address.from_agent);
  const include = fromAgent && address?.type === "session" && address.patch;
  const unavailable =
    address &&
    (errors.has(address.node) ||
      !to ||
      readOnly(address.node) ||
      to.access?.prompt === false ||
      (address.type === "session" &&
        (!agent || agent.owner_node !== address.node || agent.generation !== address.generation)));
  const renamed =
    address?.type === "session" &&
    address.address &&
    (!host?.addresses || !validAddress(address.session, address.address, to));
  const warning = renamed
    ? "This name or lead changed. Clear the route and select the recipient again."
    : unavailable
      ? "Destination changed or unavailable. Check the agent and machine."
      : address?.type === "spawn" && ((host?.work_version || 0) < 13 || (to?.work_version || 0) < 13)
        ? "Update both machines to start a worker with a shared receipt."
        : address?.type === "spawn" &&
            (!worker || !selected.agent || to?.access?.spawn === false || selected.mode !== worker.mode)
          ? "Choose an available agent and approval mode on this machine. Starting a worker requires spawn access."
          : restricted && fromAgent
            ? "This agent only accepts replies. You can ask as yourself."
            : include &&
                (!modern ||
                  (to?.work_version || 0) < 12 ||
                  host?.access?.workspace === false ||
                  to?.access?.workspace === false)
              ? "Sharing requires updated hosts with workspace access."
              : undefined;
  function edit(next?: DraftAddress) {
    if (pending || sending || launch.pending) return;
    if (next?.type === "spawn" && (host?.work_version || 0) >= 13) {
      const choice = next.worker || emptyChoice;
      const { agent, mode } = resolveChoice(
        next.node,
        choice,
        getPeerDrivers(next.node),
        machines.get(next.node)?.default_permission_mode || settings.default_permission_mode
      );
      next = {
        ...next,
        worker: {
          ...choice,
          driver: agent?.name || choice.driver,
          mode,
          nonce: next.worker?.nonce || cryptoNonce(),
        },
      };
    }
    review("");
    fail("");
    if (modern) buffer.edit({ address: next });
    else setFallback(next);
  }
  function rememberPending(next?: Pending) {
    remember(key, next);
    if (live.current) setPending(next);
  }
  function clear(version: number) {
    const state = buffer.snapshot();
    if (state.value.version === version && (!state.dirty || !modern) && !state.conflict) {
      if (buffer.edit({ text: "", comments: [], address: undefined })) void buffer.flush();
    }
    if (live.current) {
      setFallback(undefined);
      review("");
    }
  }
  function receipt(request: Pending, agent: SessionSummary | undefined, result: ContactReceipt) {
    if (["acked", "accepted", "queued"].includes(result.status)) {
      rememberPending(undefined);
      if (request.address.from_agent && modern) {
        // The host cleared only the submitted revision. An edit from
        // another device while the message was in flight wins.
        void buffer.refresh();
      } else clear(request.version);
      const label =
        result.status === "queued"
          ? "Queued for "
          : result.status === "acked"
            ? "Delivered to the inbox of "
            : "Sent to ";
      if (agent) {
        showToast(label + agent.title + " · " + agent.owner_name, {
          label: "Open",
          onClick: () => selectSession(agent.session_id),
        });
      } else showToast(result.status === "queued" ? "Message queued." : "Message delivered to the agent’s inbox.");
    } else if (["failed", "expired", "canceled"].includes(result.status)) {
      rememberPending(undefined);
      fail(result.message || "Delivery " + result.status + ". Check the recipient.");
    } else fail("Delivery unconfirmed. Check the conversation before sending again.");
  }
  async function inspect() {
    if (!pending || !source || sending) return;
    if (!pending.address.from_agent && !agent) {
      fail("Reconnect to the recipient’s machine to check delivery.");
      return;
    }
    fail("");
    setSending(true);
    try {
      receipt(
        pending,
        agent,
        pending.address.from_agent
          ? await outgoingReceipt(transport, source, pending.id)
          : await contact(transport, agent!, undefined, pending.id)
      );
    } catch (e) {
      fail((e as Error).message);
    } finally {
      setSending(false);
    }
  }
  async function send(text: string, approval?: string) {
    if (!address || !source || sending || pending || warning) return;
    if (include && !approval) {
      reviewedDraft.current = value;
      review(text);
      return;
    }
    if (
      approval &&
      (!include || preview !== text || !reviewedDraft.current || !sameContent(reviewedDraft.current, value))
    ) {
      review("");
      fail("Review the current message first.");
      return;
    }
    fail("");
    setSending(true);
    try {
      if (!(await buffer.flush()) || !sameContent(value, buffer.snapshot().value) || buffer.snapshot().conflict)
        throw Error("Draft changed. Check the latest version before sending.");
      const version = buffer.snapshot().value.version;
      if (address.type === "spawn") {
        if (!worker || !selected.agent || !version)
          throw Error("Confirm a worker and sync this draft before sending.");
        await launch.launch(
          address.node,
          {
            title: text.slice(0, 64),
            driver: selected.agent.name,
            model: worker.model || null,
            effort: worker.effort || null,
            permission_mode: selected.mode,
            folders: [],
            thread_id: source.thread_id,
            parent_session_id: sid,
            prompt: text,
          },
          { id: worker.nonce + "_" + version, version }
        );
      } else if (agent) {
        const request = {
          id: modern ? "address_" + sid + "_" + source.generation + "_" + version : uniqueId(),
          address,
          version,
        };
        const legacy = fromAgent ? !modern : (to?.work_version || 0) < 2;
        if (legacy) {
          if (approval) throw Error("Update both hosts to attach changes.");
          if (fromAgent)
            await transport.sendEnvelope({
              from_session_id: sid,
              to_session_id: agent.session_id,
              body: text,
              attach_workspace: false,
              priority: "normal",
            });
          else await transport.sendPrompt(agent.session_id, text, "follow_up", []);
          clear(version);
          showToast("Submitted to " + agent.title + ". Check the conversation for delivery.");
        } else {
          rememberPending(request);
          const result = await contact(transport, agent, fromAgent ? source : undefined, request.id, {
            text,
            address: address.address,
            revision: approval,
            version,
          });
          receipt(request, agent, result);
        }
      }
    } catch (e) {
      fail((e as Error).message);
    } finally {
      review("");
      setSending(false);
    }
  }
  return {
    address,
    agent,
    source,
    to,
    host,
    include,
    fromAgent,
    singleReply: host?.restricted_inboxes?.includes(sid),
    modern,
    edit,
    send,
    inspect,
    sending,
    pending,
    selected,
    launch,
    failure,
    warning,
    transferable: !value.attachments.length && !value.comments.length && !include,
    preview,
    review,
    name: address && peers.get(address.node)?.label,
    unlock: () => {
      rememberPending(undefined);
      fail("");
      buffer.edit({ text: value.text });
    },
  };
}
type Route = ReturnType<typeof useAddress>;

export function AddressBar({ route: r }: { route: Route }) {
  const { address: a, source, agent, edit } = r;
  const { open } = useWork();
  if (r.launch.pending) return <div className="address-bar">{r.launch.notice}</div>;
  if (!a || !source) return null;
  const locked = !!r.pending || r.sending;
  const sender = r.host?.agent_names?.[source.session_id] || source.title;
  return (
    <div className="address-bar">
      <div className="address-line">
        <span className="truncate">
          {a.type === "session" && a.address && <strong>@{a.address.name} · </strong>}
          {a.type === "spawn" ? "Start linked agent" : agent?.title || "Unavailable agent"} ·{" "}
          {r.name || r.to?.name || "Unknown host"}
        </span>
        <button
          type="button"
          className="nav-icon"
          disabled={locked}
          onClick={() => edit()}
          aria-label="Clear route"
        >
          <X size={15} />
        </button>
      </div>
      {a.type === "spawn" && a.worker && (
        <details className="worker-preview">
          <summary>
            Scratch · {r.selected.agent?.name || "Choose agent"} ·{" "}
            {modelLabel(r.selected.agent, a.worker.model)} · {approvalLabel(a.worker.driver, r.selected.mode)}
          </summary>
          <p>Starts a new worker under {source.title}. It gets your message and its own scratch folder.</p>
          <fieldset disabled={locked}>
            <AgentOptions
              node={a.node}
              value={a.worker}
              onChange={(choice) => edit({ ...a, worker: { ...choice, nonce: a.worker!.nonce } })}
            />
          </fieldset>
        </details>
      )}
      {a.type === "session" && (
        <>
          <div className="address-from">
            <span>From</span>
            <button
              type="button"
              aria-label="Send as me"
              disabled={locked}
              aria-pressed={!a.from_agent}
              onClick={() => edit({ ...a, from_agent: false, patch: false })}
            >
              Me
            </button>
            <button
              type="button"
              aria-label={"Send as " + sender}
              disabled={locked}
              aria-pressed={a.from_agent}
              onClick={() => edit({ ...a, from_agent: true })}
            >
              <span className="truncate">{sender}</span>
            </button>
            {a.from_agent && r.modern && (
              <label className="w-work-check">
                <input
                  type="checkbox"
                  disabled={locked}
                  checked={a.patch}
                  onChange={(e) => edit({ ...a, patch: e.target.checked })}
                />
                Include changes
              </label>
            )}
          </div>
          {agent && (r.host?.work_version || 0) >= 13 && !locked && !r.warning && (
            <button
              type="button"
              className="w-btn w-btn-xs"
              disabled={!r.transferable}
              title={
                r.transferable
                  ? "Turn this message into a tracked assignment"
                  : "Assignments accept text only. Remove attachments, changes and comments first."
              }
              onClick={() =>
                open({
                  kind: "direct",
                  id: source.session_id,
                  target: agent.session_id,
                  scope: a.address?.scope,
                })
              }
            >
              Assign work…
            </button>
          )}
          <span className="w-muted">
            {a.from_agent
              ? a.patch
                ? "Review files before sending."
                : "Text only. Replies come back here."
              : "Continues the recipient’s conversation."}
            {a.from_agent && r.singleReply && " One text reply is allowed within 24 hours."}
          </span>
        </>
      )}
      {(r.warning || r.failure) && <div role="alert">{r.warning || r.failure}</div>}
      {r.pending && !r.sending && (
        <div className="address-pending">
          <span>Delivery unconfirmed</span>
          <button className="w-btn" type="button" onClick={r.inspect}>
            Check status
          </button>
          <button className="w-btn" type="button" onClick={r.unlock}>
            Edit a copy
          </button>
        </div>
      )}
      {r.preview && agent && <ReviewAttachment route={r} source={source} target={agent} />}
    </div>
  );
}

function ReviewAttachment({
  route: r,
  source,
  target,
}: {
  route: Route;
  source: SessionSummary;
  target: SessionSummary;
}) {
  const { transport } = useStore();
  const { open } = useWork();
  const [data, save] = useState<Preview>();
  const [error, fail] = useState("");
  const [page, more] = useState(100);
  const [retry, load] = useState(0);
  const ref = useRef<HTMLDialogElement>(null);
  useBackLayer(
    true,
    () => {
      if (!r.sending) r.review("");
    },
    5
  );
  useEffect(() => {
    const el = ref.current!;
    el.showModal();
    return () => el.close();
  }, []);
  useEffect(() => {
    let live = true;
    save(undefined);
    fail("");
    transport
      .work<Preview>(source.owner_node, { op: "attachment_preview", session_id: source.session_id })
      .then((result) => {
        if (live) save(result);
      })
      .catch((e) => {
        if (live) fail(e.message);
      });
    return () => {
      live = false;
    };
  }, [transport, source.owner_node, source.session_id, retry]);
  const files = data?.files || [],
    newFiles = files.filter((f) => f.untracked).length;
  return (
    <dialog
      ref={ref}
      aria-label="Review shared changes"
      className="w-work-dialog share-patch"
      onCancel={(e) => {
        if (r.sending) e.preventDefault();
        else r.review("");
      }}
    >
      <header>
        <h2>Review shared changes</h2>
        <button
          type="button"
          className="nav-icon"
          disabled={r.sending}
          onClick={() => r.review("")}
          aria-label="Cancel sharing"
        >
          <X size={16} />
        </button>
      </header>
      <div className="w-work-body">
        <div className="exchange-pair">
          <strong>
            {source.title}
            <span className="task-sub">{source.owner_name}</span>
          </strong>
          <ArrowRight size={16} />
          <strong>
            {target.title}
            <span className="task-sub">{target.owner_name}</span>
          </strong>
        </div>
        <blockquote className="agent-quote">{r.preview}</blockquote>
        {data ? (
          <>
            <section>
              <strong>
                {data.branch || (data.is_git ? "Detached HEAD" : "Folder snapshot")} {data.head?.slice(0, 9)}
              </strong>
              <p className="task-sub">{data.path}</p>
              <p>
                {data.is_git
                  ? "Includes all changes and untracked files. Ignored files stay behind."
                  : "Includes the listed files in the folder snapshot."}{" "}
                {data.has_bundle && "Unpushed commits are included."} {data.has_index && "Staging is preserved."}
              </p>
              <p>The original stays in place. The receiving host will try to create a separate checkout.</p>
            </section>
            <section>
              <strong>
                {files.length} {files.length === 1 ? "file" : "files"} · {newFiles} untracked ·{" "}
                {formatBytes(data.bytes)}
              </strong>
              {files.slice(0, page).map((f) => (
                <div className="shared-file" key={f.path}>
                  <code>{f.path}</code>
                  <span className="w-muted">
                    {f.untracked ? "New" : f.staged ? (f.unstaged ? "Partly staged" : "Staged") : f.status}
                  </span>
                </div>
              ))}
              {files.length > page && (
                <button className="w-btn" type="button" onClick={() => more((p) => p + 100)}>
                  Show more
                </button>
              )}
            </section>
            <button
              type="button"
              disabled={r.sending}
              className="w-btn"
              onClick={() => {
                r.review("");
                open({ kind: "continue", id: source.session_id, mode: "copy" });
              }}
            >
              Choose files for a new agent
            </button>
          </>
        ) : error ? (
          <div role="alert">
            {error}{" "}
            <button className="w-btn" type="button" onClick={() => load((n) => n + 1)}>
              Retry
            </button>
          </div>
        ) : (
          <p role="status">Checking the working tree…</p>
        )}
        {r.warning && <p role="alert">{r.warning}</p>}
      </div>
      <div className="dialog-actions">
        <button className="w-btn" type="button" disabled={r.sending} onClick={() => r.review("")}>
          Back
        </button>
        <button
          className="w-btn w-btn-primary"
          type="button"
          disabled={!!r.warning || r.sending || !data}
          onClick={() => r.send(r.preview, data?.confirmation)}
        >
          <Send size={15} />
          {r.sending ? "Sending…" : "Send message & changes"}
        </button>
      </div>
    </dialog>
  );
}
