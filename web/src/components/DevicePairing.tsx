import { useEffect, useRef, useState } from "react";
import { copyText, formatTime } from "../api";
import type { MobilePairLink, WebPairLink } from "../types";
import { useStore } from "../store";
import { ClipboardCopy, QrCode } from "./Icons";

// A code grants access. Never show the previous result under a new role,
// an edited origin or an updated machine. No request is replayed on mount.
function useLink<T extends WebPairLink | MobilePairLink>() {
  const request = useRef(0);
  const [link, setLink] = useState<T>();
  const [busy, loading] = useState(false);
  const [error, fail] = useState("");
  const reset = () => {
    request.current++;
    setLink(undefined);
    loading(false);
    fail("");
  };
  async function create(load: () => Promise<T>) {
    if (busy) return;
    reset();
    const n = request.current;
    loading(true);
    try {
      const data = await load();
      if (n === request.current) setLink(data);
    } catch (e) {
      if (n === request.current) fail((e as Error).message);
    } finally {
      if (n === request.current) loading(false);
    }
  }
  useEffect(() => {
    if (!link) return;
    const expire = () => {
      if (Date.now() < link.expires_at_ms) return;
      setLink(undefined);
      fail("The link expired. Create another to continue.");
    };
    const timer = window.setTimeout(expire, Math.max(0, link.expires_at_ms - Date.now() + 10));
    document.addEventListener("visibilitychange", expire);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", expire);
    };
  }, [link]);
  return { link, busy, error, reset, create };
}

