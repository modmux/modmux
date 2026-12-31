// time-version.mjs — how long `modmux --version` takes, for each named program.
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";

const DISCARDED = 3;
const RUNS = 20;

for (const program of process.argv.slice(2)) {
  const times = [];
  for (let i = 0; i < DISCARDED + RUNS; i++) {
    const startedAt = performance.now();
    execFileSync(resolve(program), ["--version"]);
    times.push(performance.now() - startedAt);
  }
  const kept = times.slice(DISCARDED).sort((a, b) => a - b);
  const median = (kept[RUNS / 2 - 1] + kept[RUNS / 2]) / 2;
  console.log(
    `${program}: first ${times[0].toFixed(0)} ms, then median ${median.toFixed(1)} ms`,
  );
}
