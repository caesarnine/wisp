import type { DiffLine } from "../utils/highlight";
import type { InlineDiffComment } from "../types";
import type { Patch } from "./delivery";

type Row = string | (DiffLine | null)[];
type Anchored = { anchor: InlineDiffComment; scope: string; base?: string | null };
type Lines = { old: Map<number, string>; new: Map<number, string> };

function completeQuote(anchor: InlineDiffComment) {
  const quote = anchor.snippet.split("\n");
  if (
    quote.length !== anchor.line - (anchor.start || anchor.line) + 1 ||
    !/[\p{L}\p{N}]/u.test(anchor.snippet) ||
    quote.some((line) => line.endsWith("…"))
  )
    return;
  return quote;
}

// Never change the stored quote. A later diff can show the thread next to
// that quote only if one exact, contiguous match exists on the original side.
function locate(lines: Map<number, string>, anchor: InlineDiffComment) {
  const quote = completeQuote(anchor);
  if (!quote) return;
  let found: number | undefined;
  for (const [n, text] of lines) {
    if (text !== quote[0] || !quote.every((line, i) => lines.get(n + i) === line)) continue;
    if (found !== undefined) return;
    found = n + quote.length - 1;
  }
  return found;
}

// An on-demand file read still works after a commit has emptied the diff.
// Never describe a replacement at the same coordinates as an exact match.
export function currentExcerpt(raw: string, anchor: InlineDiffComment) {
  const file = raw.replace(/\r\n/g, "\n").replace(/\n$/, "");
  const quoted = completeQuote(anchor);
  const needle = "\n" + anchor.snippet + "\n";
  const padded = "\n" + file + "\n";
  const at = quoted ? padded.indexOf(needle) : -1;
  if (quoted && at >= 0 && padded.lastIndexOf(needle) === at) {
    const start = 1 + (file.slice(0, at).match(/\n/g)?.length || 0);
    return { exact: true, start, line: start + quoted.length - 1, text: anchor.snippet };
  }
  const start = anchor.start || anchor.line;
  const lines = file.split("\n", anchor.line).slice(start - 1);
  if (!raw.length || !lines.length) return;
  const text = lines.join("\n");
  return {
    exact: false,
    start,
    line: start + lines.length - 1,
    text: text.length > 8192 ? text.slice(0, 8192) + "…" : text,
  };
}

export function reviewAnchors<T extends Anchored>(
  discussions: T[],
  file: string,
  scope: string,
  base: string | null,
  patch: Patch | undefined,
  rows: Row[]
) {
  const result = new Map<string, T[]>();
  if (!patch) return result;
  let lines: Lines | undefined;
  for (const thread of discussions) {
    const a = thread.anchor;
    if (a.file !== file || thread.scope !== scope || (scope === "branch" && thread.base !== base)) continue;
    const side = a.side === "old" ? "old" : "new";
    let line: number | undefined = a.line;
    if (a.version !== patch.version) {
      // A partial download cannot establish uniqueness.
      if (patch.offset || patch.next || (patch.pages?.length || 0) > 1) continue;
      if (!lines) {
        lines = { old: new Map(), new: new Map() };
        for (const row of rows) {
          if (typeof row === "string") continue;
          for (const cell of row) {
            if (!cell) continue;
            const text = cell.text.replace(/\r$/, "");
            if (cell.oldLine !== null) lines.old.set(cell.oldLine, text);
            if (cell.newLine !== null) lines.new.set(cell.newLine, text);
          }
        }
      }
      line = locate(lines[side], a);
      if (line === undefined) continue;
    }
    const key = side + ":" + line;
    if (!result.has(key)) result.set(key, []);
    result.get(key)!.push(thread);
  }
  return result;
}
