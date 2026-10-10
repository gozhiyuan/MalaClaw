import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { WorkflowDef } from "../src/lib/schema.js";
import { runFlow } from "../src/lib/workflow/engine.js";
import { loadFlowState } from "../src/lib/workflow/state.js";
import { readFlowFailures } from "../src/lib/workflow/failures.js";
import { ScriptRuntime } from "../src/lib/workflow/runtimes/script.js";
import { decodeWorkerFailure, encodeWorkerFailure, SCRIPT_FAILURE_PREFIX, type WorkerFailure } from "../src/lib/workflow/failure-protocol.js";

const failure: WorkerFailure = { version: 1, code: "selection_reservation_violation",
  failure_class: "deterministic_contract", message: "Missing reserved target.",
  remediation: "Repair the selection plan before acquisition.", retryable: false };
const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

describe("script failure wire protocol", () => {
  it("round-trips typed failure without depending on human log text", () => {
    expect(decodeWorkerFailure(`ordinary log\n${encodeWorkerFailure(failure)}\nordinary error`)).toEqual(failure);
    expect(decodeWorkerFailure("Missing reserved target.")).toBeUndefined();
  });
  it.each([
    SCRIPT_FAILURE_PREFIX + "not JSON",
    encodeWorkerFailure(failure) + "\n" + encodeWorkerFailure(failure),
    SCRIPT_FAILURE_PREFIX + JSON.stringify({ ...failure, extra: "not allowed" }),
    SCRIPT_FAILURE_PREFIX + "x".repeat(20_000),
  ])("refuses malformed/ambiguous failure data", (output) => {
    expect(decodeWorkerFailure(output)).toMatchObject({ code: "invalid_failure_protocol", retryable: false });
  });
  it.each([false, true])("engine respects retryable=%s and discards failed writes", async (retryable) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "malaclaw-failure-protocol-"));
    roots.push(root);
    const workflow = WorkflowDef.parse({ ir_version: 2, stages: [{
      id: "select", owner: "research", kind: "mutation", runtime: "script", retry: { max_attempts: 3 },
      reads: [], writes: ["out.txt"], owns: ["out.txt"], outputs: ["out.txt"],
      command: { cmd: "node", args: ["-e",
        `require('fs').writeFileSync('out.txt','unaccepted');` +
        `console.error(${JSON.stringify(encodeWorkerFailure({ ...failure, retryable }))});process.exit(1);`], },
    }] });
    await runFlow({ workflow, workspaceDir: root, runtime: new ScriptRuntime(), backoffMs: 0 });
    const state = await loadFlowState(root);
    expect(state?.status).toBe("failed");
    expect(state?.units.select.attempts).toBe(retryable ? 3 : 1);
    const reports = await readFlowFailures(root);
    expect(reports).toHaveLength(retryable ? 3 : 1);
    expect(reports[0]).toMatchObject({ code: failure.code, failure_class: failure.failure_class,
      message: failure.message, remediation: failure.remediation, recoverable: retryable });
    await expect(fs.access(path.join(root, "out.txt"))).rejects.toThrow();
    expect(await fs.readdir(path.join(root, ".malaclaw", "leases"))).not.toContain("select.json");
  });
});
