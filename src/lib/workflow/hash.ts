import crypto from "node:crypto";
import type { WorkflowDef } from "../schema.js";

/** Structural digest of a workflow definition.
 *
 * Lives here rather than in state.ts so the pinning module can use it without
 * an import cycle: state.ts stores a RunPin, and pinning.ts needs this hash to
 * build one.
 *
 * `run_limits` is excluded because raising a budget is not a structural change.
 * `ir_version` is excluded because a version change is a reset-class event the
 * engine reports explicitly; folding it in would report it as ordinary
 * structural drift, which tells an operator nothing about what to do. */
export function workflowHash(workflow: WorkflowDef): string {
  const { run_limits: _runLimits, ir_version: _irVersion, ...structural } = workflow;
  return crypto.createHash("sha256").update(JSON.stringify(structural)).digest("hex").slice(0, 16);
}
