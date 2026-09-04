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
