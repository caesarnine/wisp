// Device preferences and tab state may be unavailable in an embedded or
// private browser. Keep edits in this tab even if a write is refused. Pairing
// identities are managed separately in transport/keyStore.
let limited = false;
const listeners = new Set<() => void>();
export const storageLimited = () => limited;
export function onStorageLimit(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function markLimited() {
  if (limited) return;
  limited = true;
  // Reading a preference during render must not update another component.
  queueMicrotask(() => listeners.forEach((listener) => listener()));
}

function optionalStorage(name: "localStorage" | "sessionStorage") {
  // Only shadow keys we could not save. Reads of other keys still pick up
  // successful updates from other tabs when a write exceeded quota.
  const pending = new Map<string, string | null>();
  function write(key: string, value: string | null) {
    try {
      if (value == null) window[name].removeItem(key);
      else window[name].setItem(key, value);
      pending.delete(key);
      return true;
    } catch {
      pending.set(key, value);
      markLimited();
      return false;
    }
  }
  return {
    getItem(key: string) {
      if (pending.has(key)) return pending.get(key) ?? null;
      try {
        return window[name].getItem(key);
      } catch {
        markLimited();
        return null;
      }
    },
    setItem: (key: string, value: string) => write(key, value),
    removeItem: (key: string) => write(key, null),
  };
}

export const deviceState = optionalStorage("localStorage");
export const tabState = optionalStorage("sessionStorage");
