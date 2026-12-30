import {
  arch,
  execPath,
  exit,
  os,
  type ProcessResult,
  runProcess,
  type RunProcessOptions,
  sourceArgs,
} from "@modmux/platform";
import {
  findMiseTool,
  type MiseTool,
  programInVersion,
} from "../../gateway/src/mise-install.ts";
import { replaceExecutable } from "./replace-executable.ts";
import {
  checkModmux,
  describeFailedRestart,
  describeSkippedRestart,
  restartWith,
  type RunningState,
} from "./running-modmux.ts";
import { getServiceManager } from "../../gateway/src/managers/mod.ts";
import { readServiceVersion } from "../../gateway/src/wait-for-service.ts";
import { isNewerVersion } from "./update-check.ts";
import { VERSION } from "./version.ts";

const REPO = "modmux/modmux";
const GITHUB_API = `https://api.github.com/repos/${REPO}/releases/latest`;
/** Lists the SHA-256 value of each program in a release. */
const MANIFEST_NAME = "release-manifest.json";

interface ReleaseAsset {
  name: string;
  browser_download_url: string;
}

interface GithubRelease {
  tag_name: string;
  assets: ReleaseAsset[];
}

function detectAssetNameFor(os: string, arch: string): string | null {
  if (os === "darwin" && arch === "aarch64") return "modmux-darwin-arm64";
  if (os === "darwin" && arch === "x86_64") return "modmux-darwin-x64";
  if (os === "linux" && arch === "x86_64") return "modmux-linux-x64";
  if (os === "linux" && arch === "aarch64") return "modmux-linux-arm64";
  if (os === "windows" && arch === "x86_64") {
    return "modmux-windows-x64.exe";
  }
  if (os === "windows" && arch === "aarch64") {
    return "modmux-windows-arm64.exe";
  }
  return null;
}

function detectAssetName(): string | null {
  return detectAssetNameFor(os, arch);
}

async function upgradeMise(tool: MiseTool): Promise<void> {
  const before = await checkModmux();
  const oldVersionDir = await findSelectedVersion(tool.name);
  console.log("Upgrading via mise...");
  const { success, code } = await runMise("upgrade", tool.name, {
    output: "terminal",
  });
  if (!success) {
    console.error(`Error: mise upgrade exited with code ${code}`);
    exit(code);
  }

  const versionDir = await findSelectedVersion(tool.name);
  if (versionDir === null) {
    console.error(
      "Error: mise did not say where it installed modmux. Run 'modmux restart' to use the new version.",
    );
    exit(1);
  }
  const program = programInVersion(tool, execPath, versionDir);
  const version = await readVersion(program);
  // mise also succeeds when a pinned version or a release's age holds it back.
  if (versionDir === oldVersionDir && !isNewerVersion(version, VERSION)) {
    console.log(
      `mise installed no newer version of Modmux. This is version ${VERSION}.`,
    );
    return;
  }
  console.log(`Modmux upgraded to v${version}.`);
  await restartIfRunning(before, program, version);
}

/**
 * The folder of the version that mise selects in the current directory. Returns
 * null if that version is not installed.
 */
async function findSelectedVersion(name: string): Promise<string | null> {
  const { success, stdout } = await runMise("where", name);
  return success ? stdout.trim() : null;
}

/** Ends the command if mise cannot be started. */
async function runMise(
  command: "upgrade" | "where",
  name: string,
  options: RunProcessOptions = {},
): Promise<ProcessResult> {
  try {
    return await runProcess("mise", [command, name], options);
  } catch (err) {
    console.error(`Error: Could not start mise: ${messageOf(err)}`);
    console.error(
      `mise installed modmux, so upgrade it with 'mise upgrade ${name}'. Then run 'modmux restart'.`,
    );
    exit(1);
  }
}

/** Ends the command if the program that mise installed does not run. */
async function readVersion(program: string): Promise<string> {
  try {
    const { stdout } = await runProcess(program, ["--version"]);
    const version = /^Modmux v(\S+)/.exec(stdout)?.[1];
    if (version) return version;
  } catch {
    // It could not even be started.
  }
  console.error(
    `Error: Could not run the program that mise installed: ${program}\nIf 'modmux --version' shows the new version, run 'modmux restart'.`,
  );
  exit(1);
}

/**
 * Restarts modmux with the new `program`, which has the given `version`, if it
 * was running. `before` is what `checkModmux` returned before the upgrade.
 */
async function restartIfRunning(
  before: RunningState,
  program: string,
  version: string,
): Promise<void> {
  if (before.state === "unknown") {
    console.error(`Error: ${describeSkippedRestart(before.reason)}`);
    exit(1);
  }
  if (before.state === "stopped") return;
  if (!(await restartWith(program))) {
    console.error(`Error: ${await describeFailedRestart()}`);
    exit(1);
  }
  // The login service starts the program that it was installed with.
  if (
    (await getServiceManager().isInstalled()) &&
    (await readServiceVersion()) !== version
  ) {
    console.error(
      `Error: The login service does not start version ${version}. Run 'modmux install-service', then 'modmux restart'.`,
    );
    exit(1);
  }
}

