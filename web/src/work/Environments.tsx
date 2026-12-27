import { useEffect, useState } from "react";
import { ArrowLeft, Boxes, ChevronRight, FolderGit2, Plus, X } from "lucide-react";
import { useStore } from "../store";
import { useWork } from "./context";
import { uniqueId } from "./drafts";
import { AgentOptions, emptyChoice, FolderPicker, HostPicker, useChoice } from "./WorkspacePicker";
import { driverLabel, ProviderMark } from "./ModelFields";
import { basename, type EnvironmentRef } from "./model";

interface Recipe extends EnvironmentRef {
  name: string;
  description: string;
  driver: string;
  model?: string | null;
  effort?: string | null;
  permission_mode?: string | null;
  folders: { path: string; isolated: boolean }[];
  share_writes: boolean;
  instructions: string;
  setup: string[];
  checks: string[];
  variables: Record<string, string>;
  secrets: Record<string, string>;
  publish_base: string;
  publish_target: string;
  tools: string[];
  allow_agents: boolean;
  retries: number;
  publish: boolean;
  archive_merged: boolean;
}
type Catalog = { revision: number; items: Recipe[] };
function blank(): Recipe {
  return {
    id: "env_" + uniqueId(),
    name: "",
    description: "",
    revision: 0,
    driver: "",
    folders: [],
    share_writes: false,
    instructions: "",
    setup: [],
    checks: [],
    variables: {},
    secrets: {},
    tools: [],
    allow_agents: false,
    retries: 0,
    publish: false,
    archive_merged: false,
    publish_target: "",
    publish_base: "main",
  };
}
const pairs = (rows: Record<string, string>) =>
  Object.entries(rows)
    .map(([key, value]) => key + "=" + value)
    .join("\n");
const lines = (text: string) => text.split(/\r?\n/).filter((row) => row.trim());
function variables(text: string) {
  const pairs = lines(text).map((line) => {
    const i = line.indexOf("=");
    if (i < 1) throw Error("Use one NAME=value per line.");
    return [line.slice(0, i).trim(), line.slice(i + 1)];
  });
  if (new Set(pairs.map(([key]) => key)).size !== pairs.length)
    throw Error("Each variable needs its own name.");
  return Object.fromEntries(pairs);
}

