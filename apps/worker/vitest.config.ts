import { defineConfig } from "vitest/config";

export default defineConfig({
  // Load workspace packages from source instead of dist/.
  resolve: { conditions: ["liman-source"] },
  ssr: { resolve: { conditions: ["liman-source"] } },
  test: {
    name: "@liman/worker",
    include: ["src/**/*.test.ts"],
    // Integration tests start Postgres and Redis containers; pulling images can take a while.
    hookTimeout: 120_000,
    testTimeout: 30_000,
  },
});
