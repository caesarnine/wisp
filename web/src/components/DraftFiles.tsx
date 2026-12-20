import { useEffect, useState, type RefObject } from "react";
import { FileText, Paperclip, X } from "lucide-react";
import { formatBytes } from "../api";
import { inlineImage } from "../utils/files";
import { useStore } from "../store";

// Drop anywhere in this conversation. Avoid document-wide listeners:
// a neighboring app, terminal and another session are separate targets.
export function useFileDrop(field: RefObject<HTMLTextAreaElement | null>, sid: string, disabled = false) {
  const { addComposerFiles, showToast } = useStore();
  const [over, setOver] = useState(false);
  useEffect(() => {
    const target = field.current?.closest<HTMLElement>(".wc-chat") ?? field.current?.form;
    if (!target) return;
    const drag = (e: DragEvent) => {
      if (!e.dataTransfer?.types.includes("Files")) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = disabled ? "none" : "copy";
      setOver(!disabled);
    };
    const leave = (e: DragEvent) => {
      if (!(e.relatedTarget instanceof Node && target.contains(e.relatedTarget))) setOver(false);
    };
    const drop = (e: DragEvent) => {
      setOver(false);
      const data = e.dataTransfer;
      if (!data || (!data.files.length && !data.types.includes("Files"))) return;
      e.preventDefault();
      if (disabled) return;
      const dropped = Array.from(data.items).filter((item) => item.kind === "file");
      if (dropped.some((item) => item.webkitGetAsEntry?.()?.isDirectory)) {
        showToast("Choose individual files or a zipped folder.");
        return;
      }
      if (!data.files.length) {
        showToast("Couldn’t read the drop. Choose files from the attachment menu.");
        return;
      }
      addComposerFiles(Array.from(data.files));
      field.current?.focus({ preventScroll: true });
    };
    target.addEventListener("dragover", drag);
    target.addEventListener("dragleave", leave);
    target.addEventListener("drop", drop);
    return () => {
      target.removeEventListener("dragover", drag);
      target.removeEventListener("dragleave", leave);
      target.removeEventListener("drop", drop);
    };
  }, [sid, field, addComposerFiles, showToast, disabled]);
  return over;
}

export function DropHint() {
  return (
    <div className="wi-drop">
      <Paperclip size={14} /> Drop files to attach to this draft
    </div>
  );
}

export function FileInput({ picker }: { picker: RefObject<HTMLInputElement | null> }) {
  const { addComposerFiles } = useStore();
  return (
    <input
      ref={picker}
      type="file"
      aria-label="Choose files"
      multiple
      className="hidden"
      onChange={(e) => {
        if (e.target.files?.length) addComposerFiles(Array.from(e.target.files));
        e.target.value = "";
      }}
    />
  );
}

export function FileChip({ file, remove, busy }: { file: File; remove: () => void; busy: boolean }) {
  const [url, setUrl] = useState("");
  useEffect(() => {
    if (!inlineImage(file.type)) return;
    const src = URL.createObjectURL(file);
    setUrl(src);
    return () => URL.revokeObjectURL(src);
  }, [file]);
  return (
    <span className="wi-file" title={file.name}>
      {url ? <img alt="" src={url} /> : <FileText size={16} />}
      <span>
        <strong>{file.name}</strong>
        <small>{formatBytes(file.size)}</small>
      </span>
      <button
        type="button"
        disabled={busy}
        onClick={remove}
        aria-label={inlineImage(file.type) ? "Remove image" : "Remove " + file.name}
        title={"Remove " + file.name}
      >
        <X size={14} />
      </button>
    </span>
  );
}
