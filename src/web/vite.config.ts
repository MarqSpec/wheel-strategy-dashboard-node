/// <reference types="vitest/config" />
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  // 5174, one above the .NET dashboard's 5173, so both dev servers run at once; strict, so a busy port fails
  // instead of moving to one the API's CORS_ALLOWED_ORIGINS does not name.
  server: { port: 5174, strictPort: true },
  // d3-scale and d3-shape stay out of the app chunk so the entry stays under Vite's 500 kB warning.
  // Every tab draws a chart, and Positions is the first page, so the chunk loads with the first paint.
  build: {
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes("node_modules/d3-")) {
            return "d3";
          }
        },
      },
    },
  },
  // The unit tier (CONVENTIONS.md §8): component tests in jsdom, the network stubbed by MSW.
  test: {
    environment: "jsdom",
    setupFiles: ["./src/test/setup.ts"],
    restoreMocks: true,
  },
});
