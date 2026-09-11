import { describe, it, expect } from "vitest";
import { WorkflowDef } from "../src/lib/schema.js";
import { validateWorkflowSemantics } from "../src/lib/workflow/validate.js";

/** A unit that promises artifacts and declares no effects.
 *
 * The engine decides isolation from `kind`, `owns` and `writes` alone. A unit
 * with none of them runs directly in the canonical workspace: no isolated copy,
 * no diff validation, and no way to notice a write it never declared — while
 * its own `outputs` say it changes the workspace. The two statements cannot
 * both be true, and the kernel believes the quieter one. */

function workflow(extra: Record<string, unknown> = {}): WorkflowDef {
  return WorkflowDef.parse({
    ir_version: 2,
    ...extra,
    stages: [
      { id: "plain", owner: "eng", outputs: ["reports/plain.md"] },
      { id: "declared", owner: "eng", kind: "mutation", owns: ["reports/**"],
        writes: ["reports/declared.md"], outputs: ["reports/declared.md"],
        corrective_capability: "operator" },
      { id: "templated", owner: "eng", outputs: ["items/{{item.id}}.md"] },
    ],
  });
}

const owners = new Set(["eng"]);

describe("units that produce artifacts without declaring they do", () => {
  it("names every one of them, and only them", () => {
    const result = validateWorkflowSemantics(workflow(), owners);
    const flagged = result.underspecified;
    expect(flagged).toHaveLength(1);
    expect(flagged[0]).toContain('"plain"');
    // A declared unit is already isolated, and a templated output is resolved
    // per item by the engine — an envelope written in `{{item.id}}` syntax
    // would match nothing the item actually writes.
    expect(flagged[0]).not.toContain('"declared"');
    expect(flagged[0]).not.toContain('"templated"');
    expect(result.errors).toEqual([]);
    // Its own channel, not the general warnings: this is a migration measure
    // that is expected to be non-empty for a workflow midway through declaring
    // its envelopes, and mixing it in would drown the warnings that mean
    // something is wrong right now.
    expect(result.warnings.some((w) => w.includes("runs unisolated"))).toBe(false);
  });

  it("refuses to run them once a workflow says it has finished migrating", () => {
    // The switch is what makes the migration finishable. A permanent warning is
    // one everybody learns to scroll past; an error a workflow opts into once
    // is a guarantee it cannot silently regress from.
    const result = validateWorkflowSemantics(workflow({ require_declared_effects: true }), owners);
    expect(result.errors.some((e) => e.includes("runs unisolated"))).toBe(true);
  });
});
