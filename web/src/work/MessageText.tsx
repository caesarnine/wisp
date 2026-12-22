// Excerpts can start or end inside Markdown, and results are buttons.
// Show complete emphasis and code spans without creating nested links.
export function Excerpt({ text, query = "", plain = false }: { text: string; query?: string; plain?: boolean }) {
  const highlight = (piece: string) => {
    const i = query ? piece.toLowerCase().indexOf(query.toLowerCase()) : -1;
    if (i < 0) return piece;
    return (
      <>
        {piece.slice(0, i)}
        <mark>{piece.slice(i, i + query.length)}</mark>
        {piece.slice(i + query.length)}
      </>
    );
  };
  if (plain || /[*`]/.test(query)) return <>{highlight(text)}</>;
  return text.split(/(\*\*[^*\n]+\*\*|`[^`\n]+`)/g).map((part, i) => {
    if (i % 2 === 0) return <span key={i}>{highlight(part)}</span>;
    return part.startsWith("**") ? (
      <strong key={i}>{highlight(part.slice(2, -2))}</strong>
    ) : (
      <code key={i}>{highlight(part.slice(1, -1))}</code>
    );
  });
}

// Ask this agent sends a plain-text quote followed by a blank line and the
// person's question. Keep the quotation visually separate on both timelines
// and in the exchange. Leave the rest of the prompt and command syntax alone.
export function MessageText({ text, query }: { text: string; query?: string }) {
  const plain = (value: string) => (query ? <Excerpt text={value} query={query} plain /> : <>{value}</>);
  if (!text.startsWith("> ") || query?.includes(">")) return plain(text);
  const split = text.indexOf("\n\n");
  if (split < 0) return plain(text);
  const quote = text.slice(0, split).split("\n");
  if (!quote.every((line) => line.startsWith("> "))) return plain(text);
  const Quote = query ? "span" : "blockquote";
  return (
    <>
      <Quote className="agent-quote">
        <Excerpt text={quote.map((line) => line.slice(2)).join("\n")} query={query} />
      </Quote>
      {plain(text.slice(split + 2))}
    </>
  );
}
