/**
 * Unit tests for src/service/managers/daemon.ts (LomuxDaemonManager)
 *
 * These tests verify isRunning() and getPid() behave correctly when the
 * PID file does not exist — no live process is required.
 */

import { assertEquals } from "@std/assert";
import { getDaemonManager } from "@modmux/gateway";

Deno.test("DaemonManager.isRunning — returns false when no PID file exists", async () => {
  // Override HOME to a fresh temp dir so no PID file can exist
  const tempHome = await Deno.makeTempDir({
    prefix: "modmux_daemon_test_",
  });
  const originalHome = Deno.env.get("HOME");
  Deno.env.set("HOME", tempHome);
  try {
    const dm = getDaemonManager();
    const running = await dm.isRunning();
    assertEquals(running, false);
  } finally {
    if (originalHome !== undefined) {
      Deno.env.set("HOME", originalHome);
    } else {
      Deno.env.delete("HOME");
    }
    await Deno.remove(tempHome, { recursive: true }).catch(() => {});
  }
});

Deno.test("DaemonManager.getPid — returns null when no PID file exists", async () => {
  const tempHome = await Deno.makeTempDir({
    prefix: "modmux_daemon_test_",
  });
  const originalHome = Deno.env.get("HOME");
  Deno.env.set("HOME", tempHome);
  try {
    const dm = getDaemonManager();
    const pid = await dm.getPid();
    assertEquals(pid, null);
  } finally {
    if (originalHome !== undefined) {
      Deno.env.set("HOME", originalHome);
    } else {
      Deno.env.delete("HOME");
    }
    await Deno.remove(tempHome, { recursive: true }).catch(() => {});
  }
});

async function daemonPortFrom(pidFile: string): Promise<number | null> {
  const dir = await Deno.makeTempDir({ prefix: "modmux_daemon_test_" });
  const original = Deno.env.get("MODMUX_CONFIG_DIR");
  Deno.env.set("MODMUX_CONFIG_DIR", dir);
  try {
    await Deno.writeTextFile(`${dir}/modmux.pid`, pidFile);
    return await getDaemonManager().getPort();
  } finally {
    if (original === undefined) {
      Deno.env.delete("MODMUX_CONFIG_DIR");
    } else {
      Deno.env.set("MODMUX_CONFIG_DIR", original);
    }
    await Deno.remove(dir, { recursive: true });
  }
}

Deno.test("DaemonManager.getPort — reads the port recorded beside the PID", async () => {
  assertEquals(await daemonPortFrom(`${Deno.pid}\n11436\n`), 11436);
});

Deno.test("DaemonManager.getPort — returns null for a PID file without a port", async () => {
  assertEquals(await daemonPortFrom(`${Deno.pid}\n`), null);
});