export function Environments({ initial, edit }: { initial?: string; edit?: string }) {
  const { hostPeers, transport } = useStore();
  const { machines, readOnly, errors, start, open } = useWork();
  const [chosen, choose] = useState(initial || "");
  const node = chosen || hostPeers.find((h) => h.is_local)?.endpoint_id || hostPeers[0]?.endpoint_id || "";
  const host = machines.get(node);
  const [catalog, set] = useState<Catalog>();
  const [draft, select] = useState<Recipe>();
  const [error, fail] = useState("");
  const [nonce, reload] = useState(0);
  const [want, wantEdit] = useState(edit);
  const blocked =
    !host?.environment_version || errors.has(node) || !host?.access?.workspace || !host.access.manage;
  const locked = readOnly(node);
  useEffect(() => {
    if (!node || blocked) return;
    let active = true;
    fail("");
    transport
      .work<Catalog>(node, { op: "environments", command: { action: "list" } })
      .then((c) => {
        if (active) {
          set(c);
          if (want) {
            select(c.items.find((item) => item.id === want));
            wantEdit(undefined);
          }
        }
      })
      .catch((e) => {
        if (active) fail(e.message);
      });
    return () => {
      active = false;
    };
  }, [transport, node, blocked, nonce]);
  if (draft && catalog)
    return (
      <EditRecipe
        key={draft.id}
        initial={draft}
        node={node}
        revision={catalog.revision}
        back={() => select(undefined)}
        done={(next) => {
          set(next);
          select(undefined);
        }}
      />
    );
  return (
    <div className="w-work-body recipes">
      <HostPicker
        node={node}
        access="manage"
        onChange={(id) => {
          choose(id);
          set(undefined);
          fail("");
        }}
      />
      {blocked ? (
        <p role="status">
          {errors.get(node) ||
            (!host
              ? "Checking this machine…"
              : !host.environment_version
                ? "Update this machine for reusable environments."
                : "Environments require management and workspace access.")}
        </p>
      ) : error ? (
        <p role="alert">{error}</p>
      ) : catalog ? (
        <>
          {!catalog.items.length && (
            <div className="recipe-empty">
              <Boxes size={27} />
              <strong>Save a workspace for repeated tasks</strong>
              <p>Choose folders, an agent and any commands to run on {host?.name}.</p>
            </div>
          )}
          {catalog.items.map((env) => (
            <div key={env.id} className="recipe-item">
              <button className="recipe-details" disabled={locked} onClick={() => select(env)}>
                <ProviderMark driver={env.driver} size={19} />
                <span>
                  <strong>{env.name}</strong>
                  <small>
                    {driverLabel(env.driver)} ·{" "}
                    {env.folders.length ? basename(env.folders[0].path) : "Scratch"}
                    {env.checks.length > 0 && " · " + env.checks.length + " checks"}
                  </small>
                  {env.description && <small>{env.description}</small>}
                </span>
                <ChevronRight size={15} />
              </button>
              <button
                className="w-btn"
                disabled={locked || !host?.access?.spawn || !host?.access?.prompt}
                onClick={() => {
                  open(null);
                  start("", { node, id: env.id, revision: env.revision });
                }}
              >
                Use
              </button>
            </div>
          ))}
          <button className="w-btn w-btn-primary" disabled={locked} onClick={() => select(blank())}>
            <Plus size={16} />
            New environment
          </button>
        </>
      ) : (
        <p role="status">Loading environments…</p>
      )}
      {!blocked && (
        <button className="w-btn w-btn-ghost" onClick={() => reload(nonce + 1)}>
          Reload environments
        </button>
      )}
    </div>
  );
}

