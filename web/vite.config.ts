import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react()],
  // Two pages: the board, and the page of someone a ticket was shared with (src/features/sharepage).
  build: { rollupOptions: { input: ["index.html", "share.html"] } },
  server: {
    proxy: { "/api": { target: "http://127.0.0.1:7777", changeOrigin: true } },
  },
});
