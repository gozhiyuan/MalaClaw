import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { WorkflowDef } from "../src/lib/schema.js";
import { runFlow } from "../src/lib/workflow/engine.js";
import { loadFlowState } from "../src/lib/workflow/state.js";
import { ScriptRuntime } from "../src/lib/workflow/runtimes/script.js";
import { readAllVerifications } from "../src/lib/workflow/verifications.js";

/** One run through the whole path a repair actually takes.
 *
 * Every mechanism below has its own unit test, and each of them passed while
 * the path between them was broken: the materializer was never called, the
 * verification request was never answered, and the release stage ran on work
 * nobody had judged. This test is deliberately end to end for that reason —
 * a structured finding becomes an action instance, the instance runs in an
 * isolated workspace, its effects are measured AFTER they land and verified
 * against the request this attempt issued, the contract is accepted, and only
 * then does the release stage run. */

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await fs.rm(dirs.pop()!, { recursive: true, force: true });
});

const EVALUATOR = "e".repeat(64);
const VERIFIER = "f".repeat(64);
const REPAIRED = "coverage raised [marker:m1]";

/** Stands in for a domain layer: reads the kernel's request, resolves the
 * finding it names, and compiles the contract that finding implies. */
const MATERIALIZER = `
const fs = require("fs");
const args = process.argv;
const request = JSON.parse(fs.readFileSync(args[args.indexOf("--request") + 1], "utf-8"));
const findings = JSON.parse(fs.readFileSync("reviews/structured-findings.json", "utf-8")).findings;
const named = findings.filter((f) => request.finding_ids.includes(f.id));
if (named.length === 0) throw new Error("no structured finding for " + request.finding_ids.join(","));
fs.mkdirSync("repair/" + request.action_id, { recursive: true });
fs.writeFileSync("repair/" + request.action_id + "/packet.md", "Repair " + named.map((f) => f.id).join(", "));
fs.writeFileSync(args[args.indexOf("--output") + 1], JSON.stringify({
  version: 1, kind: "action_instance", from_template: "repair",
  action_id: request.action_id, findings: named.map((f) => f.id), scope_key: "",
  // Narrowed to the artifact the finding names, plus the report this
  // capability writes on every dispatch — and everything the engine says this
  // unit is REQUIRED to read, because the read set is what the isolated
  // workspace is built from.
  reads: ["src/a.ts", ...request.required_inputs],
  owns: ["src/a.ts", "reports/repair.md"], writes: ["src/a.ts", "reports/repair.md"],
  packet_path: "repair/" + request.action_id + "/packet.md",
  acceptance: [
    { kind: "metric", metric: "coverage", scope_key: "", operator: "at_least",
      target: 0.9, tolerance: 1e-6, direction: "maximize" },
    { kind: "verification", verification_id: "markers_present", scope_key: "", expect_pass: true },
  ],
  must_preserve: [], deferred_invariants: [], strategy_key: ["template", "finding_ids"],
}));
`;

/** Stands in for the domain's verifier: answers the request the kernel issued,
 * echoing its id and input digest so the answer is bound to this attempt. */
const VERIFIER_CMD = `
const fs = require("fs");
const args = process.argv;
const requests = JSON.parse(fs.readFileSync(args[args.indexOf("--request") + 1], "utf-8")).requests;
const body = fs.readFileSync("src/a.ts", "utf-8");
fs.writeFileSync(args[args.indexOf("--output") + 1], JSON.stringify({
  version: 1,
  results: requests.map((request) => ({
    verification_id: request.verification_id,
    scope_key: request.scope_key,
    request_id: request.request_id,
    status: body.includes("[marker:m1]") ? "passed" : "failed",
    input_digest: request.input_digest,
    verifier_digest: "${VERIFIER}",
    diagnostic: body.includes("[marker:m1]") ? "every marker resolves" : "no marker in src/a.ts",
  })),
}));
`;

