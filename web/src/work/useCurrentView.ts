import { useLayoutEffect, useMemo } from "react";

// Commands can outlive a panel. Their callbacks must not navigate, dismiss
// another dialog or clear a newer receipt when the user opens different work.
// A fresh token also distinguishes leaving a view and returning to it.
export function useCurrentView(identity: string) {
  const view = useMemo(() => ({ current: false }), [identity]);
  useLayoutEffect(() => {
    view.current = true;
    return () => {
      view.current = false;
    };
  }, [view]);
  return view;
}
