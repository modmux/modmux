import process from "node:process";

/** Returns the environment variable, or `undefined` if it is not set. */
export function getEnv(name: string): string | undefined {
  return process.env[name];
}

/**
 * Makes HTTPS requests fail if the server's certificate is not trusted, even
 * where the user's environment turns that check off for Node and Bun programs.
 */
export function requireTrustedCertificates(): void {
  delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
}
