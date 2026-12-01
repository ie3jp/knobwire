import { defineConfig } from "vite";
import { svelte } from "@sveltejs/vite-plugin-svelte";

// In dev, the Hub's client API (default 127.0.0.1:7301) serves /api; the Dashboard is same-origin in production.
const hub = process.env.KNOBWIRE_API_URL ?? "http://127.0.0.1:7301";

export default defineConfig({
  plugins: [svelte()],
  server: { proxy: { "/api": { target: hub, ws: true } } },
  build: { outDir: "dist", emptyOutDir: true, chunkSizeWarningLimit: 800 },
});
