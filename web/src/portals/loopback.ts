import type { Terminal, ILink } from "@xterm/xterm";

// Avoid turning a link printed on a different machine into a request to the
// user's own laptop. Only HTTP on explicit loopback ports is previewable.
const local = /^(?:(https?):\/\/)?(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]):(\d+)(?:[/?#]|$)/i;
export function loopback(raw: string) {
  const match = local.exec(raw);
  if (!match) return null;
  if (match[1]?.toLowerCase() === "https")
    return { error: "Private previews need an HTTP dev server. This link uses HTTPS." };
  const port = Number(match[3]);
  if (port >= 1 && port <= 65535 && !/[\s\\\x00-\x1f]/.test(raw)) {
    try {
      const url = new URL(match[1] ? raw : "http://" + raw);
      const path = url.pathname + url.search + url.hash;
      if (!path.startsWith("//") && path.length <= 8192 && !url.username && !url.password)
        return { port, path };
    } catch {
      /* show a local error instead of falling through to window.open */
    }
  }
  return { error: "This localhost link has an invalid port or path." };
}

const printed =
  /(?:^|[\s(<"'“])((?:https?:\/\/)?(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]):\d+(?:[/?#][^\s<>"'”]*)?)(?=$|[\s"'”<>)\],.])/gi;

// Read wrapped lines from xterm's rendered buffer to ignore escape codes and
// handle split PTY writes. Cell widths keep links aligned after wide glyphs.
function linksOnRow(term: Terminal, row: number, activate: ILink["activate"]) {
  const buffer = term.buffer.active;
  let first = row;
  while (first > 0 && row - first < 64 && buffer.getLine(first)?.isWrapped) first--;
  const positions: { x: number; y: number }[] = [];
  let text = "";
  const cell = buffer.getNullCell();
  for (let i = first; i <= first + 64; i++) {
    const line = buffer.getLine(i);
    if (!line || (i > first && !line.isWrapped)) break;
    const length = line.translateToString(true).length;
    let units = 0;
    for (let col = 0; col < line.length && units < length; col++) {
      if (!line.getCell(col, cell) || !cell.getWidth()) continue;
      const s = cell.getChars() || " ";
      for (let j = 0; j < s.length; j++) positions.push({ x: col + 1, y: i + 1 });
      text += s;
      units += s.length;
    }
  }
  const links: ILink[] = [];
  for (const match of text.matchAll(printed)) {
    const uri = match[1].replace(/[.,;)\]]+$/, "");
    const start = match.index + match[0].length - match[1].length;
    const range = { start: positions[start], end: positions[start + uri.length - 1] };
    if (range.start.y <= row + 1 && range.end.y >= row + 1) links.push({ text: uri, range, activate });
  }
  return links;
}

export function registerLocalLinks(
  term: Terminal,
  activate: ILink["activate"],
  onLatest: (uri: string) => void,
) {
  term.registerLinkProvider({
    provideLinks: (row, done) => done(linksOnRow(term, row - 1, activate)),
  });
  // A touch target for phones where selecting a single character in a
  // terminal is difficult. Scanning is bounded even for a noisy log stream.
  let timer = 0;
  let last = "";
  const handler = term.onWriteParsed(() => {
    if (timer) return;
    timer = window.setTimeout(() => {
      timer = 0;
      const buf = term.buffer.active;
      const end = buf.baseY + buf.cursorY;
      for (let row = end; row >= Math.max(0, end - 12); row--) {
        if (
          !/(?:localhost|127\.|0\.0\.|::1)/i.test(buf.getLine(row)?.translateToString(true) || "") &&
          !buf.getLine(row + 1)?.isWrapped
        )
          continue;
        const link = linksOnRow(term, row, activate).at(-1);
        if (link && loopback(link.text)?.port) {
          if (link.text !== last) onLatest((last = link.text));
          return;
        }
      }
    }, 180);
  });
  return () => {
    handler.dispose();
    clearTimeout(timer);
  };
}
