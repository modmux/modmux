import process from "node:process";

/** Returns the environment variable, or `undefined` if it is not set. */
export function getEnv(name: string): string | undefined {
  return process.env[name];
}
