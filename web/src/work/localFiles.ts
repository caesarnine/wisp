import { tabState } from "../utils/storage";
import { useEffect, useMemo, useSyncExternalStore } from "react";
import type { DraftFile } from "../types";
import { uniqueId } from "./drafts";

// Keep File objects out of localStorage and the React tree after upload.
// A random tab key prevents competing tabs from replacing the same upload.
const tab = tabState.getItem("wisp.local-files") || uniqueId();
const canRestore = tabState.setItem("wisp.local-files", tab);
let db: Promise<IDBDatabase> | undefined;
function open() {
  return (db ??= new Promise((resolve, reject) => {
    if (!canRestore) return reject(new Error("No persistent tab ID"));
    const request = indexedDB.open("wisp.pending-files", 1);
    let stopped = false;
    const stop = () => {
      stopped = true;
      clearTimeout(timer);
      reject(new Error("Attachment storage unavailable"));
    };
    // A blocked database must never prevent writing and sending a prompt.
    const timer = setTimeout(stop, 5000);
    request.onblocked = stop;
    request.onupgradeneeded = () => request.result.createObjectStore("drafts");
    request.onerror = stop;
    request.onsuccess = () => {
      clearTimeout(timer);
      if (stopped) return request.result.close();
      resolve(request.result);
      // Remove abandoned tab data. No background tasks or persistent access.
      const cursor = request.result.transaction("drafts", "readwrite").objectStore("drafts").openCursor();
      cursor.onsuccess = () => {
        const item = cursor.result;
        if (!item) return;
        if (item.value.at < Date.now() - 7 * 86400000) item.delete();
        item.continue();
      };
    };
  }));
}
type Files = { files: DraftFile[]; ready: boolean; error?: string; uploading?: string; failure?: string };
const pending = new Map<string, LocalFiles>();
class LocalFiles {
  private state: Files = { files: [], ready: false };
  private listeners = new Set<() => void>();
  private loading = false;
  constructor(private key: string) {}
  snapshot = () => this.state;
  subscribe = (f: () => void) => {
    this.listeners.add(f);
    return () => {
      this.listeners.delete(f);
    };
  };
  private notify(patch: Partial<Files>) {
    this.state = { ...this.state, ...patch };
    this.listeners.forEach((f) => f());
  }
  async init() {
    if (this.loading || this.state.ready) return;
    this.loading = true;
    try {
      const store = (await open()).transaction("drafts").objectStore("drafts");
      const files = await new Promise<DraftFile[]>((resolve, reject) => {
        const r = store.get(this.key);
        r.onsuccess = () => resolve(r.result?.files || []);
        r.onerror = () => reject(r.error);
      });
      this.notify({ files: [...files, ...this.state.files], ready: true });
    } catch {
      this.notify({ ready: true, error: "This browser can’t restore pending files after reload." });
    }
  }
  // Upload ownership follows the draft. A panel can unmount and remount
  // without offering to retry a file that is still being sent.
  upload = async (items: DraftFile[], send: (item: DraftFile) => Promise<void>) => {
    if (this.state.uploading || !items.length) return;
    try {
      for (const [index, item] of items.entries()) {
        if (!this.state.files.some((f) => f.id === item.id)) continue;
        this.notify({
          uploading: items.length === 1 ? "Uploading…" : "Uploading " + (index + 1) + " of " + items.length + "…",
          failure: undefined,
        });
        await send(item);
        this.update((old) => old.filter((f) => f.id !== item.id));
      }
    } catch (e) {
      this.notify({ failure: (e as Error).message });
    } finally {
      this.notify({ uploading: undefined });
    }
  };
  update = (change: (old: DraftFile[]) => DraftFile[]) => {
    const files = change(this.state.files);
    this.notify({ files });
    void open()
      .then((database) => {
        const tx = database.transaction("drafts", "readwrite");
        const store = tx.objectStore("drafts");
        if (files.length) store.put({ at: Date.now(), files }, this.key);
        else store.delete(this.key);
        tx.onabort = () => this.notify({ error: "Storage full. Keep this tab open until files are sent." });
      })
      .catch(() => this.notify({ error: "Files are only available in this tab." }));
  };
}
export function useLocalFiles(scope: string) {
  const key = tab + "." + scope;
  const buffer = useMemo(() => {
    if (!pending.has(key)) pending.set(key, new LocalFiles(key));
    return pending.get(key)!;
  }, [key]);
  useEffect(() => {
    void buffer.init();
  }, [buffer]);
  const state = useSyncExternalStore(buffer.subscribe, buffer.snapshot);
  return { ...state, updateFiles: buffer.update, uploadPending: buffer.upload };
}
