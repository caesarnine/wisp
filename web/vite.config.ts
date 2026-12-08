import { resolve } from "node:path";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

const isIrohMode = process.env.VITE_WISP_MODE === "iroh";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      "#wisp-iroh-transport": resolve(
        __dirname,
        isIrohMode ? "src/transport/iroh.ts" : "src/transport/irohStub.ts"
      ),
      "#wisp-iroh-gate": resolve(
        __dirname,
        isIrohMode ? "src/components/IrohConnectGate.tsx" : "src/transport/irohStub.ts"
      ),
    },
  },
  worker: {
    format: "es",
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    sourcemap: false,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes("@xterm/")) return "xterm";
          if (id.includes("highlight.js")) return "highlight";
          if (id.includes("node_modules/react") || id.includes("node_modules/scheduler")) return "react";
          if (id.includes("lucide-react")) return "icons";
        },
      },
    },
  },
  server: {
    port: 5174,
    proxy: {
      "/api": "http://127.0.0.1:7420",
      "/preview": "http://127.0.0.1:7420",
      "/pair-client": "http://127.0.0.1:7420",
      "/ws": {
        target: "ws://127.0.0.1:7420",
        ws: true,
      },
    },
  },
});
