import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// The server the dev page talks to. OPENBOT_DEV_API points it elsewhere — the UI gate starts its
// own server and runs `pnpm dev`'s path against it.
const api = process.env.OPENBOT_DEV_API ?? "http://localhost:8940";

export default defineConfig({
  plugins: [react()],
  server: {
    proxy: {
      "/api": api,
      "/ws": { target: api.replace(/^http/, "ws"), ws: true },
    },
  },
});
