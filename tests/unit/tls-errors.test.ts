import { expect, test } from "vitest";
import { isTlsCertError, TlsCertificateError } from "@modmux/gateway";

test("isTlsCertError detects certificate-related TypeErrors", () => {
  expect(isTlsCertError(new TypeError("self-signed certificate"))).toBe(true);
  expect(isTlsCertError(new TypeError("TLS handshake failed"))).toBe(true);
  expect(isTlsCertError(new TypeError("SSL certificate problem"))).toBe(true);
  expect(isTlsCertError(new TypeError("network unreachable"))).toBe(false);
  expect(isTlsCertError(new Error("certificate problem"))).toBe(false);
});

test("TlsCertificateError points to the certificate store", () => {
  const err = new TlsCertificateError();
  expect(err.message).toContain("certificate store");
  expect(err.name).toBe("TlsCertificateError");
});
