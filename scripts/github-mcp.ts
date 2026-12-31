// github-mcp.ts — downloads GitHub's MCP server once, then runs it with your
// GitHub token. .mcp.json starts this.

import { spawn, spawnSync } from "node:child_process";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import process from "node:process";

/** The release files, by `process.platform` and `process.arch`. */
const ARCHIVES: Record<string, string> = {
  "darwin-arm64": "github-mcp-server_Darwin_arm64.tar.gz",
  "darwin-x64": "github-mcp-server_Darwin_amd64.tar.gz",
  "linux-x64": "github-mcp-server_Linux_amd64.tar.gz",
  "win32-x64": "github-mcp-server_Windows_amd64.zip",
};
const isWindows = process.platform === "win32";

/** stdout belongs to the MCP server, so messages go to stderr. */
function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

function extract(archive: string, dir: string): void {
  const [command, args] = isWindows
    ? [
        "powershell",
        [
          "-Command",
          `Expand-Archive -Path "${archive}" -DestinationPath "${dir}" -Force`,
        ],
      ]
    : ["tar", ["-xzf", archive, "-C", dir]];
  const { status } = spawnSync(command, args, {
    stdio: ["ignore", process.stderr, process.stderr],
  });
  if (status !== 0) fail(`Failed to extract ${archive}`);
}

/** Returns the path of the server, after downloading it if needed. */
async function ensureServer(): Promise<string> {
  const platform = `${process.platform}-${process.arch}`;
  const archiveName = ARCHIVES[platform];
  if (!archiveName) fail(`Unsupported platform: ${platform}`);

  const dir = join(homedir(), ".cache", "github-mcp-server");
  const server = join(dir, `github-mcp-server${isWindows ? ".exe" : ""}`);
  if (existsSync(server)) return server;

  const url = `https://github.com/github/github-mcp-server/releases/latest/download/${archiveName}`;
  console.error(`Downloading GitHub MCP Server from ${url} ...`);
  const response = await fetch(url);
  if (!response.ok) {
    fail(
      `Failed to download binary: ${response.status} ${response.statusText}`,
    );
  }

  await mkdir(dir, { recursive: true });
  const archive = join(dir, archiveName);
  await writeFile(archive, new Uint8Array(await response.arrayBuffer()));
  extract(archive, dir);
  if (!isWindows) await chmod(server, 0o755);
  return server;
}

/** Uses the environment, then the token that the GitHub CLI saved in its file. */
async function loadToken(): Promise<string> {
  const { GITHUB_PERSONAL_ACCESS_TOKEN, GITHUB_TOKEN, GH_TOKEN } = process.env;
  const token = GITHUB_PERSONAL_ACCESS_TOKEN ?? GITHUB_TOKEN ?? GH_TOKEN;
  if (token) return token;

  const hosts = await readFile(
    join(homedir(), ".config", "gh", "hosts.yml"),
    "utf8",
  ).catch(() => "");
  return (
    /oauth_token:\s*(.+)/.exec(hosts)?.[1].trim() ??
    fail(
      "GitHub token not found (GITHUB_PERSONAL_ACCESS_TOKEN, GITHUB_TOKEN, GH_TOKEN, or gh CLI)",
    )
  );
}

const server = await ensureServer();
const token = await loadToken();
const child = spawn(server, ["stdio"], {
  env: { ...process.env, GITHUB_PERSONAL_ACCESS_TOKEN: token },
  stdio: "inherit",
});
child.on("error", (error) => fail(`Could not start ${server}: ${error}`));
child.on("exit", (code) => process.exit(code ?? 1));
