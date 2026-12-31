import { test } from "vitest";
import { assertEquals, assertStringIncludes } from "@std/assert";
import { isTlsCertError, TlsCertificateError } from "@modmux/gateway";

test("isTlsCertError detects certificate-related TypeErrors", () => {
  assertEquals(isTlsCertError(new TypeError("self-signed certificate")), true);
  assertEquals(isTlsCertError(new TypeError("TLS handshake failed")), true);
  assertEquals(isTlsCertError(new TypeError("SSL certificate problem")), true);
  assertEquals(isTlsCertError(new TypeError("network unreachable")), false);
  assertEquals(isTlsCertError(new Error("certificate problem")), false);
});

test("TlsCertificateError points to the certificate store", () => {
  const err = new TlsCertificateError();
  assertStringIncludes(err.message, "certificate store");
  assertEquals(err.name, "TlsCertificateError");
});