function EditRecipe({
  node,
  initial,
  revision,
  back,
  done,
}: {
  node: string;
  initial: Recipe;
  revision: number;
  back: () => void;
  done: (c: Catalog) => void;
}) {
  const { transport, showToast } = useStore();
  const { machines, refresh, errors, readOnly } = useWork();
  const host = machines.get(node);
  const [e, update] = useState(initial);
  const [choice, change] = useState(
    initial.driver
      ? {
          driver: initial.driver,
          model: initial.model || "",
          effort: initial.effort || "",
          mode: initial.permission_mode || "",
        }
      : emptyChoice
  );
  const { agent, mode } = useChoice(node, choice);
  const [setup, prepare] = useState(e.setup.join("\n"));
  const [checks, verify] = useState(e.checks.join("\n"));
  const [vars, values] = useState(pairs(e.variables));
  const [refs, secrets] = useState(pairs(e.secrets));
  const [tools, requireTools] = useState(e.tools.join(", "));
  const [picking, pick] = useState(false);
  const [busy, wait] = useState(false);
  const [remove, confirm] = useState(false);
  const [error, fail] = useState("");
  const denied = !!(setup.trim() || checks.trim() || vars.trim() || refs.trim()) && !host?.can_run;
  const disabled = busy || errors.has(node) || readOnly(node);
  const share = e.folders.length > 1 && ["claude", "codex"].includes(agent?.name || "");
  async function save(deleting = false) {
    if (disabled || (!deleting && !agent)) return;
    fail("");
    wait(true);
    try {
      const command = deleting
        ? { action: "remove", expected: revision, environment: { id: e.id, revision: e.revision } }
        : {
            action: "save",
            expected: revision,
            environment: {
              ...e,
              driver: agent!.name,
              model: choice.model || null,
              effort: choice.effort || null,
              permission_mode: mode || null,
              share_writes: share && e.share_writes,
              setup: lines(setup),
              checks: lines(checks),
              variables: variables(vars),
              secrets: variables(refs),
              tools: tools.split(/[,\s]+/).filter(Boolean),
            },
          };
      const next = await transport.work<Catalog>(node, { op: "environments", command });
      await refresh(node);
      done(next);
      showToast(deleting ? "Environment removed" : "Environment saved");
    } catch (err) {
      fail((err as Error).message);
    } finally {
      wait(false);
    }
  }
  if (picking)
    return (
      <div className="w-work-body">
        <FolderPicker
          initial={node}
          fixedHost
          forAgent
          template
          onBack={() => pick(false)}
          onPick={({ path, isolated }) => {
            update({ ...e, folders: [...e.folders, { path, isolated }] });
            pick(false);
          }}
        />
      </div>
    );
  return (
    <div className="w-work-body recipe-editor">
      <button className="nav-link" data-navigate-back disabled={busy} onClick={back}>
        <ArrowLeft size={15} />
        {host?.name} · All environments
      </button>
      <label>
        Name
        <input
          className="w-input"
          value={e.name}
          maxLength={100}
          autoFocus
          onChange={(ev) => update({ ...e, name: ev.target.value })}
          placeholder="Payments review"
        />
      </label>
      <label>
        Description
        <input
          className="w-input"
          value={e.description}
          maxLength={600}
          onChange={(ev) => update({ ...e, description: ev.target.value })}
          placeholder="When should a Manager use this?"
        />
      </label>
      <section>
        {e.folders.map((f, i) => (
          <div key={f.path + i} className="recipe-item">
            <div className="recipe-details">
              <FolderGit2 size={15} />
              <span>
                <strong>{basename(f.path)}</strong>
                <small>
                  {i === 0 ? "Working directory · " : ""}
                  {f.isolated ? "New worktree" : "Direct access"}
                </small>
                <small>{f.path}</small>
              </span>
            </div>
            {i > 0 && (
              <button
                className="w-btn w-btn-xs"
                onClick={() => update({ ...e, folders: [f, ...e.folders.filter((_, j) => j !== i)] })}
              >
                Make primary
              </button>
            )}
            <button
              aria-label={"Remove " + basename(f.path)}
              className="nav-icon"
              onClick={() => update({ ...e, folders: e.folders.filter((_, j) => i !== j) })}
            >
              <X size={15} />
            </button>
          </div>
        ))}
        <div className="manager-folder">
          <button className="w-btn" onClick={() => pick(true)}>
            <Plus size={16} />
            Add folder
          </button>
          <span className="w-muted">
            {e.folders.length ? "Worktrees start at the current commit" : "Private scratch space"}
          </span>
        </div>
        {share && (
          <label className="w-work-check">
            <input
              type="checkbox"
              checked={e.share_writes}
              onChange={(ev) => update({ ...e, share_writes: ev.target.checked })}
            />
            Grant access to additional folders
          </label>
        )}
      </section>
      <AgentOptions node={node} value={choice} onChange={change} />
      <label>
        Setup commands
        <textarea
          rows={2}
          className="w-input w-mono"
          value={setup}
          placeholder="One per line, before the first prompt"
          onChange={(ev) => prepare(ev.target.value)}
        />
      </label>
      <label>
        Verification commands
        <textarea
          rows={2}
          className="w-input w-mono"
          value={checks}
          placeholder="One per line, after the agent finishes"
          onChange={(ev) => verify(ev.target.value)}
        />
      </label>
      {denied && <p role="alert">Enable command access on {host?.name} to use commands or variables.</p>}
      {!!host?.lifecycle_version && (
        <details className="manager-advanced">
          <summary>Automatic repairs and delivery</summary>
          <label>
            Repair attempts
            <select
              className="w-input"
              value={e.retries}
              onChange={(ev) => update({ ...e, retries: Number(ev.target.value) })}
            >
              <option value={0}>Ask me on failure</option>
              {[1, 2, 3].map((n) => (
                <option key={n} value={n}>
                  {n} extra {n === 1 ? "turn" : "turns"}
                </option>
              ))}
            </select>
          </label>
          <p className="w-muted">
            Additional turns use your agent subscription. Local checks and CI share this limit. Automatic
            repairs require isolated worktrees and verification commands.
          </p>
          <label className="w-work-check">
            <input
              type="checkbox"
              checked={e.publish}
              onChange={(ev) =>
                update({
                  ...e,
                  publish: ev.target.checked,
                  publish_base: e.publish_base || "main",
                  archive_merged: ev.target.checked && e.archive_merged,
                })
              }
            />
            Push verified commits and open a draft pull request
          </label>
          {e.publish && (
            <>
              <label>
                Base branch
                <input
                  aria-label="Base branch"
                  className="w-input"
                  value={e.publish_base}
                  onChange={(ev) => update({ ...e, publish_base: ev.target.value })}
                />
              </label>
              <p className="w-muted">
                Authorizes publishing to {e.publish_target || "the repository’s origin"} with Git and the
                signed-in GitHub CLI. Use one isolated repository at the fetched base commit. Wisp checks CI
                and review status for up to 24 hours.
              </p>
              <label className="w-work-check">
                <input
                  type="checkbox"
                  checked={e.archive_merged}
                  onChange={(ev) => update({ ...e, archive_merged: ev.target.checked })}
                />
                Archive idle workers after merge
              </label>
              <p className="w-muted">
                Keeps all files and history. Managers and workers with pending messages stay available.
              </p>
            </>
          )}
        </details>
      )}
      <details className="manager-advanced">
        <summary>Tools, variables and instructions</summary>
        <label>
          Required tools
          <input
            className="w-input"
            placeholder="git, node"
            value={tools}
            onChange={(ev) => requireTools(ev.target.value)}
          />
        </label>
        <label>
          Project variables
          <textarea
            className="w-input w-mono"
            rows={2}
            placeholder="REGION=west"
            value={vars}
            onChange={(ev) => values(ev.target.value)}
          />
        </label>
        <p className="w-muted">Non-secret NAME=value pairs. Commands get NAME. Agents get WISP_VAR_NAME.</p>
        <label>
          Secret references
          <textarea
            className="w-input w-mono"
            rows={2}
            placeholder="API_TOKEN=local_token_name"
            value={refs}
            onChange={(ev) => secrets(ev.target.value)}
          />
        </label>
        <p className="w-muted">
          Use a private file name in the machine’s Wisp secrets folder. Never paste a secret. Commands receive
          these values and their output is hidden.
        </p>
        <label>
          Initialization instructions
          <textarea
            className="w-input"
            rows={3}
            value={e.instructions}
            maxLength={4096}
            onChange={(ev) => update({ ...e, instructions: ev.target.value })}
          />
        </label>
      </details>
      <label className="w-work-check">
        <input
          type="checkbox"
          checked={e.allow_agents}
          onChange={(ev) => update({ ...e, allow_agents: ev.target.checked })}
        />
        Allow authorized agents to choose this environment
      </label>
      {e.allow_agents && (
        <p className="w-muted">
          Delegation may start these commands, including any configured secret access. Repositories must use
          isolated worktrees.
        </p>
      )}
      {error && <p role="alert">{error}</p>}
      {remove && (
        <p>
          Remove this environment? Existing results and drafts stay available. New prompts, checks and
          publishing will require a new conversation.
        </p>
      )}
      <div className="dialog-actions">
        {e.revision !== 0 && (
          <button
            className="w-btn w-btn-ghost"
            disabled={disabled}
            onClick={() => (remove ? void save(true) : confirm(true))}
          >
            {remove ? "Confirm removal" : "Remove"}
          </button>
        )}
        <button
          className="w-btn w-btn-primary"
          disabled={disabled || denied || !agent || !e.name.trim()}
          onClick={() => save()}
        >
          Save environment
        </button>
      </div>
    </div>
  );
}
