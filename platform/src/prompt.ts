import { read, writeSync } from "node:fs";
import { isatty } from "node:tty";

const STDIN_FD = 0;
const STDOUT_FD = 1;
const LINE_BUFFER_BYTES = 1024;

/**
 * Shows `message` and waits for the user to press Enter. Does not wait if stdin
 * is not a terminal, or if it is closed.
 */
export async function promptAndWaitForEnter(message: string): Promise<void> {
  try {
    writeSync(STDOUT_FD, message);
  } catch {
    // stdout is closed; the user may still press Enter
  }
  if (!isatty(STDIN_FD)) return;

  await new Promise<void>((resolve) => {
    // process.stdin would keep reading after this line, and take key presses
    // from whatever reads the terminal next.
    const buffer = new Uint8Array(LINE_BUFFER_BYTES);
    read(STDIN_FD, buffer, 0, buffer.length, null, () => resolve());
  });
}
