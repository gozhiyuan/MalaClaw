import { describe, it, expect } from "vitest";
import fs from "node:fs/promises";
import path from "node:path";
import url from "node:url";
import YAML from "yaml";
import { Manifest, WorkflowDef, type WorkflowStage } from "../src/lib/schema.js";
import { assertSupportedIrVersion, IrVersionError, validateWorkflowSemantics } from "../src/lib/workflow/validate.js";
import { workflowHash } from "../src/lib/workflow/state.js";
import { findCapabilityMismatches } from "../src/lib/workflow/engine.js";

const repoRoot = path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), "..");
const fixtureDir = path.join(repoRoot, "tests", "fixtures", "workflows");

async function loadFixture(name: string): Promise<Manifest> {
  const raw = await fs.readFile(path.join(fixtureDir, `${name}.yaml`), "utf-8");
  return Manifest.parse(YAML.parse(raw));
}

/** Every owner the manifest references, so semantic validation can be run
 *  without standing up a real pack/team resolution. */
function declaredOwners(workflow: WorkflowDef): Set<string> {
  const owners = new Set<string>();
  const visit = (stage: WorkflowStage): void => {
    if ("owner" in stage) owners.add(stage.owner);
    if ("steps" in stage) for (const step of stage.steps) owners.add(step.owner);
    if ("stages" in stage) for (const child of stage.stages) visit(child);
  };
  for (const stage of workflow.stages) visit(stage);
  for (const action of workflow.tool_catalog) owners.add(action.owner);
  return owners;
}

function stageKinds(workflow: WorkflowDef): Set<string> {
  const kinds = new Set<string>();
  const visit = (stage: WorkflowStage): void => {
    kinds.add(stage.type ?? "stage");
    if ("stages" in stage) for (const child of stage.stages) visit(child);
  };
  for (const stage of workflow.stages) visit(stage);
  return kinds;
}

describe("IR v1 migration", () => {
  it("rejects a manifest that predates ir_version, with a message saying what to do", async () => {
    const raw = YAML.parse(await fs.readFile(path.join(fixtureDir, "legacy-v1.yaml"), "utf-8"));
    // Guard the premise: if someone adds ir_version to the v1 fixture, this
    // test silently stops proving the migration is enforced.
    expect(raw.workflow.ir_version).toBeUndefined();

    // It used to parse and default to 1. Under v2 it must fail loudly, because
    // running it would execute a manifest with no effect declarations as though
    // it had declared none on purpose.
    expect(() => assertSupportedIrVersion(raw.workflow)).toThrow(IrVersionError);
    expect(() => assertSupportedIrVersion(raw.workflow)).toThrow(/recompile/i);
  });

  it("accepts the v2 corpus that carries the same coverage forward", async () => {
    const manifest = await loadFixture("ir-v2-corpus");
    expect(manifest.workflow).toBeDefined();
    expect(manifest.workflow!.ir_version).toBe(2);
    expect(manifest.workflow!.stages.length).toBeGreaterThan(0);
  });

  it("covers every stage kind the engine supports", async () => {
    const manifest = await loadFixture("ir-v2-corpus");
    expect(stageKinds(manifest.workflow!)).toEqual(
      new Set(["stage", "foreach", "loop", "action_dispatch"]),
    );
    // remote-job is a runtime, not a stage type — assert it separately.
    const runtimes = manifest.workflow!.stages.flatMap((s) => ("runtime" in s && s.runtime ? [s.runtime] : []));
    expect(runtimes).toContain("remote-job");
  });

  it("passes semantic validation with no errors and no warnings", async () => {
    const manifest = await loadFixture("ir-v2-corpus");
    const workflow = manifest.workflow!;
    const result = validateWorkflowSemantics(workflow, declaredOwners(workflow));
    expect(result.errors).toEqual([]);
    // Warnings are informational, but a curated fixture should be clean so a
    // NEW warning introduced by a schema change is visible immediately.
    expect(result.warnings).toEqual([]);
  });

  it("keeps the default-applied IR byte-stable", async () => {
    const manifest = await loadFixture("ir-v2-corpus");
    const expected = JSON.parse(
      await fs.readFile(path.join(fixtureDir, "ir-v2-corpus.expected.json"), "utf-8"),
    );
    // A diff here means a schema default changed for manifests already in the
    // wild. That may be intentional — but it must be an explicit fixture
    // update plus an ir_version decision, never a silent behavior change.
    expect(manifest).toEqual(expected);
  });

  it("produces a stable workflow hash across reparses", async () => {
    const a = await loadFixture("ir-v2-corpus");
    const b = await loadFixture("ir-v2-corpus");
    expect(workflowHash(a.workflow!)).toBe(workflowHash(b.workflow!));
  });

  it("passes dry-run capability preflight", async () => {
    const manifest = await loadFixture("ir-v2-corpus");
    // The remote-job stage declares its own runtime, so the flow-level runtime
    // only has to satisfy the remaining stages.
    expect(findCapabilityMismatches(manifest.workflow!, "dry-run")).toEqual([]);
  });

  it("re-parses its own default-applied output idempotently", async () => {
    const manifest = await loadFixture("ir-v2-corpus");
    // Parsing an already-defaulted manifest must be a fixed point; otherwise
    // round-tripping through the SDK/emitter would drift.
    expect(Manifest.parse(JSON.parse(JSON.stringify(manifest)))).toEqual(manifest);
  });
});
