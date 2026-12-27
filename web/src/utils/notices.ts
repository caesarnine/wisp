// A live event and a reconciled snapshot can arrive in separate windows.
// Reserve one delivery with a short, atomic read/write transaction. Never
// store a message, change host state or leave a transaction open across UI.
type Receipt = [string, number];
const day = 86_400_000;
const fallback = new Map<string, number>();

async function reserve(key: string, release = false) {
  const now = Date.now();
  try {
    return await new Promise<boolean>((resolve, reject) => {
      const request = indexedDB.open("wisp.notices", 1);
      let stopped = false;
      const fail = () => {
        stopped = true;
        clearTimeout(timer);
        reject(new Error("Notification storage unavailable"));
      };
      const timer = setTimeout(fail, 2500);
      request.onblocked = request.onerror = fail;
      request.onupgradeneeded = () => request.result.createObjectStore("receipts");
      request.onsuccess = () => {
        clearTimeout(timer);
        const db = request.result;
        if (stopped) return db.close();
        try {
          const tx = db.transaction("receipts", "readwrite");
          const receipts = tx.objectStore("receipts");
          const read = receipts.get(0);
          let claimed = false;
          read.onsuccess = () => {
            const committedAt = Date.now();
            const recent: Receipt[] = (read.result || []).filter(
              ([id, time]: Receipt) =>
                time <= committedAt + 60_000 && time >= committedAt - day && (!release || id !== key)
            );
            if (!release && recent.some(([id]) => id === key)) return;
            claimed = !release;
            if (claimed) recent.push([key, committedAt]);
            receipts.put(recent.slice(-256), 0);
          };
          tx.oncomplete = () => resolve(claimed);
          tx.onabort = fail;
        } catch {
          fail();
        } finally {
          db.close();
        }
      };
    });
  } catch {
    // Private or embedded browsers may refuse storage. The per-window
    // record and the browser's replacement tag still suppress repeats.
    if (release) return fallback.delete(key);
    if (now - (fallback.get(key) || 0) < day) return false;
    if (fallback.size >= 256) fallback.delete(fallback.keys().next().value!);
    fallback.set(key, now);
    return true;
  }
}

export async function notifyOnce(key: string, deliver: () => Promise<boolean>) {
  if (!(await reserve(key))) return;
  let shown = false;
  try {
    shown = await deliver();
  } finally {
    if (!shown) await reserve(key, true);
  }
}
