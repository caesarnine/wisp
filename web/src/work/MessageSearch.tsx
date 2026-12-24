import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ArrowLeft, ArrowRight, MessageSquare, Search, Send, X } from "lucide-react";
import { Excerpt, MessageText } from "./MessageText";
import { useStore } from "../store";
import { useWritingArea } from "./viewport";
import { tabState } from "../utils/storage";
import { useWork } from "./context";
import { useBackLayer } from "./back";
import { job } from "./model";
import { uniqueId } from "./drafts";
import {
  contact,
  messageKey,
  outgoingReceipt,
  type MessageHit,
  type MessageSearchPanel,
  type ContactReceipt,
  type SearchBatch as Batch,
} from "./messages";
import type { SessionSummary } from "../types";

type Cursor = [number, number];
const canSearch = (version?: number) => (version || 0) >= 12;
const identity = (hit: MessageHit) => hit.session_id + "." + hit.seq;
const date = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
});

export function useMessageJump(
  sid: string,
  blocks: { key: string }[],
  seek: (key: string) => (() => void) | undefined
) {
  const { jump, panel } = useWork();
  const key = jump?.hit.session_id === sid ? messageKey(jump.hit) : null;
  const found = key && blocks.some((b) => b.key === key) ? key : undefined;
  const applied = useRef<typeof jump>(undefined);
  const restore = useRef<(() => void) | undefined>(undefined);
  useLayoutEffect(() => {
    if (found && jump && applied.current !== jump) {
      applied.current = jump;
      restore.current = seek(found);
    }
    if (!jump && applied.current) {
      if (panel?.kind === "messages" && applied.current.origin === sid) restore.current?.();
      restore.current = undefined;
      applied.current = undefined;
    }
  }, [found, jump, seek, panel, sid]);
  return found;
}

export function SearchReturn({ found }: { found: boolean }) {
  const { jump, setJump, open, panel, readOnly, machines, errors, refresh } = useWork();
  const { selectSession, openWorkbench, activeSessionId, sessions } = useStore();
  const visible = !!jump && jump.hit.session_id === activeSessionId;
  const [attempt, retry] = useState(0);
  const [slow, showRetry] = useState(false);
  useEffect(() => {
    showRetry(false);
    if (!visible || found) return;
    const timer = window.setTimeout(() => showRetry(true), 3000);
    return () => clearTimeout(timer);
  }, [visible, found, jump, attempt]);
  function back(ask = false) {
    if (!jump) return;
    setJump(undefined);
    void selectSession(jump.origin);
    if (jump.tool && jump.origin) openWorkbench(jump.tool);
    open({ ...jump.panel, ask: ask ? jump.hit : undefined });
  }
  useBackLayer(visible && !panel, () => back());
  if (!visible || !jump) return null;
  const agent = sessions.get(jump.hit.author || jump.hit.session_id);
  return (
    <div className="search-return">
      <button className="w-btn w-btn-ghost" onClick={() => back()}>
        <ArrowLeft size={15} /> Results
      </button>
      {!found && slow ? (
        <button
          aria-label="Retry loading message"
          className="w-btn"
          onClick={() => {
            retry((n) => n + 1);
            void refresh(jump.hit.node);
            void selectSession(jump.hit.session_id);
          }}
        >
          Retry loading
        </button>
      ) : (
        <span role="status" className="truncate w-muted">
          {found ? jump.panel.query : "Locating message…"}
        </span>
      )}
      {found &&
        agent &&
        !readOnly(agent.owner_node) &&
        !errors.has(agent.owner_node) &&
        machines.get(agent.owner_node)?.access?.prompt !== false && (
          <button className="w-btn" onClick={() => back(true)}>
            Ask this agent
          </button>
        )}
      <button className="nav-icon" aria-label="Stay in this conversation" onClick={() => setJump(undefined)}>
        <X size={15} />
      </button>
    </div>
  );
}

