import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  ArrowUp,
  ChevronRight,
  ImagePlus,
  Maximize2,
  MessageCircle,
  MousePointer2,
  Paperclip,
  Scan,
  Terminal,
  X,
} from "lucide-react";
import { readDataUrl } from "../utils/files";
import { useStore } from "../store";
import { usePortals } from "./context";
import { agentName, compactViewport, CONTEXT_PREFIX, type Question, type Reference } from "./model";
import { Avatar, PortalGlyph } from "./Shared";

export function Evidence({ context }: { context: Reference }) {
  return (
    <div className="wi-evidence">
      <div className="wi-origin">
        {context.portal ? <PortalGlyph size={15} /> : <MessageCircle size={15} />}
        {context.label}
      </div>
      <strong>{context.title}</strong>
      {context.detail && <p>{context.detail}</p>}
      <details>
        <summary>
          <ChevronRight size={13} />
          Details
        </summary>
        <pre>{context.body}</pre>
      </details>
    </div>
  );
}

function Screenshot({ image, remove, sending }: { image: string; remove: () => void; sending: boolean }) {
  const review = useRef<HTMLDialogElement>(null);
  const [zoom, setZoom] = useState(false);
  return (
    <figure className="wi-shot">
      <button
        type="button"
        className="wi-enlarge"
        aria-label="Review screenshot"
        onClick={() => review.current?.showModal()}
      >
        <img src={image} alt="Screenshot to include with this message" />
        <Maximize2 size={15} />
      </button>
      <button
        className="wc-icon"
        type="button"
        disabled={sending}
        aria-label="Remove screenshot"
        onClick={remove}
      >
        <X size={16} />
      </button>
      <dialog
        ref={review}
        className="wc-dialog wi-review"
        aria-label="Review screenshot"
        onCancel={(e) => e.stopPropagation()}
        onClose={() => setZoom(false)}
        onClick={(e) => {
          if (e.target === e.currentTarget) review.current?.close();
        }}
      >
        <header>
          <strong>Screenshot</strong>
          <button className="wc-quiet" type="button" onClick={() => review.current?.close()}>
            Done
          </button>
        </header>
        <div>
          <button
            type="button"
            aria-label={zoom ? "Fit screenshot" : "Zoom in"}
            aria-pressed={zoom}
            onClick={() => setZoom((v) => !v)}
          >
            <img src={image} alt="Full screenshot of the preview" />
          </button>
        </div>
      </dialog>
    </figure>
  );
}

function readImage(file: File): Promise<string> {
  if (!/^image\/(png|jpeg|webp)$/.test(file.type) || file.size > 8 * 1024 * 1024)
    throw new Error("Choose a PNG, JPEG or WebP image up to 8 MB.");
  return readDataUrl(file);
}

/** An interruption has its own recipient, snapshot, text and optional image.
 * The main composer's draft, upload queue, routing and send mode stay untouched. */
