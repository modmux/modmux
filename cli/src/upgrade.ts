import {
  arch,
  execPath,
  exit,
  os,
  runProcess,
  sourceArgs,
} from "@modmux/platform";
import {
  getDaemonManager,
  getServiceManager,
} from "../../gateway/src/managers/mod.ts";
import { ensureMiseRestartHook } from "./mise-hook.ts";
import { isRunningFromMiseInstall } from "./mise-install.ts";
import { replaceExecutable } from "./replace-executable.ts";
import { VERSION } from "./version.ts";

const REPO = "modmux/modmux";
const GITHUB_API = `https://api.github.com/repos/${REPO}/releases/latest`;

interface ReleaseAsset {
  name: string;
  browser_download_url: string;
}

interface GithubRelease {
  tag_name: string;
  assets: ReleaseAsset[];
}

interface BinaryUpgradePlan {
  latestTag: string;
  downloadUrl: string;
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

async function upgradeMise(): Promise<void> {
  await ensureMiseRestartHook();
  console.log("Upgrading via mise...");
  const { success, code } = await runProcess("mise", ["upgrade", "modmux"], {
    output: "terminal",
  });
  if (!success) {
    console.error(`Error: mise upgrade exited with code ${code}`);
    exit(code);
  }
}

async function fetchLatestBinaryUpgradePlan(): Promise<BinaryUpgradePlan | null> {
  const assetName = detectAssetName();
  if (!assetName) {
    console.error(`Error: Unsupported platform: ${os}/${arch}`);
    exit(1);
  }

  console.log("Checking for updates...");
  let release: GithubRelease;
  try {
    const res = await fetch(GITHUB_API, {
      headers: { Accept: "application/vnd.github+json" },
    });
    if (!res.ok) {
      console.error(`Error: GitHub API returned ${res.status}`);
      exit(1);
    }
    release = (await res.json()) as GithubRelease;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`Error: Failed to fetch release info: ${msg}`);
    exit(1);
  }

  const latestTag = release.tag_name;
  const latestVersion = latestTag.replace(/^v/, "");

  if (latestVersion === VERSION) {
    console.log(`Already at latest version (${VERSION}).`);
    return null;
  }

  const asset = release.assets.find((a) => a.name === assetName);
  if (!asset) {
    console.error(
      `Error: No asset named "${assetName}" found in release ${latestTag}.`,
    );
    exit(1);
  }

  return { latestTag, downloadUrl: asset.browser_download_url };
}

async function downloadReleaseAsset(downloadUrl: string): Promise<Uint8Array> {
  try {
    const res = await fetch(downloadUrl);
    if (!res.ok) {
      console.error(`Error: Failed to download asset: HTTP ${res.status}`);
      exit(1);
    }
    return new Uint8Array(await res.arrayBuffer());
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`Error: Download failed: ${msg}`);
    exit(1);
  }
}

async function upgradeBinary(): Promise<void> {
  const plan = await fetchLatestBinaryUpgradePlan();
  if (plan === null) return;
  if (sourceArgs.length > 0) {
    console.error(
      "Error: Self-upgrade is only supported from a compiled modmux binary.",
    );
    exit(1);
  }

  console.log(`Upgrading from v${VERSION} to ${plan.latestTag}...`);
  const downloadedBytes = await downloadReleaseAsset(plan.downloadUrl);
  const wasRunning = await isModmuxRunning();
  try {
    await replaceExecutable(execPath, downloadedBytes);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`Error: Could not replace ${execPath}: ${msg}`);
    exit(1);
  }
  console.log(`Modmux upgraded to ${plan.latestTag}.`);

  if (wasRunning) await restartWithNewProgram();
}

async function isModmuxRunning(): Promise<boolean> {
  return (
    (await getDaemonManager().isRunning()) ||
    (await getServiceManager().isRunning())
  );
}

/** This process is still the old version, so it must not start the daemon. */
async function restartWithNewProgram(): Promise<void> {
  const { success } = await runProcess(execPath, ["restart"], {
    output: "terminal",
  }).catch(() => ({ success: false }));
  if (!success) {
    console.error(
      "Error: Could not restart modmux. Run 'modmux restart' to use the new version.",
    );
    exit(1);
  }
}

export async function upgrade(): Promise<void> {
  if (isRunningFromMiseInstall()) {
    await upgradeMise();
  } else {
    await upgradeBinary();
  }
}

export const _test = {
  detectAssetNameFor,
};
