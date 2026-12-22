import React, { useEffect, useRef, useState } from "react";
import { ArrowLeft, FolderGit2, Monitor } from "lucide-react";
import { useStore } from "../store";
import type { SessionSummary } from "../types";
import { useWork } from "./context";
import { isReady } from "./WorkspacePicker";
import { detail } from "./handoff";
import type { ChangeFile } from "./delivery";

export function Step({ title, back, disabled = false }: { title: string; back: () => void; disabled?: boolean }) {
  const ref = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    ref.current?.closest("dialog")?.scrollTo(0, 0);
    ref.current?.focus({ preventScroll: true });
  }, [title]);
  return (
    <div className="flex gap-2 items-center">
      <button
        type="button"
        className="nav-icon"
        aria-label="Back"
        data-navigate-back
        onClick={back}
        disabled={disabled}
      >
        <ArrowLeft size={17} />
      </button>
      <h3 ref={ref} tabIndex={-1} data-step="" className="font-semibold">
        {title}
      </h3>
    </div>
  );
}

export function useTargets(move?: SessionSummary) {
  const { hostPeers, getPeerDrivers } = useStore();
  const { machines, readOnly, errors } = useWork();
  return hostPeers
    .filter((p) => p.endpoint_id !== move?.owner_node)
    .map((p) => {
      const machine = machines.get(p.endpoint_id);
      const cap = machine?.access;
      const reason =
        (!p.online && !p.is_local) || errors.has(p.endpoint_id)
          ? "offline"
          : readOnly(p.endpoint_id)
            ? "read only"
            : !machine
              ? "checking…"
              : (machine.work_version || 0) < 5
                ? "update host"
                : !cap?.spawn || !cap.workspace || (move && !cap.migrate)
                  ? "access disabled"
                  : !getPeerDrivers(p.endpoint_id).some((d) => isReady(d) && (!move || d.name === move.driver))
                    ? move
                      ? move.driver + " unavailable"
                      : "no ready agent"
                    : "";
      return { id: p.endpoint_id, label: p.label, machine, reason };
    });
}

export function Machines({
  node,
  targets,
  choose,
}: {
  node: string;
  targets: ReturnType<typeof useTargets>;
  choose: (to: string) => void;
}) {
  const [filter, limit] = useState("");
  const labels = [...new Set(targets.flatMap((t) => t.machine?.profile.capabilities || []))].sort();
  const matches = targets.filter((t) => !filter || t.machine?.profile.capabilities.includes(filter));
  const selected = matches.find((t) => t.id === node);
  const profile = selected?.machine?.profile;
  return (
    <div className="transfer-target">
      {!!labels.length && (
        <label>
          Required capability
          <select
            className="w-input"
            value={filter}
            onChange={(e) => {
              const label = e.target.value;
              limit(label);
              if (label && !profile?.capabilities.includes(label))
                choose(targets.find((t) => !t.reason && t.machine?.profile.capabilities.includes(label))?.id || "");
            }}
          >
            <option value="">Any</option>
            {labels.map((l) => (
              <option key={l}>{l}</option>
            ))}
          </select>
        </label>
      )}
      <label>
        Machine
        <select
          aria-label="Machine"
          className="w-input"
          value={selected?.id || ""}
          onChange={(e) => choose(e.target.value)}
        >
          <option value="" disabled>
            Choose machine
          </option>
          {matches.map((t) => (
            <option key={t.id} disabled={!!t.reason} value={t.id}>
              {t.label}
              {t.reason && " · " + t.reason}
            </option>
          ))}
        </select>
      </label>
      {selected && (
        <p className="task-sub">
          <Monitor size={14} />
          {[selected.reason || "Ready", profile?.description, ...(profile?.capabilities || [])]
            .filter(Boolean)
            .join(" · ")}
        </p>
      )}
      {!matches.some((t) => !t.reason) && (
        <p className="task-sub" role="status">
          No compatible machine. Pair the hosts with each other and check agent setup and workspace access.
        </p>
      )}
    </div>
  );
}

export function Destination({
  label,
  value,
  change,
  browse,
  saved,
}: {
  label: string;
  value: string;
  change: (to: string) => void;
  browse: () => void;
  saved?: boolean;
}) {
  const id = React.useId();
  return (
    <div className="transfer-destination">
      <label htmlFor={id}>{label}</label>
      <span className="flex gap-1 items-baseline">
        <input
          id={id}
          className="w-input w-mono min-w-0 flex-1"
          value={value}
          placeholder="Choose a checkout"
          onChange={(e) => change(e.target.value)}
        />
        <button className="w-btn" type="button" onClick={browse}>
          <FolderGit2 size={15} />
          Browse
        </button>
      </span>
      {saved && <p className="task-sub">Previously verified here. Checked again before sending.</p>}
    </div>
  );
}

export function FileSummary({
  files,
  included,
  plain,
}: {
  files: ChangeFile[];
  included?: string[];
  plain?: boolean;
}) {
  const set = included && new Set(included);
  const keep = files.filter((f) => !set || set.has(f.path));
  const omitted = files.filter((f) => set && !set.has(f.path));
  const line = (file: ChangeFile) => (
    <li key={file.path}>
      <code>{file.path}</code>
      <span>{plain ? "File" : detail(file)}</span>
    </li>
  );
  return (
    <div className="transfer-files">
      {!!keep.length ? (
        <details open={keep.length <= 8}>
          <summary>
            {keep.length} included
            {!plain &&
              keep.some((f) => f.untracked) &&
              " · " + keep.filter((f) => f.untracked).length + " untracked"}
          </summary>
          <ul>{keep.map(line)}</ul>
        </details>
      ) : (
        <p className="task-sub">No local files included</p>
      )}
      {!!omitted.length && (
        <details>
          <summary>{omitted.length} excluded</summary>
          <ul>{omitted.map(line)}</ul>
        </details>
      )}
      <p className="task-sub">
        {plain
          ? "Skips links, Git metadata and generated folders."
          : "Ignored files stay here. Staged and unstaged edits stay separate."}
      </p>
    </div>
  );
}
