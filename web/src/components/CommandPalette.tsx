import { shortcut } from "../utils/shortcuts";
import { useFiles } from "../work/useFiles";
import { useDelivery } from "../work/delivery";
import { filePosition } from "../work/locations";
import { useOpenAttention } from "../work/Navigation";
import { Fragment, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  ArrowRightLeft,
  Bell,
  ClipboardList,
  CornerDownLeft,
  FileDiff,
  Files,
  Folder,
  FolderPlus,
  Globe,
  Keyboard,
  Minimize2,
  Monitor,
  Moon,
  Search,
  Settings2,
  Smartphone,
  SquarePen,
  Sun,
  Terminal,
  UserRound,
  X,
} from "lucide-react";
import { fuzzyScore } from "../api";
import { useWork } from "../work/context";
import { useStore } from "../store";
import { taskProject, includesQuery, job, searchable, workspaceName } from "../work/model";
import { StatusGlyph } from "./Icons";

interface Item {
  id: string;
  section: string;
  label: string;
  context?: string;
  shortcut?: string;
  icon: ReactNode;
  run: () => void;
  rank: number;
}

export function CommandPalette() {
  const { paletteOpen } = useStore();
  // Avoid rebuilding a list of every agent on every streaming event.
  return paletteOpen ? <Palette key={String(paletteOpen)} findFiles={paletteOpen === "files"} /> : null;
}

