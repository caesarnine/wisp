// Zero-dependency Markdown, Diff, Table, and Workspace-Delta Blob Inspector.
import { escapeHtml, state } from "./state.js";

export function renderDiffLinesHtml(rawDiff) {
  return String(rawDiff || "")
    .split("\n")
    .map((line) => {
      const esc = escapeHtml(line);
      if (line.startsWith("+") && !line.startsWith("+++")) {
        return `<span class="diff-line diff-line-add">${esc}</span>`;
      }
      if (line.startsWith("-") && !line.startsWith("---")) {
        return `<span class="diff-line diff-line-del">${esc}</span>`;
      }
      if (line.startsWith("@@") || line.startsWith("diff --git")) {
        return `<span class="diff-line diff-line-hunk">${esc}</span>`;
      }
      return `<span class="diff-line">${esc}</span>`;
    })
    .join("\n");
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
