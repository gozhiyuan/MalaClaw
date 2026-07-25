import type { LoopInput, StageObject } from "../types.js";
import { prune } from "./stage.js";

/** A bounded loop group. `max_rounds` is required by the schema — an unbounded
 *  improvement loop is never allowed, because it would spend without a ceiling. */
export function loopStage(input: LoopInput): StageObject {
  const { stages, ...rest } = input;
  if (stages.length === 0) {
    throw new Error(`loop stage "${input.id}" needs at least one child stage`);
  }
  return prune({ type: "loop", ...rest, stages: [...stages] });
}
