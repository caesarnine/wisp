import type { PairedIrohNode } from "./types";

const DB_NAME = "wisp-iroh-v1";
const STORE_KV = "kv";
const WRAPPING_KEY_ID = "aes-wrapping-key";
const WRAPPED_SECRET_ID = "wrapped-iroh-secret";
const PAIRED_NODES_ID = "paired-nodes";
const EPHEMERAL_PREF_KEY = "wisp-iroh-ephemeral";
const SAVING_KEY = "wisp-iroh-saving";

// Some embedded WebKit views synchronously stall when IndexedDB clones a
// non-extractable key. A JS timeout cannot fire until the engine returns.
// Retain only a tab-local marker, never key material or a pairing URL.
function saveInterrupted() {
  try {
    return sessionStorage.getItem(SAVING_KEY) === "1";
  } catch {
    return false;
  }
}
function markSaving(active: boolean) {
  try {
    if (active) sessionStorage.setItem(SAVING_KEY, "1");
    else sessionStorage.removeItem(SAVING_KEY);
  } catch {
    /* Optional crash recovery. */
  }
}
function embeddedWebKit() {
  const standalone =
    matchMedia("(display-mode: standalone)").matches ||
    (navigator as Navigator & { standalone?: boolean }).standalone;
  return !standalone && /AppleWebKit\//.test(navigator.userAgent) && !/Safari\//.test(navigator.userAgent);
}

interface WrappedSecretRecord {
  id?: string; // Absent on existing installations
  iv: Uint8Array;
  ciphertext: ArrayBuffer;
}

let secret: Uint8Array | null = null;
let persistedId: string | null = null;
let storageIssue: string | null = null;

export function getKeyStorageIssue() {
  return storageIssue;
}

export function getEphemeralPreference(): boolean {
  try {
    return localStorage.getItem(EPHEMERAL_PREF_KEY) === "1";
  } catch {
    return false;
  }
}

function savePreference(ephemeral: boolean) {
  try {
    if (ephemeral) localStorage.setItem(EPHEMERAL_PREF_KEY, "1");
    else localStorage.removeItem(EPHEMERAL_PREF_KEY);
  } catch {
    // Browser preferences may be unavailable even with working IndexedDB.
  }
}

// Never announce a save before the transaction commits. Close the database
// on every path, including when a blocked open eventually succeeds.
function transact(mode: IDBTransactionMode, run: (store: IDBObjectStore) => void) {
  return new Promise<void>((resolve, reject) => {
    let finished = false;
    let tx: IDBTransaction | undefined;
    const open = indexedDB.open(DB_NAME, 1);
    const finish = (error?: unknown) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (error) {
        try {
          tx?.abort();
        } catch {
          /* already closed */
        }
        reject(error);
      } else resolve();
    };
    const timer = setTimeout(() => finish(new Error("Browser storage did not respond.")), 6500);
    open.onupgradeneeded = () => open.result.createObjectStore(STORE_KV);
    open.onerror = () => finish(open.error || new Error("Could not open browser storage."));
    open.onblocked = () => finish(new Error("Close other Wisp tabs and try again."));
    open.onsuccess = () => {
      const db = open.result;
      try {
        if (finished) return;
        tx = db.transaction(STORE_KV, mode);
        tx.oncomplete = () => finish();
        tx.onabort = () =>
          finish(tx?.error || new Error("Browser storage changed in another tab. Reload to continue."));
        run(tx.objectStore(STORE_KV));
      } catch (e) {
        finish(e);
      } finally {
        db.close();
      }
    };
  });
}

function randomSecret32() {
  return crypto.getRandomValues(new Uint8Array(32));
}

function cleanNodes(nodes: PairedIrohNode[]) {
  return nodes.map((n) => ({ ...n, connected: false, last_error: null }));
}

