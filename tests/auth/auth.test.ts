import { test } from "vitest";
import { assertEquals } from "@std/assert";
import { type AuthToken } from "@modmux/gateway";
import { isTokenValid } from "@modmux/cli";

function makeToken(expiresAt: number): AuthToken {
  return { accessToken: "test-token", expiresAt, createdAt: Date.now() };
}

test("isTokenValid returns false for null", () => {
  assertEquals(isTokenValid(null), false);
});

test("isTokenValid returns false for expired token", () => {
  assertEquals(isTokenValid(makeToken(Date.now() - 1_000)), false);
});

test("isTokenValid returns true for token expiring in 7 days", () => {
  assertEquals(
    isTokenValid(makeToken(Date.now() + 7 * 24 * 60 * 60 * 1_000)),
    true,
  );
});

test("isTokenValid returns true for token expiring in 29 days", () => {
  assertEquals(
    isTokenValid(makeToken(Date.now() + 29 * 24 * 60 * 60 * 1_000)),
    true,
  );
});

test("isTokenValid returns false for token expiring 1 ms ago", () => {
  assertEquals(isTokenValid(makeToken(Date.now() - 1)), false);
});
