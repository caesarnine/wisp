import { useLayoutEffect, type RefObject } from "react";

// Match visible text nodes without rewriting Markdown, code or React-owned DOM.
// The sequence-number outline remains when formatting hides a literal match.
function phraseRange(body: Element, query: string) {
  const literal = query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(literal, "iu").exec(body.textContent ?? "");
  if (!match) return;
  const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
  const range = new Range();
  const end = match.index + match[0].length;
  let offset = 0;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const next = offset + (node as Text).length;
    if (offset <= match.index && next > match.index) range.setStart(node, match.index - offset);
    if (next >= end) {
      range.setEnd(node, end - offset);
      return range;
    }
    offset = next;
  }
}

// Run once after the paged timeline renders a chosen result. Streaming more
// content, scrolling or switching tools must never continually refocus a hit.
export function useSearchHighlight(
  scroller: RefObject<HTMLElement | null>,
  key: string | undefined,
  phrase: string | undefined
) {
  useLayoutEffect(() => {
    if (!key || !phrase) return;
    let highlight: Highlight | undefined;
    const frame = requestAnimationFrame(() => {
      const el = scroller.current;
      const row =
        el &&
        Array.from(el.querySelectorAll<HTMLElement>("[data-event].current-match")).find(
          (item) => item.dataset.event === key
        );
      if (!row || !el) return;
      const range = phraseRange(row.querySelector("[data-message-text]") || row, phrase);
      if (!range || !range.getClientRects().length) return;
      if (typeof Highlight !== "undefined" && CSS.highlights) {
        highlight = new Highlight(range);
        CSS.highlights.set("wisp-phrase", highlight);
      }
      const box = el.getBoundingClientRect();
      const hit = range.getBoundingClientRect();
      if (hit.top < box.top || hit.bottom > box.bottom - Math.min(64, box.height / 4)) {
        el.scrollTop += hit.top - box.top - Math.max(0, Math.min(box.height * 0.28, box.height - hit.height));
      }
    });
    return () => {
      cancelAnimationFrame(frame);
      if (highlight && CSS.highlights.get("wisp-phrase") === highlight) CSS.highlights.delete("wisp-phrase");
    };
  }, [scroller, key, phrase]);
}