async function fetchLatestRelease(): Promise<GithubRelease> {
  try {
    const res = await fetch(GITHUB_API, {
      headers: { Accept: "application/vnd.github+json" },
    });
    if (!res.ok) throw new Error(`GitHub API returned ${res.status}`);
    return (await res.json()) as GithubRelease;
  } catch (err) {
    throw new Error(`Failed to fetch release info: ${messageOf(err)}`);
  }
}

async function downloadAsset(
  { tag_name, assets }: GithubRelease,
  name: string,
): Promise<Uint8Array<ArrayBuffer>> {
  const asset = assets.find((a) => a.name === name);
  if (!asset) {
    throw new Error(`No asset named "${name}" found in release ${tag_name}.`);
  }
  try {
    const res = await fetch(asset.browser_download_url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return new Uint8Array(await res.arrayBuffer());
  } catch (err) {
    throw new Error(`Failed to download ${name}: ${messageOf(err)}`);
  }
}

async function fetchPublishedSha256(
  release: GithubRelease,
  assetName: string,
): Promise<string> {
  const contents = await downloadAsset(release, MANIFEST_NAME);
  let sha256: unknown;
  try {
    const manifest = JSON.parse(new TextDecoder().decode(contents)) as {
      binaries: { filename: string; sha256: unknown }[];
    };
    sha256 = manifest.binaries.find((b) => b.filename === assetName)?.sha256;
  } catch {
    throw new Error(`Could not read ${MANIFEST_NAME}.`);
  }
  if (typeof sha256 !== "string" || !/^[0-9a-f]{64}$/i.test(sha256)) {
    throw new Error(`${MANIFEST_NAME} has no SHA-256 value for ${assetName}.`);
  }
  return sha256.toLowerCase();
}

async function sha256Of(contents: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", contents);
  return new Uint8Array(digest).toHex();
}

/** Throws unless the download is the program that the release published. */
async function downloadVerifiedProgram(
  release: GithubRelease,
  assetName: string,
): Promise<Uint8Array> {
  const publishedSha256 = await fetchPublishedSha256(release, assetName);
  const program = await downloadAsset(release, assetName);
  if ((await sha256Of(program)) !== publishedSha256) {
    throw new Error(
      `The download of ${assetName} is damaged or is not the published file: its SHA-256 value does not match ${MANIFEST_NAME}.`,
    );
  }
  return program;
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Ends the command after a failure that happened before the program was replaced. */
function stopUnchanged(err: unknown): never {
  console.error(`Error: ${messageOf(err)}`);
  console.error(
    "Your installed version was not changed. Try 'modmux upgrade' again. If it keeps failing, a proxy or firewall may be blocking or changing downloads from GitHub.",
  );
  exit(1);
}

async function upgradeBinary(): Promise<void> {
  const assetName = detectAssetName();
  if (!assetName) {
    console.error(`Error: Unsupported platform: ${os}/${arch}`);
    exit(1);
  }

  console.log("Checking for updates...");
  const release = await fetchLatestRelease().catch(stopUnchanged);
  const latestTag = release.tag_name;
  const latestVersion = latestTag.replace(/^v/, "");
  if (latestVersion === VERSION) {
    console.log(`Already at latest version (${VERSION}).`);
    return;
  }
  // GitHub does not count pre-releases as the latest release.
  if (!isNewerVersion(latestVersion, VERSION)) {
    console.log(
      `Your version (${VERSION}) is newer than the latest release (${latestVersion}).`,
    );
    return;
  }
  if (sourceArgs.length > 0) {
    console.error(
      "Error: Self-upgrade is only supported from a compiled modmux binary.",
    );
    exit(1);
  }

  console.log(`Upgrading from v${VERSION} to ${latestTag}...`);
  const program = await downloadVerifiedProgram(release, assetName).catch(
    stopUnchanged,
  );
  const before = await checkModmux();
  try {
    await replaceExecutable(execPath, program);
  } catch (err) {
    console.error(`Error: Could not replace ${execPath}: ${messageOf(err)}`);
    exit(1);
  }
  console.log(`Modmux upgraded to ${latestTag}.`);
  await restartIfRunning(before, execPath, latestVersion);
}

export async function upgrade(): Promise<void> {
  const miseTool = await findMiseTool(execPath);
  if (miseTool) {
    await upgradeMise(miseTool);
  } else {
    await upgradeBinary();
  }
}

export const _test = {
  detectAssetNameFor,
};
