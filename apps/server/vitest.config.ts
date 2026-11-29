import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // runs before every test file: gives it a data directory of its own
    setupFiles: ["./test/setup.ts"],
  },
});
