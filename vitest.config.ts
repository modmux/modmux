import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Labels results with the runtime. `--project bun` fails if Node ran instead,
    // which is what Bun does without `--bun`.
    name: process.versions.bun ? "bun" : "node",
    include: ["**/*.test.ts"],
    // Keeps tests, and programs they start, away from the sign-in that modmux
    // saved in Windows Credential Manager.
    env: { MODMUX_CREDENTIAL_TARGET: "modmux-test" },
    // Undo vi.stubEnv and vi.stubGlobal before each test, even if one failed.
    unstubEnvs: true,
    unstubGlobals: true,
  },
});
