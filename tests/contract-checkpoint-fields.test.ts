import { describe, it, expect } from "vitest";
import { CheckpointEntry } from "../src/lib/workflow/checkpoint-index.js";

const base = { unitKey: "repair", stageId: "repair", status: "succeeded" };

describe("checkpoint contract", () => {
  it("carries what the unit ran against and under which definition", () => {
    const entry = CheckpointEntry.parse({
      ...base, input_digest: "a".repeat(64), pin_digest: "b".repeat(64), sequence: 3,
    });
    expect(entry.input_digest).toBe("a".repeat(64));
    expect(entry.pin_digest).toBe("b".repeat(64));
    expect(entry.sequence).toBe(3);
  });

  it("records fan-out progress so a partial fan-out resumes only what is incomplete", () => {
    const entry = CheckpointEntry.parse({
      ...base, fanout_progress: { "item-1": "succeeded", "item-2": "pending" },
    });
    expect(entry.fanout_progress["item-2"]).toBe("pending");
  });

  it("records the effects already committed", () => {
    // Recovery reads what landed rather than re-deriving it from the
    // filesystem, which cannot distinguish this attempt's writes from anyone's.
    expect(CheckpointEntry.parse({ ...base, effect_journal: ["src/a.ts"] }).effect_journal)
      .toEqual(["src/a.ts"]);
  });

  it("carries a provider continuation so a resume rejoins work already paid for", () => {
    expect(CheckpointEntry.parse({ ...base, provider_continuation: "job-17" }).provider_continuation)
      .toBe("job-17");
  });

  it("keeps every new field optional so existing checkpoints still load", () => {
    const entry = CheckpointEntry.parse(base);
    expect(entry.sequence).toBe(0);
    expect(entry.fanout_progress).toEqual({});
    expect(entry.effect_journal).toEqual([]);
  });
});

describe("the builder populates them", () => {
  it("writes recovery data rather than defaults", async () => {
    const { buildCheckpointIndex } = await import("../src/lib/workflow/checkpoint-index.js");
    const { WorkflowDef } = await import("../src/lib/schema.js");
    const { FlowState } = await import("../src/lib/workflow/state.js");
    const workflow = WorkflowDef.parse({
      ir_version: 2, stages: [{ id: "repair", owner: "x", outputs: ["src/a.ts"] }],
    });
    const state = FlowState.parse({
      version: 1, irVersion: 2, workflowHash: "h", status: "idle", pinDigest: "p".repeat(64),
      updatedAt: new Date().toISOString(),
      units: {
        repair: { status: "succeeded", attempts: 1, rounds: 0, approvalGranted: false,
          budgetApproved: false, objectiveProgress: {}, observedUnavailable: [], observedPending: [],
          committedEffects: ["src/a.ts"], invocationId: "inv-1",
          inputDigest: "d".repeat(64), completedSequence: 3, actualModel: "m", lastOutcome: "success" },
        // Production fan-out keys are `stage.step[item]`, not `stage-item`.
        // Matching the wrong shape found no children at all, so every partial
        // fan-out looked complete.
        "repair.write[item-1]": { status: "succeeded", attempts: 1, rounds: 0, approvalGranted: false,
          budgetApproved: false, objectiveProgress: {}, observedUnavailable: [], observedPending: [],
          committedEffects: [], completedSequence: 1 },
        "repair.write[item-2]": { status: "pending", attempts: 0, rounds: 0, approvalGranted: false,
          budgetApproved: false, objectiveProgress: {}, observedUnavailable: [], observedPending: [],
          committedEffects: [] },
      },
      foreachItems: {}, phases: {},
    });
    const entry = buildCheckpointIndex(workflow, state).entries.find((e) => e.unitKey === "repair")!;
    // Parsing hand-built objects proved the schema, not the builder. These
    // assert the data a real checkpoint carries.
    expect(entry.pin_digest).toBe("p".repeat(64));
    expect(entry.effect_journal).toEqual(["src/a.ts"]);
    // The digest is of the unit's INPUTS. An invocation id identifies which
    // attempt ran, so comparing two of them can only say "a different
    // attempt" — never "different inputs", which is the question a resume asks.
    expect(entry.input_digest).toBe("d".repeat(64));
    expect(entry.input_digest).not.toBe("inv-1");
    // Allocated when the unit completed, so it is stable across index builds.
    expect(entry.sequence).toBe(3);
    expect(entry.fanout_progress["repair.write[item-2]"]).toBe("pending");
    expect(entry.fanout_progress["repair.write[item-1]"]).toBe("succeeded");
    expect((entry.worker_state as { invocation_id?: string })?.invocation_id).toBe("inv-1");
  });
});
