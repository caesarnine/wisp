import type { BlobAttachment, DraftFile } from "../types";
import type { WispTransport } from "../transport";

export function readDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = reader.onabort = () => reject(new Error("Couldn’t read " + file.name + "."));
    reader.readAsDataURL(file);
  });
}

export const inlineImage = (mime: string) => /^image\/(png|gif|jpeg|webp)$/i.test(mime);

export async function uploadFiles(transport: WispTransport, node: string, files: DraftFile[]) {
  const result: BlobAttachment[] = [];
  // Bound peak memory to a single encoded file. Keep the entire draft on
  // failure and never start a partial turn. Uploads are content-addressed.
  for (const { file } of files) {
    const name = file.name || "attachment";
    const mime = file.type || "application/octet-stream";
    const data = await readDataUrl(file);
    try {
      result.push(await transport.uploadBlob(name, mime, data, node));
    } catch (err) {
      throw new Error("Couldn’t attach " + name + ". " + (err as Error).message);
    }
  }
  return result;
}