// Give every module the same number of device pixels. A CSS border or
// fractional SVG scaling can turn the timing pattern into uneven stripes.
function PairImage({ svg }: { svg: string }) {
  const grid = Number(svg.match(/viewBox="0 0 (\d+) \d+"/)?.[1]) || 69;
  const [scale, resize] = useState(() => window.devicePixelRatio || 1);
  useEffect(() => {
    const update = () => resize(window.devicePixelRatio || 1);
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, []);
  const modules = Math.min(160, grid);
  const size = (modules * Math.max(1, Math.round((214 * scale) / modules))) / scale;
  return (
    <img
      style={{ width: size }}
      alt="Single-use pairing code"
      src={"data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg)}
    />
  );
}

function PairCode({ link }: { link: WebPairLink | MobilePairLink }) {
  const web = "ticket" in link;
  // Older daemons truncated codes beyond their version 14 byte limit.
  const scannable = !!link.qr_svg && new TextEncoder().encode(link.pair_url).length <= 458;
  const [manual, select] = useState("");
  const [message, report] = useState("");
  const copy = async (data: string, label: string) => {
    if (await copyText(data)) {
      report(label + " copied.");
      select("");
    } else {
      select(data);
      report("Select and copy the text below.");
    }
  };
  return (
    <div className="pair-code">
      {scannable && <PairImage svg={link.qr_svg} />}
      <div>
        <h4>{scannable ? "Scan with your phone camera" : "Open the full link on your phone"}</h4>
        {!scannable && <p>This address is too long for the QR code. Copy the link and open it privately.</p>}
        <p>
          {web
            ? (link.role === "viewer" ? "View only" : "Control") + " · " + link.node_name
            : "Daemon access · " + new URL(link.pair_url).host}
        </p>
        <p>Single use · expires at {formatTime(link.expires_at_ms)}</p>
        <div className="flex flex-wrap gap-1 mt-2">
          <button className="w-btn" type="button" onClick={() => copy(link.pair_url, "Link")}>
            <ClipboardCopy size={14} /> Copy link
          </button>
          {web && (
            <button className="w-btn w-btn-ghost" type="button" onClick={() => copy(link.ticket, "Ticket")}>
              Copy ticket
            </button>
          )}
        </div>
        <span role="status">{message}</span>
        {manual && (
          <input
            className="w-input"
            aria-label="Pairing code to copy"
            readOnly
            value={manual}
            onFocus={(e) => e.target.select()}
          />
        )}
      </div>
    </div>
  );
}

export function DevicePairing() {
  const { transport, info } = useStore();
  const [role, choose] = useState<"client" | "viewer">("client");
  const { link, error, create, reset, busy } = useLink<WebPairLink>();
  const host = info?.node_name || "this machine";
  const generate = () =>
    create(async () => {
      const data = await transport.createWebPairLink(role, 600);
      if (data.role !== role)
        throw new Error("The requested access level wasn’t confirmed. Check the host version.");
      return data;
    });
  return (
    <section className="setup-block">
      <h3>Pair a phone or browser</h3>
      <p>Connect to {host} over Iroh. Keep the machine awake and Wisp running.</p>
      <div className="pair-actions">
        <div className="w-segment" role="group" aria-label="Device access">
          {(["client", "viewer"] as const).map((r) => (
            <button
              key={r}
              type="button"
              className="w-segment-item"
              aria-pressed={role === r}
              data-active={role === r}
              onClick={() => {
                if (role !== r) {
                  reset();
                  choose(r);
                }
              }}
            >
              {r === "client" ? "Control" : "View only"}
            </button>
          ))}
        </div>
        <button
          type="button"
          className={"w-btn " + (link ? "" : "w-btn-primary")}
          onClick={generate}
          disabled={busy}
        >
          <QrCode size={16} />
          {busy ? "Creating…" : link ? "New code" : "Create pairing code"}
        </button>
      </div>
      <p>
        {role === "viewer"
          ? "The device can read work and cannot make changes."
          : "The device can direct agents and act within this host’s permissions."}{" "}
        Share the code only with a trusted device.
      </p>
      {error && (
        <p role="alert">
          {error.includes("no reachable Iroh relay")
            ? "This host has no Iroh relay. Restart without --local-only or use a trusted local network below."
            : error}
        </p>
      )}
      {link && <PairCode link={link} />}
    </section>
  );
}

export function NetworkPairing() {
  const { transport, auth, refreshAuth } = useStore();
  const { link, error, create, reset, busy } = useLink<MobilePairLink>();
  const enabled = auth?.remote_access_enabled;
  const origins = auth?.detected_origins.filter((o) => o.kind !== "loopback") || [];
  const [custom, change] = useState("");
  const [selection, select] = useState("");
  const selected = origins.find((o) => o.url === selection) || origins.find((o) => o.recommended) || origins[0];
  const [problem, fail] = useState("");
  const [saving, save] = useState(false);
  const toggle = async (enable: boolean) => {
    if (saving) return;
    reset();
    fail("");
    save(true);
    try {
      await transport.toggleRemoteAccess(enable);
      await refreshAuth();
    } catch (e) {
      fail((e as Error).message);
    } finally {
      save(false);
    }
  };
  const origin = custom.trim() || selected?.url;
  return (
    <details className="network-setup">
      <summary>Local network access{enabled ? " · Enabled" : ""}</summary>
      <div className="setup-block">
        <p>
          This opens the daemon’s web interface on a network listener. A paired browser has operator access. Use
          HTTPS or a trusted encrypted network.
        </p>
        {!enabled ? (
          <button type="button" className="w-btn" disabled={!auth || saving} onClick={() => toggle(true)}>
            Enable LAN HTTP
          </button>
        ) : (
          <>
            {auth?.lan_listener_active && (
              <button type="button" className="w-btn" disabled={saving} onClick={() => toggle(false)}>
                Turn off LAN access
              </button>
            )}
            {!!origins.length && (
              <label>
                Network address
                <select
                  className="w-input"
                  value={selected?.url}
                  onChange={(e) => {
                    reset();
                    select(e.target.value);
                    change("");
                  }}
                >
                  {origins.map((o) => (
                    <option key={o.url} value={o.url}>
                      {o.label} · {o.url}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <label>
              Custom origin (optional)
              <input
                className="w-input"
                type="url"
                inputMode="url"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                placeholder="https://my-machine"
                value={custom}
                onChange={(e) => {
                  reset();
                  change(e.target.value);
                }}
              />
            </label>
            <button
              type="button"
              className="w-btn"
              disabled={saving || busy || !origin}
              onClick={() => create(() => transport.createMobilePairLink(origin))}
            >
              {busy ? "Creating…" : "Create local code"}
            </button>
            {link && <PairCode link={link} />}
          </>
        )}
        {(problem || error) && <p role="alert">{problem || error}</p>}
      </div>
    </details>
  );
}
