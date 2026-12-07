import { resolve } from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      "@akilli-sayac/contracts/tariff-soc": resolve(
        import.meta.dirname,
        "packages/contracts/src/tariff-soc.ts",
      ),
    },
  },
  test: {
    environment: "node",
    include: ["apps/*/src/**/*.test.ts", "packages/*/src/**/*.test.ts"],
    reporters: ["default"],
    testTimeout: 10_000,
  },
});
