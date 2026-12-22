import { useLayoutEffect, useRef, useSyncExternalStore } from "react";

// Panels register only their dismiss action. The most recently opened detail
// wins within a layer. No input values or actions go into browser history.
const stack = new Map<symbol, { priority: number; back: () => void }>();
const listeners = new Set<() => void>();
function subscribe(notify: () => void) {
  listeners.add(notify);
  return () => {
    listeners.delete(notify);
  };
}
function active() {
  let top: ReturnType<typeof stack.get>;
  for (const entry of stack.values()) if (!top || top.priority <= entry.priority) top = entry;
  return top;
}
export function useBackLayer(visible: boolean, back: () => void, priority = 1) {
  const latest = useRef(back);
  latest.current = back;
  useLayoutEffect(() => {
    if (!visible) return;
    const key = Symbol();
    stack.set(key, { priority, back: () => latest.current() });
    listeners.forEach((fn) => fn());
    return () => {
      stack.delete(key);
      listeners.forEach((fn) => fn());
    };
  }, [visible, priority]);
}
export function useTopLayer() {
  return useSyncExternalStore(subscribe, active);
}

export function dismissStep(dialog: HTMLDialogElement | null) {
  const back = dialog?.querySelector<HTMLButtonElement>("[data-navigate-back]");
  if (!back) return false;
  // A busy step stays open until its host action has a receipt.
  if (!back.disabled) back.click();
  return true;
}