export function MessageSearch({ panel }: { panel: MessageSearchPanel }) {
  const {
    transport,
    sessions,
    hostPeers,
    activeSessionId,
    selectSession,
    workbenchOpen,
    workbenchTab,
    closeWorkbench,
    setMobileNewSheetOpen,
    reloadControlPlane,
  } = useStore();
  const { groups, machines, errors, readOnly, open, setJump, refresh: refreshHost } = useWork();
  const [query, search] = useState(panel.query || "");
  const [host, pick] = useState(panel.host || "");
  const [retry, refresh] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const term = query.trim();
  const initial = useRef(panel.pages);
  const [batches, save] = useState<Map<string, Batch>>(new Map());
  const hosts = hostPeers.filter((p) => !host || p.endpoint_id === host);
  const offline = (p: (typeof hosts)[number]) => errors.has(p.endpoint_id) || (!p.is_local && !p.online);
  const available = hosts.filter((p) => !offline(p) && canSearch(machines.get(p.endpoint_id)?.work_version));
  const signature = JSON.stringify(available.map((p) => p.endpoint_id).sort());
  const version = useRef(0);
  const tooLong = new TextEncoder().encode(term).length > 256;
  const restore = useRef(panel.focus);
  const restoreAsk = useRef(!!panel.ask);
  const requestKey = JSON.stringify([term, host, signature, retry]);
  const [loaded, setLoaded] = useState("");
  async function load(node: string, token: number, before?: Cursor) {
    function merge(result: Partial<Batch>) {
      if (token !== version.current) return;
      save((old) => {
        const prev = old.get(node);
        return new Map(old).set(node, {
          ...prev,
          ...result,
          items: [...(prev?.items || []), ...(result.items || []).map((hit) => ({ ...hit, node }))],
        });
      });
    }
    merge({ busy: true, error: undefined });
    try {
      const batch = await transport.work<Batch>(node, { op: "search_messages", query: term, before });
      merge({ items: batch.items, before: batch.before, busy: false });
    } catch (e) {
      merge({ busy: false, error: (e as Error).message });
    }
  }
  useEffect(() => {
    const token = ++version.current;
    const nodes = JSON.parse(signature) as string[];
    const saved = new Map<string, Batch>();
    if (initial.current && panel.query === query && host === (panel.host || "") && !retry) {
      for (const node of nodes) {
        const batch = initial.current.get(node);
        if (batch && !batch.busy && !batch.error) saved.set(node, batch);
      }
    }
    save(saved);
    if (!term || tooLong) return;
    const timer = window.setTimeout(
      () => {
        initial.current = undefined;
        setLoaded(requestKey);
        for (const node of nodes) if (!saved.has(node)) void load(node, token);
      },
      saved.size ? 0 : 180
    );
    return () => {
      window.clearTimeout(timer);
      version.current++;
    };
  }, [requestKey, transport]);
  const pages = Array.from(batches.values());
  const busy = !!term && !tooLong && available.length > 0 && (loaded !== requestKey || pages.some((p) => p.busy));
  const candidates =
    loaded === requestKey
      ? pages
          .flatMap((batch) => batch.items)
          .filter((hit) => sessions.get(hit.session_id)?.owner_node === hit.node)
          .sort((a, b) => b.at_ms - a.at_ms || identity(a).localeCompare(identity(b)))
      : [];
  // Prefer the recipient's conversation when both hosts have the exchange.
  const received = new Set(candidates.filter((h) => h.role === "received").map((h) => h.msg_id));
  const hits = candidates.filter((h) => h.role !== "sent" || !h.msg_id || !received.has(h.msg_id));
  const issues = hosts.flatMap((p) => {
    const reason = offline(p)
      ? "Offline or unavailable"
      : !canSearch(machines.get(p.endpoint_id)?.work_version)
        ? machines.has(p.endpoint_id)
          ? "Update Wisp to search"
          : "Connecting…"
        : batches.get(p.endpoint_id)?.error;
    return reason ? [p.label + " · " + reason] : [];
  });
  const more = hosts.filter((p) => batches.get(p.endpoint_id)?.before);
  useEffect(() => {
    // A dialog opens after its children mount. Only focus the filter on
    // first use. A delayed frame must not steal Enter from a restored hit.
    if (panel.ask || panel.focus) return;
    const frame = requestAnimationFrame(() => {
      if (!input.current?.closest(".message-search")?.contains(document.activeElement)) {
        input.current?.focus({ preventScroll: true });
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [panel.ask, panel.focus]);
  useLayoutEffect(() => {
    if (!panel.ask && restore.current && !busy && list.current && loaded === requestKey) {
      const item = Array.from(list.current.querySelectorAll<HTMLButtonElement>("[data-search-hit]")).find(
        (el) => el.dataset.searchHit === restore.current
      );
      list.current.scrollTop = panel.scroll || 0;
      const ask = restoreAsk.current && item?.parentElement?.querySelector<HTMLButtonElement>(".ask-from-hit");
      const target = ask || item;
      if (target) {
        target.focus({ preventScroll: true });
        target.scrollIntoView({ block: "nearest" });
      } else input.current?.focus();
      restoreAsk.current = false;
      restore.current = undefined;
    }
  }, [busy, loaded, panel, requestKey]);
  function select(hit: MessageHit, ask = false) {
    const state: MessageSearchPanel = {
      kind: "messages",
      query,
      host,
      focus: identity(hit),
      scroll: list.current?.scrollTop,
      pages: batches,
    };
    if (ask) {
      restore.current = state.focus;
      restoreAsk.current = true;
      open({ ...state, ask: hit });
      return;
    }
    setJump({ hit, panel: state, origin: activeSessionId, tool: workbenchOpen ? workbenchTab : undefined });
    open(null);
    setMobileNewSheetOpen(false);
    closeWorkbench();
    void selectSession(hit.session_id);
  }
  if (panel.ask)
    return <Ask key={identity(panel.ask)} hit={panel.ask} back={() => open({ ...panel, ask: undefined })} />;
  return (
    <div
      className="message-search"
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing || e.target instanceof HTMLSelectElement) return;
        const rows = Array.from(list.current?.querySelectorAll<HTMLButtonElement>("[data-search-hit]") || []);
        if (e.key === "Enter" && e.target === input.current && rows[0]) {
          e.preventDefault();
          rows[0].click();
        }
        if (e.key === "ArrowDown" || e.key === "ArrowUp") {
          e.preventDefault();
          const i = rows.indexOf(e.target as HTMLButtonElement);
          const next = i + (e.key === "ArrowDown" ? 1 : -1);
          (next === -1 ? input.current : rows[next] || (next < 0 ? rows.at(-1) : rows[0]))?.focus();
        }
      }}
    >
      <div className="message-filter">
        <label>
          <Search size={17} />
          <input
            type="search"
            ref={input}
            aria-label="Message text"
            placeholder="Search conversations…"
            autoComplete="off"
            value={query}
            onChange={(e) => {
              restore.current = undefined;
              search(e.target.value);
            }}
          />
        </label>
        {hostPeers.length > 1 && (
          <select
            className="w-input"
            aria-label="Search machine"
            value={host}
            onChange={(e) => pick(e.target.value)}
          >
            <option value="">All machines</option>
            {hostPeers.map((p) => (
              <option key={p.endpoint_id} value={p.endpoint_id}>
                {p.label}
              </option>
            ))}
          </select>
        )}
      </div>
      <div className="message-results" ref={list}>
        {issues.length > 0 && (
          <div className="search-issues">
            <div>
              {issues.map((line) => (
                <div key={line}>{line}</div>
              ))}
            </div>
            <button
              className="w-btn"
              onClick={() => {
                // A host with a failed overview is absent from the search
                // request until its capabilities have been confirmed again.
                if (hosts.some(offline)) void reloadControlPlane();
                for (const p of hosts) {
                  if (offline(p) || !canSearch(machines.get(p.endpoint_id)?.work_version))
                    void refreshHost(p.endpoint_id);
                }
                refresh((n) => n + 1);
              }}
            >
              Retry
            </button>
          </div>
        )}
        <div role="status" className="message-count">
          {tooLong
            ? "Use a shorter phrase."
            : !term
              ? "Find prompts, answers and agent messages, including archived work."
              : busy
                ? "Searching…"
                : hits.length
                  ? hits.length + (more.length ? "+" : "") + " " + (hits.length === 1 ? "message" : "messages")
                  : "No messages found on available machines."}
        </div>
        {hits.map((hit) => {
          const s = sessions.get(hit.session_id)!;
          const group = groups.get(s.thread_id);
          const agent = sessions.get(hit.author || hit.session_id);
          const canAsk =
            agent &&
            !errors.has(agent.owner_node) &&
            !readOnly(agent.owner_node) &&
            machines.get(agent.owner_node)?.access?.prompt !== false;
          return (
            <article className="message-hit" key={identity(hit)}>
              <button data-search-hit={identity(hit)} onClick={() => select(hit)}>
                <span className="message-name">
                  <strong>{group?.task.title || s.title}</strong>
                  <time dateTime={new Date(hit.at_ms).toISOString()}>{date.format(hit.at_ms)}</time>
                </span>
                <span className="message-byline">
                  {[
                    job(s, group) !== (group?.task.title || s.title) ? job(s, group) : null,
                    s.driver,
                    s.owner_name,
                    group && !group.active.length ? "Archived" : "",
                    hit.role === "follow_up"
                      ? "Wisp follow-up"
                      : hit.role === "user"
                      ? "You"
                      : hit.role === "received"
                        ? "From " + (agent?.title || "agent")
                        : hit.role === "sent"
                          ? "Sent"
                          : "Answer",
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </span>
                <span className="message-excerpt">
                  {hit.role === "sent" || hit.role === "received" ? (
                    <MessageText text={hit.excerpt} query={term} />
                  ) : (
                    <Excerpt text={hit.excerpt} query={term} plain={hit.role !== "assistant"} />
                  )}
                </span>
                <span className="message-open">
                  Open in context <ArrowRight size={13} />
                </span>
              </button>
              {canAsk && (
                <button className="w-btn w-btn-ghost ask-from-hit" onClick={() => select(hit, true)}>
                  <MessageSquare size={14} /> Ask this agent
                </button>
              )}
            </article>
          );
        })}
        {more.length > 0 && (
          <button
            className="w-btn message-more"
            disabled={busy}
            onClick={() => {
              for (const p of more) void load(p.endpoint_id, version.current, batches.get(p.endpoint_id)?.before);
            }}
          >
            More messages
          </button>
        )}
      </div>
    </div>
  );
}

interface Question {
  from?: string;
  text: string;
  quote: boolean;
  excerpt?: string;
  id?: string;
  receipt?: ContactReceipt;
}

function Ask({ hit, back }: { hit: MessageHit; back: () => void }) {
  const writing = useWritingArea();
  const { transport, activeSession, sessions, selectSession, closeWorkbench } = useStore();
  const { machines, errors, open, readOnly, groups, refresh } = useWork();
  const agentId = hit.author || hit.session_id;
  const agent = sessions.get(agentId);
  const key = "wisp-question:" + hit.node + ":" + identity(hit) + ":" + agentId;
  const [question, setQuestion] = useState<Question>(() => {
    try {
      const value = JSON.parse(tabState.getItem(key) || "null");
      if (value?.text) return value;
    } catch {}
    return { text: "", quote: true };
  });
  const [busy, setBusy] = useState(false);
  const { id, text, quote, receipt } = question;
  // Different searches can return different passages of the same message.
  // The draft and its receipt must keep the exact text chosen at the time.
  const excerpt = question.excerpt ?? hit.excerpt;
  const source = question.from ? sessions.get(question.from) : undefined;
  // Inbox policies and prompt access can change on another device while
  // search results stay open. Verify the parties when choosing a sender.
  useEffect(() => {
    if (agent) void refresh(agent.owner_node);
    if (source && source.owner_node !== agent?.owner_node) void refresh(source.owner_node);
  }, [agent?.owner_node, source?.owner_node, refresh]);
  const status = receipt?.status;
  const delivered = status === "acked" || status === "accepted";
  const uncertain = !!id && !delivered && !["failed", "canceled", "expired"].includes(status || "");
  const locked = busy || delivered || uncertain;
  const available = (s: SessionSummary) =>
    !errors.has(s.owner_node) && !readOnly(s.owner_node) && machines.get(s.owner_node)?.access?.prompt !== false;
  const asAgent =
    activeSession &&
    activeSession.session_id !== agentId &&
    available(activeSession) &&
    canSearch(machines.get(activeSession.owner_node)?.work_version);
  const restricted = agent && machines.get(agent.owner_node)?.restricted_inboxes?.includes(agentId);
  const singleReply = source && machines.get(source.owner_node)?.restricted_inboxes?.includes(source.session_id);
  const changed = !!source && source.session_id !== activeSession?.session_id;
  const blocked = !agent || !available(agent) || (!!question.from && (!source || !available(source)));
  const cannotSend = blocked || (source && (restricted || changed));
  const receiptHost = question.from ? source : agent;
  const canCheck = !!receiptHost && available(receiptHost);
  function remember(next: Question) {
    if (next.text || next.id) tabState.setItem(key, JSON.stringify(next));
    else tabState.removeItem(key);
    setQuestion(next);
  }
  function edit(fields: Partial<Question>) {
    const next = { ...question, ...fields, id: undefined, receipt: undefined };
    next.excerpt = next.quote && next.text ? (next.excerpt ?? hit.excerpt) : undefined;
    remember(next);
  }
  async function send(checkOnly: boolean) {
    if (busy || (checkOnly ? !canCheck : cannotSend)) return;
    const request: Question = { ...question, id: checkOnly ? id : uniqueId(), receipt: undefined };
    if (!request.id) return;
    remember(request);
    setBusy(true);
    const body =
      (quote
        ? excerpt
            .split("\n")
            .map((line) => "> " + line)
            .join("\n") + "\n\n"
        : "") + text.trim();
    try {
      const result =
        checkOnly && source
          ? await outgoingReceipt(transport, source, request.id)
          : await contact(transport, agent!, source, request.id, checkOnly ? undefined : { text: body });
      remember({ ...request, receipt: result });
    } catch (e) {
      // A transport error can hide an accepted request. Only read the receipt on retry.
      remember({ ...request, receipt: { status: "unknown", message: (e as Error).message } });
    } finally {
      setBusy(false);
    }
  }
  function view(session: SessionSummary) {
    if (delivered) tabState.removeItem(key);
    open(null);
    closeWorkbench();
    void selectSession(session.session_id);
  }
  const target = agent && job(agent, groups.get(agent.thread_id));
  return (
    <form
      className="ask-agent"
      onSubmit={(e) => {
        e.preventDefault();
        if (text.trim() && !locked) void send(false);
      }}
    >
      <div className="w-work-body" ref={writing}>
        <button className="w-btn w-btn-ghost ask-back" data-navigate-back type="button" onClick={back}>
          <ArrowLeft size={15} /> Search results
        </button>
        <div>
          <strong>{target || "Agent unavailable"}</strong>
          {agent && (
            <div className="w-muted">
              {agent.driver} · {agent.owner_name}
              {agent.title !== target ? " · " + agent.title : ""}
            </div>
          )}
        </div>
        {(asAgent || question.from) && (
          <label>
            Send from
            <select
              className="w-input"
              aria-label="Send from"
              value={question.from || ""}
              disabled={locked}
              onChange={(e) => edit({ from: e.target.value || undefined })}
            >
              <option value="">Me</option>
              {asAgent && activeSession && (
                <option value={activeSession.session_id}>
                  {activeSession.title} · {activeSession.owner_name}
                </option>
              )}
              {question.from && question.from !== (asAgent ? activeSession?.session_id : "") && (
                <option value={question.from}>
                  {source?.title || "Unavailable agent"} · {source?.owner_name}
                </option>
              )}
            </select>
          </label>
        )}
        <div>
          <label className="w-work-check">
            <input
              type="checkbox"
              checked={quote}
              disabled={locked}
              onChange={(e) => edit({ quote: e.target.checked })}
            />{" "}
            Include this excerpt
          </label>
          <blockquote className="agent-quote" data-included={quote}>
            <Excerpt text={excerpt} plain={hit.role !== "assistant"} />
          </blockquote>
          {quote && excerpt !== hit.excerpt && !locked && (
            <div className="w-muted">
              This draft quotes another part of the message.{" "}
              <button type="button" className="w-btn w-btn-ghost" onClick={() => edit({ excerpt: hit.excerpt })}>
                Use current excerpt
              </button>
            </div>
          )}
        </div>
        <label>
          Question
          <textarea
            aria-label="Question"
            className="w-input"
            autoFocus
            disabled={locked}
            rows={4}
            placeholder="What would you like to know?"
            value={text}
            onChange={(e) => edit({ text: e.target.value })}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && !e.nativeEvent.isComposing)
                e.currentTarget.form?.requestSubmit();
            }}
          />
        </label>
        <p className="w-muted">
          {source
            ? "Sends a text message between agents. Replies return to " +
              source.title +
              " on " +
              source.owner_name +
              (singleReply ? ". One text reply is allowed within 24 hours." : ".")
            : "Continues this agent’s conversation. Its existing draft stays in place."}
        </p>
        {blocked && !uncertain && (
          <p role="alert">Check the machine connection and prompt access before sending.</p>
        )}
        {uncertain && !canCheck && (
          <p role="alert">Reconnect to {receiptHost?.owner_name || "the sending machine"} to check delivery.</p>
        )}
        {!locked && !!source && restricted && (
          <p role="alert">This agent only accepts replies. Choose Me to send a personal prompt.</p>
        )}
        {!locked && changed && !restricted && (
          <p role="alert">
            This draft was started from another agent. Return to that conversation or choose a sender.
          </p>
        )}
        {!busy && id && (
          <div role="status">
            {delivered
              ? status === "acked"
                ? "Delivered to the agent’s inbox."
                : "Question accepted."
              : status === "queued"
                ? "Queued for delivery."
                : status === "sending"
                  ? "Delivery in progress."
                  : status === "canceled"
                    ? "Canceled."
                    : status === "expired"
                      ? "Delivery expired."
                      : status === "failed"
                        ? "Delivery failed."
                        : "Delivery unconfirmed. Check the conversation before sending again."}
            {receipt?.message && <div>{receipt.message}</div>}
          </div>
        )}
      </div>
      <div className="dialog-actions">
        {agent && !id && (
          <span className="ask-target w-muted">
            <span className="truncate">{target}</span>
            <span className="truncate">{agent.owner_name}</span>
          </span>
        )}
        {id && !busy && (delivered || uncertain) && receiptHost && (
          <button
            type="button"
            className={"w-btn" + (delivered ? " w-btn-primary" : "")}
            onClick={() => view(receiptHost)}
          >
            View conversation
          </button>
        )}
        {!busy && (delivered || (uncertain && status !== "queued" && status !== "sending")) && (
          <button type="button" className="w-btn" onClick={() => edit({ text: delivered ? "" : text })}>
            {delivered ? "New question" : "Edit a copy"}
          </button>
        )}
        {uncertain && !busy && (
          <button className="w-btn w-btn-primary" type="button" onClick={() => send(true)} disabled={!canCheck}>
            Check status
          </button>
        )}
        {!delivered && (!uncertain || busy) && (
          <button type="submit" className="w-btn w-btn-primary" disabled={cannotSend || !text.trim() || busy}>
            <Send size={15} />
            {busy ? "Contacting host…" : "Send question"}
          </button>
        )}
      </div>
    </form>
  );
}
