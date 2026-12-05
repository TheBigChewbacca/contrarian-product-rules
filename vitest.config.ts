import { defineConfig } from "vitest/config";

// Kept separate from vite.config.ts so tests don't load the React Router
// plugin or the dev-server HMR settings. Extension tests run from their own
// package (extensions/*), so only the app's tests are picked up here.
export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    environment: "node",
    restoreMocks: true,
  },
});
