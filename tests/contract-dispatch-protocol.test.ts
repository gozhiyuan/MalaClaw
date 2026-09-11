import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { WorkflowDef } from "../src/lib/schema.js";
import {
  PreDispatchVerdict, CostEstimate, readVerdict,
  parseActionInstance, parseMaterializationResult, affordable, runMaterializer,
} from "../src/lib/workflow/dispatch-protocol.js";

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await fs.rm(dirs.pop()!, { recursive: true, force: true });
});
async function workspace(files: Record<string, unknown>): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "malaclaw-dispatch-"));
  dirs.push(dir);
  for (const [rel, body] of Object.entries(files)) {
    await fs.mkdir(path.join(dir, path.dirname(rel)), { recursive: true });
    await fs.writeFile(path.join(dir, rel), JSON.stringify(body), "utf-8");
  }
  return dir;
}
const validInstanceRequest = {
  version: 1, kind: "action_instance", from_template: "revise_sections", action_id: "a1",
  findings: ["f1"], scope_key: "", reads: [], owns: ["chapters/a.md"], writes: ["chapters/a.md"],
  acceptance: [{ kind: "metric", metric: "m", scope_key: "", operator: "at_least",
                 target: 1, tolerance: 0, direction: "maximize" }],
  must_preserve: [], strategy_key: ["template"],
};

