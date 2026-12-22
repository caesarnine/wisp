import { useBlobImage } from "./useBlobImage";
import type { BlobAttachment, DraftFile } from "../types";
import { useStore } from "../store";
import { FileText, X } from "lucide-react";
import { FileChip } from "./DraftFiles";
import { formatBytes } from "../api";
import { inlineImage, uploadFiles } from "../utils/files";
import { useLocalFiles } from "../work/localFiles";
import { uniqueId, type DraftBuffer } from "../work/drafts";

export function useComposerFiles(buffer: DraftBuffer) {
  const { transport, showToast } = useStore();
  const { files, updateFiles, ready, error, uploadPending, uploading, failure } = useLocalFiles(
    "agent." + buffer.id
  );
  const sending = !!uploading;
  const upload = (items: DraftFile[]) =>
    uploadPending(items, async (item) => {
      const [uploaded] = await uploadFiles(transport, buffer.node, [item]);
      const { value } = buffer.snapshot();
      if (!buffer.edit({ attachments: [...value.attachments, uploaded] }))
        throw new Error("Resolve the previous delivery first.");
    });
  const add = (items: File[] | FileList) => {
    if (!ready || sending) return showToast("Finish the current upload first.");
    if ([...items].some((f) => f.size > 15 * 1024 * 1024)) return showToast("Choose a file up to 15 MiB.");
    if (items.length + files.length + buffer.snapshot().value.attachments.length > 12)
      return showToast("Attach up to 12 files.");
    const added = [...items].map((file) => ({ id: uniqueId(), file }));
    updateFiles((old) => [...old, ...added]);
    void upload(added);
  };
  const pending = !!files.length && (
    <div className="composer-uploads">
      {files.map(({ id, file }) => (
        <FileChip
          key={id}
          file={file}
          busy={sending}
          remove={() => updateFiles((old) => old.filter((f) => f.id !== id))}
        />
      ))}
      <small role="status">
        {uploading || failure || "Files not uploaded"} {error}
      </small>
      {!sending && (
        <button type="button" className="w-btn" onClick={() => void upload(files)}>
          Retry upload
        </button>
      )}
    </div>
  );
  return { pending, add, blocked: !ready || sending || !!files.length };
}

export function AttachmentChip({ file, node, remove }: { file: BlobAttachment; node: string; remove: () => void }) {
  const { url: src, failed } = useBlobImage(node, inlineImage(file.mime) ? file : null);
  return (
    <span className="wi-file" title={file.name}>
      {src ? <img alt="" src={src} onError={failed} /> : <FileText size={16} />}
      <span>
        <strong>{file.name}</strong>
        <small>{formatBytes(file.bytes)}</small>
      </span>
      <button
        type="button"
        aria-label={inlineImage(file.mime) ? "Remove image" : "Remove " + file.name}
        onClick={remove}
      >
        <X size={14} />
      </button>
    </span>
  );
}
