/** Shared liveness loop for persistence adapters. Stop drains an in-flight
 * renewal, and the callback must check stopped after any asynchronous read. */
export function startRenewalLoop(
  step: (stopped: () => boolean) => Promise<boolean>, intervalMs: number,
): () => Promise<void> {
  if (!Number.isSafeInteger(intervalMs) || intervalMs <= 0 || intervalMs > 2_147_483_647)
    throw new Error("Invalid heartbeat interval");
  let stopped = false;
  let pending: Promise<void> | undefined;
  const stop = () => { stopped = true; clearInterval(timer); };
  const timer = setInterval(() => {
    if (stopped || pending) return;
    pending = Promise.resolve().then(() => step(() => stopped))
      .then(keep => { if (!keep) stop(); }, () => stop())
      .finally(() => { pending = undefined; });
  }, intervalMs);
  if (typeof timer.unref === "function") timer.unref();
  return async () => { stop(); await pending; };
}