describe("dispatch protocol", () => {
  it("lets a dispatch stage declare a materializer command", () => {
    const wf = WorkflowDef.parse({
      ir_version: 2,
      stages: [{
        type: "action_dispatch", id: "improve", owner: "pm", plan_path: "reviews/findings.json",
        materializer: { cmd: "longwrite", args: ["research", "materialize-action", "."] },
        verdict_inputs: ["reports/reachability-verdict.json"],
      }],
    });
    const stage = wf.stages[0] as { materializer: { cmd: string }; verdict_inputs: string[] };
    expect(stage.materializer.cmd).toBe("longwrite");
    expect(stage.verdict_inputs).toEqual(["reports/reachability-verdict.json"]);
  });

  it("parses a pre-dispatch verdict of named objectives", async () => {
    const dir = await workspace({ "reports/reachability-verdict.json": {
      version: 1, unreachable: [{ objective: "landmark_coverage ", detail: "only 3 of 12" }],
    } });
    const verdict = await readVerdict(dir, "reports/reachability-verdict.json");
    expect(verdict.unreachable[0].objective).toBe("landmark_coverage ");
  });

  it("carries objectives whose producer could not classify the failure", () => {
    // A failed check with no routable finding still needs a next step; the
    // verdict is how it reaches diagnosis instead of stalling the round.
    expect(PreDispatchVerdict.safeParse({
      version: 1, unreachable: [],
      requires_diagnosis: [{ objective: "latex_build ", detail: "unclassified compiler error" }],
    }).success).toBe(true);
  });

  it("knows nothing about what an objective means", () => {
    // The kernel reads a name and a detail string; the domain decides both.
    expect(PreDispatchVerdict.safeParse({
      version: 1, unreachable: [{ objective: "anything at all", detail: "" }],
    }).success).toBe(true);
  });

  /** A real script file, because `node -e` claims the appended --request and
   * --output flags as its own options. A materializer is an ordinary command
   * receiving ordinary arguments. */
  async function materializer(dir: string, body: string): Promise<{ materializer: { cmd: string; args: string[] } }> {
    const script = path.join(dir, "materializer.cjs");
    await fs.writeFile(script, body, "utf-8");
    return { materializer: { cmd: "node", args: [script] } };
  }

  it("passes an explicit request and output path to the materializer", async () => {
    const dir = await workspace({});
    // Round-tripping request to output proves the transport, not just the field.
    const stage = await materializer(dir, `
      const fs = require("node:fs");
      const a = process.argv;
      fs.writeFileSync(a[a.indexOf("--output") + 1], fs.readFileSync(a[a.indexOf("--request") + 1]));
    `);
    const instance = await runMaterializer(dir, stage as never, validInstanceRequest);
    expect(instance.action_id).toBe("a1");
  });

  it("fails the dispatch when the materializer writes no output", async () => {
    const dir = await workspace({});
    const stage = await materializer(dir, "process.exit(0);");
    await expect(runMaterializer(dir, stage as never, validInstanceRequest))
      .rejects.toThrow(/output/i);
  });

  it("fails the dispatch when the materializer exits non-zero", async () => {
    const dir = await workspace({});
    const stage = await materializer(dir, "process.exit(3);");
    await expect(runMaterializer(dir, stage as never, validInstanceRequest)).rejects.toThrow(/code 3/);
  });

  it("parses either arm of a materialization result", () => {
    // A domain materializer may legitimately answer "this needs an operator",
    // and the dispatcher must be able to parse that answer.
    expect(parseMaterializationResult({
      version: 1, kind: "operator_required", action_id: "a1", findings: ["f1"], target: "pdflatex",
      question: "Install a LaTeX distribution providing pdflatex, or disable the PDF build.",
    }).kind).toBe("operator_required");
  });

  it("rejects an operator blocker with no question", () => {
    expect(() => parseMaterializationResult({
      version: 1, kind: "operator_required", action_id: "a1", findings: ["f1"], target: "pdflatex",
    })).toThrow(/question/);
  });

  it("parses a materialized action instance", () => {
    expect(parseActionInstance(validInstanceRequest).action_id).toBe("a1");
  });

  it("rejects an instance whose writes escape its own envelope", () => {
    expect(() => parseActionInstance({
      ...validInstanceRequest, owns: ["chapters/section-03.md"], writes: ["chapters/section-99.md"],
    })).toThrow(/outside its owns envelope/);
  });

  it("rejects an instance with no acceptance", () => {
    // A materialized repair with no measurable objective is the failure this
    // whole program removes.
    expect(() => parseActionInstance({ ...validInstanceRequest, acceptance: [] })).toThrow(/acceptance/);
  });

  it("compares a cost estimate against limits in the same units", () => {
    // budget_usd and token counts cannot bound a projection expressed in model
    // calls and renders; RunLimits gains ceilings in the probe's own units.
    const wf = WorkflowDef.parse({
      ir_version: 2, run_limits: { max_model_calls: 4, max_renders: 0 },
      stages: [{ id: "a", owner: "x" }],
    });
    expect(CostEstimate.safeParse({ version: 1, model_calls: 5, renders: 1 }).success).toBe(true);
    expect(affordable({ model_calls: 5, renders: 1 }, wf.run_limits!)).toBe(false);
    expect(affordable({ model_calls: 3, renders: 0 }, wf.run_limits!)).toBe(true);
  });

  it("charges an estimate against what the run has already spent", () => {
    const limits = { max_model_calls: 10, max_renders: 4 };
    // Individually affordable, and affordable again, and again — which is how
    // ten rounds of three calls each spent thirty against a ceiling of ten
    // while every single check passed.
    expect(affordable({ model_calls: 3, renders: 1 }, limits, { model_calls: 0, renders: 0 })).toBe(true);
    expect(affordable({ model_calls: 3, renders: 1 }, limits, { model_calls: 6, renders: 2 })).toBe(true);
    expect(affordable({ model_calls: 3, renders: 1 }, limits, { model_calls: 9, renders: 3 })).toBe(false);
    // The renders ceiling binds independently of the calls ceiling.
    expect(affordable({ model_calls: 1, renders: 2 }, limits, { model_calls: 0, renders: 3 })).toBe(false);
    // Omitting consumption keeps the old meaning, so a caller that has nothing
    // to report is not charged for a run it never made.
    expect(affordable({ model_calls: 10, renders: 4 }, limits)).toBe(true);
  });

  it("treats an absent limit as unbounded rather than zero", () => {
    const wf = WorkflowDef.parse({ ir_version: 2, run_limits: {}, stages: [{ id: "a", owner: "x" }] });
    expect(affordable({ model_calls: 99, renders: 9 }, wf.run_limits!)).toBe(true);
  });

  it("declares a diagnosis transition target on the dispatch stage", () => {
    const wf = WorkflowDef.parse({
      ir_version: 2,
      stages: [
        { id: "diagnose_objective", owner: "pm" },
        { type: "action_dispatch", id: "improve", owner: "pm", plan_path: "p.json",
          materializer: { cmd: "longwrite", args: ["x"] }, on_diagnose: "diagnose_objective" },
      ],
    });
    expect((wf.stages[1] as { on_diagnose: string }).on_diagnose).toBe("diagnose_objective");
  });

  it("rejects a diagnosis target that is not a declared stage", () => {
    expect(() => WorkflowDef.parse({
      ir_version: 2,
      stages: [{ type: "action_dispatch", id: "improve", owner: "pm", plan_path: "p.json",
        materializer: { cmd: "longwrite", args: ["x"] }, on_diagnose: "nowhere" }],
    })).toThrow(/on_diagnose/);
  });
});
