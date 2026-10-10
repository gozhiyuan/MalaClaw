import fs from "node:fs";

/** Named lifecycle boundaries a production-path test can stop the engine at.
 *
 * Recovery claims are only as good as the interruptions they were tested
 * against, and a kill timed by watching files lands wherever the scheduler
 * happens to be. A failpoint is inert unless `MALACLAW_FAILPOINT` names it;
 * when it does, the engine writes `MALACLAW_FAILPOINT_MARKER` and blocks so the
 * test can kill the process at exactly that boundary. */
export const FAILPOINTS = [
  "dispatched",       // transaction open, worker not yet started
  "worker-returned",  // worker finished, nothing validated
  "validated",        // validators passed, nothing committed
  "files-committed",  // effects landed and commit manifest cleared, journal not yet `applied`
  "applied",          // journal `applied`, not yet measured or committed
  "success-persisted", // unit outcome saved, journal not yet `committed`
  "committed",        // journal `committed`, stage not yet acknowledged by the scheduler
  "acknowledged",     // unit success persisted, next stage not started
] as const;
export type Failpoint = typeof FAILPOINTS[number];

/** `MALACLAW_FAILPOINT_UNIT`, when set, narrows the stop to one unit key. */
export function failpoint(name: Failpoint, unitKey?: string): void {
  if (process.env.MALACLAW_FAILPOINT !== name) return;
  const only = process.env.MALACLAW_FAILPOINT_UNIT;
  if (only && unitKey !== only) return;
  const marker = process.env.MALACLAW_FAILPOINT_MARKER;
  if (marker) fs.writeFileSync(marker, name);
  // Synchronous on purpose: nothing else in this process may run past the
  // boundary, timers and heartbeats included, before the kill arrives.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
}
