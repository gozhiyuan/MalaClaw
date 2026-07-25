import type { ForeachInput, StageObject } from "../types.js";
import { prune } from "./stage.js";

/** A foreach item pipeline. Output paths may use `{{item.id}}` or the declared
 *  `item_name` template; they stay opaque strings until the engine expands the
 *  source artifact. */
export function foreachStage(input: ForeachInput): StageObject {
  const { steps, ...rest } = input;
  if (steps.length === 0) {
    throw new Error(`foreach stage "${input.id}" needs at least one step`);
  }
  return prune({ type: "foreach", ...rest, steps: [...steps] });
}
