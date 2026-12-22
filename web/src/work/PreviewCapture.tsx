import { useEffect, useRef, useState } from "react";
import { Camera } from "lucide-react";
import { ArtifactLink } from "../components/Timeline";
import { useBlobImage } from "../components/useBlobImage";
import { useWork } from "./context";
import { remember, stored, useDelivery, type Check } from "./delivery";
import { uniqueId } from "./drafts";
import { workspaceName, type Workspace } from "./model";
import { useCommand, useRunLog } from "./runLog";

export function PreviewCapture({
  ws,
  value,
  input,
  defaultPort,
  direct,
}: {
  ws: Workspace;
  value: string;
  input: (value: string) => void;
  defaultPort: number;
  direct: boolean;
}) {
  const { current } = useWork();
  const { states, reload } = useDelivery();
  const key = "wisp.preview.capture." + ws.id;
  const [pending, record] = useState<string>(() => stored(key, ""));
  const [desktop, resize] = useState(() => stored(key + ".desktop", false));
  const [error, fail] = useState("");
  const [busy, wait] = useState(false);
  const [expanded, expand] = useState(() => stored(key + ".expanded", direct || !!pending));
  const [selected, pick] = useState("");
  const request = useCommand(ws);
  const sending = useRef(false);
  const load = states.get(ws.id);
  const history = load?.data?.validation?.items.filter((item) => item.preview) || [];
  const run = history.find((item) => item.id === selected) || history[0];
  const running = history.find((item) => item.status === "running");
  const found = pending && history.find((item) => item.request_id === pending);
  const port = Number(value || defaultPort);
  const save = (id: string) => {
    record(id);
    remember(key, id || null);
  };

  // Resolve a lost acknowledgement by looking up the request on the host.
  // A new visit to the service must always be an explicit action.
  useEffect(() => {
    if (found) {
      save("");
      pick(found.id);
      fail("");
    }
  }, [found]);
  useEffect(() => {
    if (expanded) void reload(ws);
  }, [expanded, ws.id, reload]);
  async function capture() {
    if (sending.current || running || pending || !port) return;
    const request_id = uniqueId();
    sending.current = true;
    save(request_id);
    wait(true);
    fail("");
    try {
      const result = await request<Check>({ action: "preview", request_id, port, desktop });
      pick(result.id);
      await reload(ws);
    } catch (err) {
      fail((err as Error).message);
      await reload(ws);
    } finally {
      sending.current = false;
      wait(false);
    }
  }
  return (
    <details
      className="host-preview"
      open={expanded}
      onToggle={(e) => {
        expand(e.currentTarget.open);
        remember(key + ".expanded", e.currentTarget.open);
      }}
    >
      <summary>Screenshot on {ws.host}</summary>
      {expanded && (
        <>
          <p className="task-sub">
            Open a trusted local service in a fresh Chrome profile on {ws.host}. The page can load external
            resources. The image is saved with {workspaceName(ws, current?.workspaces)}.
          </p>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void capture();
            }}
          >
            <label>
              Port
              <input
                type="number"
                className="w-input w-mono"
                aria-label="Screenshot port"
                min={1}
                max={65535}
                placeholder={String(defaultPort)}
                inputMode="numeric"
                value={value}
                onChange={(e) => input(e.target.value)}
              />
            </label>
            <label>
              Window
              <select
                className="w-input"
                value={desktop ? "desktop" : "phone"}
                onChange={(e) => {
                  resize(e.target.value === "desktop");
                  remember(key + ".desktop", e.target.value === "desktop");
                }}
              >
                <option value="phone">Phone · 390 × 844</option>
                <option value="desktop">Desktop · 1366 × 900</option>
              </select>
            </label>
            <button className="w-btn w-btn-primary" disabled={busy || !!pending || !!running || !port}>
              <Camera size={15} />
              {busy || running ? "Capturing…" : "Capture screenshot"}
            </button>
          </form>
          {(error || (pending && !busy && !found && !load?.busy)) && (
            <div className="git-notice" role="alert">
              {error || load?.error || "No matching capture found. Check the host before trying again."}
              <button className="w-btn" onClick={() => void reload(ws)}>
                Check outcome
              </button>
              <button
                className="w-btn"
                onClick={() => {
                  save("");
                  fail("");
                }}
              >
                I checked the host
              </button>
            </div>
          )}
          {history.length > 1 && (
            <select
              aria-label="Saved screenshots"
              value={run?.id}
              className="w-input"
              onChange={(e) => pick(e.target.value)}
            >
              {history.map((item) => (
                <option key={item.id} value={item.id}>
                  {label(item)}
                </option>
              ))}
            </select>
          )}
          {run && <Snapshot key={run.id} ws={ws} run={run} />}
          {running && run?.id !== running.id && <LiveStatus ws={ws} run={running} />}
        </>
      )}
    </details>
  );
}

function label(run: Check) {
  return (
    ":" +
    run.preview?.port +
    " · " +
    (run.preview?.desktop ? "Desktop" : "Phone") +
    " · " +
    new Date(run.started_at_ms).toLocaleString()
  );
}
function LiveStatus({ ws, run }: { ws: Workspace; run: Check }) {
  const { transcript, error, refresh } = useRunLog(ws, run);
  return (
    <>
      {error && (
        <p role="alert">
          {error}{" "}
          <button className="w-btn" onClick={refresh}>
            Reload log
          </button>
        </p>
      )}
      {run.status === "running" ? (
        <p role="status">Capturing {label(run)}…</p>
      ) : (
        <div role="alert">
          <p>Capture {run.status.replace("_", " ")}. Check the service and the host browser.</p>
          {run.artifact_error && <p>{run.artifact_error}</p>}
          {transcript && (
            <details>
              <summary>Browser log</summary>
              <pre className="run-output">{transcript}</pre>
            </details>
          )}
        </div>
      )}
    </>
  );
}
function Snapshot({ ws, run }: { ws: Workspace; run: Check }) {
  const image = run.artifact;
  const [zoom, scale] = useState(false);
  const { url: src, error, retry, failed } = useBlobImage(ws.node, image);
  if (!image || run.status !== "passed") return <LiveStatus ws={ws} run={run} />;
  return (
    <figure>
      <figcaption className="task-sub">{label(run)}</figcaption>
      {error ? (
        <p role="alert">
          {error}{" "}
          <button className="w-btn" onClick={retry}>
            Retry image
          </button>
        </p>
      ) : src ? (
        <div className="capture-scroll">
          <button
            aria-label={zoom ? "Fit screenshot" : "View at actual size"}
            onClick={() => scale(!zoom)}
            data-zoom={zoom}
          >
            <img src={src} alt={"Screenshot on " + ws.host + label(run)} onError={failed} />
          </button>
        </div>
      ) : (
        <p role="status">Loading image…</p>
      )}
      <ArtifactLink
        name={image.name}
        mime={image.mime}
        ownerNode={ws.node}
        blobHash={image.blob_hash}
        bytes={image.bytes}
      />
    </figure>
  );
}
