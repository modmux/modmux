import { test, vi } from "vitest";
import { assertEquals } from "@std/assert";
import { getDaemonEnv } from "../../gateway/src/daemon.ts";

test("getDaemonEnv returns system CA env when unset", () => {
  vi.stubEnv("DENO_TLS_CA_STORE", undefined);
  assertEquals(getDaemonEnv(11436).DENO_TLS_CA_STORE, "system");
});

test("getDaemonEnv leaves explicit CA store untouched", () => {
  vi.stubEnv("DENO_TLS_CA_STORE", "mozilla");
  assertEquals(getDaemonEnv(11436).DENO_TLS_CA_STORE, "mozilla");
});

test("getDaemonEnv replaces a MODMUX_PORT that is in use", () => {
  vi.stubEnv("MODMUX_PORT", "11435");
  assertEquals(getDaemonEnv(11436).MODMUX_PORT, "11436");
});

test("getDaemonEnv turns off Bun's crash reports", () => {
  assertEquals(getDaemonEnv(11436).BUN_ENABLE_CRASH_REPORTING, "0");
});
