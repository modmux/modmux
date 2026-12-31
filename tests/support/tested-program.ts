import { realpathSync } from "node:fs";

const { MODMUX_TEST_PROGRAM } = process.env;

/**
 * The finished modmux to test, in any language, or null to test the source. Its
 * file name must start with "modmux", which is how modmux recognizes its daemon.
 */
export const testedProgram: string | null = MODMUX_TEST_PROGRAM
  ? realpathSync(MODMUX_TEST_PROGRAM)
  : null;

/**
 * The tests that can check a finished program. The others test functions of the
 * source, so they would pass whatever the program does.
 */
export const PROGRAM_TESTS = [
  "tests/contract/cli-install-service.test.ts",
  "tests/contract/cli-interface.test.ts",
  "tests/integration/daemon.test.ts",
];
