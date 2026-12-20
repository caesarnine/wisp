import { parseLiveLink, isApp } from "../portals/links";
import { loopback } from "../portals/loopback";
import hljs from "highlight.js/lib/core";
import bash from "highlight.js/lib/languages/bash";
import c from "highlight.js/lib/languages/c";
import cpp from "highlight.js/lib/languages/cpp";
import css from "highlight.js/lib/languages/css";
import diffLang from "highlight.js/lib/languages/diff";
import dockerfile from "highlight.js/lib/languages/dockerfile";
import go from "highlight.js/lib/languages/go";
import ini from "highlight.js/lib/languages/ini";
import java from "highlight.js/lib/languages/java";
import javascript from "highlight.js/lib/languages/javascript";
import json from "highlight.js/lib/languages/json";
import kotlin from "highlight.js/lib/languages/kotlin";
import markdown from "highlight.js/lib/languages/markdown";
import plaintext from "highlight.js/lib/languages/plaintext";
import python from "highlight.js/lib/languages/python";
import ruby from "highlight.js/lib/languages/ruby";
import rust from "highlight.js/lib/languages/rust";
import sql from "highlight.js/lib/languages/sql";
import swift from "highlight.js/lib/languages/swift";
import typescript from "highlight.js/lib/languages/typescript";
import xml from "highlight.js/lib/languages/xml";
import yaml from "highlight.js/lib/languages/yaml";

hljs.registerLanguage("bash", bash);
hljs.registerLanguage("sh", bash);
hljs.registerLanguage("zsh", bash);
hljs.registerLanguage("shell", bash);
hljs.registerLanguage("c", c);
hljs.registerLanguage("cpp", cpp);
hljs.registerLanguage("cc", cpp);
hljs.registerLanguage("css", css);
hljs.registerLanguage("diff", diffLang);
hljs.registerLanguage("patch", diffLang);
hljs.registerLanguage("dockerfile", dockerfile);
hljs.registerLanguage("go", go);
hljs.registerLanguage("ini", ini);
hljs.registerLanguage("toml", ini);
hljs.registerLanguage("java", java);
hljs.registerLanguage("javascript", javascript);
hljs.registerLanguage("js", javascript);
hljs.registerLanguage("jsx", javascript);
hljs.registerLanguage("json", json);
hljs.registerLanguage("kotlin", kotlin);
hljs.registerLanguage("kt", kotlin);
hljs.registerLanguage("markdown", markdown);
hljs.registerLanguage("md", markdown);
hljs.registerLanguage("plaintext", plaintext);
hljs.registerLanguage("text", plaintext);
hljs.registerLanguage("python", python);
hljs.registerLanguage("py", python);
hljs.registerLanguage("ruby", ruby);
hljs.registerLanguage("rb", ruby);
hljs.registerLanguage("rust", rust);
hljs.registerLanguage("rs", rust);
hljs.registerLanguage("sql", sql);
hljs.registerLanguage("swift", swift);
hljs.registerLanguage("typescript", typescript);
hljs.registerLanguage("ts", typescript);
hljs.registerLanguage("tsx", typescript);
hljs.registerLanguage("xml", xml);
hljs.registerLanguage("html", xml);
hljs.registerLanguage("svg", xml);
hljs.registerLanguage("yaml", yaml);
hljs.registerLanguage("yml", yaml);

