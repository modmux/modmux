import { expect, test } from "vitest";
import { type AuthToken } from "@modmux/gateway";
import { isTokenValid } from "@modmux/cli";

function makeToken(expiresAt: number): AuthToken {
  return { accessToken: "test-token", expiresAt, createdAt: Date.now() };
}

test("isTokenValid returns false for null", () => {
  expect(isTokenValid(null)).toBe(false);
});

test("isTokenValid returns false for expired token", () => {
  expect(isTokenValid(makeToken(Date.now() - 1_000))).toBe(false);
});

test("isTokenValid returns true for token expiring in 7 days", () => {
  expect(isTokenValid(makeToken(Date.now() + 7 * 24 * 60 * 60 * 1_000))).toBe(
    true,
  );
});

test("isTokenValid returns true for token expiring in 29 days", () => {
  expect(isTokenValid(makeToken(Date.now() + 29 * 24 * 60 * 60 * 1_000))).toBe(
    true,
  );
});

test("isTokenValid returns false for token expiring 1 ms ago", () => {
  expect(isTokenValid(makeToken(Date.now() - 1))).toBe(false);
});
