import { test } from "vitest";
import { assertEquals, assertStringIncludes } from "@std/assert";
import { summarizeLogText } from "@modmux/gateway";

test("summarizeLogText preserves short text", () => {
  assertEquals(summarizeLogText("plain error"), "plain error");
});

test("summarizeLogText trims surrounding whitespace", () => {
  assertEquals(summarizeLogText("  plain error  "), "plain error");
});

test("summarizeLogText truncates oversized text with marker", () => {
  const longText = "x".repeat(600);
  const summary = summarizeLogText(longText);

  assertEquals(summary.length, 514);
  assertStringIncludes(summary, "...[truncated]");
});
