import { logout } from "../../cli/src/auth.ts";
import { getToken } from "@modmux/providers";
import { expect, test, vi } from "vitest";
import { stubCopilot } from "../support/copilot.ts";
import { useTempHome } from "../support/temp-dir.ts";

vi.mock("@modmux/gateway", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@modmux/gateway")>()),
  createTokenStore: () => ({
    clear: () => Promise.reject(new Error("still saved")),
  }),
}));

test("logout forgets the token in memory even if the saved one stays", async () => {
  await useTempHome();
  stubCopilot();
  const token = await getToken();
  expect(await getToken()).toBe(token);
  await expect(logout()).rejects.toThrow("still saved");
  expect(await getToken()).not.toBe(token);
});
