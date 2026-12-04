import { defineConfig } from "vite";
import { svelte } from "@sveltejs/vite-plugin-svelte";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

const shim = (f: string) => fileURLToPath(new URL(`./src/shims/${f}`, import.meta.url));

// Static build for GitHub Pages: relative asset paths, Node modules of the Hub replaced by
// in-browser shims (see src/shims).
export default defineConfig({
  base: "./",
  plugins: [svelte({ configFile: fileURLToPath(new URL("../dashboard/svelte.config.js", import.meta.url)) })],
  resolve: {
    alias: [
      { find: "better-sqlite3", replacement: shim("sqlite.ts") },
      { find: /^ws$/, replacement: shim("ws.ts") },
      { find: "node:http", replacement: shim("http.ts") },
      { find: "node:crypto", replacement: shim("crypto.ts") },
      { find: "node:fs", replacement: shim("fs.ts") },
      { find: "node:events", replacement: require.resolve("events/") },
      { find: "@hono/node-server/conninfo", replacement: shim("conninfo.ts") },
    ],
  },
  build: { outDir: "dist", emptyOutDir: true, chunkSizeWarningLimit: 1500 },
});
