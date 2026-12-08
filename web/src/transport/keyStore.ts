import type { PairedIrohNode } from "./types";

const DB_NAME = "wisp-iroh-v1";
const DB_VERSION = 1;
const STORE_KV = "kv";
const WRAPPING_KEY_ID = "aes-wrapping-key";
const WRAPPED_SECRET_ID = "wrapped-iroh-secret";
const PAIRED_NODES_ID = "paired-nodes";
const EPHEMERAL_PREF_KEY = "wisp-iroh-ephemeral";

interface WrappedSecretRecord {
  iv: Uint8Array;
  ciphertext: ArrayBuffer;
}

let inMemorySecret: Uint8Array | null = null;
let inMemoryNodes: PairedIrohNode[] | null = null;

export function getEphemeralPreference(): boolean {
  try {
    return localStorage.getItem(EPHEMERAL_PREF_KEY) === "1";
  } catch {
    return false;
  }
}

export function setEphemeralPreference(ephemeral: boolean): void {
  try {
    if (ephemeral) localStorage.setItem(EPHEMERAL_PREF_KEY, "1");
    else localStorage.removeItem(EPHEMERAL_PREF_KEY);
  } catch {
    // ignore storage quota errors
  }
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_KV)) {
        db.createObjectStore(STORE_KV);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error("IndexedDB open failed"));
  });
}

async function idbGet<T>(key: string): Promise<T | undefined> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_KV, "readonly");
    const store = tx.objectStore(STORE_KV);
    const req = store.get(key);
    req.onsuccess = () => resolve(req.result as T | undefined);
    req.onerror = () => reject(req.error || new Error(`IndexedDB get(${key}) failed`));
  });
}

async function idbSet(key: string, value: unknown): Promise<void> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_KV, "readwrite");
    const store = tx.objectStore(STORE_KV);
    const req = store.put(value, key);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error || new Error(`IndexedDB put(${key}) failed`));
  });
}

async function idbDelete(key: string): Promise<void> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_KV, "readwrite");
    const store = tx.objectStore(STORE_KV);
    const req = store.delete(key);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error || new Error(`IndexedDB delete(${key}) failed`));
  });
}

function randomSecret32(): Uint8Array {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return bytes;
}

async function getOrCreateWrappingKey(): Promise<CryptoKey> {
  const existing = await idbGet<CryptoKey>(WRAPPING_KEY_ID);
  if (existing) return existing;
  // Non-extractable AES-GCM-256 key stored directly as a structured-cloned CryptoKey in IndexedDB.
  const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
    "encrypt",
    "decrypt",
  ]);
  await idbSet(WRAPPING_KEY_ID, key);
  return key;
}

async function encryptSecret(secret: Uint8Array): Promise<WrappedSecretRecord> {
  const key = await getOrCreateWrappingKey();
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plainBuf = new Uint8Array(secret).buffer;
  const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, plainBuf);
  return { iv, ciphertext };
}

async function decryptSecret(rec: WrappedSecretRecord): Promise<Uint8Array> {
  const key = await getOrCreateWrappingKey();
  const ivCopy = new Uint8Array(rec.iv);
  const plain = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: ivCopy },
    key,
    rec.ciphertext
  );
  return new Uint8Array(plain);
}

/**
 * Load the browser's 32-byte Ed25519 Iroh secret key (or generate a fresh one).
 * - In persistent mode: wrapped at rest in IndexedDB under a non-extractable WebCrypto AES-GCM key.
 * - In ephemeral mode: kept strictly in RAM for the lifetime of this tab.
 */
export async function loadOrCreateSecretKey(ephemeral = getEphemeralPreference()): Promise<Uint8Array> {
  if (ephemeral) {
    if (!inMemorySecret) {
      inMemorySecret = randomSecret32();
    }
    return new Uint8Array(inMemorySecret);
  }

  try {
    const wrapped = await idbGet<WrappedSecretRecord>(WRAPPED_SECRET_ID);
    if (wrapped?.iv && wrapped?.ciphertext) {
      const secret = await decryptSecret(wrapped);
      if (secret.length === 32) {
        inMemorySecret = secret;
        return new Uint8Array(secret);
      }
    }
  } catch {
    // Corrupted or unavailable wrapping key — fall through to fresh generation
  }

  const fresh = inMemorySecret?.length === 32 ? new Uint8Array(inMemorySecret) : randomSecret32();
  inMemorySecret = fresh;
  try {
    const wrapped = await encryptSecret(fresh);
    await idbSet(WRAPPED_SECRET_ID, wrapped);
  } catch {
    // Private browsing or WebCrypto unavailable — stay in memory gracefully
  }
  return new Uint8Array(fresh);
}

export async function switchEphemeralMode(ephemeral: boolean): Promise<Uint8Array> {
  setEphemeralPreference(ephemeral);
  if (ephemeral) {
    // Scrub persisted secret from IndexedDB immediately; keep active key in RAM for current session
    try {
      await idbDelete(WRAPPED_SECRET_ID);
      await idbDelete(WRAPPING_KEY_ID);
    } catch {
      // ignore
    }
    if (!inMemorySecret) inMemorySecret = randomSecret32();
    return new Uint8Array(inMemorySecret);
  }
  // Persist the active RAM key into IndexedDB under a fresh non-extractable wrapping key
  const active = inMemorySecret?.length === 32 ? new Uint8Array(inMemorySecret) : randomSecret32();
  inMemorySecret = active;
  try {
    const wrapped = await encryptSecret(active);
    await idbSet(WRAPPED_SECRET_ID, wrapped);
    if (inMemoryNodes) {
      await idbSet(PAIRED_NODES_ID, inMemoryNodes);
    }
  } catch {
    // ignore
  }
  return new Uint8Array(active);
}

export async function rotateSecretKeyAndClearNodes(): Promise<Uint8Array> {
  const fresh = randomSecret32();
  inMemorySecret = fresh;
  inMemoryNodes = [];
  try {
    await idbDelete(WRAPPED_SECRET_ID);
    await idbDelete(WRAPPING_KEY_ID);
    await idbDelete(PAIRED_NODES_ID);
    if (!getEphemeralPreference()) {
      const wrapped = await encryptSecret(fresh);
      await idbSet(WRAPPED_SECRET_ID, wrapped);
    }
  } catch {
    // ignore
  }
  return new Uint8Array(fresh);
}

export async function loadPairedNodes(): Promise<PairedIrohNode[]> {
  if (getEphemeralPreference()) {
    return inMemoryNodes ? inMemoryNodes.map((n) => ({ ...n })) : [];
  }
  try {
    const stored = await idbGet<PairedIrohNode[]>(PAIRED_NODES_ID);
    if (Array.isArray(stored)) {
      inMemoryNodes = stored.map((n) => ({ ...n, connected: false, last_error: null }));
      return inMemoryNodes.map((n) => ({ ...n }));
    }
  } catch {
    // ignore
  }
  return inMemoryNodes ? inMemoryNodes.map((n) => ({ ...n })) : [];
}

export async function savePairedNodes(nodes: PairedIrohNode[]): Promise<void> {
  const clean = nodes.map((n) => ({
    endpoint_id: n.endpoint_id,
    node_name: n.node_name,
    addr_json: n.addr_json,
    role: n.role,
    paired_at_ms: n.paired_at_ms,
    connected: false,
    last_error: null,
  }));
  inMemoryNodes = clean;
  if (getEphemeralPreference()) return;
  try {
    await idbSet(PAIRED_NODES_ID, clean);
  } catch {
    // ignore
  }
}
