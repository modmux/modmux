// Where the program compiled with Bun starts: modmux, plus what only Bun can do.

import { os } from "@modmux/platform";
import { useDirectCredentialCalls } from "../../../gateway/src/windows-credential.ts";
import { main } from "../main.ts";
import { openCredentialManager } from "./credential-manager.ts";

if (os === "windows") {
  const calls = openCredentialManager();
  if (calls) useDirectCredentialCalls(calls);
}
await main();