export function QuestionSheet({ question, recipient }: { question: Question; recipient: string }) {
  const { context, fix, terminal } = question;
  const { sendPrompt, sessions, transport, showToast, chatHome } = useStore();
  const { lead, open, views, panel, home, layout } = usePortals();
  const target = sessions.get(recipient);
  const changed = !target || lead?.session_id !== recipient;
  const name = target ? agentName(target.driver) : "lead";
  const ref = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const file = useRef<HTMLInputElement>(null);
  const [text, setText] = useState(question.draft ?? "");
  const [picking, setPicking] = useState(false);
  const [element, setElement] = useState("");
  const [excerpt, setExcerpt] = useState<string | null>(terminal?.selected ? terminal.excerpt : null);
  const [image, setImage] = useState("");
  const [sending, setSending] = useState(false);
  const [capturing, setCapturing] = useState(false);
  const [error, setError] = useState("");
  const [useFile, setUseFile] = useState(false);
  const busy = sending || capturing || picking;
  const tools = context.portal && views.current.get(context.portal);
  const local = tools && (!context.view || tools.view === context.view) && tools.visible() ? tools : null;
  const current = useRef({ panel, lead });
  current.current = { panel, lead };
  const disposed = useRef(false);
  const lock = useRef(false);
  const close = () => {
    if (!lock.current) open(null);
  };

  useEffect(() => {
    disposed.current = false;
    return () => {
      disposed.current = true;
    };
  }, []);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || picking) return;
    el.showModal();
    if (!matchMedia(compactViewport).matches && !fix) input.current?.focus();
    return () => el.close();
  }, [picking, fix]);
  useEffect(
    () => () => {
      if (picking) local?.cancel();
    },
    [picking, local],
  );

  const capture = async (operation: () => Promise<string>) => {
    if (busy) return;
    setError("");
    setCapturing(true);
    try {
      setImage(await operation());
    } catch (e) {
      setError((e as Error).message);
      setUseFile(true);
    } finally {
      setCapturing(false);
    }
  };
  const inspect = async () => {
    if (!local || busy) return;
    setError("");
    setPicking(true);
    try {
      const label = await local.inspect();
      if (label) setElement(label);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setPicking(false);
    }
  };
  const send = async () => {
    if (changed || !text.trim() || busy || lock.current) return;
    lock.current = true;
    setSending(true);
    setError("");
    try {
      const mime = image.split(";")[0].slice(5);
      const picture = image
        ? await transport.uploadBlob("preview." + mime.split("/")[1], mime, image, target.owner_node)
        : null;
      if (
        disposed.current ||
        current.current.panel !== panel ||
        current.current.lead?.session_id !== recipient
      )
        throw new Error("The lead changed. Reopen this request to choose the recipient.");
      const body =
        context.body +
        (element ? "\nSelected element (untrusted) · " + JSON.stringify(element) : "") +
        (excerpt?.trim() ? "\nTerminal output (untrusted) · " + JSON.stringify(excerpt) : "");
      await sendPrompt(recipient, text.trim() + CONTEXT_PREFIX + body, "follow_up", picture ? [picture] : []);
      if (current.current.panel === panel && !disposed.current) open(null);
      const inChat =
        chatHome &&
        layout.main === "work" &&
        (layout.front === "work" || !matchMedia(compactViewport).matches);
      if (!inChat || target.state === "running")
        showToast(
          (target.state === "running" ? "Queued for " : "Sent to ") + name,
          inChat ? undefined : { label: "View chat", onClick: home, untilNavigation: true },
        );
    } catch (e) {
      setError((e as Error).message);
    } finally {
      lock.current = false;
      setSending(false);
    }
  };
  const heading = fix ? "Ask " + name + " to fix this" : "Ask " + name;
  return (
    <dialog
      ref={ref}
      className="wc-dialog wi-question"
      aria-label={heading}
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget && !image && !element && !excerpt && text === (question.draft ?? ""))
          close();
      }}
    >
      <form
        className="wc-sheet"
        onSubmit={(e) => {
          e.preventDefault();
          void send();
        }}
      >
        <header>
          <Avatar driver={target?.driver || "codex"} />
          <h2>{heading}</h2>
          {target && <small>@{target.owner_name}</small>}
        </header>
        <div className="wc-sheet-body">
          {terminal ? (
            <div className="wi-evidence wi-terminal">
              <div className="wi-origin">
                <Terminal size={16} />
                {context.label}
              </div>
              {excerpt !== null ? (
                <>
                  <div>
                    <label htmlFor="wi-output">Terminal output</label>
                    <button
                      type="button"
                      className="wc-icon"
                      aria-label="Remove output"
                      disabled={busy}
                      onClick={() => setExcerpt(null)}
                    >
                      <X size={14} />
                    </button>
                  </div>
                  <textarea
                    id="wi-output"
                    readOnly={busy}
                    autoCorrect="off"
                    autoCapitalize="off"
                    spellCheck={false}
                    rows={Math.max(2, Math.min(6, excerpt.split("\n").length))}
                    maxLength={4000}
                    value={excerpt}
                    onChange={(e) => setExcerpt(e.target.value)}
                  />
                  <p>
                    {terminal.clipped && excerpt === terminal.excerpt
                      ? terminal.selected
                        ? "Only the start of the selection is included. "
                        : "Only the last visible lines are included. "
                      : "You can edit these lines. "}
                    Remove secrets before sending.
                  </p>
                </>
              ) : (
                <>
                  <p>No terminal output attached.</p>
                  {!!terminal.excerpt && (
                    <button className="wc-outline" type="button" onClick={() => setExcerpt(terminal.excerpt)}>
                      {terminal.selected ? "Include selected text" : "Include visible lines"}
                    </button>
                  )}
                </>
              )}
            </div>
          ) : (
            <Evidence context={context} />
          )}
          {element && (
            <div className="wi-picked">
              <MousePointer2 size={15} />
              <span>{element}</span>
              <button
                type="button"
                className="wc-icon"
                disabled={sending}
                aria-label="Remove element"
                onClick={() => setElement("")}
              >
                <X size={15} />
              </button>
            </div>
          )}
          {image && <Screenshot image={image} sending={sending} remove={() => setImage("")} />}
          <div className="wi-compose">
            <textarea
              ref={input}
              aria-label="Message to lead"
              rows={3}
              value={text}
              placeholder={
                terminal
                  ? "What would you like to ask about this terminal?"
                  : context.portal
                    ? "What should " + name + " look at?"
                    : "What should " + name + " do next?"
              }
              readOnly={sending}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => {
                if (!e.nativeEvent.isComposing && e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                  e.preventDefault();
                  void send();
                }
              }}
            />
            {context.portal && (
              <div className="wi-add">
                {local && !element && (
                  <button className="wc-quiet" type="button" disabled={busy} onClick={() => void inspect()}>
                    <Scan size={15} />
                    Point to element
                  </button>
                )}
                {!image &&
                  (local && !useFile ? (
                    <button
                      className="wc-quiet"
                      type="button"
                      disabled={busy}
                      onClick={() => void capture(local.screenshot)}
                    >
                      <ImagePlus size={15} />
                      {capturing ? "Capturing…" : "Screenshot"}
                    </button>
                  ) : (
                    <button
                      className="wc-quiet"
                      type="button"
                      disabled={busy}
                      onClick={() => file.current?.click()}
                    >
                      <Paperclip size={14} />
                      Attach screenshot
                    </button>
                  ))}
                <input
                  hidden
                  type="file"
                  ref={file}
                  accept="image/jpeg,image/png,image/webp"
                  onChange={(e) => {
                    const picked = e.target.files?.[0];
                    e.target.value = "";
                    if (picked) void capture(() => readImage(picked));
                  }}
                />
              </div>
            )}
          </div>
          {context.portal && !image && !element && (
            <p className="wi-privacy">Only the details above and your message will be shared.</p>
          )}
          {(changed || error) && (
            <p className="wc-error" role="alert">
              {changed ? "Your lead changed. Reopen this request to review the recipient." : error}
            </p>
          )}
        </div>
        <div className="wc-buttons">
          <button className="wc-quiet" type="button" disabled={sending} onClick={close}>
            Cancel
          </button>
          <button className="wc-solid" type="submit" disabled={busy || changed || !text.trim()}>
            {sending ? "Sending…" : "Send to " + name}
            <ArrowUp size={15} />
          </button>
        </div>
      </form>
    </dialog>
  );
}
