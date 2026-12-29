import process from "node:process";

/** Operating system names as release assets and service managers use them. */
export type OperatingSystem = Exclude<NodeJS.Platform, "win32"> | "windows";

/** CPU architecture names as release assets use them. */
export type Architecture =
  | Exclude<NodeJS.Architecture, "x64" | "arm64">
  | "x86_64"
  | "aarch64";

export function toOperatingSystem(platform: NodeJS.Platform): OperatingSystem {
  return platform === "win32" ? "windows" : platform;
}

export function toArchitecture(
  architecture: NodeJS.Architecture,
): Architecture {
  if (architecture === "x64") return "x86_64";
  if (architecture === "arm64") return "aarch64";
  return architecture;
}

/** The current operating system. Windows is `"windows"`, not `"win32"`. */
export const os: OperatingSystem = toOperatingSystem(process.platform);

/** The current CPU architecture: `"x86_64"` or `"aarch64"` on supported machines. */
export const arch: Architecture = toArchitecture(process.arch);
