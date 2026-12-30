import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Labels results with the runtime. `--project bun` fails if Node ran instead,
    // which is what Bun does without `--bun`.
    name: process.versions.bun ? "bun" : "node",
    include: ["**/*.test.ts"],
    // Undo vi.stubEnv and vi.stubGlobal before each test, even if one failed.
    unstubEnvs: true,
    unstubGlobals: true,
  },
});