export function escapeHtml(raw: string): string {
  return String(raw ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function detectLangFromPath(filePath: string): string | null {
  const clean = filePath.toLowerCase();
  if (clean.endsWith("dockerfile") || clean.includes("/dockerfile.")) return "dockerfile";
  const ext = clean.split(".").pop() || "";
  const map: Record<string, string> = {
    ts: "typescript",
    tsx: "typescript",
    mts: "typescript",
    js: "javascript",
    jsx: "javascript",
    mjs: "javascript",
    rs: "rust",
    py: "python",
    go: "go",
    sh: "bash",
    zsh: "bash",
    bash: "bash",
    json: "json",
    yml: "yaml",
    yaml: "yaml",
    toml: "ini",
    ini: "ini",
    css: "css",
    scss: "css",
    html: "xml",
    htm: "xml",
    xml: "xml",
    svg: "xml",
    sql: "sql",
    md: "markdown",
    diff: "diff",
    patch: "diff",
    c: "c",
    h: "c",
    cpp: "cpp",
    hpp: "cpp",
    cc: "cpp",
    java: "java",
    kt: "kotlin",
    swift: "swift",
    rb: "ruby",
  };
  return map[ext] || null;
}

export function highlightCodeLine(code: string, lang: string | null): string {
  if (!code) return "";
  if (lang && hljs.getLanguage(lang)) {
    try {
      return hljs.highlight(code, { language: lang, ignoreIllegals: true }).value;
    } catch {
      return escapeHtml(code);
    }
  }
  return escapeHtml(code);
}

export function highlightCodeBlock(code: string, langHint?: string | null): { html: string; lang: string } {
  const hint = (langHint || "").trim().toLowerCase();
  if (hint && hljs.getLanguage(hint)) {
    try {
      return { html: hljs.highlight(code, { language: hint, ignoreIllegals: true }).value, lang: hint };
    } catch {
      // fallback
    }
  }
  return { html: escapeHtml(code), lang: hint || "text" };
}

/* Safe, lightweight Markdown renderer with syntax-highlighted fenced code blocks */
type LocalHost = (uri: string) => string | undefined;
function inline(raw: string, hostFor?: LocalHost): string {
  const tokens: string[] = [];
  const stash = (html: string) => {
    const idx = tokens.length;
    tokens.push(html);
    return `\u0000${idx}\u0000`;
  };

  let text = escapeHtml(raw);

  const localLink = (url: string, label = url) => {
    const host = hostFor?.(url);
    const owner = host ? " <small>@" + escapeHtml(host) + "</small>" : "";
    return stash(`<button type="button" class="wl-link" data-loopback="${url}" title="Open private preview">${label}${owner}<span aria-hidden="true">↗</span></button>`);
  };
  // Inline code first so contents aren't transformed
  text = text.replace(/`([^`\n]+)`/g, (_m, code) => loopback(code) ? localLink(code) : stash(`<code>${code}</code>`));

  // Links [label](url) - allow only http(s) or relative
  text = text.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_m, label, url) => {
    // This scheme can only navigate to a known Wisp object. Never put
    // agent-supplied protocols or commands in href.
    const live = parseLiveLink(url);
    if (live) {
      const arrow = isApp(live) || live.port ? '<span aria-hidden="true">↗</span>' : "";
      const port = live.port ? ` data-port="${live.port}"` : "";
      return stash(`<button type="button" class="wl-link" data-live="${live.kind}" data-target="${live.id}"${port}>${label}${arrow}</button>`);
    }
    if (loopback(url)) return localLink(url, label);
    const safeUrl = /^(https?:\/\/|\/|#)/i.test(url) ? url : "";
    if (!safeUrl) return label;
    const ext = /^https?:\/\//i.test(safeUrl) ? ` target="_blank" rel="noopener noreferrer"` : "";
    return stash(`<a href="${safeUrl}"${ext}>${label}</a>`);
  });

  // Bare local servers can also be opened on the session host.
  text = text.replace(/(^|[\s(])((?:https?:\/\/)?(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]):\d+(?:[/?#][^\s)<>"']*)?)(?=$|[\s),.!?])/gi, (_m, pre, url) => {
    const address = url.replace(/[,.!]+$/, "");
    return pre + localLink(address) + url.slice(address.length);
  });
  // Bare URLs
  text = text.replace(/(^|[\s(])(https?:\/\/[^\s)<>"']+)/g, (_m, pre, url) => {
    return `${pre}${stash(`<a href="${url}" target="_blank" rel="noopener noreferrer">${url}</a>`)}`;
  });

  // Bold, italic, strikethrough
  text = text.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
  text = text.replace(/__([^_\n]+)__/g, "<strong>$1</strong>");
  text = text.replace(/~~([^~\n]+)~~/g, "<del>$1</del>");
  text = text.replace(/(^|[^*\w])\*([^*\n]+)\*(?!\*)/g, "$1<em>$2</em>");

  return text.replace(/\u0000(\d+)\u0000/g, (_m, i) => tokens[Number(i)] || "");
}

export function renderMarkdownHtml(source: string, hostFor?: LocalHost): string {
  const renderInlineMarkdown = (text: string) => inline(text, hostFor);
  if (!source) return "";
  const lines = source.replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // Fenced code block
    const fenceMatch = line.match(/^```([A-Za-z0-9_+-]*)\s*$/);
    if (fenceMatch) {
      const lang = fenceMatch[1] || "";
      const buf: string[] = [];
      i++;
      while (i < lines.length && !lines[i].startsWith("```")) {
        buf.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;
      const rawCode = buf.join("\n");
      const { html, lang: resolved } = highlightCodeBlock(rawCode, lang);
      const b64 = encodeURIComponent(rawCode);
      out.push(
        `<div class="w-code-wrap"><div class="w-code-head"><span>${escapeHtml(resolved)}</span><button type="button" class="w-code-copy" data-copy-code="${b64}">Copy</button></div><pre><code class="hljs">${html}</code></pre></div>`
      );
      continue;
    }

    // Blank line
    if (!line.trim()) {
      i++;
      continue;
    }

    // Horizontal rule
    if (/^([-*_])\1{2,}\s*$/.test(line.trim())) {
      out.push("<hr/>");
      i++;
      continue;
    }

    // Heading
    const hMatch = line.match(/^(#{1,4})\s+(.+)$/);
    if (hMatch) {
      const level = hMatch[1].length;
      out.push(`<h${level}>${renderInlineMarkdown(hMatch[2])}</h${level}>`);
      i++;
      continue;
    }

    // Blockquote
    if (line.startsWith(">")) {
      const qLines: string[] = [];
      while (i < lines.length && lines[i].startsWith(">")) {
        qLines.push(lines[i].replace(/^>\s?/, ""));
        i++;
      }
      out.push(`<blockquote>${renderInlineMarkdown(qLines.join("<br/>"))}</blockquote>`);
      continue;
    }

    // Table (header | sep | rows)
    if (line.includes("|") && i + 1 < lines.length && /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1])) {
      const parseCells = (r: string) =>
        r
          .trim()
          .replace(/^\|/, "")
          .replace(/\|$/, "")
          .split("|")
          .map((c) => c.trim());
      const headers = parseCells(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i].includes("|") && lines[i].trim()) {
        rows.push(parseCells(lines[i]));
        i++;
      }
      const thead = `<thead><tr>${headers.map((h) => `<th>${renderInlineMarkdown(h)}</th>`).join("")}</tr></thead>`;
      const tbody = `<tbody>${rows
        .map((r) => `<tr>${r.map((c) => `<td>${renderInlineMarkdown(c)}</td>`).join("")}</tr>`)
        .join("")}</tbody>`;
      out.push(`<table>${thead}${tbody}</table>`);
      continue;
    }

    // Unordered list
    if (/^\s*[-*+]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        items.push(`<li>${renderInlineMarkdown(lines[i].replace(/^\s*[-*+]\s+/, ""))}</li>`);
        i++;
      }
      out.push(`<ul>${items.join("")}</ul>`);
      continue;
    }

    // Ordered list
    if (/^\s*\d+\.\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        items.push(`<li>${renderInlineMarkdown(lines[i].replace(/^\s*\d+\.\s+/, ""))}</li>`);
        i++;
      }
      out.push(`<ol>${items.join("")}</ol>`);
      continue;
    }

    // Paragraph
    const pLines: string[] = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !lines[i].startsWith("```") &&
      !/^#{1,4}\s+/.test(lines[i]) &&
      !lines[i].startsWith(">") &&
      !/^\s*[-*+]\s+/.test(lines[i]) &&
      !/^\s*\d+\.\s+/.test(lines[i])
    ) {
      pLines.push(lines[i]);
      i++;
    }
    out.push(`<p>${pLines.map(renderInlineMarkdown).join("<br/>")}</p>`);
  }

  return out.join("\n");
}