// A first visit only reads. Delay creating a persistent device identity
// until consent, so even a browser that blocks key storage can pair once.
export async function loadIdentity() {
  const ephemeral = getEphemeralPreference();
  let nodes: PairedIrohNode[] = [];
  persistedId = null;
  storageIssue = null;
  secret = null;
  if (!ephemeral) {
    try {
      let wrapped!: IDBRequest<WrappedSecretRecord | undefined>;
      let key!: IDBRequest<CryptoKey | undefined>;
      let stored!: IDBRequest<PairedIrohNode[] | undefined>;
      await transact("readonly", (store) => {
        wrapped = store.get(WRAPPED_SECRET_ID);
        key = store.get(WRAPPING_KEY_ID);
        stored = store.get(PAIRED_NODES_ID);
      });
      if (wrapped.result) {
        if (!key.result) throw new Error("Saved pairing key unavailable");
        const { iv, ciphertext, id } = wrapped.result;
        const plain = await crypto.subtle.decrypt(
          { name: "AES-GCM", iv: new Uint8Array(iv) },
          key.result,
          ciphertext
        );
        if (plain.byteLength !== 32) throw new Error("Invalid pairing key");
        nodes = cleanNodes(stored.result || []);
        secret = new Uint8Array(plain);
        persistedId = id ?? "legacy";
        markSaving(false);
      } else if (saveInterrupted()) {
        // Do not retry the same blocked operation just by reconnecting.
        storageIssue =
          "Saving this device was interrupted. Use a temporary key in this tab. To try saving again, open Wisp in a new browser tab.";
      }
    } catch {
      // Never substitute a new key for an unreadable saved identity.
      storageIssue =
        "Saved connections are unavailable. Reload to try again or use a temporary key in this tab. Existing pairings will be left alone.";
    }
  }
  secret ??= randomSecret32();
  return {
    secretKey: new Uint8Array(secret),
    storedNodes: nodes,
    ephemeral: ephemeral || !!storageIssue || (!persistedId && embeddedWebKit()),
  };
}

// Compare identities inside the same read-write transaction. Another tab
// may have connected, forgotten a device or rotated the key since startup.
function updateCurrent(change: (store: IDBObjectStore) => void) {
  const expected = persistedId;
  return transact("readwrite", (store) => {
    const existing = store.get(WRAPPED_SECRET_ID);
    existing.onsuccess = () => {
      const id = existing.result ? (existing.result.id ?? "legacy") : null;
      if (id !== expected) return store.transaction.abort();
      change(store);
    };
  });
}

async function persist(active: Uint8Array, nodes: PairedIrohNode[]) {
  // Retain the v1 format. The wrapping key stays non-extractable.
  const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new Uint8Array(active));
  const id = crypto.randomUUID();
  if (!persistedId) markSaving(true);
  try {
    await updateCurrent((store) => {
      store.put(key, WRAPPING_KEY_ID);
      store.put({ id, iv, ciphertext }, WRAPPED_SECRET_ID);
      store.put(cleanNodes(nodes), PAIRED_NODES_ID);
    });
  } finally {
    markSaving(false);
  }
  persistedId = id;
  storageIssue = null;
}

export async function switchEphemeralMode(ephemeral: boolean, nodes: PairedIrohNode[]) {
  if (!secret) throw new Error("The secure connection has not started yet.");
  if (storageIssue && !persistedId) {
    if (!ephemeral) throw new Error(storageIssue);
    return;
  }
  if (ephemeral && persistedId) {
    await updateCurrent((store) => {
      store.delete(WRAPPED_SECRET_ID);
      store.delete(WRAPPING_KEY_ID);
      store.delete(PAIRED_NODES_ID);
    });
    persistedId = null;
    storageIssue = null;
  } else if (!ephemeral && !persistedId) {
    try {
      await persist(secret, nodes);
    } catch {
      throw new Error(
        "Couldn’t save this key. Reload if another tab paired, or choose to forget the key on reload."
      );
    }
  }
  savePreference(ephemeral);
}

export async function rotateSecretKeyAndClearNodes() {
  const fresh = randomSecret32();
  if (persistedId) await persist(fresh, []);
  secret = fresh;
  return new Uint8Array(fresh);
}

export async function updatePairedNode(endpoint: string, node?: PairedIrohNode) {
  if (!persistedId) return;
  try {
    await updateCurrent((store) => {
      const read = store.get(PAIRED_NODES_ID);
      read.onsuccess = () => {
        const nodes: PairedIrohNode[] = (read.result || []).filter(
          (n: PairedIrohNode) => n.endpoint_id !== endpoint
        );
        if (node) nodes.push(node);
        store.put(cleanNodes(nodes), PAIRED_NODES_ID);
      };
    });
    storageIssue = null;
  } catch {
    storageIssue = node
      ? "Connected for now. Couldn’t save this machine. You may need a new link after reload."
      : "Couldn’t update saved machines. Reload and try again.";
    if (!node) throw new Error(storageIssue);
  }
}
