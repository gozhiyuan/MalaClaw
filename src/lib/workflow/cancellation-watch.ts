import { readFlowControl } from "./state.js";
import { startRenewalLoop } from "./lease-heartbeat.js";

/** Scope operator observation to the worker, drain pending reads on shutdown,
 * and fail closed without an unhandled asynchronous polling rejection. */
export async function withCancellationWatch<T>(workspaceDir: string, controller: AbortController,
  run: () => Promise<T>, options: { intervalMs?: number; read?: typeof readFlowControl } = {}): Promise<T> {
  let controlError: unknown;
  const stop = startRenewalLoop(async stopped => {
    try {
      const next = await (options.read ?? readFlowControl)(workspaceDir);
      if (stopped()) return false;
      if (next?.action === "cancel") controller.abort();
      return true;
    } catch (error) {
      if (stopped()) return false;
      controlError = error;
      controller.abort(error);
      return false;
    }
  }, options.intervalMs ?? 250);
  let result: T;
  try { result = await run(); }
  finally { await stop(); }
  if (controlError !== undefined) throw controlError;
  return result;
}