/* Unified Diff Parser + LCS Intra-Line Word Diff + Real Split Row Pairing */

export interface DiffLine {
  type: "ctx" | "add" | "del";
  oldLine: number | null;
  newLine: number | null;
  text: string;
}

export interface DiffHunk {
  header: string;
  oldStart: number;
  newStart: number;
  lines: DiffLine[];
}

export interface ParsedDiffFile {
  path: string;
  oldPath: string;
  hunks: DiffHunk[];
  isBinary: boolean;
}

export function parseUnifiedDiff(raw: string): ParsedDiffFile[] {
  if (!raw) return [];
  const files: ParsedDiffFile[] = [];
  const lines = raw.replace(/\r\n/g, "\n").split("\n");
  let current: ParsedDiffFile | null = null;
  let hunk: DiffHunk | null = null;
  let oldNum = 0;
  let newNum = 0;

  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      const m = line.match(/^diff --git a\/(.+?) b\/(.+)$/);
      const oldPath = m ? m[1] : "";
      const newPath = m ? m[2] : "";
      current = { path: newPath || oldPath, oldPath: oldPath || newPath, hunks: [], isBinary: false };
      files.push(current);
      hunk = null;
      continue;
    }
    if (!current) {
      if (line.startsWith("+++ b/")) {
        current = { path: line.slice(6), oldPath: line.slice(6), hunks: [], isBinary: false };
        files.push(current);
      }
      continue;
    }
    if (line.startsWith("Binary files ") || line.startsWith("GIT binary patch")) {
      current.isBinary = true;
      continue;
    }
    if (line.startsWith("+++ b/")) {
      current.path = line.slice(6);
      continue;
    }
    if (line.startsWith("--- a/")) {
      current.oldPath = line.slice(6);
      continue;
    }
    const hm = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/);
    if (hm) {
      oldNum = Number(hm[1]);
      newNum = Number(hm[2]);
      hunk = { header: line, oldStart: oldNum, newStart: newNum, lines: [] };
      current.hunks.push(hunk);
      continue;
    }
    if (!hunk) continue;
    if (line.startsWith("+") && !line.startsWith("+++")) {
      hunk.lines.push({ type: "add", oldLine: null, newLine: newNum++, text: line.slice(1) });
    } else if (line.startsWith("-") && !line.startsWith("---")) {
      hunk.lines.push({ type: "del", oldLine: oldNum++, newLine: null, text: line.slice(1) });
    } else if (line.startsWith(" ")) {
      hunk.lines.push({ type: "ctx", oldLine: oldNum++, newLine: newNum++, text: line.slice(1) });
    } else if (line.startsWith("\\ No newline")) {
      // ignore marker
    }
  }
  return files;
}

