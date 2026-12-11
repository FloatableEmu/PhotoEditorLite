import { defineConfig } from "vite";

/**
 * Vite config tuned for Tauri: fixed dev port, no screen clearing so Rust
 * errors stay visible, and a modern build target because WebView2 is Chromium.
 */
export default defineConfig({
  clearScreen: false,
  server: { port: 1420, strictPort: true },
  envPrefix: ["VITE_", "TAURI_ENV_"],
  build: { target: "chrome110", sourcemap: false },
});
