import React, { useEffect, useMemo, useState } from "react";
import { driverShortTag, fuzzyScore } from "../api";
import { useWork } from "../work/context";
import { useStore } from "../store";
import {
  Archive,
  FileDiff,
  Globe,
  Keyboard,
  Minimize2,
  Moon,
  Plus,
  Search,
  Server,
  Smartphone,
  StatusGlyph,
  Terminal,
  X,
} from "./Icons";

interface PaletteItem {
  id: string;
  group: string;
  label: string;
  meta?: string;
  icon: React.ReactNode;
  run: () => void;
}

export function CommandPalette() {
  const {
    paletteOpen,
    setPaletteOpen,
    sessions,
    activeSession,
    unreadDoneIds,
    selectSession,
    archiveSession,
    compactSession,
    toggleWorkbenchTab,
    setConnectModal,
    setActiveModal,
    toggleTheme,
    theme,
  } = useStore();

  const { groups, pending, open, machines } = useWork();
  const [query, setQuery] = useState("");
  const [selectedIdx, setSelectedIdx] = useState(0);

  useEffect(() => {
    if (paletteOpen) {
      setQuery("");
      setSelectedIdx(0);
    }
  }, [paletteOpen]);

  const items = useMemo<PaletteItem[]>(() => {
    const out: PaletteItem[] = [];

    for (const {session,approval} of pending) {
      if (query && fuzzyScore([approval.summary,session.title,session.owner_name].join(" "), query) === null) continue;
      out.push({id:"decision:" + approval.approval_id, label:approval.summary || approval.tool,
        group:"Decisions", meta:"@" + session.owner_name, icon:<StatusGlyph kind="needs_you" size={13} />,
        run:() => { setPaletteOpen(false); open({kind:"decision",id:approval.approval_id}); }});
    }
    if (query) for (const machine of machines.values()) {
      if (fuzzyScore([machine.name,...machine.profile.capabilities].join(" "),query) === null) continue;
      out.push({id:"machine:" + machine.node_id, group:"Machines", label:"@" + machine.name,
        meta:machine.profile.capabilities.join(" · "), icon:<Server size={13} />,
        run:() => { setPaletteOpen(false); open({kind:"machine",id:machine.node_id}); }});
    }
    for (const machine of machines.values()) for (const agent of machine.control?.agents ?? []) {
      if (query && fuzzyScore([agent.name, agent.status, agent.description].join(" "),query) === null) continue;
      out.push({id:"named:" + machine.node_id + agent.name, group:"Named agents", label:agent.name,
        meta:agent.status || agent.description || machine.name, icon:<Server size={13} />,
        run:() => { setPaletteOpen(false); void selectSession(agent.session_id); }});
    }
    // Sessions (including linked child sessions!)
    const sorted = Array.from(sessions.values()).sort((a, b) => {
      const aArch = a.archived_at_ms ? 1 : 0;
      const bArch = b.archived_at_ms ? 1 : 0;
      if (aArch !== bArch) return aArch - bArch;
      return b.updated_at_ms - a.updated_at_ms;
    });

    for (const s of sorted) {
      const task = groups.get(s.thread_id)?.task;
      const hay = `${task?.title || ""} ${task?.project || ""} ${s.title} ${s.driver} ${s.owner_name} ${s.session_id} ${s.workspace_path}`;
      if (query && fuzzyScore(hay, query) === null) continue;
      const kind = s.archived_at_ms
        ? "archived"
        : s.pending_approvals > 0 || s.state === "waiting_approval"
          ? "needs_you"
          : s.state === "failed"
            ? "error"
            : s.state === "running"
              ? "working"
              : unreadDoneIds.has(s.session_id)
                ? "ready"
                : "open";
      out.push({
        id: `ses:${s.session_id}`,
        group: s.archived_at_ms ? "Archived" : "Sessions",
        label: s.parent_session_id ? `↳ ${s.title}` : s.title,
        meta: `@${s.owner_name || "local"} · ${driverShortTag(s.driver)}`,
        icon: <StatusGlyph kind={kind} size={13} />,
        run: () => {
          setPaletteOpen(false);
          selectSession(s.session_id);
        },
      });
    }

    // Actions
    const actions: Omit<PaletteItem, "group">[] = [
      ...(["Agents","Activity","Automations"] as const).map(page => ({
        id:"page:" + page, label:page, icon:<Server size={13} />,
        run:() => { setPaletteOpen(false); open({kind:"control", page}); },
      })),
      {
        id: "act:new",
        label: "New agent session",
        meta: "⌘N",
        icon: <Plus size={13} className="w-muted" />,
        run: () => {
          setPaletteOpen(false);
          selectSession(null);
        },
      },
      ...(activeSession
        ? [
            {
              id: "act:diff",
              label: "Toggle Diff panel",
              meta: "⌘⇧D",
              icon: <FileDiff size={13} className="w-muted" />,
              run: () => {
                setPaletteOpen(false);
                toggleWorkbenchTab("diff");
              },
            },
            {
              id: "act:term",
              label: "Toggle Terminal panel",
              icon: <Terminal size={13} className="w-muted" />,
              run: () => {
                setPaletteOpen(false);
                toggleWorkbenchTab("terminal");
              },
            },
            {
              id: "act:preview",
              label: "Toggle Port Preview",
              icon: <Globe size={13} className="w-muted" />,
              run: () => {
                setPaletteOpen(false);
                toggleWorkbenchTab("preview");
              },
            },
            {
              id: "act:compact",
              label: "Compact conversation context",
              meta: "/compact",
              icon: <Minimize2 size={13} className="w-muted" />,
              run: () => {
                setPaletteOpen(false);
                compactSession(activeSession.session_id);
              },
            },
            {
              id: "act:archive",
              label: activeSession.archived_at_ms ? "Restore active session" : "Archive active session",
              meta: "e",
              icon: <Archive size={13} className="w-muted" />,
              run: () => {
                setPaletteOpen(false);
                archiveSession(activeSession.session_id, !activeSession.archived_at_ms);
              },
            },
          ]
        : []),
      {
        id: "act:machines",
        label: "Machines & coding agents",
        icon: <Server size={13} className="w-muted" />,
        run: () => {
          setPaletteOpen(false);
          setConnectModal({ tab: "machines" });
        },
      },
      {
        id: "act:phone",
        label: "Pair phone & notifications",
        icon: <Smartphone size={13} className="w-muted" />,
        run: () => {
          setPaletteOpen(false);
          setConnectModal({ tab: "phone" });
        },
      },
      {
        id: "act:theme",
        label: `Switch to ${theme === "dark" ? "light" : "dark"} theme`,
        icon: <Moon size={13} className="w-muted" />,
        run: () => {
          setPaletteOpen(false);
          toggleTheme();
        },
      },
      {
        id: "act:shortcuts",
        label: "Keyboard shortcuts",
        meta: "?",
        icon: <Keyboard size={13} className="w-muted" />,
        run: () => {
          setPaletteOpen(false);
          setActiveModal({ kind: "shortcuts" });
        },
      },
    ];

    if (activeSession) actions.unshift(
      {id:"task",label:"Task overview",icon:<Server size={13} />,
        run:() => {setPaletteOpen(false); toggleWorkbenchTab("task");}},
      {id:"continue",label:"Continue with another agent",icon:<Plus size={13} />,
        run:() => {setPaletteOpen(false); open({kind:"continue",id:activeSession.session_id});}},
    );
    for (const a of actions) {
      if (query && fuzzyScore(`${a.label} ${a.meta || ""}`, query) === null) continue;
      out.push({ ...a, group: "Actions" });
    }

    return out;
  }, [
    activeSession, groups, pending, open, machines,
    archiveSession,
    compactSession,
    query,
    selectSession,
    sessions,
    setActiveModal,
    setConnectModal,
    setPaletteOpen,
    theme,
    toggleTheme,
    toggleWorkbenchTab,
    unreadDoneIds,
  ]);

  useEffect(() => {
    if (selectedIdx >= items.length) setSelectedIdx(0);
  }, [items.length, selectedIdx]);

  if (!paletteOpen) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center pt-[12vh] px-4 w-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) setPaletteOpen(false);
      }}
    >
      <div
        className="w-full max-w-lg rounded-xl border overflow-hidden"
        style={{
          background: "var(--w-bg-panel)",
          borderColor: "var(--w-border-strong)",
          boxShadow: "var(--w-card-highlight), var(--w-shadow)",
        }}
      >
        <div
          className="flex items-center gap-2.5 px-3.5 h-11 border-b"
          style={{ borderColor: "var(--w-border)" }}
        >
          <Search size={15} className="w-muted shrink-0" />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown") {
                e.preventDefault();
                setSelectedIdx((i) => (items.length ? (i + 1) % items.length : 0));
              } else if (e.key === "ArrowUp") {
                e.preventDefault();
                setSelectedIdx((i) => (items.length ? (i - 1 + items.length) % items.length : 0));
              } else if (e.key === "Enter" && items[selectedIdx]) {
                e.preventDefault();
                items[selectedIdx].run();
              } else if (e.key === "Escape") {
                e.preventDefault();
                setPaletteOpen(false);
              }
            }}
            placeholder="Jump to session or run a command…"
            className="flex-1 bg-transparent border-0 w-unstyled-input text-[13.5px] placeholder:text-[var(--w-muted)]"
            autoFocus
          />
          <button
            type="button"
            onClick={() => setPaletteOpen(false)}
            className="w-btn w-btn-ghost w-btn-xs px-1"
            aria-label="Close palette"
          >
            <X size={14} />
          </button>
        </div>

        <div className="max-h-80 overflow-y-auto p-1.5">
          {items.length === 0 ? (
            <div className="py-8 text-center text-xs w-muted">No matching sessions or commands.</div>
          ) : (
            items.map((item, idx) => {
              const showGroup = idx === 0 || items[idx - 1].group !== item.group;
              const isShortcut = item.group === "Actions" && item.meta;
              return (
                <React.Fragment key={item.id}>
                  {showGroup && (
                    <div
                      className={`px-2.5 pb-1 text-[10.5px] font-semibold uppercase tracking-[0.07em] w-muted ${
                        idx === 0 ? "pt-1" : "pt-2.5"
                      }`}
                    >
                      {item.group}
                    </div>
                  )}
                  <button
                    type="button"
                    onMouseEnter={() => setSelectedIdx(idx)}
                    onClick={item.run}
                    className="flex items-center justify-between gap-2 w-full px-2.5 py-2 rounded-lg text-left text-xs transition-colors"
                    style={{ background: idx === selectedIdx ? "var(--w-bg-active)" : undefined }}
                  >
                    <span className="flex items-center gap-2 min-w-0">
                      {item.icon}
                      <span className="truncate font-medium">{item.label}</span>
                    </span>
                    {item.meta &&
                      (isShortcut ? (
                        <kbd className="w-kbd shrink-0">{item.meta}</kbd>
                      ) : (
                        <span className="text-[11px] w-mono w-muted shrink-0">{item.meta}</span>
                      ))}
                  </button>
                </React.Fragment>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}