export interface SplitRow {
  left: DiffLine | null;
  right: DiffLine | null;
}

export function buildSplitRows(hunkLines: DiffLine[]): SplitRow[] {
  const rows: SplitRow[] = [];
  let i = 0;
  while (i < hunkLines.length) {
    const ln = hunkLines[i];
    if (ln.type === "del" || ln.type === "add") {
      const dels: DiffLine[] = [];
      const adds: DiffLine[] = [];
      while (i < hunkLines.length && hunkLines[i].type === "del") dels.push(hunkLines[i++]);
      while (i < hunkLines.length && hunkLines[i].type === "add") adds.push(hunkLines[i++]);
      const n = Math.max(dels.length, adds.length);
      for (let k = 0; k < n; k++) {
        rows.push({ left: dels[k] || null, right: adds[k] || null });
      }
    } else {
      rows.push({ left: ln, right: ln });
      i++;
    }
  }
  return rows;
}

/* Token-level LCS word diff for paired del/add lines */
function tokenizeWords(str: string): string[] {
  return str.match(/[A-Za-z0-9_]+|\s+|[^A-Za-z0-9_\s]/g) || [];
}

export function renderPairedWordDiffHtml(
  oldText: string,
  newText: string,
  lang: string | null
): { oldHtml: string; newHtml: string } {
  const a = tokenizeWords(oldText);
  const b = tokenizeWords(newText);
  // Skip expensive LCS on huge minified lines
  if (a.length * b.length > 40_000) {
    return { oldHtml: highlightCodeLine(oldText, lang), newHtml: highlightCodeLine(newText, lang) };
  }
  const m = a.length;
  const n = b.length;
  const dp: Uint16Array[] = Array.from({ length: m + 1 }, () => new Uint16Array(n + 1));
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  let i = 0;
  let j = 0;
  const oldParts: string[] = [];
  const newParts: string[] = [];
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      oldParts.push(escapeHtml(a[i]));
      newParts.push(escapeHtml(b[j]));
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      oldParts.push(`<span class="w-diff-word-del">${escapeHtml(a[i])}</span>`);
      i++;
    } else {
      newParts.push(`<span class="w-diff-word-add">${escapeHtml(b[j])}</span>`);
      j++;
    }
  }
  while (i < m) oldParts.push(`<span class="w-diff-word-del">${escapeHtml(a[i++])}</span>`);
  while (j < n) newParts.push(`<span class="w-diff-word-add">${escapeHtml(b[j++])}</span>`);
  return { oldHtml: oldParts.join(""), newHtml: newParts.join("") };
}

