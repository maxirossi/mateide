import { resolve } from "node:path";
import react from "@vitejs/plugin-react";
import { defineConfig } from "electron-vite";

export default defineConfig({
  main: { build: { rollupOptions: { input: { index: resolve("src/main/index.ts"), diagramWorker: resolve("src/main/diagrams/worker.ts"), dbWorker: resolve("src/main/database/dbWorker.ts") } } } },
  preload: { build: { rollupOptions: { input: resolve("src/preload/index.ts") } } },
  renderer: {
    root: "src/renderer",
    build: { rollupOptions: { input: resolve("src/renderer/index.html") } },
    plugins: [react()],
  },
});