const MEASUREMENT = (
  `const fs=require("fs");` +
  `const done=fs.readFileSync("src/a.ts","utf-8").includes("coverage raised");` +
  `fs.mkdirSync("reports",{recursive:true});` +
  `fs.writeFileSync("reports/m.json",JSON.stringify({version:1,measurements:[` +
  `{metric:"coverage",scope_key:"",status:"measured",value:done?0.95:0.4,` +
  `evaluator:"e",evaluator_digest:"${EVALUATOR}",input_digest:"${"b".repeat(64)}",` +
  `measurement_kind:"script"}]}))`
);

async function workspace(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "malaclaw-e2e-"));
  dirs.push(dir);
  await fs.mkdir(path.join(dir, "src"), { recursive: true });
  await fs.mkdir(path.join(dir, "reviews"), { recursive: true });
  await fs.mkdir(path.join(dir, "bin"), { recursive: true });
  await fs.writeFile(path.join(dir, "src", "a.ts"), "export const a = 1;\n", "utf-8");
  await fs.writeFile(path.join(dir, "bin", "materialize.js"), MATERIALIZER, "utf-8");
  await fs.writeFile(path.join(dir, "bin", "verify.js"), VERIFIER_CMD, "utf-8");
  // The plan the KERNEL reads carries an id, a severity and a summary — it has
  // no registry and no way to represent a structured finding.
  await fs.writeFile(path.join(dir, "reviews", "findings.json"), JSON.stringify({
    version: 1,
    findings: [{ id: "f1", severity: "major", summary: "coverage is low" }],
    actions: [{ id: "a1", tool: "repair", finding_ids: ["f1"], rationale: "raise coverage" }],
  }), "utf-8");
  // The structured finding lives on the DOMAIN side: the gate that failed, the
  // artifact it names, the effect required. The kernel passes only the id, and
  // the materializer resolves it — which is the split this whole protocol is
  // built around.
  await fs.writeFile(path.join(dir, "reviews", "structured-findings.json"), JSON.stringify({
    version: 1,
    findings: [{
      id: "f1", gate_id: "markers_present", severity: "major",
      artifact: { path: "src/a.ts", kind: "module" },
      required_effect: "raise_coverage", acceptance_metric: "coverage",
    }],
  }), "utf-8");
  return dir;
}

function workflow(dir: string): WorkflowDef {
  const node = process.execPath;
  return WorkflowDef.parse({
    ir_version: 2,
    verifiers: ["markers_present"],
    verifier_command: { cmd: node, args: [path.join(dir, "bin", "verify.js")] },
    tool_catalog: [{
      id: "repair", owner: "eng", kind: "mutation", runtime: "script",
      // The TEMPLATE envelope: the most this capability may ever touch. The
      // instance narrows it.
      reads: ["src/**"], writes: ["src/**"], owns: ["src/**", "reports/repair.md"],
      outputs: ["src/a.ts", "reports/repair.md"],
      evaluate_with: ["measure"],
      command: { cmd: node, args: ["-e",
        `require('fs').writeFileSync('src/a.ts','${REPAIRED}');` +
        `require('fs').mkdirSync('reports',{recursive:true});` +
        `require('fs').writeFileSync('reports/repair.md','repaired src/a.ts')`] },
    }],
    stages: [
      {
        type: "action_dispatch", id: "improve", owner: "pm",
        plan_path: "reviews/findings.json",
        materializer: { cmd: node, args: [path.join(dir, "bin", "materialize.js")] },
      },
      {
        id: "measure", owner: "ci", kind: "measurement", runtime: "script",
        reads: ["src/**"], writes_observations: ["coverage"], outputs: ["reports/m.json"],
        command: { cmd: node, args: ["-e", MEASUREMENT] },
      },
      {
        // The release: it must not run on work nobody judged, so it reads the
        // repaired artifact and is ordered after the dispatch that produced it.
        id: "release", owner: "pm", runtime: "script",
        inputs: ["src/a.ts"], owns: ["dist/**"], writes: ["dist/release.txt"],
        outputs: ["dist/release.txt"], reads: ["src/a.ts"],
        command: { cmd: node, args: ["-e",
          `const fs=require('fs');` +
          `fs.mkdirSync('dist',{recursive:true});` +
          `fs.writeFileSync('dist/release.txt', fs.readFileSync('src/a.ts','utf-8'))`] },
      },
    ],
  });
}

