import { assertEquals } from "@std/assert";
import { getDaemonEnv } from "../../gateway/src/daemon.ts";

Deno.test("getDaemonEnv returns system CA env when unset", () => {
  const original = Deno.env.get("DENO_TLS_CA_STORE");
  Deno.env.delete("DENO_TLS_CA_STORE");
  try {
    assertEquals(getDaemonEnv(11436).DENO_TLS_CA_STORE, "system");
  } finally {
    if (original === undefined) {
      Deno.env.delete("DENO_TLS_CA_STORE");
    } else {
      Deno.env.set("DENO_TLS_CA_STORE", original);
    }
  }
});

Deno.test("getDaemonEnv leaves explicit CA store untouched", () => {
  const original = Deno.env.get("DENO_TLS_CA_STORE");
  Deno.env.set("DENO_TLS_CA_STORE", "mozilla");
  try {
    assertEquals(getDaemonEnv(11436).DENO_TLS_CA_STORE, "mozilla");
  } finally {
    if (original === undefined) {
      Deno.env.delete("DENO_TLS_CA_STORE");
    } else {
      Deno.env.set("DENO_TLS_CA_STORE", original);
    }
  }
});

Deno.test("getDaemonEnv replaces a MODMUX_PORT that is in use", () => {
  const original = Deno.env.get("MODMUX_PORT");
  Deno.env.set("MODMUX_PORT", "11435");
  try {
    assertEquals(getDaemonEnv(11436).MODMUX_PORT, "11436");
  } finally {
    if (original === undefined) {
      Deno.env.delete("MODMUX_PORT");
    } else {
      Deno.env.set("MODMUX_PORT", original);
    }
  }
});
