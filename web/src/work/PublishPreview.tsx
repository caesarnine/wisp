import { useEffect, useState } from "react";
import { useStore } from "../store";
import { useWork } from "./context";
import { git, short, type Summary } from "./delivery";
import type { Workspace } from "./model";

interface Outgoing {
  confirmation: string;
  branch: string | null;
  tip: string | null;
  ancestor: string | null;
  tracking: boolean;
  commits: number | null;
  subject: string | null;
  files: { status: string; path: string }[];
  truncated: boolean;
}

export function usePublication(ws: Workspace, s: Summary, remote?: string, base?: string) {
  const { machines } = useWork();
  const { transport } = useStore();
  const supported = (machines.get(ws.node)?.work_version || 0) >= 11;
  const expected = !!remote && !!s.head && !!s.branch && base !== "";
  const [attempt, retry] = useState(0);
  const key = JSON.stringify([ws.id, remote, base, s.stamp, attempt]);
  const [response, record] = useState<{ key: string; data?: Outgoing; error?: string }>();
  useEffect(() => {
    if (!supported || !expected) return;
    let visible = true;
    const timer = window.setTimeout(
      () => {
        git<Outgoing>(transport, ws, { action: "outgoing", stamp: s.stamp, remote, base })
          .then((data) => {
            if (visible) record({ key, data });
          })
          .catch((err) => {
            if (visible) record({ key, error: err.message });
          });
      },
      base ? 180 : 0
    );
    return () => {
      visible = false;
      clearTimeout(timer);
    };
  }, [transport, supported, expected, key]);
  if (!expected) return { blocked: false, preview: null };
  if (!supported)
    return {
      blocked: false,
      preview: (
        <p className="task-sub">
          Update this host to preview committed files here. Review the branch in Git first.
        </p>
      ),
    };
  const state = response?.key === key ? response : undefined;
  if (state?.error)
    return {
      blocked: true,
      preview: (
        <div role="alert">
          {state.error}{" "}
          <button className="w-btn" onClick={() => retry((n) => n + 1)}>
            Retry comparison
          </button>
        </div>
      ),
    };
  const data = state?.data;
  if (!data) return { blocked: true, preview: <p role="status">Checking committed files…</p> };
  const tracking = data.tracking ? "Last fetched" : base ? "Local base" : "New branch comparison";
  const count = data.commits || 0;
  return {
    blocked: false,
    confirmation: data.confirmation,
    subject: data.subject,
    preview: (
      <div className="publish-review">
        {data.branch ? (
          <>
            <p className="task-sub">
              {tracking} · {data.branch} · {short(data.tip)}
            </p>
            <details open={data.files.length <= 4}>
              <summary>
                {count} {count === 1 ? "commit" : "commits"} · {data.files.length}
                {data.truncated ? "+" : ""} {data.files.length === 1 ? "file" : "files"}
              </summary>
              <ul>
                {data.files.map((f) => (
                  <li key={f.path}>
                    <span>{f.status}</span>
                    <code>{f.path}</code>
                  </li>
                ))}
              </ul>
              {data.truncated && (
                <p className="task-sub">List shortened. Review the entire branch in the terminal.</p>
              )}
              {count > 1 && (
                <p className="task-sub">
                  Net changes from {short(data.ancestor)}. Earlier commits can include other files.
                </p>
              )}
            </details>
            {!base && data.tracking && data.tip !== data.ancestor && (
              <p role="alert">The remote branch has other commits. Synchronize in Git before pushing.</p>
            )}
            {!data.tracking && (
              <p className="task-sub">
                {base ? "The remote base is unverified." : "No matching remote branch in this checkout’s cache."}
              </p>
            )}
          </>
        ) : (
          <p className="task-sub">
            No local comparison for {remote}/{base || s.branch}. Review commit {short(s.head)} and its history in
            Git first.
          </p>
        )}
      </div>
    ),
  };
}
