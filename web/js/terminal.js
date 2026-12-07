// Unified ANSI SGR renderer & PTY WebSocket controller shared by Workbench & Setup terminals.
import { escapeHtml, isTouchPrimary } from "./state.js";

function linkifyEscapedText(escaped) {
  return escaped.replace(/https?:\/\/[^\s<>"'`)\]]+/g, (match) => {
    let url = match;
    let trail = "";
    while (url.length > 0 && /[.,;:!?]$/.test(url)) {
      trail = url.slice(-1) + trail;
      url = url.slice(0, -1);
    }
    if (!url) return match;
    return `<a class="term-link" href="${url}" target="_blank" rel="noopener noreferrer">${url}</a>${trail}`;
  });
}

export function sanitizeAndRenderAnsi(raw, { linkifyUrls = false } = {}) {
  let s = String(raw || "")
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    // Treat CSI clear-line (\x1b[2K, \x1b[K) & cursor-col-1 (\x1b[1G, \x1b[G) as carriage return
    // so npm/curl progress spinners overwrite cleanly in place instead of piling horizontally.
    .replace(/\x1b\[(?:2|0)?K/g, "\r")
    .replace(/\x1b\[(?:1|0)?G/g, "\r")
    .replace(/\x1b\[[0-9;?]*[A-LN-Za-ln-z]/g, "")
    .replace(/\x1b[()][A-Za-z0-9]/g, "");

  const lines = [""];
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === "\n") {
      lines.push("");
    } else if (ch === "\r") {
      if (s[i + 1] === "\n") {
        i++;
        lines.push("");
      } else {
        lines[lines.length - 1] = "";
      }
    } else if (ch === "\b") {
      const cur = lines[lines.length - 1];
      if (cur.length > 0) lines[lines.length - 1] = cur.slice(0, -1);
    } else {
      lines[lines.length - 1] += ch;
    }
  }
  const normalized = lines.slice(-600).join("\n");

  const parts = normalized.split(/(\x1b\[[0-9;]*m)/g);
  let fg = null;
  let bold = false;
  let dim = false;
  let html = "";

  for (const part of parts) {
    if (part.startsWith("\x1b[") && part.endsWith("m")) {
      const codes = part
        .slice(2, -1)
        .split(";")
        .map((n) => (n === "" ? 0 : Number(n)));
      for (const c of codes) {
        if (c === 0) {
          fg = null;
          bold = false;
          dim = false;
        } else if (c === 1) {
          bold = true;
        } else if (c === 2) {
          dim = true;
        } else if (c === 22) {
          bold = false;
          dim = false;
        } else if ((c >= 30 && c <= 37) || (c >= 90 && c <= 97)) {
          fg = c;
        } else if (c === 39) {
          fg = null;
        }
      }
      continue;
    }
    if (!part) continue;
    const esc = escapeHtml(part);
    const body = linkifyUrls ? linkifyEscapedText(esc) : esc;
    const cls = [];
    if (bold) cls.push("ansi-bold");
    if (dim) cls.push("ansi-dim");
    if (fg !== null) cls.push(`ansi-fg-${fg}`);
    html += cls.length > 0 ? `<span class="${cls.join(" ")}">${body}</span>` : body;
  }
  return html;
}

const SPECIAL_KEY_MAP = {
  Enter: "\r",
  Backspace: "\x7f",
  Tab: "\t",
  Escape: "\x1b",
  ArrowUp: "\x1b[A",
  ArrowDown: "\x1b[B",
  ArrowRight: "\x1b[C",
  ArrowLeft: "\x1b[D",
  Home: "\x1b[H",
  End: "\x1b[F",
  Delete: "\x1b[3~",
};

export function createTerminalController({
  screenEl,
  statusDotEl = null,
  inputEl = null,
  clearOnOpen = true,
  linkifyUrls = false,
  defaultCols = 90,
  defaultRows = 24,
  onExit = null,
  onError = null,
  onUnexpectedClose = null,
}) {
  let ws = null;
  let connected = false;
  let sawTerminalEnd = false;
  let raw = "";
  let lastCols = defaultCols;
  let lastRows = defaultRows;
  let resizeTimer = null;

  function computeSize() {
    if (!screenEl || screenEl.clientWidth === 0 || screenEl.clientHeight === 0) {
      return { cols: defaultCols, rows: defaultRows };
    }
    const cols = Math.max(40, Math.min(200, Math.floor((screenEl.clientWidth - 24) / 7.4) || defaultCols));
    const rows = Math.max(10, Math.min(80, Math.floor((screenEl.clientHeight - 20) / 18) || defaultRows));
    return { cols, rows };
  }

  function render({ forceScroll = false } = {}) {
    if (!screenEl) return;
    const wasNearBottom =
      forceScroll ||
      screenEl.scrollHeight - screenEl.scrollTop - screenEl.clientHeight < 48;
    screenEl.innerHTML = sanitizeAndRenderAnsi(raw, { linkifyUrls });
    if (wasNearBottom) {
      screenEl.scrollTop = screenEl.scrollHeight;
    }
  }

  function send(data) {
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    ws.send(JSON.stringify({ type: "input", data }));
    return true;
  }

  function sendResize() {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    const { cols, rows } = computeSize();
    if (cols === lastCols && rows === lastRows) return;
    lastCols = cols;
    lastRows = rows;
    ws.send(JSON.stringify({ type: "resize", cols, rows }));
  }

  function disconnect() {
    if (ws) {
      try {
        ws.onclose = null;
        ws.close();
      } catch {
        // ignore
      }
      ws = null;
    }
    connected = false;
    if (statusDotEl) statusDotEl.classList.remove("online");
  }

  function connect(wsUrlBuilder, bannerText = "") {
    disconnect();
    sawTerminalEnd = false;
    const { cols, rows } = computeSize();
    lastCols = cols;
    lastRows = rows;
    raw = bannerText;
    render({ forceScroll: true });

    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    const url = wsUrlBuilder({ proto, host: location.host, cols, rows });
    const sock = new WebSocket(url);
    ws = sock;

    sock.onopen = () => {
      if (ws !== sock) return;
      connected = true;
      if (clearOnOpen) raw = "";
      if (statusDotEl) statusDotEl.classList.add("online");
      render({ forceScroll: true });
      sendResize();
    };

    sock.onmessage = (evt) => {
      if (ws !== sock) return;
      try {
        const msg = JSON.parse(evt.data);
        if (msg.type === "output" && typeof msg.data === "string") {
          raw += msg.data;
          if (raw.length > 160000) raw = raw.slice(-120000);
          render();
        } else if (msg.type === "exited") {
          sawTerminalEnd = true;
          connected = false;
          if (statusDotEl) statusDotEl.classList.remove("online");
          if (onExit) {
            const extra = onExit(msg.code);
            if (typeof extra === "string") raw += extra;
          } else {
            raw += `\n\x1b[90m[shell exited with code ${msg.code}]\x1b[0m\n`;
          }
          render();
        } else if (msg.type === "error") {
          sawTerminalEnd = true;
          connected = false;
          if (statusDotEl) statusDotEl.classList.remove("online");
          raw += `\n\x1b[31m[terminal error: ${msg.message}]\x1b[0m\n`;
          if (onError) onError(msg.message);
          render();
        }
      } catch {
        // ignore malformed frame
      }
    };

    sock.onclose = () => {
      if (ws !== sock) return;
      connected = false;
      if (statusDotEl) statusDotEl.classList.remove("online");
      if (!sawTerminalEnd && onUnexpectedClose) {
        const extra = onUnexpectedClose();
        if (typeof extra === "string") {
          raw += extra;
          render();
        }
      }
    };
  }

  if (screenEl) {
    screenEl.addEventListener("click", (e) => {
      if (e.target && e.target.closest && e.target.closest("a.term-link")) {
        return;
      }
      if (isTouchPrimary() && inputEl) {
        inputEl.focus();
      }
    });

    screenEl.addEventListener("keydown", (e) => {
      if (!connected) return;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") return;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "c") {
        const sel = window.getSelection();
        if (sel && sel.toString().length > 0 && e.metaKey) return;
        e.preventDefault();
        send("\x03");
        return;
      }
      if (e.ctrlKey && e.key.length === 1) {
        const code = e.key.toUpperCase().charCodeAt(0) - 64;
        if (code >= 1 && code <= 26) {
          e.preventDefault();
          send(String.fromCharCode(code));
          return;
        }
      }
      if (e.metaKey || e.altKey) return;

      if (SPECIAL_KEY_MAP[e.key]) {
        e.preventDefault();
        send(SPECIAL_KEY_MAP[e.key]);
      } else if (e.key.length === 1) {
        e.preventDefault();
        send(e.key);
      }
    });

    screenEl.addEventListener("paste", (e) => {
      if (!connected) return;
      const text = e.clipboardData && e.clipboardData.getData("text");
      if (text) {
        e.preventDefault();
        send(text);
      }
    });

    if (typeof ResizeObserver !== "undefined") {
      const ro = new ResizeObserver(() => {
        clearTimeout(resizeTimer);
        resizeTimer = setTimeout(sendResize, 80);
      });
      ro.observe(screenEl);
    }
  }

  return {
    connect,
    disconnect,
    send,
    append(text) {
      if (!text) return;
      raw += text;
      render();
    },
    clear() {
      raw = "";
      render({ forceScroll: true });
    },
    isConnected() {
      return connected;
    },
    focus() {
      if (isTouchPrimary() && inputEl) inputEl.focus();
      else screenEl?.focus();
    },
  };
}
