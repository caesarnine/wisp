// Keep the plain-text prompt complete for the CLI, copying and search. Only
// fold a final block of paths and object IDs in the conversation. Editing
// the block or adding an instruction after it leaves all the text visible.
const marker = "\n\nCheckout details\n";
type Input = { path: string; head?: string | null; revision?: string | null };
export function feedback(text: string, inputs: Input[]) {
  if (!inputs.length) return text;
  return (
    text.trimEnd() +
    marker +
    inputs
      .map(({ path, head, revision }) =>
        [path, "Commit " + (head || "unverified") + " · Workspace " + (revision || "unverified")].join("\n")
      )
      .join("\n")
  );
}

export function splitDetails(text: string) {
  const index = text.lastIndexOf(marker);
  if (index < 0) return;
  const details = text.slice(index + marker.length);
  const lines = details.split("\n");
  if (lines.length % 2 !== 0 || lines.length > 34) return;
  for (let i = 0; i < lines.length; i += 2) {
    if (
      !lines[i].startsWith("/") ||
      !/^Commit (?:[a-f0-9]{40,64}|unverified) · Workspace (?:[a-f0-9]{64}|unverified)$/.test(lines[i + 1])
    )
      return;
  }
  return { text: text.slice(0, index), details, count: lines.length / 2 };
}
