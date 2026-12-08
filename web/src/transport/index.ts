import { HttpTransport } from "./http";
import type { WispTransport } from "./types";

export type {
  IrohTransportExtras,
  PairedIrohNode,
  PtyCallbacks,
  PtyConnection,
  SpawnSessionRequest,
  TransportMode,
  WispTransport,
} from "./types";

export const IS_IROH_MODE: boolean = import.meta.env.VITE_WISP_MODE === "iroh";

let cachedTransport: WispTransport | null = null;

/**
 * Returns the active transport singleton.
 * In default daemon builds (`VITE_WISP_MODE !== "iroh"`), Vite replaces `IS_IROH_MODE`
 * with `false` at build time and Rollup completely tree-shakes the WASM/Iroh bundle,
 * keeping embedded `web/dist/` at 0 KB WASM overhead.
 */
export function getTransport(): WispTransport {
  if (cachedTransport) return cachedTransport;
  cachedTransport = new HttpTransport();
  return cachedTransport;
}

export async function initTransport(): Promise<WispTransport> {
  if (cachedTransport) return cachedTransport;
  if (IS_IROH_MODE) {
    // Aliased to `./irohStub.ts` in daemon builds and `./iroh.ts` in `npm run build:app`.
    const mod = await import("#wisp-iroh-transport");
    cachedTransport = mod.createIrohTransport();
    return cachedTransport;
  }
  cachedTransport = new HttpTransport();
  return cachedTransport;
}
