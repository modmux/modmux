import { postToLocalPort } from "@modmux/platform";
import { clearModelIdsCache } from "../../providers/src/models.ts";
import { clearTokenCache } from "../../providers/src/token.ts";
import { clearQuotaCache } from "./copilot-sdk.ts";
import { getDaemonManager, getServiceManager } from "./managers/mod.ts";
import { clearModelCatalogCache } from "./model-catalog.ts";
import { clearModelResolverCache } from "./model-resolver.ts";
import {
  errorResponse,
  jsonResponse,
  unknownPathResponse,
} from "./response-utils.ts";
import { loadConfig, loadServicePort } from "./store.ts";
import { tokenFromVariable } from "./token.ts";
import { forgetCredentialRead } from "./windows-credential.ts";

export const FORGET_SIGN_IN_PATH = "/auth/forget";

interface ForgetSignInAnswer {
  status: "forgotten";
  /** Whether MODMUX_GITHUB_TOKEN still gives this process access. */
  usesTokenVariable: boolean;
}

/**
 * Drops everything that this process keeps in memory for the account. The next request reads
 * the saved sign-in again, so this is harmless while someone is signed in.
 */
export function handleForgetSignIn(request: Request): Response {
  // Browsers add this header, and no web page may cause new token requests.
  if (request.headers.has("origin")) {
    return errorResponse(403, "permission_error", "Not allowed", null);
  }
  forgetCredentialRead();
  clearTokenCache();
  clearQuotaCache();
  // The next account can have other models.
  clearModelIdsCache();
  clearModelCatalogCache();
  clearModelResolverCache();
  return jsonResponse({
    status: "forgotten",
    usesTokenVariable: tokenFromVariable() !== undefined,
  } satisfies ForgetSignInAnswer);
}

export type RunningModmux = "not-running" | "forgot" | "uses-token-variable";

/**
 * Makes a running modmux forget its tokens. Call this after the saved sign-in
 * was deleted, because modmux reads that again. Throws if a modmux is running
 * that did not confirm.
 */
export async function forgetSignInInRunningModmux(): Promise<RunningModmux> {
  const daemon = getDaemonManager();
  const [daemonRuns, daemonPort, serviceRuns, servicePort, config] =
    await Promise.all([
      daemon.isRunning(),
      daemon.getPort(),
      getServiceManager().isRunning(),
      loadServicePort(),
      loadConfig().catch(() => null),
    ]);
  const ports = new Set(
    [daemonPort, servicePort, config?.port].filter(
      (port) => typeof port === "number",
    ),
  );
  const answers = new Map(
    await Promise.all(
      [...ports].map(async (port) => [port, await askToForget(port)] as const),
    ),
  );
  const confirmed = [...answers.values()].filter(
    (answer) => typeof answer === "object",
  );
  const hasConfirmed = (port: number) => typeof answers.get(port) === "object";

  // Another user's modmux can answer too, so only the right port counts.
  const daemonConfirmed =
    daemonPort === null ? confirmed.length > 0 : hasConfirmed(daemonPort);
  if (
    (daemonRuns && !daemonConfirmed) ||
    (serviceRuns && !hasConfirmed(servicePort))
  ) {
    throw new Error(
      "Modmux is still running and did not confirm that it forgot your sign-in, so it can keep using the account it had. Run 'modmux stop' to end that.",
    );
  }
  // The login service cannot be checked on every computer.
  for (const [port, answer] of answers) {
    if (answer !== "older-modmux") continue;
    throw new Error(
      `An older Modmux is running on port ${port} and cannot forget your sign-in. If you started it, run 'modmux stop'. If that does not end it, end the process yourself.`,
    );
  }
  if (confirmed.some(({ usesTokenVariable }) => usesTokenVariable)) {
    return "uses-token-variable";
  }
  if (confirmed.length > 0) return "forgot";
  return "not-running";
}

async function askToForget(
  port: number,
): Promise<ForgetSignInAnswer | "older-modmux" | "no-modmux"> {
  const answer = await postToLocalPort(port, FORGET_SIGN_IN_PATH);
  if (answer === null) return "no-modmux";
  if (answer.body === (await unknownPathResponse().text())) {
    return "older-modmux";
  }
  try {
    const body = JSON.parse(answer.body) as ForgetSignInAnswer | null;
    return body?.status === "forgotten" ? body : "no-modmux";
  } catch {
    return "no-modmux";
  }
}
