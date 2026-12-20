// A reference describes an existing resource, never a command. The sole
// exception is a worker's HTTP port, which needs a click and opens privately.
export type LiveLink = {
  kind: "portal" | "terminal" | "session" | "pair" | "worker-app";
  id: string;
  port?: number;
};

export function parseLiveLink(value: string): LiveLink | null {
  const ordinary = /^wisp:\/\/(portal|session|terminal)\/([\w-]{1,128})$/.exec(value);
  if (ordinary) return { kind: ordinary[1] as LiveLink["kind"], id: ordinary[2] };
  const pair = /^wisp:\/\/portal\/([\w-]{1,128})\/logs$/.exec(value);
  if (pair) return { kind: "pair", id: pair[1] };
  const worker = /^wisp:\/\/session\/([\w-]{1,128})\/app\/([1-9]\d{0,4})$/.exec(value);
  if (worker && Number(worker[2]) <= 65535)
    return { kind: "worker-app", id: worker[1], port: Number(worker[2]) };
  return null;
}

export type WorkerOffer = { sid: string; node: string; port: number };

// Only explicit Markdown references are eligible for guided presentation.
export function references(text: string) {
  if (!text.includes("wisp://")) return [];
  const links: LiveLink[] = [];
  let fence = "";
  for (const line of text.split("\n")) {
    // Code examples (including partial streamed examples) must never take
    // over a view or move a live result to a different point in the chat.
    const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) {
      if (marker?.startsWith(fence)) fence = "";
      continue;
    }
    if (marker) {
      fence = marker;
      continue;
    }
    if (!line.includes("wisp://")) continue;
    const prose = line.replace(/`[^`]*(?:`|$)/g, " ");
    for (const match of prose.matchAll(/\[[^\]\n]+\]\((wisp:\/\/[^\s)]+)\)/g)) {
      const link = parseLiveLink(match[1]);
      if (link) links.push(link);
    }
  }
  return links;
}

export function isApp(link: LiveLink) {
  return link.kind === "portal" || link.kind === "pair";
}

// Progress and the final answer sometimes both start with an invitation
// to the same live view. Only fold a standalone opener followed by prose.
// Preserve inline references, examples, named destinations and later requests.
export function compactInvitations<T extends { kind: string; text?: string; suggestions?: string[] }>(
  items: T[],
) {
  const visible = items.slice();
  const previous = new Map<string, { index: number; length: number }>();
  let question: string[] | undefined;
  items.forEach((item, index) => {
    if (item.kind === "user") {
      // An answer to an open question continues the same request.
      if (!question?.includes(item.text ?? "")) previous.clear();
      question = undefined;
    }
    if (item.kind !== "assistant" || !item.text) return;
    if (item.suggestions) {
      question = item.suggestions;
      return;
    }
    const opener = /^ {0,3}\[(?:Open|View|Try) [^\]\n]+\]\((wisp:\/\/[^\s)]+)\)(?:\.[ \t]+|[ \t]*\r?\n[ \t]*\r?\n\s*)(?=\S)/i.exec(item.text);
    if (!opener) return;
    const link = parseLiveLink(opener[1]);
    if (!link || !isApp(link)) return;
    const prior = previous.get(opener[1]);
    if (prior) {
      const earlier = items[prior.index];
      visible[prior.index] = { ...earlier, text: earlier.text!.slice(prior.length) };
    }
    previous.set(opener[1], { index, length: opener[0].length });
  });
  return visible;
}
