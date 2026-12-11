import type { WispTransport } from "./types";

/**
 * Compile-time stub aliased in for embedded daemon builds (`VITE_WISP_MODE !== "iroh"`),
 * guaranteeing Vite never enters `irohWorker.ts` or emits any `.wasm` assets into `web/dist/`.
 */
export async function createIrohTransport(): Promise<WispTransport> {
  throw new Error("Browser Iroh transport is only included in standalone VITE_WISP_MODE=iroh builds");
}

export function IrohConnectGate(): null {
  return null;
}
