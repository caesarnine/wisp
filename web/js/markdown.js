// Zero-dependency Markdown, Diff, Table, and Workspace-Delta Blob Inspector.
import { escapeHtml, state } from "./state.js";

export function renderDiffLinesHtml(rawDiff) {
  return String(rawDiff || "")
    .split("\n")
    .map((line) => {
      const esc = escapeHtml(line);
      if (line.startsWith("+") && !line.startsWith("+++")) {
        return `<span class="diff-line diff-line-add">${esc || " "}</span>`;
      }
      if (line.startsWith("-") && !line.startsWith("---")) {
        return `<span class="diff-line diff-line-del">${esc || " "}</span>`;
      }
      if (line.startsWith("@@") || line.startsWith("diff --git")) {
        return `<span class="diff-line diff-line-hunk">${esc}</span>`;
      }
      return `<span class="diff-line">${esc || " "}</span>`;
    })
    .join("");
}

/** Parse a unified git diff into clean per-file structured hunks with exact old/new line numbers. */
export function parseUnifiedDiff(rawDiff) {
  const text = String(rawDiff || "").replace(/\r\n/g, "\n");
  if (!text.trim()) return [];

  const files = [];
  let curFile = null;
  let curHunk = null;
  let oldNum = 0;
  let newNum = 0;

  const ensureFile = (pathHint = "patch") => {
    if (!curFile) {
      curFile = {
        path: pathHint,
        oldPath: null,
        status: "modified",
        insertions: 0,
        deletions: 0,
        binary: false,
        hunks: [],
      };
      files.push(curFile);
    }
    return curFile;
  };

  for (const line of text.split("\n")) {
    if (line.startsWith("diff --git ")) {
      const m = line.match(/^diff --git a\/(.+?) b\/(.+)$/);
      const oldPath = m ? m[1] : null;
      const newPath = m ? m[2] : line.slice("diff --git ".length).trim();
      curFile = {
        path: newPath,
        oldPath: oldPath && oldPath !== newPath ? oldPath : null,
        status: "modified",
        insertions: 0,
        deletions: 0,
        binary: false,
        hunks: [],
      };
      files.push(curFile);
      curHunk = null;
      continue;
    }

    if (
      line.startsWith("index ") ||
      line.startsWith("old mode ") ||
      line.startsWith("new mode ") ||
      line.startsWith("similarity index ") ||
      line.startsWith("rename from ") ||
      line.startsWith("rename to ")
    ) {
      if (curFile && line.startsWith("rename to ")) {
        curFile.status = "renamed";
        curFile.path = line.slice("rename to ".length).trim();
      }
      continue;
    }

    if (line.startsWith("new file mode")) {
      if (curFile) curFile.status = "added";
      continue;
    }
    if (line.startsWith("deleted file mode")) {
      if (curFile) curFile.status = "deleted";
      continue;
    }
    if (line.startsWith("Binary files ") || line.startsWith("GIT binary patch")) {
      ensureFile().binary = true;
      continue;
    }
    if (line.startsWith("--- ")) {
      const p = line.slice(4).trim();
      if (!curFile && p && p !== "/dev/null") {
        ensureFile(p.replace(/^a\//, ""));
      }
      continue;
    }
    if (line.startsWith("+++ ")) {
      const p = line.slice(4).trim();
      if (p && p !== "/dev/null") {
        const clean = p.replace(/^b\//, "");
        if (!curFile) ensureFile(clean);
        else if (!curFile.path || curFile.path === "patch") curFile.path = clean;
      }
      continue;
    }

    const hunkMatch = line.match(/^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@(.*)$/);
    if (hunkMatch) {
      const f = ensureFile();
      oldNum = Number(hunkMatch[1]);
      newNum = Number(hunkMatch[2]);
      curHunk = {
        header: line,
        context: (hunkMatch[3] || "").trim(),
        lines: [],
      };
      f.hunks.push(curHunk);
      continue;
    }

    if (!curHunk) {
      if (line.startsWith("... [diff truncated")) {
        const f = ensureFile("diff");
        curHunk = { header: "", context: "", lines: [] };
        f.hunks.push(curHunk);
        curHunk.lines.push({ type: "meta", oldLine: null, newLine: null, content: line });
      }
      continue;
    }

    if (line.startsWith("+")) {
      curHunk.lines.push({
        type: "add",
        oldLine: null,
        newLine: newNum++,
        content: line.slice(1),
      });
      if (curFile) curFile.insertions++;
    } else if (line.startsWith("-")) {
      curHunk.lines.push({
        type: "del",
        oldLine: oldNum++,
        newLine: null,
        content: line.slice(1),
      });
      if (curFile) curFile.deletions++;
    } else if (line.startsWith("\\ No newline")) {
      curHunk.lines.push({
        type: "meta",
        oldLine: null,
        newLine: null,
        content: line,
      });
    } else if (line.startsWith(" ") || line === "") {
      if (line === "" && curHunk.lines.length === 0) continue;
      curHunk.lines.push({
        type: "ctx",
        oldLine: oldNum++,
        newLine: newNum++,
        content: line.startsWith(" ") ? line.slice(1) : "",
      });
    }
  }

  // Trim trailing empty ctx artifact from final newline
  for (const f of files) {
    for (const h of f.hunks) {
      while (h.lines.length > 0) {
        const last = h.lines[h.lines.length - 1];
        if (last.type === "ctx" && last.content === "") h.lines.pop();
        else break;
      }
    }
  }

  return files;
}

/** Synthesize a clean unified diff string for Edit / MultiEdit / Write tool inputs & approvals. */
export function buildEditDiffText(toolName, args) {
  if (!args || typeof args !== "object") return null;
  const lower = String(toolName || "").toLowerCase();
  const filePath = String(args.file_path || args.path || args.file || "").trim();

  if (typeof args.patch === "string" && args.patch.trim()) {
    return { path: filePath || "patch", diff: args.patch, insertions: 0, deletions: 0 };
  }
  if (typeof args.diff === "string" && args.diff.trim()) {
    return { path: filePath || "diff", diff: args.diff, insertions: 0, deletions: 0 };
  }

  const pairs = [];
  if (typeof args.old_string === "string" || typeof args.new_string === "string") {
    pairs.push([String(args.old_string ?? ""), String(args.new_string ?? "")]);
  } else if (typeof args.old_str === "string" || typeof args.new_str === "string") {
    pairs.push([String(args.old_str ?? ""), String(args.new_str ?? "")]);
  } else if (Array.isArray(args.edits)) {
    for (const ed of args.edits) {
      if (ed && typeof ed === "object") {
        pairs.push([
          String(ed.old_string ?? ed.old_str ?? ""),
          String(ed.new_string ?? ed.new_str ?? ""),
        ]);
      }
    }
  }

  if (pairs.length > 0) {
    const target = filePath || "file";
    const out = [`diff --git a/${target} b/${target}`, `--- a/${target}`, `+++ b/${target}`];
    let ins = 0;
    let del = 0;
    for (const [oldS, newS] of pairs) {
      const oldL = oldS ? oldS.replace(/\r\n/g, "\n").split("\n") : [];
      const newL = newS ? newS.replace(/\r\n/g, "\n").split("\n") : [];
      // Trim shared prefix/suffix leaving up to 2 lines of context
      let pre = 0;
      while (pre < oldL.length && pre < newL.length && oldL[pre] === newL[pre]) pre++;
      let suf = 0;
      while (
        suf < oldL.length - pre &&
        suf < newL.length - pre &&
        oldL[oldL.length - 1 - suf] === newL[newL.length - 1 - suf]
      ) {
        suf++;
      }
      const ctxPre = Math.max(0, pre - 2);
      const ctxSufEndOld = Math.min(oldL.length, oldL.length - suf + 2);
      const ctxSufEndNew = Math.min(newL.length, newL.length - suf + 2);
      out.push(
        `@@ -${ctxPre + 1},${Math.max(0, ctxSufEndOld - ctxPre)} +${ctxPre + 1},${Math.max(0, ctxSufEndNew - ctxPre)} @@`
      );
      for (let i = ctxPre; i < pre; i++) out.push(` ${oldL[i]}`);
      for (let i = pre; i < oldL.length - suf; i++) {
        out.push(`-${oldL[i]}`);
        del++;
      }
      for (let i = pre; i < newL.length - suf; i++) {
        out.push(`+${newL[i]}`);
        ins++;
      }
      for (let i = oldL.length - suf; i < ctxSufEndOld; i++) out.push(` ${oldL[i]}`);
    }
    return { path: target, diff: out.join("\n"), insertions: ins, deletions: del };
  }

  if (
    typeof args.content === "string" &&
    (filePath || lower.includes("write") || lower.includes("create"))
  ) {
    const target = filePath || "new-file";
    const lines = args.content.replace(/\r\n/g, "\n").split("\n");
    const out = [
      `diff --git a/${target} b/${target}`,
      `new file mode 100644`,
      `--- /dev/null`,
      `+++ b/${target}`,
      `@@ -0,0 +1,${lines.length} @@`,
      ...lines.map((l) => `+${l}`),
    ];
    return { path: target, diff: out.join("\n"), insertions: lines.length, deletions: 0 };
  }

  return null;
}

/** Render a crisp compact unified diff widget for Approval Dock cards & Timeline Edit cards. */
export function renderCompactDiffHtml(rawDiff, { maxLines = 40 } = {}) {
  const files = parseUnifiedDiff(rawDiff);
  if (files.length === 0) {
    return `<pre class="inline-diff-pre">${renderDiffLinesHtml(rawDiff)}</pre>`;
  }
  const rows = [];
  let shown = 0;
  let omitted = 0;
  for (const f of files) {
    for (const h of f.hunks) {
      for (const ln of h.lines) {
        if (shown >= maxLines) {
          omitted++;
          continue;
        }
        const cls =
          ln.type === "add"
            ? "cdiff-add"
            : ln.type === "del"
              ? "cdiff-del"
              : ln.type === "meta"
                ? "cdiff-meta"
                : "cdiff-ctx";
        const sign = ln.type === "add" ? "+" : ln.type === "del" ? "−" : " ";
        const num = ln.newLine ?? ln.oldLine ?? "";
        rows.push(
          `<div class="cdiff-row ${cls}">` +
            `<span class="cdiff-num">${escapeHtml(num)}</span>` +
            `<span class="cdiff-sign">${sign}</span>` +
            `<span class="cdiff-code">${escapeHtml(ln.content || " ")}</span>` +
            `</div>`
        );
        shown++;
      }
    }
  }
  if (omitted > 0) {
    rows.push(
      `<div class="cdiff-row cdiff-meta"><span class="cdiff-num"></span><span class="cdiff-sign">…</span><span class="cdiff-code">${omitted} more line${omitted === 1 ? "" : "s"} hidden</span></div>`
    );
  }
  return `<div class="compact-diff">${rows.join("")}</div>`;
}

export function renderInlineMarkdown(text) {
  const codeSlots = [];
  let s = escapeHtml(text).replace(/`([^`\n]+)`/g, (_, inner) => {
    const idx = codeSlots.length;
    codeSlots.push(`<code>${inner}</code>`);
    return `\u0000CODE${idx}\u0000`;
  });

  // Safe links [label](https://...)
  s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, label, url) => {
    return `<a href="${url}" target="_blank" rel="noopener noreferrer">${label}</a>`;
  });
  // Bold **text**
  s = s.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
  // Strikethrough ~~text~~
  s = s.replace(/~~([^~\n]+)~~/g, "<del>$1</del>");
  // Italic *text*
  s = s.replace(/(^|[^*])\*([^*\n]+)\*/g, "$1<em>$2</em>");

  s = s.replace(/\u0000CODE(\d+)\u0000/g, (_, idx) => codeSlots[Number(idx)] || "");
  return s;
}

function splitTableRow(line) {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  return trimmed.split("|").map((c) => c.trim());
}

function isTableSeparator(line) {
  const trimmed = line.trim();
  if (!trimmed.includes("|")) return false;
  const cells = splitTableRow(trimmed);
  return cells.length > 0 && cells.every((c) => /^:?-{2,}:?$/.test(c));
}

export function renderMarkdown(rawSrc) {
  let src = String(rawSrc || "").replace(/\r\n/g, "\n");
  if (!src.trim()) return "";

  // Auto-close an unclosed trailing code fence so streaming code renders cleanly mid-turn
  const fenceMatches = src.match(/^```/gm);
  if (fenceMatches && fenceMatches.length % 2 === 1) {
    src = `${src}\n\`\`\``;
  }

  const blocks = [];
  const tokenSrc = src.replace(/```([a-zA-Z0-9_+#.-]*)\n([\s\S]*?)```/g, (_, lang, code) => {
    const idx = blocks.length;
    const cleanLang = (lang || "").trim().toLowerCase();
    const trimmed = code.replace(/\n$/, "");
    const bodyHtml =
      cleanLang === "diff" || cleanLang === "patch"
        ? renderDiffLinesHtml(trimmed)
        : escapeHtml(trimmed);
    blocks.push(
      `<div class="code-block">` +
        `<div class="code-block-header">` +
        `<span>${escapeHtml(cleanLang || "code")}</span>` +
        `<button type="button" class="text-btn btn-copy-code" data-code="${escapeHtml(trimmed)}">Copy</button>` +
        `</div>` +
        `<pre><code>${bodyHtml}</code></pre>` +
        `</div>`
    );
    return `\n\u0000BLOCK${idx}\u0000\n`;
  });

  const lines = tokenSrc.split("\n");
  const out = [];
  let inUl = false;
  let inOl = false;
  let para = [];

  const flushPara = () => {
    if (para.length > 0) {
      out.push(`<p>${renderInlineMarkdown(para.join("\n")).replace(/\n/g, "<br/>")}</p>`);
      para = [];
    }
  };
  const closeLists = () => {
    if (inUl) {
      out.push("</ul>");
      inUl = false;
    }
    if (inOl) {
      out.push("</ol>");
      inOl = false;
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const blockMatch = line.match(/^\u0000BLOCK(\d+)\u0000$/);
    if (blockMatch) {
      flushPara();
      closeLists();
      out.push(blocks[Number(blockMatch[1])] || "");
      continue;
    }
    if (!line.trim()) {
      flushPara();
      closeLists();
      continue;
    }
    if (/^---+$/.test(line.trim())) {
      flushPara();
      closeLists();
      out.push("<hr/>");
      continue;
    }
    // Markdown table: header row followed by |---|---| separator
    if (line.includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      flushPara();
      closeLists();
      const headers = splitTableRow(line);
      i += 2;
      const bodyRows = [];
      while (i < lines.length && lines[i].trim() && lines[i].includes("|")) {
        bodyRows.push(splitTableRow(lines[i]));
        i++;
      }
      i--; // step back for outer loop increment
      const thead = `<thead><tr>${headers.map((h) => `<th>${renderInlineMarkdown(h)}</th>`).join("")}</tr></thead>`;
      const tbody =
        bodyRows.length > 0
          ? `<tbody>${bodyRows
              .map(
                (r) =>
                  `<tr>${headers.map((_, ci) => `<td>${renderInlineMarkdown(r[ci] || "")}</td>`).join("")}</tr>`
              )
              .join("")}</tbody>`
          : "";
      out.push(`<div class="md-table-wrap"><table>${thead}${tbody}</table></div>`);
      continue;
    }

    const hMatch = line.match(/^(#{1,4})\s+(.+)$/);
    if (hMatch) {
      flushPara();
      closeLists();
      const lvl = hMatch[1].length;
      out.push(`<h${lvl}>${renderInlineMarkdown(hMatch[2])}</h${lvl}>`);
      continue;
    }
    const bqMatch = line.match(/^>\s?(.*)$/);
    if (bqMatch) {
      flushPara();
      closeLists();
      out.push(`<blockquote>${renderInlineMarkdown(bqMatch[1])}</blockquote>`);
      continue;
    }
    const ulMatch = line.match(/^\s*[-*]\s+(.+)$/);
    if (ulMatch) {
      flushPara();
      if (inOl) {
        out.push("</ol>");
        inOl = false;
      }
      if (!inUl) {
        out.push("<ul>");
        inUl = true;
      }
      out.push(`<li>${renderInlineMarkdown(ulMatch[1])}</li>`);
      continue;
    }
    const olMatch = line.match(/^\s*\d+\.\s+(.+)$/);
    if (olMatch) {
      flushPara();
      if (inUl) {
        out.push("</ul>");
        inUl = false;
      }
      if (!inOl) {
        out.push("<ol>");
        inOl = true;
      }
      out.push(`<li>${renderInlineMarkdown(olMatch[1])}</li>`);
      continue;
    }
    closeLists();
    para.push(line);
  }
  flushPara();
  closeLists();
  return out.join("");
}

/** Decompress a gzipped tar archive (workspace_delta blob) in-browser and extract manifest + diff.patch. */
export async function inspectWorkspaceBlob(blobHash, sourceNode) {
  if (state.diffCache.has(blobHash)) {
    return state.diffCache.get(blobHash);
  }
  const url = `/api/blobs/${encodeURIComponent(blobHash)}?node=${encodeURIComponent(sourceNode || "")}`;
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`Failed loading blob (HTTP ${res.status})`);
  }
  const buf = await res.arrayBuffer();
  const bytes = new Uint8Array(buf);

  let tarBytes = bytes;
  if (
    bytes.length >= 2 &&
    bytes[0] === 0x1f &&
    bytes[1] === 0x8b &&
    typeof DecompressionStream !== "undefined"
  ) {
    const ds = new DecompressionStream("gzip");
    const decompressed = await new Response(
      new Blob([bytes]).stream().pipeThrough(ds)
    ).arrayBuffer();
    tarBytes = new Uint8Array(decompressed);
  }

  const files = new Map();
  const dec = new TextDecoder("utf-8", { fatal: false });
  let offset = 0;
  while (offset + 512 <= tarBytes.length) {
    const header = tarBytes.subarray(offset, offset + 512);
    let nonZero = false;
    for (let i = 0; i < 512; i++) {
      if (header[i] !== 0) {
        nonZero = true;
        break;
      }
    }
    if (!nonZero) break;

    const name = dec.decode(header.subarray(0, 100)).replace(/\0.*$/, "").trim();
    const sizeOctal = dec.decode(header.subarray(124, 136)).replace(/\0.*$/, "").trim();
    const size = parseInt(sizeOctal, 8);
    offset += 512;
    if (!Number.isFinite(size) || size < 0 || offset + size > tarBytes.length) break;

    const content = tarBytes.subarray(offset, offset + size);
    if (name === "manifest.json" || name === "diff.patch") {
      files.set(name, dec.decode(content));
    }
    offset += Math.ceil(size / 512) * 512;
  }

  let parsed;
  if (files.has("manifest.json") || files.has("diff.patch")) {
    let manifest = null;
    try {
      manifest = files.has("manifest.json") ? JSON.parse(files.get("manifest.json")) : null;
    } catch {
      manifest = null;
    }
    parsed = {
      manifest,
      patch: files.get("diff.patch") || "",
      untracked: (manifest && manifest.untracked_files) || [],
    };
  } else {
    parsed = { text: dec.decode(tarBytes).slice(0, 16000) };
  }

  state.diffCache.set(blobHash, parsed);
  return parsed;
}