describe("a repair from finding to release", () => {
  it("materializes, repairs in isolation, measures, verifies, accepts, and releases", async () => {
    const dir = await workspace();
    await runFlow({ workflow: workflow(dir), workspaceDir: dir, runtime: new ScriptRuntime() });
    const state = (await loadFlowState(dir))!;
    const key = "improve.repair[a1]";
    const unit = state.units[key]!;

    // 1. The finding became an instance: the domain compiled the contract, and
    //    the envelope is the instance's, not the template's.
    const instance = JSON.parse(await fs.readFile(path.join(dir, "repair", "a1", "instance.json"), "utf-8"));
    expect(instance.findings).toEqual(["f1"]);
    expect(instance.owns).toEqual(["src/a.ts", "reports/repair.md"]);

    // 2. The repair ran, and what it changed is what the kernel committed.
    expect(unit.committedEffects?.sort()).toEqual(["reports/repair.md", "src/a.ts"]);
    expect(await fs.readFile(path.join(dir, "src", "a.ts"), "utf-8")).toBe(REPAIRED);

    // 3. Measured AFTER the effects landed: the value describes the repair,
    //    not the workspace it started from.
    expect(state.units.measure?.observedValues?.["coverage "]).toBe(0.95);

    // 4. Verified against the request THIS attempt issued.
    const issued = unit.verificationRequests?.["verification:markers_present:"];
    expect(issued, "no verification request was issued").toBeTruthy();
    const answers = await readAllVerifications(dir, ".malaclaw/observations");
    const answer = answers.find((record) => record.request_id === issued!.request_id);
    expect(answer?.status, "the request this attempt issued was never answered").toBe("passed");
    expect(answer?.input_digest).toBe(issued!.input_digest);

    // 5. Both halves of the contract were met, so the objective was ACCEPTED —
    //    which is a different claim from "the command exited zero".
    expect(unit.executionOutcome).toBe("completed");
    expect(unit.contractOutcome).toBe("accepted");

    // 6. Only then does the release run, on the repaired bytes.
    expect(state.units.release?.status).toBe("succeeded");
    expect(await fs.readFile(path.join(dir, "dist", "release.txt"), "utf-8")).toBe(REPAIRED);
    expect(state.status).toBe("completed");
  }, 120_000);

  it("does not release when the verification the contract names comes back failed", async () => {
    const dir = await workspace();
    const wf = workflow(dir);
    // The repair writes prose without the marker: the metric still moves, so
    // this is precisely the case a metric-only contract would have accepted.
    const catalog = wf.tool_catalog.map((action) => ({
      ...action,
      command: { cmd: process.execPath, args: ["-e",
        `require('fs').writeFileSync('src/a.ts','coverage raised without a marker');` +
        `require('fs').mkdirSync('reports',{recursive:true});` +
        `require('fs').writeFileSync('reports/repair.md','repaired src/a.ts')`] },
    }));
    await runFlow({
      workflow: WorkflowDef.parse({ ...wf, tool_catalog: catalog }),
      workspaceDir: dir, runtime: new ScriptRuntime(),
    }).catch(() => {});
    const state = (await loadFlowState(dir))!;
    const unit = state.units["improve.repair[a1]"]!;
    expect(unit.contractOutcome).not.toBe("accepted");
    expect(state.units.release?.status).not.toBe("succeeded");
  }, 120_000);
});
