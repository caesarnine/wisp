import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  Archive,
  ArrowUpRight,
  Columns2,
  Database,
  FileDiff,
  Globe,
  Keyboard,
  ListChecks,
  MessageCircle,
  Minimize2,
  Moon,
  Plus,
  Search,
  Server,
  Smartphone,
  Terminal,
} from "lucide-react";
import { formatRepoName, formatWorkspaceTail, fuzzyScore } from "../api";
import { usePortals } from "../portals/context";
import { agentName, compactViewport, eligible, portalStatus, shellTitle } from "../portals/model";
import { Avatar, PortalGlyph } from "../portals/Shared";
import { reviewLabel } from "../work/model";
import { useWork } from "../work/context";
import { useStore } from "../store";
import { StatusGlyph } from "./Icons";

interface Item {
  id: string;
  group: string;
  label: string;
  detail?: string;
  keywords?: string;
  icon: React.ReactNode;
  state?: string;
  run: () => void;
  beside?: () => void;
}

export function CommandPalette() {
  const { paletteOpen } = useStore();
  return paletteOpen ? <Switcher /> : null;
}

function Switcher() {
  const {
    setPaletteOpen,
    sessions,
    activeSession,
    chatHome,
    unreadDoneIds,
    archiveSession,
    compactSession,
    toggleWorkbenchTab,
    setConnectModal,
    setActiveModal,
    setMobileNewSheetOpen,
    toggleTheme,
    theme,
    showToast,
  } = useStore();
  const { groups, pending, open: inspect, machines } = useWork();
  const {
    lead,
    home,
    workspace,
    open,
    goSession,
    layout,
    returnToWork,
    terminals,
    showTerminal,
    newShell,
    creatingShell,
    portals,
    show,
    preview,
    terminal,
    recent,
    direct,
    trail,
  } = usePortals();
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [cursor, setCursor] = useState<string | null>(null);
  const [initialOrder] = useState(() =>
    [...sessions.values()].sort((a, b) => b.updated_at_ms - a.updated_at_ms).map((s) => s.session_id),
  );
  const order = new Map(initialOrder.map((id, i) => [id, i]));
  const currentId =
    layout.front === "terminal"
      ? terminal?.session_id
      : layout.front === "app"
        ? preview?.session_id
        : activeSession?.session_id;
  const current = currentId ? sessions.get(currentId) : undefined;
  const where = (sid: string) => {
    const s = sessions.get(sid);
    return (
      s &&
      (groups.get(s.thread_id)?.task.project ||
        formatRepoName(s.workspace_path, s.repo_url) ||
        formatWorkspaceTail(s.workspace_path))
    );
  };
  const close = () => setPaletteOpen(false);
  const items: Item[] = [];
  const add = (item: Item) => {
    const index = recent.indexOf(item.id);
    if (index >= 0 && index < 5 && !["Archived", "Ended"].includes(item.group)) item.group = "Recent";
    items.push(item);
  };
  const action = (
    id: string,
    label: string,
    icon: React.ReactNode,
    run: () => void,
    detail?: string,
    keywords?: string,
    group = "Actions",
  ) => {
    add({ id: "action:" + id, group, label, icon, run, detail, keywords });
  };
  if (lead || !chatHome)
    add({
      id: "home",
      group: "Chat",
      label: lead ? agentName(lead.driver) + " · Main chat" : "Main chat",
      detail: lead ? "@" + lead.owner_name : undefined,
      keywords: "lead home " + (lead?.title || ""),
      state: chatHome && layout.front === "work" ? "Here" : undefined,
      icon: <MessageCircle />,
      run: home,
    });
  for (const { session: s, approval: a } of pending) {
    add({
      id: "decision:" + a.approval_id,
      group: "Needs you",
      label: reviewLabel(a),
      detail: s.title + " · @" + s.owner_name,
      keywords: ["needs you", "approval", s.title, a.tool, a.summary].join(" "),
      icon: <StatusGlyph kind="needs_you" size={14} />,
      run: () => inspect({ kind: "decision", id: a.approval_id }),
    });
  }
  const pair = trail.resumeLayout;
  const paired =
    pair?.app && pair?.terminal
      ? portals.find(
          (p) =>
            p.id === pair.app &&
            p.terminal_id === pair.terminal &&
            p.sharing &&
            !p.offline &&
            terminals.some(
              (t) =>
                t.id === p.terminal_id && t.running && t.node === p.node && t.session_id === p.session_id,
            ),
        )
      : null;
  for (const p of portals) {
    const b = p.binding;
    const health = portalStatus(p);
    if (p.app_port || !b)
      add({
        id: "portal:" + p.id,
        group: p.sharing ? "Live" : "Paused",
        label: p.name,
        icon: <Globe />,
        detail: [
          paired === p && trail.resume === "portal:" + p.id ? "App & logs" : "App",
          "@" + p.host,
          health.detail ||
            (where(p.session_id)?.toLowerCase() !== p.name.toLowerCase() ? where(p.session_id) : ""),
        ]
          .filter(Boolean)
          .join(" · "),
        keywords: [
          "portal website preview",
          paired === p && "logs",
          p.id,
          p.app_port && "localhost:" + p.app_port,
          sessions.get(p.session_id)?.title,
          where(p.session_id),
          p.report?.data.detail,
        ].join(" "),
        state: health.label,
        run: () => show(p),
        beside: p.sharing ? () => show(p, true) : undefined,
      });
    if (b)
      add({
        id: "service:" + p.id,
        group: b.connected ? "Live" : "Paused",
        label: b.label || b.source.service,
        icon: <Database />,
        detail: b.connected
          ? "@" + p.host + " :" + b.source.local_port + " ← @" + b.node_name
          : "@" + p.host + " ← @" + b.node_name,
        keywords: [
          "database service portal",
          p.name,
          b.source.service,
          p.host,
          b.node_name,
          "127.0.0.1:" + b.source.local_port,
          where(p.session_id),
        ].join(" "),
        state: p.offline
          ? "Offline"
          : !b.connected
            ? "Disconnected"
            : b.last_failed_ms > b.last_connected_ms
              ? "Check service"
              : undefined,
        run: () => open({ kind: "service", id: p.id }),
      });
  }
  for (const t of terminals) {
    const s = sessions.get(t.session_id);
    const linked = portals.find((p) => p.terminal_id === t.id);
    const place = linked?.name || where(t.session_id);
    const sameName = terminals.some(
      (other) =>
        other.id !== t.id && other.node === t.node && other.running === t.running && other.name === t.name,
    );
    add({
      id: "terminal:" + t.id,
      group: t.running ? "Live" : "Ended",
      label: t.name,
      icon: <Terminal />,
      detail: [t.running ? "Terminal" : "Exited", "@" + t.host, place, sameName && s?.title]
        .filter(Boolean)
        .join(" · "),
      keywords: [
        "terminal",
        t.id,
        s?.title,
        s?.workspace_path,
        linked && "logs",
        t.agent_id ? "command" : "shell",
      ]
        .filter(Boolean)
        .join(" "),
      state:
        terminal?.id === t.id && layout.front === "terminal" ? "Here" : t.running ? "Running" : undefined,
      run: () => showTerminal(t),
      beside: () => showTerminal(t, layout.front === "app", true),
    });
  }
  // In a split layout both destinations are reachable. Name the project
  // and machine explicitly and put the focused one first.
  const targets = new Set([
    current,
    activeSession,
    (layout.side === "app" || layout.main === "app") && preview && sessions.get(preview.session_id),
    (layout.side === "terminal" || layout.main === "terminal") &&
      terminal &&
      sessions.get(terminal.session_id),
  ]);
  for (const target of targets) {
    if (!target || !eligible(target) || machines.get(target.owner_node)?.can_terminal === false) continue;
    action(
      target === current ? "shell" : "shell-" + target.session_id,
      creatingShell ? "Starting shell…" : shellTitle(target),
      <Terminal />,
      () =>
        void newShell(
          target,
          target.session_id === preview?.session_id && (layout.side === "app" || layout.main === "app"),
        ),
      ["@" + target.owner_name, formatWorkspaceTail(target.workspace_path), target.title]
        .filter(Boolean)
        .join(" · "),
      ["terminal command", target === current && "new shell here", where(target.session_id)]
        .filter(Boolean)
        .join(" "),
      "Create",
    );
  }
  action(
    "portal",
    "Open a portal",
    <PortalGlyph />,
    () => open({ kind: "new", sessionId: current?.session_id }),
    "Private app or service",
    "preview database share",
    "Create",
  );
  if (portals.length)
    action(
      "portals",
      "Manage portals",
      <Globe />,
      () => open({ kind: "portals" }),
      undefined,
      "connections",
      "Create",
    );
  for (const s of [...sessions.values()].sort(
    (a, b) => (order.get(a.session_id) ?? Infinity) - (order.get(b.session_id) ?? Infinity),
  )) {
    const id = s.session_id;
    const isLead = id === lead?.session_id;
    const task = groups.get(s.thread_id)?.task;
    const state = s.archived_at_ms
      ? "Archived"
      : id === activeSession?.session_id && !chatHome && layout.front === "work"
        ? "Here"
        : s.pending_approvals
          ? "Needs you"
          : s.state === "running"
            ? "Working"
            : s.state === "failed"
              ? "Failed"
              : unreadDoneIds.has(id)
                ? "Ready"
                : undefined;
    add({
      id: "session:" + id,
      group: s.archived_at_ms ? "Archived" : "Sessions",
      label: isLead
        ? "Full session · " +
          (s.title === agentName(s.driver) + " · Main chat" ? agentName(s.driver) : s.title)
        : s.title === agentName(s.driver) + " · Main chat"
          ? agentName(s.driver) + " · Previous chat"
          : s.title,
      detail: [agentName(s.driver) + " @" + s.owner_name, where(id)].filter(Boolean).join(" · "),
      keywords: [
        "thread session",
        s.title,
        s.driver,
        s.workspace_path,
        id,
        task?.title,
        s.parent_session_id ? "worker" : "",
      ].join(" "),
      icon: <Avatar driver={s.driver} />,
      state,
      run: () => goSession(s, isLead),
    });
  }
  action("workspace", "Open workspace", <Columns2 />, workspace, undefined, "all threads projects inbox");
  action(
    "new",
    "New agent session",
    <Plus />,
    () => {
      workspace();
      if (matchMedia(compactViewport).matches) setMobileNewSheetOpen(true);
    },
    "⌘N",
  );
  action("lead", "Choose lead", <MessageCircle />, () => open({ kind: "lead" }));
  if (activeSession) {
    const sid = activeSession.session_id;
    if (direct)
      action(
        "full",
        "Open full session",
        <ArrowUpRight />,
        () => goSession(activeSession, true),
        activeSession.title,
      );
    const toggle = (tab: "diff" | "preview" | "task" | "terminal") => {
      returnToWork(false);
      toggleWorkbenchTab(tab);
    };
    action("diff", "Toggle Diff panel", <FileDiff />, () => toggle("diff"), "⌘⇧D");
    if (!chatHome && !direct)
      action("term", "Toggle Terminal panel", <Terminal />, () => toggle("terminal"), activeSession.title);
    action("preview", "Toggle Port Preview", <Globe />, () => toggle("preview"));
    action("task", "Task overview", <ListChecks />, () => toggle("task"));
    action("continue", "Continue with another agent", <Plus />, () => inspect({ kind: "continue", id: sid }));
    action(
      "compact",
      "Compact conversation context",
      <Minimize2 />,
      () => void compactSession(sid).catch((err) => showToast(err.message)),
      "/compact",
    );
    action(
      "archive",
      activeSession.archived_at_ms ? "Restore active session" : "Archive active session",
      <Archive />,
      () => void archiveSession(sid, !activeSession.archived_at_ms),
      activeSession.title,
    );
  }
  action("machines", "Machines & coding agents", <Server />, () => setConnectModal({ tab: "machines" }));
  action("phone", "Pair phone & notifications", <Smartphone />, () => setConnectModal({ tab: "phone" }));
  action("theme", "Switch to " + (theme === "dark" ? "light" : "dark") + " theme", <Moon />, toggleTheme);
  action("shortcuts", "Keyboard shortcuts", <Keyboard />, () => setActiveModal({ kind: "shortcuts" }), "?");
  if (query)
    for (const m of machines.values())
      add({
        id: "machine:" + m.node_id,
        group: "Machines",
        label: "@" + m.name,
        detail: m.profile.capabilities.join(" · "),
        icon: <Server />,
        run: () => inspect({ kind: "machine", id: m.node_id }),
      });

  const sections = [
    "Chat",
    "Needs you",
    "Recent",
    "Live",
    "Create",
    "Sessions",
    "Paused",
    "Actions",
    "Machines",
    "Ended",
    "Archived",
  ];
  const actions = query.trimStart().startsWith(">");
  const search = query.toLowerCase().trim().replace(/^>\s*/, "");
  const empty = !actions && !search;
  const requested = new Set(pending.map(({ session }) => "session:" + session.session_id));
  const rank = (item: Item) => {
    if (actions && !item.id.startsWith("action:")) return Infinity;
    if (empty) {
      if (item.id === trail.active) return Infinity;
      if (item.id === trail.resume) return -1;
      if (requested.has(item.id)) return Infinity;
      if (item.id === "home") return 0;
      if (item.group === "Needs you") return 1;
      if (item.group === "Recent") return 2 + recent.indexOf(item.id);
      if (item.id === "session:" + lead?.session_id) return Infinity;
      if (item.id === "action:workspace" && !lead) return 8;
      if (item.group === "Sessions") return item.state === "Working" || item.state === "Ready" ? 9 : 13;
      if (item.group === "Live") {
        if (item.state === "Issue" || item.state === "Unavailable" || item.state === "In progress") return 7;
        if (item.id.startsWith("portal:")) return 10;
        if (item.id.startsWith("terminal:")) return 12;
        return 14;
      }
      return Infinity;
    }
    if (!search) return sections.indexOf(item.group);
    // "Terminal" should take you to a live process before an action.
    // Keep history searchable without letting it bury a live match.
    const penalty = item.group === "Ended" || item.group === "Archived" ? 150 : 0;
    if (item.id === "home" && /^(main( chat)?|chat|home|lead)$/.test(search)) return -2;
    if (item.label.toLowerCase() === search) return penalty - 1;
    if (item.id.startsWith("terminal:") && search === "terminal") return penalty;
    if (item.id === "action:shell" && search === "terminal") return 1;
    if (item.id.startsWith("portal:") && (search === "app" || search === "preview"))
      return item.group === "Paused" ? 20 : 0;
    const label = fuzzyScore(item.label, search);
    if (label != null && label < 100) return penalty + label;
    const haystack = [item.label, item.detail, item.keywords].join(" ").toLowerCase();
    if (search.split(/\s+/).every((word) => haystack.includes(word))) return penalty + 100;
    // Fuzzy matching across long paths and random IDs matched almost any
    // short query. Keep those fields searchable by ordinary substring.
    return label != null ? penalty + 120 + label : Infinity;
  };
  const matches = items
    .map((item) => ({ item, score: rank(item) }))
    .filter((r) => isFinite(r.score))
    .sort((a, b) => a.score - b.score)
    .map((r) => r.item);
  const rows = empty ? matches.slice(0, 6) : matches;
  if (empty) {
    for (const item of rows) {
      item.group = item.id === trail.resume ? "Resume" : item.group === "Needs you" ? "Needs you" : "Jump to";
    }
    if (!rows.length) {
      const primary =
        items.find((item) => item.id === "action:shell") ?? items.find((item) => item.id === "action:new");
      if (primary) rows.push(primary);
    }
    rows.push({
      id: "more",
      group: "Actions",
      label: "More actions",
      detail: "New shell, portals and settings",
      icon: <Plus />,
      run: () => {
        setQuery("> ");
        setCursor(null);
        input.current?.focus();
      },
    });
  }
  const selected = rows.find((r) => r.id === cursor) || rows[0];
  const run = (item: Item, beside = false) => {
    if (item.id === "more") return item.run();
    close();
    if (beside && item.beside) item.beside();
    else if ((empty || paired) && item.id === trail.resume) trail.revisit();
    else item.run();
  };
  const onKey = (e: React.KeyboardEvent) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "Escape" || (actions && !search && e.key === "Backspace")) {
      e.preventDefault();
      e.stopPropagation();
      if (actions) {
        setQuery("");
        setCursor(null);
      } else close();
      return;
    }
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
      e.preventDefault();
      close();
      return;
    }
    if (!selected) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const next = (rows.indexOf(selected) + (e.key === "ArrowDown" ? 1 : -1) + rows.length) % rows.length;
      setCursor(rows[next].id);
      input.current?.focus({ preventScroll: true });
    } else if (e.key === "Enter" && e.target === input.current) {
      e.preventDefault();
      run(selected, e.shiftKey);
    }
  };
  useLayoutEffect(() => {
    const el = dialog.current!;
    el.showModal();
    if (!matchMedia("(pointer: coarse)").matches) input.current?.focus({ preventScroll: true });
    return () => el.close();
  }, []);
  useEffect(() => {
    dialog.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  }, [selected?.id]);
  return (
    <dialog
      ref={dialog}
      className="wc-dialog wl-switcher"
      aria-label="Jump to"
      onCancel={close}
      onKeyDown={onKey}
      onClick={(e) => {
        if (e.target === e.currentTarget) close();
      }}
    >
      <div className="wl-picker">
        <div className="wl-search">
          <Search size={19} />
          <input
            ref={input}
            type="search"
            enterKeyHint="go"
            role="combobox"
            aria-label="Jump to an app, terminal or session"
            placeholder="Find apps, sessions or actions…"
            aria-expanded="true"
            aria-controls="wl-results"
            aria-activedescendant={selected ? "wl-" + selected.id : undefined}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setCursor(null);
            }}
            autoComplete="off"
            spellCheck={false}
          />
          <button className="wc-icon wl-cancel" aria-label="Close switcher" onClick={close}>
            <span className="wl-on-small">Cancel</span>
            <kbd className="wl-desktop">Esc</kbd>
          </button>
        </div>
        <div className="wl-results" id="wl-results" role="listbox" aria-label="Destinations">
          {!rows.length && <p role="status">No matching apps, terminals, sessions or actions.</p>}
          {rows.map((r, i) => (
            <React.Fragment key={r.id}>
              {!search &&
                rows[i - 1]?.group !== r.group &&
                r.id !== "more" &&
                (r.group !== "Jump to" || i > 0) && <h3>{r.group}</h3>}
              <div className="wl-option" data-selected={r === selected} data-more={r.id === "more"}>
                <button
                  type="button"
                  role="option"
                  aria-selected={r === selected}
                  id={"wl-" + r.id}
                  onClick={() => run(r)}
                >
                  <span className="wl-symbol">{r.icon}</span>
                  <span className="wl-dest">
                    <strong>{r.label}</strong>
                    {r.detail && <small>{r.detail}</small>}
                  </span>
                  {r.state && (
                    <span className="wl-state" data-state={r.state} title={r.state}>
                      {r.state}
                    </span>
                  )}
                </button>
                {r.beside && (
                  <button
                    className="wc-icon wl-beside"
                    aria-label={"Keep " + r.label + " beside"}
                    title="Keep beside (⇧↵)"
                    onClick={() => run(r, true)}
                  >
                    <Columns2 size={16} />
                  </button>
                )}
              </div>
            </React.Fragment>
          ))}
        </div>
        <footer>
          <span>↑ ↓ Navigate</span>
          <span>↵ Open</span>
          {selected?.beside && <span>⇧ ↵ Keep beside</span>}
        </footer>
      </div>
    </dialog>
  );
}
