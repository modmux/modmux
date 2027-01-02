import { expect, test } from "vitest";
import { summarizeLogText } from "@modmux/gateway";

test("summarizeLogText preserves short text", () => {
  expect(summarizeLogText("plain error")).toBe("plain error");
});

test("summarizeLogText trims surrounding whitespace", () => {
  expect(summarizeLogText("  plain error  ")).toBe("plain error");
});

test("summarizeLogText truncates oversized text with marker", () => {
  const longText = "x".repeat(600);
  const summary = summarizeLogText(longText);

  expect(summary.length).toBe(514);
  expect(summary).toContain("...[truncated]");
});
