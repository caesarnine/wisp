/// <reference types="vite/client" />

declare module "#wisp-iroh-transport" {
  export function createIrohTransport(): Promise<import("./transport/types").WispTransport>;
}

declare module "#wisp-iroh-gate" {
  export const IrohConnectGate: import("react").FC;
}

// Fallback module declaration so `tsc --noEmit` & daemon `npm run build` succeed on fresh checkouts
// even before running `npm run build:wasm` (which generates `web/src/wasm/wisp_wasm.*`).
declare module "*/wasm/wisp_wasm" {
  export class PtyHandle {
    close(): void;
    resize(cols: number, rows: number): void;
    send_input(data: string): void;
  }
  export class SubscriptionHandle {
    close(): void;
  }
  export class WispIrohClient {
    static create(secret_key_bytes: Uint8Array | number[], custom_relay_url?: string | null): Promise<WispIrohClient>;
    endpoint_id(): string;
    pair_ticket(raw_ticket: string, client_label: string): Promise<string>;
    call_rpc(endpoint_id: string, addr_json: string | null | undefined, req_json: string): Promise<string>;
    fetch_blob(endpoint_id: string, addr_json: string | null | undefined, hash: string): Promise<Uint8Array>;
    subscribe(endpoint_id: string, addr_json: string | null | undefined, on_msg: Function, on_close: Function): Promise<SubscriptionHandle>;
    open_pty(endpoint_id: string, addr_json: string | null | undefined, req_json: string, on_frame: Function): Promise<PtyHandle>;
    reset_connections(): Promise<void>;
  }
  export function generate_secret_key(): Uint8Array;
  export function parse_pairing_ticket(raw: string): string;
  export default function initWasm(module_or_path?: unknown): Promise<unknown>;
}
