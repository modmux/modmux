import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Files named *_test.ts still run under `deno test`. Rename one to *.test.ts to migrate it.
    include: ["**/*.test.ts"],
  },
});
