import { describe, expect, it } from "vitest";
import { AttemptTransition } from "../src/lib/workflow/attempts.js";
import { CheckpointIndex } from "../src/lib/workflow/checkpoint-index.js";
import { Lease } from "../src/lib/workflow/leases.js";
import { decideAttemptRecovery, type AttemptRecoverySnapshot } from "../src/lib/workflow/recovery-plan.js";

const now = Date.parse("2026-10-10T00:00:00Z");
const transition = (to: AttemptTransition["to"], invocation = "old", key = "key", applied: string[] = []) =>
  AttemptTransition.parse({ unit_key: "u", invocation_id: invocation, idempotency_key: key,
    to, at: new Date(now).toISOString(), applied_effects: applied });
const snapshot = (over: Partial<AttemptRecoverySnapshot> = {}): AttemptRecoverySnapshot => ({
  unitKey: "u", idempotencyKey: "key", inputDigest: "inputs", journal: [], lease: null,
  checkpoint: null, ownedInvocations: new Set(), now, ...over,
});

describe("pure attempt recovery decisions", () => {
  it("starts fresh with no history", () => {
    expect(decideAttemptRecovery(snapshot())).toEqual({ action: "restart" });
  });
  it("resumes prepared work under the same identity", () => {
    expect(decideAttemptRecovery(snapshot({ journal: [transition("prepared")] })))
      .toEqual({ action: "resume", invocationId: "old" });
  });
  it.each(["committed", "reconciled"] as const)("does not replay %s work", (to) => {
    expect(decideAttemptRecovery(snapshot({ journal: [transition("prepared"), transition(to)] })))
      .toEqual({ action: "restart" });
  });
  it("requires reconciliation for dispatched work, even under changed inputs", () => {
    expect(decideAttemptRecovery(snapshot({
      idempotencyKey: "different", journal: [transition("dispatched")],
    }))).toMatchObject({ action: "reconcile", invocationId: "old" });
  });
  it("does not forget applied effects when the final entry is failed", () => {
    expect(decideAttemptRecovery(snapshot({
      journal: [transition("applied", "old", "key", ["out.md"]), transition("failed")],
    }))).toMatchObject({ action: "reconcile", invocationId: "old" });
  });
  it.each(["applied", "measured"] as const)("finishes an attempt interrupted at %s instead of rerunning or reconciling it", (to) => {
    // Applied means validated and committed: its effects are known and
    // accepted, so what remains is judgment, not a second worker run.
    const journal = [transition("dispatched", "old", "old-key"), transition("applied", "old", "old-key", ["out.md"]),
      ...(to === "measured" ? [transition("measured", "old", "old-key", ["out.md"])] : [])];
    expect(decideAttemptRecovery(snapshot({ idempotencyKey: "new-key", journal }))).toEqual({
      action: "finalize", invocationId: "old", idempotencyKey: "old-key", appliedEffects: ["out.md"],
    });
  });
  it("reconciles rather than finishes when another abandoned attempt is also uncertain", () => {
    const journal = [transition("dispatched", "older"), transition("applied", "old", "key", ["out.md"])];
    // Names the attempt an operator can settle as not applied; once it is, the
    // applied one is the sole abandoned attempt and is finished.
    expect(decideAttemptRecovery(snapshot({ journal }))).toMatchObject({ action: "reconcile", invocationId: "older" });
    const settled = [...journal, transition("reconciled", "older")];
    expect(decideAttemptRecovery(snapshot({ journal: settled }))).toMatchObject({ action: "finalize", invocationId: "old" });
  });
  it("says so when every abandoned attempt applied effects", () => {
    const journal = [transition("applied", "first", "k1", ["a.md"]), transition("applied", "second", "k2", ["b.md"])];
    expect(decideAttemptRecovery(snapshot({ journal }))).toMatchObject({
      action: "reconcile", detail: expect.stringMatching(/applied effects.*reopen/),
    });
  });
  it("uses injected time to distinguish a live lease from an expired lease", () => {
    const lease = Lease.parse({ unit_key: "u", lease_owner: "foreign@1", generation: 1,
      token: "token", invocation_id: "old", lease_expires_at: new Date(now + 1).toISOString(),
      last_progress_at: new Date(now).toISOString() });
    const input = snapshot({ journal: [transition("dispatched")], lease });
    // A live lease defers reconciliation; the engine must still acquire it
    // before it can execute the returned resume plan.
    expect(decideAttemptRecovery(input).action).toBe("resume");
    expect(decideAttemptRecovery({ ...input, now: now + 1 }).action).toBe("reconcile");
  });
  it("does not mistake another attempt from this process for current ownership", () => {
    const journal = [transition("dispatched")];
    expect(decideAttemptRecovery(snapshot({ journal, ownedInvocations: new Set(["new"]) })).action)
      .toBe("reconcile");
    expect(decideAttemptRecovery(snapshot({ journal, ownedInvocations: new Set(["old"]) })).action)
      .toBe("resume");
  });
  it("does not reuse a checkpoint made against different inputs", () => {
    const checkpoint = CheckpointIndex.parse({ version: 1, generatedAt: new Date(now).toISOString(),
      workflowHash: "workflow", invocation_id: "checkpoint", interrupted: [{
        unitKey: "u", invocation_id: "old", input_digest: "changed", at: new Date(now).toISOString(),
      }] });
    expect(decideAttemptRecovery(snapshot({ journal: [transition("interrupted")], checkpoint })))
      .toEqual({ action: "restart" });
  });
  it("prefers the corroborated checkpoint identity among unfinished attempts", () => {
    const checkpoint = CheckpointIndex.parse({ version: 1, generatedAt: new Date(now).toISOString(),
      workflowHash: "workflow", invocation_id: "checkpoint", interrupted: [{
        unitKey: "u", invocation_id: "first", input_digest: "inputs", at: new Date(now).toISOString(),
      }] });
    expect(decideAttemptRecovery(snapshot({
      journal: [transition("prepared", "first"), transition("prepared", "second")], checkpoint,
    }))).toEqual({ action: "resume", invocationId: "first" });
  });
});
