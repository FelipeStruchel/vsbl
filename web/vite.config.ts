import { defineConfig } from "vite";

export default defineConfig({
  server: {
    port: 5173,
    proxy: { "/socket.io": { target: "http://localhost:8080", ws: true } },
  },
  build: { outDir: "dist", emptyOutDir: true },
});
