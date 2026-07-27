/**
 * Completion wake-up (plan task LE-9.4).
 *
 * A long research run finishes while the operator is elsewhere. This routes a
 * terminal run status to the owning browser session once, so the outcome
 * reaches a human without them polling a tab.
 *
 * Deliberately local-only: no push service, no telemetry, and only the run's
 * project name and status leave the page — never artifact or prompt content.
 */
const TERMINAL = new Set(["completed", "failed", "cancelled", "blocked"]);

/** Statuses already announced, so a reconnect replaying events cannot notify twice. */
const announced = new Map<string, string>();

export type RunLike = { id: string; projectName: string; status: string };

export function resetCompletionNotices(): void { announced.clear(); }

/** Returns the runs whose terminal status is newly observed. */
export function pendingCompletionNotices(runs: readonly RunLike[]): RunLike[] {
  const fresh: RunLike[] = [];
  for (const run of runs) {
    const previous = announced.get(run.id);
    if (previous === run.status) continue;
    // Record every status so the *first* observation of an already-finished
    // run (a freshly opened tab) does not fire a stale notification.
    const firstSighting = previous === undefined;
    announced.set(run.id, run.status);
    if (!firstSighting && TERMINAL.has(run.status)) fresh.push(run);
  }
  return fresh;
}

export async function notifyCompletion(runs: readonly RunLike[]): Promise<void> {
  const fresh = pendingCompletionNotices(runs);
  if (fresh.length === 0) return;
  if (typeof Notification === "undefined") return;
  // Never prompt unbidden: notify only if the operator already granted it.
  if (Notification.permission !== "granted") return;
  for (const run of fresh) {
    new Notification(`${run.projectName} ${run.status}`, {
      body: `Run ${run.id} reached a terminal state.`,
      tag: `malaclaw-run-${run.id}`,
    });
  }
}

/** Ask once, from an explicit user gesture — never on page load. */
export async function requestCompletionNotices(): Promise<NotificationPermission> {
  if (typeof Notification === "undefined") return "denied";
  if (Notification.permission !== "default") return Notification.permission;
  return Notification.requestPermission();
}