/* Build compact inline patch preview for Edit / MultiEdit / Write / Codex fileChange / ACP diff tool calls */
export function buildEditInlineDiff(
  input: Record<string, unknown>,
  output?: unknown,
  complete = false
): { filePath: string; lines: { kind: "del" | "add" | "ctx"; text: string }[] } | null {
  const lines: { kind: "del" | "add" | "ctx"; text: string }[] = [];

  // Timeline previews are intentionally short. Never silently truncate an edit
  // someone is being asked to authorize.
  const limit = complete ? Infinity : 60;
  const parseUnifiedLines = (diffText: string) => {
    for (const raw of diffText.split("\n")) {
      if (lines.length >= limit) break;
      if (complete && raw) {
        const kind = raw.startsWith("+") && !raw.startsWith("+++ ") ? "add"
          : raw.startsWith("-") && !raw.startsWith("--- ") ? "del" : "ctx";
        lines.push({ kind, text: kind === "ctx" ? raw : raw.slice(1) });
        continue;
      }
      if (raw.startsWith("+++") || raw.startsWith("---") || raw.startsWith("diff --git") || raw.startsWith("index ")) {
        continue;
      }
      if (raw.startsWith("@@")) {
        lines.push({ kind: "ctx", text: raw });
      } else if (raw.startsWith("+")) {
        lines.push({ kind: "add", text: raw.slice(1) });
      } else if (raw.startsWith("-")) {
        lines.push({ kind: "del", text: raw.slice(1) });
      } else if (raw.startsWith(" ")) {
        lines.push({ kind: "ctx", text: raw.slice(1) });
      }
    }
  };

  // 1. Codex `fileChange` shape: `{ path?, changes: [{ path, kind, diff }] }`
  if (Array.isArray(input.changes) && input.changes.length > 0) {
    let firstPath = String(input.path || input.file_path || "");
    for (const ch of input.changes) {
      if (!ch || typeof ch !== "object") continue;
      const obj = ch as Record<string, unknown>;
      const p = String(obj.path || obj.file_path || "");
      if (!firstPath && p) firstPath = p;
      if (typeof obj.diff === "string" && obj.diff.trim()) {
        if (input.changes.length > 1 && p) {
          lines.push({ kind: "ctx", text: `── ${p}` });
        }
        parseUnifiedLines(obj.diff);
      }
    }
    if (firstPath && lines.length > 0) {
      return { filePath: firstPath, lines };
    }
  }

  // 2. Claude `MultiEdit` shape: `{ file_path, edits: [{ old_string, new_string }] }`
  const filePath = String(input.file_path || input.path || input.file || "");
  if (filePath && Array.isArray(input.edits) && input.edits.length > 0) {
    for (const ed of input.edits) {
      if (!ed || typeof ed !== "object") continue;
      const obj = ed as Record<string, unknown>;
      const oldS = typeof obj.old_string === "string" ? obj.old_string : typeof obj.old_str === "string" ? obj.old_str : "";
      const newS = typeof obj.new_string === "string" ? obj.new_string : typeof obj.new_str === "string" ? obj.new_str : "";
      for (const l of oldS ? oldS.split("\n").slice(0, complete ? undefined : 12) : []) {
        if (lines.length < limit) lines.push({ kind: "del", text: l });
      }
      for (const l of newS ? newS.split("\n").slice(0, complete ? undefined : 14) : []) {
        if (lines.length < limit) lines.push({ kind: "add", text: l });
      }
    }
    if (lines.length > 0) return { filePath, lines };
  }

  // 3. Standard Edit / ACP diff shape in input (`old_string`/`new_string`, `oldText`/`newText`, or `diff`)
  const oldStr =
    typeof input.old_string === "string"
      ? input.old_string
      : typeof input.old_str === "string"
        ? input.old_str
        : typeof input.oldText === "string"
          ? input.oldText
          : null;
  const newStr =
    typeof input.new_string === "string"
      ? input.new_string
      : typeof input.new_str === "string"
        ? input.new_str
        : typeof input.newText === "string"
          ? input.newText
          : null;

  if (filePath && (oldStr !== null || newStr !== null)) {
    if (oldStr) {
      for (const l of oldStr.split("\n").slice(0, complete ? undefined : 20)) lines.push({ kind: "del", text: l });
    }
    if (newStr) {
      for (const l of newStr.split("\n").slice(0, complete ? undefined : 24)) lines.push({ kind: "add", text: l });
    }
    if (lines.length > 0) return { filePath, lines };
  }

  if (filePath && typeof input.diff === "string" && input.diff.trim()) {
    parseUnifiedLines(input.diff);
    if (lines.length > 0) return { filePath, lines };
  }

  // 4. Write tool (`file_path` + `content`)
  if (filePath && typeof input.content === "string" && input.content.length > 0) {
    for (const l of input.content.split("\n").slice(0, complete ? undefined : 24)) {
      lines.push({ kind: "add", text: l });
    }
    if (lines.length > 0) return { filePath, lines };
  }

  // 5. ACP `tool_call_update` diff emitted in output (`{ diffs: [{ path, old_string, new_string }] }` or `{ type: "diff", ... }`)
  if (output && typeof output === "object") {
    const outObj = output as Record<string, unknown>;
    const diffItems: Record<string, unknown>[] = [];
    if (outObj.type === "diff") {
      diffItems.push(outObj);
    } else if (Array.isArray(outObj.diffs)) {
      for (const d of outObj.diffs) {
        if (d && typeof d === "object") diffItems.push(d as Record<string, unknown>);
      }
    } else if (Array.isArray(outObj.content)) {
      for (const c of outObj.content) {
        if (c && typeof c === "object" && (c as Record<string, unknown>).type === "diff") {
          diffItems.push(c as Record<string, unknown>);
        }
      }
    }
    let outPath = filePath;
    for (const d of diffItems) {
      const p = String(d.path || d.file_path || "");
      if (!outPath && p) outPath = p;
      const o = typeof d.old_string === "string" ? d.old_string : typeof d.oldText === "string" ? d.oldText : "";
      const n = typeof d.new_string === "string" ? d.new_string : typeof d.newText === "string" ? d.newText : "";
      for (const l of o ? o.split("\n").slice(0, 16) : []) {
        if (lines.length < 60) lines.push({ kind: "del", text: l });
      }
      for (const l of n ? n.split("\n").slice(0, 20) : []) {
        if (lines.length < 60) lines.push({ kind: "add", text: l });
      }
    }
    if (outPath && lines.length > 0) return { filePath: outPath, lines };
  }

  return null;
}
