import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

// Resolve beside the running script. A launch agent may still be using a
// different release from the checkout the operator used to run --version.
export function schedulerFingerprint() {
  const hash = createHash("sha256");
  for (const name of ["monitor.mjs", "monitor-build.mjs", "monitor-health.mjs", "monitor-stock-queue.mjs"]) {
    hash.update(readFileSync(new URL("./" + name, import.meta.url)));
  }
  return hash.digest("hex").slice(0, 16);
}
