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
let initInFlight: Promise<WispTransport> | null = null;
let placeholderHttp: HttpTransport | null = null;

/**
 * Returns the active transport singleton synchronously for initial React state.
 * In default daemon builds (`VITE_WISP_MODE !== "iroh"`), Vite replaces `IS_IROH_MODE`
 * with `false` at build time and Rollup completely tree-shakes the WASM/Iroh bundle,
 * keeping embedded `web/dist/` at 0 KB WASM overhead.
 *
 * In `VITE_WISP_MODE=iroh` builds, returns an uncached placeholder until `initTransport()`
 * finishes loading and initializing the WASM Iroh Worker.
 */
export function getTransport(): WispTransport {
  if (cachedTransport) return cachedTransport;
  if (!IS_IROH_MODE) {
    cachedTransport = new HttpTransport();
    return cachedTransport;
  }
  if (!placeholderHttp) placeholderHttp = new HttpTransport();
  return placeholderHttp;
}

export async function initTransport(): Promise<WispTransport> {
  if (cachedTransport) return cachedTransport;
  if (initInFlight) return initInFlight;
  initInFlight = (async () => {
    if (IS_IROH_MODE) {
      // Aliased to `./irohStub.ts` in daemon builds and `./iroh.ts` in `npm run build:app`.
      const mod = await import("#wisp-iroh-transport");
      const t = await mod.createIrohTransport();
      cachedTransport = t;
      return t;
    }
    cachedTransport = new HttpTransport();
    return cachedTransport;
  })();
  try {
    return await initInFlight;
  } finally {
    initInFlight = null;
  }
}
