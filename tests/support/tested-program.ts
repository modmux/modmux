import { realpathSync } from "node:fs";

const { MODMUX_TEST_PROGRAM } = process.env;

/**
 * The finished modmux to test, in any language, or null to test the source. Its
 * file name must start with "modmux", which is how modmux recognizes its daemon.
 */
export const testedProgram: string | null = MODMUX_TEST_PROGRAM
  ? realpathSync(MODMUX_TEST_PROGRAM)
  : null;

// Under Bun, the fake Copilot would send faster than the program reads.
if (testedProgram && process.versions.bun) {
  throw new Error("Test a finished program with `pnpm test`, not under Bun");
}

/**
 * The tests that can check a finished program. The others test functions of the
 * source, so they would pass whatever the program does.
 */
export const PROGRAM_TESTS = [
  "tests/contract/chat-over-responses.test.ts",
  "tests/contract/chat-request.test.ts",
  "tests/contract/cli-install-service.test.ts",
  "tests/contract/cli-interface.test.ts",
  "tests/contract/client-disconnect.test.ts",
  "tests/contract/copilot-refusals.test.ts",
  "tests/contract/error.test.ts",
  "tests/contract/model-list-outage.test.ts",
  "tests/contract/openai-proxy.test.ts",
  "tests/contract/proxy.test.ts",
  "tests/contract/refused-token.test.ts",
  "tests/contract/responses-stream.test.ts",
  "tests/contract/server.test.ts",
  "tests/contract/slow-client.test.ts",
  "tests/contract/streaming-performance.test.ts",
  "tests/contract/usage-endpoint.test.ts",
  "tests/integration/daemon.test.ts",
];
