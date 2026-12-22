import { useEffect, useState } from "react";
import { FileText, X } from "lucide-react";
import { formatBytes } from "../api";
import { inlineImage } from "../utils/files";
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
