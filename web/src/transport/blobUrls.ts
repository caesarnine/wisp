// Browser-direct attachments do not have HTTP URLs. Share in-flight reads,
// pin displayed images, and bound the offscreen cache by both size and count.
// All references for a forgotten host are revoked immediately.
interface ImageUrl {
  url?: string;
  loading?: Promise<string>;
  bytes: number;
  users: number;
}

export class BlobUrls {
  private ready = new Map<string, ImageUrl>();
  private bytes = 0;
  private maxBytes: number;
  private maxItems: number;

  constructor(maxBytes = 16 * 1024 * 1024, maxItems = 24) {
    this.maxBytes = maxBytes;
    this.maxItems = maxItems;
  }

  async acquire(node: string, hash: string, mime: string, fetch: () => Promise<ArrayBuffer>) {
    const key = node + ":" + hash + ":" + mime;
    const item = this.ready.get(key) ?? { bytes: 0, users: 0 };
    item.users++;
    this.ready.delete(key);
    this.ready.set(key, item);
    if (item.url) return item.url;
    if (!item.loading) {
      item.loading = Promise.resolve()
        .then(fetch)
        .then((data) => {
          if (this.ready.get(key) !== item) throw new Error("This machine was disconnected.");
          item.url = URL.createObjectURL(new Blob([data], { type: mime }));
          item.bytes = data.byteLength;
          this.bytes += item.bytes;
          this.trim();
          return item.url;
        })
        .catch((error) => {
          if (this.ready.get(key) === item) this.ready.delete(key);
          throw error;
        });
    }
    return item.loading;
  }

  release(url: string) {
    for (const item of this.ready.values()) {
      if (item.url !== url) continue;
      item.users = Math.max(0, item.users - 1);
      this.trim();
      return;
    }
  }

  private remove(key: string, item: ImageUrl) {
    if (item.url) URL.revokeObjectURL(item.url);
    this.ready.delete(key);
    this.bytes -= item.bytes;
  }

  private trim() {
    for (const [key, item] of this.ready) {
      if (this.ready.size <= this.maxItems && this.bytes <= this.maxBytes) break;
      if (!item.users) this.remove(key, item);
    }
  }

  clear(node?: string) {
    for (const [key, item] of this.ready) {
      if (!node || key.startsWith(node + ":")) this.remove(key, item);
    }
  }
}