function Palette({ findFiles }: { findFiles: boolean }) {
  const {
    setPaletteOpen,
    activeSession,
    selectSession,
    compactSession,
    openWorkbench,
    closeWorkbench,
    setConnectModal,
    setActiveModal,
    toggleTheme,
    theme,
    showToast,
  } = useStore();
  const { groups, matching, open, machines, projects, start, launchHosts, pick, readOnly, current, workspace } =
    useWork();
  const { reveal } = useDelivery();
  const jump = useOpenAttention();
  const [input, search] = useState("");
  const [selected, highlight] = useState("");
  const dialog = useRef<HTMLDialogElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const keyboard = useRef(true);
  const commands = input.trimStart().startsWith(">");
  const q = (commands ? input.trimStart().slice(1) : input).trim().toLowerCase();
  const close = () => setPaletteOpen(false);
  const { path: lookup, line } = filePosition(input);
  const targets =
    findFiles && current
      ? current.workspaces.slice().sort((a, b) => Number(b === workspace) - Number(a === workspace))
      : [];
  const { rows, loading } = useFiles(targets, lookup);
  const items = useMemo(() => {
    const list: Item[] = [];
    if (findFiles) {
      for (const { workspace: w, files } of rows) {
        const section = workspaceName(w, targets) + " · " + w.host;
        for (const path of files.slice(0, 16)) {
          list.push({
            id: "file:" + w.id + ":" + path,
            section,
            label: path,
            context: line ? "Line " + line : undefined,
            icon: <Files />,
            rank: 0,
            run: () => reveal({ tab: "files", id: w.id, path, line }),
          });
        }
      }
      return list;
    }
    const add = (item: Omit<Item, "rank">, text = "", rank = 0) => {
      if (!q) {
        list.push({ ...item, rank });
        return;
      }
      const label = item.label.toLowerCase();
      const score =
        label === q
          ? 0
          : label.startsWith(q)
            ? 1
            : includesQuery(label, q)
              ? 2
              : includesQuery([label, item.context, text].join(" ").toLowerCase(), q)
                ? 3
                : undefined;
      if (score != null) list.push({ ...item, rank: score });
    };
    const first = activeSession;
    const writable = first && !readOnly(first.owner_node);
    const actions: Omit<Item, "rank" | "section">[] = [
      ...(launchHosts.length
        ? [{ id: "new", label: "New task", shortcut: "N", icon: <SquarePen />, run: () => start() }]
        : []),
      {
        id: "attention",
        label: "Needs attention",
        context: matching.length + " matching",
        shortcut: "!",
        icon: <Bell />,
        run: () => open({ kind: "attention" }),
      },
    ];
    if (first && current) {
      actions.push(
        { id: "overview", label: "Task overview", icon: <ClipboardList />, run: () => openWorkbench("task") },
        { id: "files", label: "Files", icon: <Files />, run: () => openWorkbench("files") },
        ...(current.workspaces.length
          ? [
              {
                id: "quick-file",
                label: "Find a file",
                context: "Search all checkouts and jump to a line",
                shortcut: shortcut("P"),
                icon: <Search />,
                run: () => setPaletteOpen("files"),
              },
            ]
          : []),
        {
          id: "changes",
          label: "Changes",
          context: "Review diff, checks and Git",
          shortcut: shortcut("D", true),
          icon: <FileDiff />,
          run: () => openWorkbench("diff"),
        },
        { id: "preview", label: "Preview", icon: <Globe />, run: () => openWorkbench("preview") }
      );
      if (!readOnly(current.root.owner_node))
        actions.push({
          id: "organize",
          label: "Organize task",
          context: "Rename, pin, archive or move to a project",
          icon: <Folder />,
          run: () => open({ kind: "organize", id: current.id }),
        });
      if (writable) {
        actions.push(
          { id: "add", label: "Add workspace", icon: <FolderPlus />, run: () => open({ kind: "attach" }) },
          {
            id: "handoff",
            label: "Hand off work",
            context: "Start clean, send current changes or move this session",
            icon: <ArrowRightLeft />,
            run: () => open({ kind: "continue", id: first.session_id }),
          }
        );
        if (machines.get(first.owner_node)?.can_terminal)
          actions.push({ id: "term", label: "Terminal", icon: <Terminal />, run: () => openWorkbench("terminal") });
        if (machines.get(first.owner_node)?.access?.prompt !== false)
          actions.push({
            id: "compact",
            label: "Compact conversation",
            shortcut: "/compact",
            icon: <Minimize2 />,
            run: () => void compactSession(first.session_id).catch((err) => showToast(err.message)),
          });
      }
    }
    actions.push(
      {
        id: "messages",
        label: "Search messages",
        context: "Find a conversation on any machine",
        icon: <Search />,
        shortcut: shortcut("F", true),
        run: () => open({ kind: "messages" }),
      },
      {
        id: "machines",
        label: "Machines",
        context: "Connections, access and profiles",
        icon: <Monitor />,
        run: () => open({ kind: "machines" }),
      },
      { id: "setup", label: "Agent setup", icon: <Settings2 />, run: () => setConnectModal({ tab: "agents" }) },
      {
        id: "phone",
        label: "Pair phone & notifications",
        icon: <Smartphone />,
        run: () => setConnectModal({ tab: "phone" }),
      },
      {
        id: "theme",
        label: "Switch to " + (theme === "dark" ? "light" : "dark") + " theme",
        icon: theme === "dark" ? <Sun /> : <Moon />,
        run: toggleTheme,
      },
      {
        id: "shortcuts",
        label: "Keyboard shortcuts",
        shortcut: "?",
        icon: <Keyboard />,
        run: () => setActiveModal({ kind: "shortcuts" }),
      }
    );
    for (const [i, a] of actions.entries()) {
      const section = !q && !commands && i < 2 ? "Quick actions" : "Actions";
      const n = list.length;
      add({ ...a, section }, "", section === "Quick actions" ? 0 : 5);
      if (q && list.length === n) {
        const score = fuzzyScore(a.label, q);
        if (score !== null) list.push({ ...a, section, rank: 5 + score });
      }
    }
    if (!commands) {
      for (const item of matching) {
        if (item.kind === "result") continue;
        const { id, group, session } = item;
        add(
          {
            id: "decision:" + id,
            section: item.approval ? "Decisions" : "Failures",
            label: group.task.title || session.title,
            context: item.title + " · " + (item.workspace?.host || session.owner_name),
            icon: <StatusGlyph kind={item.approval ? "needs_you" : "error"} />,
            run: () => jump(item),
          },
          searchable(group),
          1
        );
        if (!q && list.filter((i) => i.section === "Decisions" || i.section === "Failures").length >= 3) break;
      }
      const ordered = Array.from(groups.values()).sort(
        (a, b) =>
          Number(!a.active.length) - Number(!b.active.length) ||
          Number(b.task.pinned) - Number(a.task.pinned) ||
          b.root.session_id.localeCompare(a.root.session_id)
      );
      let count = 0;
      for (const g of ordered) {
        if (!q && (!g.active.length || count >= 6)) break;
        const kind = !g.active.length
          ? "archived"
          : g.active.some((s) => s.pending_approvals)
            ? "needs_you"
            : g.active.some((s) => s.state === "failed")
              ? "error"
              : g.active.some((s) => s.state === "running")
                ? "working"
                : "open";
        add(
          {
            id: "task:" + g.id,
            section: g.active.length ? "Tasks" : "Archive",
            label: g.task.title || g.root.title,
            context: [
              g.task.pinned ? "Pinned" : "",
              taskProject(g.task, projects),
              g.members.length > 1 ? g.members.length + " agents" : g.root.owner_name,
            ]
              .filter(Boolean)
              .join(" · "),
            icon: <StatusGlyph kind={kind} />,
            run: () => {
              closeWorkbench();
              pick(g);
            },
          },
          q ? searchable(g) : "",
          2
        );
        count++;
        if (q && g.members.length > 1)
          for (const s of g.active) {
            const label = job(s, g);
            if (!includesQuery([label, s.driver, s.owner_name].join(" ").toLowerCase(), q)) continue;
            add({
              id: "agent:" + s.session_id,
              section: "Agents",
              label,
              context: [g.task.title, s.driver, s.owner_name].join(" · "),
              icon: <UserRound />,
              run: () => {
                closeWorkbench();
                void selectSession(s.session_id);
              },
            });
          }
      }
      if (q) {
        for (const m of machines.values())
          add({
            id: "machine:" + m.node_id,
            section: "Machines",
            label: m.name,
            context: m.profile.capabilities.join(" · "),
            icon: <Monitor />,
            run: () => open({ kind: "machine", id: m.node_id }),
          });
        for (const p of projects)
          add({
            id: "project:" + p.id,
            section: "Projects",
            label: p.label || p.name,
            context: "Project settings",
            icon: <Folder />,
            run: () => open({ kind: "project", id: p.id }),
          });
      }
    }
    if (q && !commands && !list.some((item) => item.id === "messages"))
      list.push({
        id: "search-history",
        label: "Search messages for “" + input.trim() + "”",
        section: "Messages",
        icon: <Search />,
        rank: 4,
        run: () => open({ kind: "messages", query: input.trim() }),
      });
    // Rank sections by their best hit, then the hits in each section.
    const best = new Map<string, number>();
    for (const item of list) best.set(item.section, Math.min(best.get(item.section) ?? Infinity, item.rank));
    const sections = Array.from(best)
      .sort((a, b) => a[1] - b[1])
      .map(([section]) => section);
    return list.sort((a, b) => sections.indexOf(a.section) - sections.indexOf(b.section) || a.rank - b.rank);
  }, [
    findFiles,
    findFiles ? rows : null,
    input,
    line,
    q,
    commands,
    activeSession,
    current,
    groups,
    machines,
    projects,
    matching,
    jump,
    theme,
    launchHosts,
    open,
    readOnly,
    start,
    pick,
    selectSession,
    compactSession,
    setActiveModal,
    setConnectModal,
    toggleTheme,
    openWorkbench,
    closeWorkbench,
    showToast,
  ]);
  const index = Math.max(
    0,
    items.findIndex((i) => i.id === selected)
  );
  const active = items[index];
  useLayoutEffect(() => {
    if (findFiles && !selected && active) highlight(active.id);
  }, [findFiles, active, selected]);
  function choose(item?: Item) {
    if (!item) return;
    close();
    item.run();
  }
  useLayoutEffect(() => {
    const d = dialog.current!;
    d.showModal();
    field.current?.focus({ preventScroll: true });
    return () => d.close();
  }, []);
  useLayoutEffect(() => {
    if (keyboard.current)
      dialog.current?.querySelector("[aria-selected=true]")?.scrollIntoView({ block: "nearest" });
  }, [index, input]);
  return (
    <dialog
      ref={dialog}
      className="palette"
      aria-label="Command palette"
      onCancel={close}
      onClick={(e) => {
        if (e.target === dialog.current) close();
      }}
    >
      <div className="palette-input">
        <Search size={18} />
        <input
          ref={field}
          type="text"
          autoComplete="off"
          spellCheck="false"
          role="combobox"
          aria-expanded="true"
          aria-controls="palette-list"
          aria-autocomplete="list"
          aria-activedescendant={active ? "palette-item-" + index : undefined}
          aria-label={findFiles ? "Find a file" : "Search tasks and actions"}
          placeholder={findFiles ? "File name or path, then :line" : "Search tasks, agents and actions…"}
          value={input}
          onChange={(e) => {
            keyboard.current = true;
            search(e.target.value);
            highlight("");
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
              e.preventDefault();
              close();
              return;
            }
            if (e.key === "Enter") {
              e.preventDefault();
              choose(active);
              return;
            }
            if (!items.length || !["ArrowDown", "ArrowUp", "PageDown", "PageUp"].includes(e.key)) return;
            e.preventDefault();
            keyboard.current = true;
            const offset = (e.key.startsWith("Page") ? 6 : 1) * (e.key.endsWith("Down") ? 1 : -1);
            const next =
              Math.abs(offset) === 1
                ? (index + offset + items.length) % items.length
                : Math.max(0, Math.min(items.length - 1, index + offset));
            highlight(items[next].id);
          }}
        />
        <button className="nav-icon" aria-label="Close palette" onClick={close}>
          <X size={17} />
        </button>
      </div>
      <div className="palette-list" role="listbox" aria-label="Results" id="palette-list">
        {items.map((item, i) => (
          <Fragment key={item.id}>
            {items[i - 1]?.section !== item.section && (
              <div className="palette-section" role="presentation">
                {item.section}
              </div>
            )}
            <div
              id={"palette-item-" + i}
              role="option"
              aria-selected={i === index}
              aria-label={[item.section, item.label, item.context].filter(Boolean).join(" · ")}
              onPointerMove={(e) => {
                if (e.pointerType === "mouse") {
                  keyboard.current = false;
                  highlight(item.id);
                }
              }}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => choose(item)}
            >
              {item.icon}
              <span className="palette-title">
                <strong className="truncate">{item.label}</strong>
                {item.context && <small className="truncate">{item.context}</small>}
              </span>
              {item.shortcut && <kbd>{item.shortcut}</kbd>}
              {i === index && <CornerDownLeft size={14} className="palette-enter" />}
            </div>
          </Fragment>
        ))}
        {findFiles &&
          rows.map(
            (r) =>
              r.error && (
                <p key={r.workspace.id} className="nav-empty" role="status">
                  {workspaceName(r.workspace, targets)} · {r.workspace.host} · {r.error}
                </p>
              )
          )}
        {loading ? (
          <p className="nav-empty" role="status">
            Finding files…
          </p>
        ) : (
          !items.length && (
            <p className="nav-empty" role="status">
              {findFiles
                ? "No files found. Try part of the path."
                : "No matches. Try a task name, folder or machine."}
            </p>
          )
        )}
      </div>
      <footer>
        <span>{items.length ? index + 1 + " of " + items.length : "No results"}</span>
        {findFiles ? (
          <span>
            {rows.some((r) => r.files.length > 16) ? "Top 16 per checkout · " : ""}Add <kbd>:42</kbd> for a line
          </span>
        ) : (
          <span>
            Type <kbd>&gt;</kbd> for actions
          </span>
        )}
      </footer>
    </dialog>
  );
}
