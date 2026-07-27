import type { ActionDispatchInput, StageObject } from "../types.js";
import { prune } from "./stage.js";

/** A declarative bridge from an LLM-authored action plan to allowlisted work
 *  units. The planner selects catalog names and rationale only; runtimes,
 *  commands, paths, approvals, budgets and retries stay engine-owned. */
export function actionDispatchStage(input: ActionDispatchInput): StageObject {
  return prune({ type: "action_dispatch", ...input });
}
