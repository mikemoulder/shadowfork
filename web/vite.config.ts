import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { fileURLToPath } from "node:url";

export default defineConfig({
  root: fileURLToPath(new URL(".", import.meta.url)),
  plugins: [react(), tailwindcss()],
  build: { outDir: "dist", emptyOutDir: true, assetsDir: "_app", rollupOptions: { input: fileURLToPath(new URL("app/index.html", import.meta.url)) } },
  server: { port: 5173, proxy: { "/api": { target: "http://localhost:8787", changeOrigin: true } } },
});
