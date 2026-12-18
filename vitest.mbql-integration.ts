import { defineConfig } from "vitest/config";

// Live acceptance run of the MBQL profile. It changes instance-wide permissions
// (restored afterwards), so it runs alone, outside test:integration.
export default defineConfig({
  test: {
    environment: "node",
    include: ["test/mbql.integration.test.ts"],
    testTimeout: 60_000,
    hookTimeout: 180_000,
  },
});
