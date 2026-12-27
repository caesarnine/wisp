import { useStore } from "../store";
import { useWork } from "../work/context";
import { deferred } from "./Setup";
import { Overlay } from "./Overlay";

// A retired asset or a dropped connection must leave the conversation usable.
// The caller mounts these only after the user opens the relevant surface.
function Loading({ error }: { error: boolean }) {
  const { open, panel } = useWork();
  const { activeModal, setActiveModal, setMobileNewSheetOpen } = useStore();
  const close = () =>
    panel ? open(null) : activeModal ? setActiveModal(null) : setMobileNewSheetOpen(false);
  if (!error)
    return (
      <p className="nav-empty" role="status">
        Loading…
      </p>
    );
  return (
    <Overlay close={close} title="Unable to load">
      <div className="w-work-dialog p-5">
        <p role="alert">Check the connection and refresh Wisp to load this view.</p>
        <button className="w-btn mt-3" onClick={close}>
          Close
        </button>
      </div>
    </Overlay>
  );
}
export const NewSessionCanvas = deferred<{ mobile?: boolean }>(
  () => import("./NewSessionCanvas").then((m) => m.NewSessionCanvas),
  Loading
);
export const SessionModals = deferred(() => import("./SessionModals").then((m) => m.SessionModals), Loading);
const Panel = deferred(() => import("../work/Dialogs").then((m) => m.WorkDialogs), Loading);
export function WorkDialogs() {
  const { panel } = useWork();
  return panel ? <Panel /> : null;
}
