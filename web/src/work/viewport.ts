import { useEffect, useRef, useSyncExternalStore } from "react";

// Keep in step with surfaces.css. A touch tablet or a landscape phone can
// fit two panes without inheriting small mouse targets or a desktop sidebar.
const touch = matchMedia("(max-width:767px), (pointer:coarse) and (max-width:1100px)");
const wide = matchMedia("(min-width:768px)");
const observe = (query: MediaQueryList) => (update: () => void) => {
  query.addEventListener("change", update);
  return () => query.removeEventListener("change", update);
};
const watchTouch = observe(touch);
const watchWidth = observe(wide);

export const isTouchLayout = () => touch.matches;
export const useWideLayout = () => useSyncExternalStore(watchWidth, () => wide.matches);

export function useTouchLayout() {
  const mobile = useSyncExternalStore(watchTouch, isTouchLayout);
  useEffect(() => {
    const vv = window.visualViewport;
    if (!mobile || !vv) return;
    const root = document.documentElement;
    const sync = () => {
      // Leave pinch zoom and its pan offset to the browser.
      if (vv.scale !== 1) return;
      root.style.setProperty("--w-viewport", Math.round(vv.height) + "px");
      root.style.setProperty("--w-offset", Math.max(0, Math.round(vv.offsetTop)) + "px");
      root.toggleAttribute("data-short", vv.height < 531);
      root.toggleAttribute("data-compact", vv.height < 320);
    };
    sync();
    vv.addEventListener("resize", sync);
    vv.addEventListener("scroll", sync);
    return () => {
      vv.removeEventListener("resize", sync);
      vv.removeEventListener("scroll", sync);
      root.removeAttribute("data-short");
      root.removeAttribute("data-compact");
      root.style.removeProperty("--w-offset");
      root.style.removeProperty("--w-viewport");
    };
  }, [mobile]);
  return mobile;
}

// Keyboards can shrink a scrollable area after focus. Keep a short form's
// actions visible with its field when they fit. Prioritize the field if the
// user has enlarged text or the available height is especially limited.
export function useWritingArea() {
  const area = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = area.current;
    if (!el) return;
    const reveal = () => {
      const field = document.activeElement;
      if (!(field instanceof HTMLTextAreaElement) || !el.contains(field)) return;
      const bounds = el.getBoundingClientRect();
      const group = field.closest("[data-writing-group]")?.getBoundingClientRect();
      const box = group && group.height <= bounds.height ? group : field.getBoundingClientRect();
      const margin = Math.max(0, Math.min(12, (bounds.height - box.height) / 2));
      if (box.bottom > bounds.bottom - margin) el.scrollTop += box.bottom - bounds.bottom + margin;
      else if (box.top < bounds.top + margin) el.scrollTop += box.top - bounds.top - margin;
    };
    const observer = new ResizeObserver(reveal);
    observer.observe(el);
    el.addEventListener("focusin", reveal);
    return () => {
      observer.disconnect();
      el.removeEventListener("focusin", reveal);
    };
  }, []);
  return area;
}
