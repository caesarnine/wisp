import { useEffect, useState, type ComponentProps, type ComponentType } from "react";
import { useStore } from "../store";
import { Overlay } from "./Overlay";

// Keep large, optional tools out of startup. A network drop or an old app tab
// pointing at a retired asset must leave the rest of the task usable.
export function deferred<P extends object>(
  load: () => Promise<ComponentType<P>>,
  Fallback: ComponentType<{ error: boolean }>
) {
  let loaded: ComponentType<P> | undefined;
  return function Deferred(props: P) {
    const [View, ready] = useState(() => loaded);
    const [error, fail] = useState(false);
    useEffect(() => {
      if (View) return;
      let active = true;
      load()
        .then((m) => {
          loaded = m;
          if (active) ready(() => m);
        })
        .catch(() => {
          if (active) fail(true);
        });
      return () => {
        active = false;
      };
    }, [View]);
    return View ? <View {...props} /> : <Fallback error={error} />;
  };
}
function SetupLoading({ error }: { error: boolean }) {
  const { setConnectModal } = useStore();
  const close = () => setConnectModal(null);
  return (
    <Overlay close={close} title="Machine setup">
      <div className="w-work-dialog p-5">
        <p role="status">
          {error ? "Couldn’t load machine setup. Check the connection and refresh Wisp." : "Loading machine setup…"}
        </p>
        <button className="w-btn mt-3" onClick={close}>
          Close
        </button>
      </div>
    </Overlay>
  );
}
function ShellLoading({ error }: { error: boolean }) {
  return (
    <p role="status" className="nav-empty">
      {error ? "Couldn’t load the terminal. Check the connection and refresh Wisp." : "Loading terminal…"}
    </p>
  );
}
export const Setup = deferred(() => import("./FleetConnectModal").then((m) => m.FleetConnectModal), SetupLoading);
export const TerminalPanel = deferred(() => import("./TerminalPanel").then((m) => m.TerminalPanel), ShellLoading);
type ShellProps = ComponentProps<typeof import("./TerminalPanel").XtermSessionView>;
export const SetupTerminal = deferred<ShellProps>(
  () => import("./TerminalPanel").then((m) => m.XtermSessionView),
  ShellLoading
);
