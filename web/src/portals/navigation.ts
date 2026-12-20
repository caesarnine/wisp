import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Layout } from "./live";
import { compactViewport } from "./model";

// History holds identities and layout only. Never keep the app's URL, evidence,
// terminal output or a copy of a draft in browser history.
export type Place = {
  session: string | null;
  mode: "home" | "direct" | "full";
  layout: Layout;
  app: string | null;
  terminal: string | null;
};

export function destination(place: Place) {
  if (place.layout.front === "app" && place.app) return "portal:" + place.app;
  if (place.layout.front === "terminal" && place.terminal) return "terminal:" + place.terminal;
  return place.mode === "home" ? "home" : place.session ? "session:" + place.session : "action:workspace";
}

function sameSurface(a: Place, b: Place) {
  return (
    a.session === b.session &&
    a.mode === b.mode &&
    a.app === b.app &&
    a.terminal === b.terminal &&
    a.layout.main === b.layout.main &&
    a.layout.side === b.layout.side &&
    (!matchMedia(compactViewport).matches || a.layout.front === b.layout.front)
  );
}

export function useNavigation(
  place: Place,
  ready: boolean,
  locked: boolean,
  valid: (place: Place) => boolean,
  restore: (place: Place) => void,
) {
  const trail = useRef(new Map<number, Place>());
  const cursor = useRef(0);
  // The switcher follows visits, including a move back. Browser Back follows
  // the linear route and Forward can still return to the screen just left.
  const visits = useRef<Place[]>([]);
  const serial = useRef(crypto.getRandomValues(new Uint32Array(2)).join("-"));
  const native = useRef(true);
  const latest = useRef({ valid, restore });
  latest.current = { valid, restore };
  const [, redraw] = useState(0);
  const placeKey = JSON.stringify(place);
  useLayoutEffect(() => {
    const items = trail.current;
    if (locked) {
      items.clear();
      visits.current = [];
      cursor.current = 0;
      return;
    }
    if (!ready) return;
    const last = items.get(cursor.current);
    const visible = visits.current;
    if (visible.length && sameSurface(visible[0], place)) visible[0] = place;
    else
      visits.current = [place, ...visible.filter((v) => destination(v) !== destination(place))].slice(0, 20);
    if (last && sameSurface(last, place)) {
      items.set(cursor.current, place);
      return;
    }
    const push =
      !!last &&
      !!last.session &&
      valid(last) &&
      !(last.mode === "home" && place.mode === "home" && last.session !== place.session);
    if (push) {
      for (const key of items.keys()) if (key > cursor.current) items.delete(key);
      cursor.current++;
      items.delete(cursor.current - 80);
    }
    items.set(cursor.current, place);
    try {
      const state = { ...history.state, wispTrail: serial.current, position: cursor.current };
      if (push) history.pushState(state, "");
      else history.replaceState(state, "");
    } catch {
      native.current = false;
    }
    redraw((n) => n + 1);
  }, [placeKey, ready, locked]);
  const find = (step: number, start = cursor.current + step, skip?: string) => {
    const items = trail.current;
    for (let n = start; items.has(n); n += step) {
      const entry = items.get(n)!;
      if (latest.current.valid(entry) && destination(entry) !== skip) return { entry, n };
    }
    return null;
  };
  const apply = (to: { entry: Place; n: number }) => {
    cursor.current = to.n;
    latest.current.restore(to.entry);
    redraw((n) => n + 1);
  };
  useEffect(() => {
    const onPop = (event: PopStateEvent) => {
      if (event.state?.wispTrail !== serial.current) return;
      const n = event.state.position;
      const to = find(n > cursor.current ? 1 : -1, n);
      if (!to) return;
      if (to.n !== n) history.go(to.n - n);
      else apply(to);
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);
  const travel = (step: number) => {
    const to = find(step);
    if (!to) return false;
    if (
      native.current &&
      history.state?.wispTrail === serial.current &&
      history.state?.position === cursor.current
    )
      history.go(to.n - cursor.current);
    else apply(to);
    return true;
  };
  const prior = find(-1);
  const active = destination(place);
  const recent =
    visits.current.find((v) => destination(v) !== active && valid(v) && !sameSurface(v, place)) ??
    find(-1, cursor.current - 1, active)?.entry;
  return {
    active,
    previous: prior && destination(prior.entry),
    resume: recent && destination(recent),
    resumeLayout: recent,
    revisit: () => {
      if (!recent) return;
      const next = find(1);
      if (next && sameSurface(next.entry, recent)) travel(1);
      else restore(recent);
    },
    back: () => travel(-1),
    forward: () => travel(1),
  };
}
