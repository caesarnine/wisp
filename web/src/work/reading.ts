import { tabState } from "../utils/storage";
import { useLayoutEffect, useRef, useState } from "react";

type Place = { key: string; offset: number; index: number; start?: number };
const PAGE = 80;
function stored(key: string): Place | null {
  try {
    return JSON.parse(tabState.getItem(key) || "null");
  } catch {
    return null;
  }
}

// The transcript is append-only. Freeze the window at the first visible
// message as soon as a reader scrolls away, even if the last message streams.
// Save an event identity and pixel offset so wrapping and tool expansion can
// differ across layouts and a late history replay can find the same point.
export function useReading<T extends { key: string }>(sid: string, blocks: T[], matches: Set<string> | null) {
  const key = "wisp.reading." + sid;
  const scrollRef = useRef<HTMLDivElement>(null);
  const [saved] = useState(() => stored(key));
  const [start, move] = useState<number | null>(() =>
    saved ? (saved.start ?? Math.max(0, saved.index - 10)) : null
  );
  const anchor = useRef<Place | null>(saved);
  const [target, seek] = useState<Place | null>(saved);
  const [match, select] = useState("");
  const current = matches?.has(match) ? match : "";
  const hits = matches ? Array.from(matches) : [];
  const first =
    start === null ? Math.max(0, blocks.length - PAGE) : Math.min(start, Math.max(0, blocks.length - 1));
  const end = Math.min(first + PAGE, blocks.length);
  const pinned = start === null;
  const lastFollow = useRef<{ top: number; height: number } | null>(null);
  const movedUp = (el: HTMLDivElement) => {
    const last = lastFollow.current;
    if (!last) return false;
    // The browser clamps scrollTop when the composer shrinks. A reply can
    // extend the transcript again before the resize callback has a chance
    // to run. Count only motion beyond the clamp as the reader scrolling.
    const clamp = last.top - Math.max(0, el.clientHeight - last.height);
    return el.scrollTop + 1 < Math.min(clamp, el.scrollHeight - el.clientHeight);
  };
  const rememberEnd = (el: HTMLDivElement) => {
    lastFollow.current = { top: el.scrollTop, height: el.clientHeight };
  };
  const followEnd = (el: HTMLDivElement) => {
    // A scroll event can arrive after React layout or a ResizeObserver.
    // If the reader moved up in the meantime, leave their next frame alone.
    if (!pinned || anchor.current || movedUp(el)) return;
    el.scrollTop = el.scrollHeight;
    rememberEnd(el);
  };
  const timer = useRef<number | undefined>(undefined);
  const store = () => {
    try {
      if (anchor.current) tabState.setItem(key, JSON.stringify(anchor.current));
      else tabState.removeItem(key);
    } catch {
      /* unavailable in some private browsing contexts */
    }
  };
  const onScroll = () => {
    const scroller = scrollRef.current;
    if (!scroller || target || !blocks.length) return;
    if (end === blocks.length && scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 8) {
      anchor.current = null;
      rememberEnd(scroller);
      if (!pinned) move(null);
    } else if (pinned && !anchor.current && !movedUp(scroller)) {
      // A programmatic move to the previous end may arrive a frame late.
      followEnd(scroller);
      return;
    } else {
      const top = scroller.getBoundingClientRect().top;
      const items = scroller.querySelectorAll<HTMLElement>("[data-event]");
      let lo = 0,
        hi = items.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (items[mid].getBoundingClientRect().bottom <= top) lo = mid + 1;
        else hi = mid;
      }
      const item = items[Math.min(lo, items.length - 1)];
      if (!item) return;
      anchor.current = {
        key: item.dataset.event!,
        start: first,
        index: first + lo,
        offset: item.getBoundingClientRect().top - top,
      };
      if (pinned) move(first);
    }
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(store, 180);
  };
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const follow = () => followEnd(el);
    const watcher = new ResizeObserver(follow);
    watcher.observe(el);
    if (el.firstElementChild) watcher.observe(el.firstElementChild);
    return () => {
      watcher.disconnect();
      window.clearTimeout(timer.current);
      store();
    };
  }, [pinned, key]);
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (pinned) {
      followEnd(el);
    } else if (target) {
      const item = Array.from(el.querySelectorAll<HTMLElement>("[data-event]")).find(
        (e) => e.dataset.event === target.key
      );
      if (!item) {
        const i = blocks.findIndex((b) => b.key === target.key);
        if (i >= 0) move(Math.max(0, i - 10));
        return;
      }
      el.scrollTop += item.getBoundingClientRect().top - el.getBoundingClientRect().top - target.offset;
      anchor.current = target;
      seek(null);
    }
  }, [blocks, first, pinned, target]);
  const page = (direction: -1 | 1) => {
    const index = direction < 0 ? first : end - 1;
    const place = {
      key: blocks[index].key,
      index,
      offset: direction === 1 ? 16 : Math.round((scrollRef.current?.clientHeight || 240) * 0.65),
    };
    move(Math.max(0, first + direction * (PAGE - 3)));
    seek(place);
  };
  const latest = () => {
    lastFollow.current = null;
    anchor.current = null;
    move(null);
    seek(null);
    store();
  };
  const jump = (key: string) => {
    const index = blocks.findIndex((b) => b.key === key);
    if (index < 0) return;
    const previous = anchor.current;
    move(Math.max(0, index - 5));
    seek({ key, index, offset: 16 });
    // Returning from a message in this very same session should restore
    // the original place, including whether we were following the stream.
    return () => {
      if (previous) {
        move(previous.start ?? Math.max(0, previous.index - 10));
        seek(previous);
      } else latest();
    };
  };
  const find = (direction: -1 | 1) => {
    if (!hits.length) return;
    const i = current
      ? (hits.indexOf(current) + direction + hits.length) % hits.length
      : direction === 1
        ? 0
        : hits.length - 1;
    select(hits[i]);
    jump(hits[i]);
  };
  return {
    first,
    end,
    page,
    pinned,
    onScroll,
    latest,
    scrollRef,
    find,
    jump,
    current,
    count: current ? hits.indexOf(current) + 1 + " / " + hits.length : hits.length + " matches",
    visible: blocks.slice(first, end),
  };
}
