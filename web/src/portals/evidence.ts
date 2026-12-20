import { useEffect, useRef, useState, type RefObject } from "react";
import type { PreviewTools } from "./model";
import { usePortals } from "./context";

// A frame can supply evidence only in response to a request the operator
// made in this exact view. The result stays in the reply sheet until Send.
type Pending = {
  kind: "inspect" | "screenshot";
  token: string;
  complete: (value: string) => void;
  fail: (error: Error) => void;
};
export function useEvidence(
  id: string,
  view: string,
  frame: RefObject<HTMLIFrameElement | null>,
  bridge: RefObject<MessagePort | null>,
) {
  const { views } = usePortals();
  const [picking, setPicking] = useState(false);
  const request = useRef<Pending | null>(null);
  const cancel = () => {
    const pending = request.current;
    if (!pending) return;
    bridge.current?.postMessage({ type: "cancel-inspect", token: pending.token });
    pending.complete("");
  };
  const receive = (data: { token: unknown; value?: unknown }) => {
    const pending = request.current;
    if (!pending || pending.token !== data.token) return;
    const value = typeof data.value === "string" ? data.value : "";
    if (pending.kind === "inspect") {
      pending.complete(
        value
          .replace(/[\x00-\x1f\x7f]/g, " ")
          .trim()
          .slice(0, 180),
      );
    } else if (
      value.length < 10_000_000 &&
      /^data:image\/png;base64,iVBORw0KGgo[A-Za-z0-9+/=]+$/.test(value)
    ) {
      pending.complete(value);
    } else {
      pending.fail(new Error("Couldn’t capture this app. You can attach a screenshot instead."));
    }
  };
  useEffect(() => {
    const visible = () => Boolean(frame.current?.clientWidth && bridge.current);
    const send = (kind: Pending["kind"], script?: string) =>
      new Promise<string>((resolve, reject) => {
        const port = bridge.current;
        if (!port || !visible() || views.current.get(id)?.view !== view || request.current) {
          reject(new Error("Reopen this preview to capture the current screen."));
          return;
        }
        const token = crypto.getRandomValues(new Uint32Array(4)).join("-");
        const clear = () => {
          if (request.current?.token !== token) return;
          clearTimeout(timer);
          request.current = null;
          setPicking(false);
        };
        const timer = window.setTimeout(
          () => {
            port.postMessage({ type: "cancel-inspect", token });
            clear();
            reject(
              new Error(
                kind === "inspect"
                  ? "Selection timed out."
                  : "Couldn’t capture this app. Try attaching an image.",
              ),
            );
          },
          kind === "inspect" ? 90_000 : 12_000,
        );
        request.current = {
          token,
          kind,
          complete: (value) => {
            clear();
            resolve(value);
          },
          fail: (error) => {
            clear();
            reject(error);
          },
        };
        if (kind === "inspect") setPicking(true);
        port.postMessage({ type: kind, token, script });
      });
    const tools: PreviewTools = {
      view,
      visible,
      cancel,
      inspect: () => send("inspect"),
      screenshot: async () => {
        const { default: source } = await import("html-to-image/dist/html-to-image.js?raw");
        return send("screenshot", source);
      },
    };
    views.current.set(id, tools);
    return () => {
      request.current?.fail(new Error("The preview changed. Open it again to share evidence."));
      if (views.current.get(id) === tools) views.current.delete(id);
    };
  }, [id, view, frame, bridge, views]);
  useEffect(() => {
    if (!picking) return;
    const exit = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        cancel();
      }
    };
    window.addEventListener("keydown", exit, true);
    return () => window.removeEventListener("keydown", exit, true);
  }, [picking]);
  return { picking, cancel, receive };
}
