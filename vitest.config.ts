import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["**/*.test.ts"],
    // Undo vi.stubEnv and vi.stubGlobal before each test, even if one failed.
    unstubEnvs: true,
    unstubGlobals: true,
  },
});
