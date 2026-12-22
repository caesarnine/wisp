import { useState, useEffect } from "react";
import { useStore } from "../store";
import { useDelivery, type Check } from "./delivery";
import type { Workspace } from "./model";

type Output = { stdout?: string; stderr?: string; truncated?: boolean; error?: string; reason?: string };
type Report = { run: Check; output: Output };

export function useCommand(ws: Workspace) {
  const { transport } = useStore();
  return <T>(command: Record<string, unknown>) =>
    transport.work<T>(ws.node, { op: "check", checkout_id: ws.id, command });
}

export function useRunLog(ws: Workspace, run: Check, locked = false) {
  const { refreshAll } = useDelivery();
  const request = useCommand(ws);
  const [output, show] = useState<Output>();
  const [error, fail] = useState("");
  const active = run.status === "running";
  const [tick, increment] = useState(0);
  useEffect(() => {
    let live = true,
      timer: number;
    let busy = false;
    const poll = async () => {
      if (!live || busy || document.hidden) return;
      busy = true;
      let later = 1200;
      try {
        const data = await request<Report>({ action: "log", run_id: run.id });
        if (!live) return;
        show(data.output);
        fail("");
        if (active && data.run.status !== "running") refreshAll();
      } catch (err) {
        if (live) fail((err as Error).message);
        later = 5000;
      } finally {
        busy = false;
        if (live && active) timer = window.setTimeout(poll, later);
      }
    };
    const resume = () => {
      window.clearTimeout(timer);
      if (!document.hidden) void poll();
    };
    if (!locked) void poll();
    if (!locked) document.addEventListener("visibilitychange", resume);
    return () => {
      live = false;
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", resume);
    };
  }, [run.id, active, tick, locked]);
  const transcript = [output?.error, output?.reason, output?.stdout, output?.stderr].filter(Boolean).join("\n");
  return { output, error, fail, refresh: () => increment((t) => t + 1), transcript };
}
