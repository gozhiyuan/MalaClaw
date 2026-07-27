import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import url from "node:url";
import YAML from "yaml";
import { Manifest } from "../src/lib/schema.js";
import { runFlow } from "../src/lib/workflow/engine.js";
import { ScriptRuntime } from "../src/lib/workflow/runtimes/script.js";
import { clearSchemaCache } from "../src/lib/workflow/json-schema-validator.js";
import { composeWorkflow, defineWorkflow, emitManifestYaml, useModule } from "../src/sdk/index.js";
import { evidenceAudit } from "../examples/modules/evidence-audit/module.js";
import exampleWorkflow from "../examples/workflows/modular-report/workflow.js";

const repoRoot = path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), "..");
const moduleDir = path.join(repoRoot, "examples", "modules", "evidence-audit");

const tempDirs: string[] = [];

/** Materialize a workspace containing the module's scripts and schema, the way
 *  a real project would vendor or install them. */
async function moduleWorkspace(files: Record<string, string>): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "malaclaw-module-"));
  tempDirs.push(dir);

  const scriptsDir = path.join(dir, "scripts", "evidence-audit");
  await fs.mkdir(scriptsDir, { recursive: true });
  for (const file of ["build-ledger.mjs", "audit.mjs", "evidence-audit.schema.json"]) {
    const from = file.endsWith(".json")
      ? path.join(moduleDir, file)
      : path.join(moduleDir, "scripts", file);
    await fs.copyFile(from, path.join(scriptsDir, file));
  }

  for (const [rel, content] of Object.entries(files)) {
    const filePath = path.join(dir, rel);
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, content, "utf-8");
  }
  return dir;
}

afterEach(async () => {
  clearSchemaCache();
  while (tempDirs.length > 0) await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
});

function auditWorkflow(overrides: Record<string, unknown> = {}) {
  return defineWorkflow({
    id: "evidence-example",
    stages: composeWorkflow(useModule(evidenceAudit, {
      as: "evidence",
      config: { scriptsDir: "scripts/evidence-audit", ...overrides } as never,
    })),
  }).workflow;
}

const SOURCES = JSON.stringify({ sources: [{ id: "smith-2024" }, { id: "lee-2023" }] });

describe("evidence-audit reference module", () => {
  it("runs end to end and produces a schema-valid report", async () => {
    const ws = await moduleWorkspace({
      "sources.json": SOURCES,
      "chapters/intro.md": "Intro cites [[smith-2024]] and [[lee-2023]].\n",
    });

    const state = await runFlow({
      workflow: auditWorkflow(),
      workspaceDir: ws,
      runtime: new ScriptRuntime(),
    });

    expect(state.status).toBe("completed");
    expect(state.units.evidence_build_ledger.status).toBe("succeeded");
    expect(state.units.evidence_audit.status).toBe("succeeded");

    const report = JSON.parse(await fs.readFile(path.join(ws, "reports/evidence-audit.json"), "utf-8"));
    expect(report).toMatchObject({ version: 1, citations: 2, supported: 2, support_rate: 1, pass: true });

    // The audit also feeds reports/metrics.json, so `when:`/`stop_when:` work.
    const metrics = JSON.parse(await fs.readFile(path.join(ws, "reports/metrics.json"), "utf-8"));
    expect(metrics).toMatchObject({ claim_support_rate: 1, evidence_audit_pass: 1 });
  });

  it("fails the audit stage when a citation has no known source", async () => {
    const ws = await moduleWorkspace({
      "sources.json": SOURCES,
      "chapters/intro.md": "Intro cites [[smith-2024]] and [[ghost-9999]].\n",
    });

    const state = await runFlow({
      workflow: auditWorkflow(),
      workspaceDir: ws,
      runtime: new ScriptRuntime(),
    });

    expect(state.status).toBe("failed");
    expect(state.units.evidence_audit.status).toBe("failed");

    // The stage's own report records WHY, and the script's stderr is retained
    // in the attempt log — lastError only carries the runtime's exit summary.
    const report = JSON.parse(await fs.readFile(path.join(ws, "reports/evidence-audit.json"), "utf-8"));
    expect(report.pass).toBe(false);
    expect(report.findings).toEqual([
      expect.objectContaining({ code: "unknown_source", message: expect.stringContaining("ghost-9999") }),
    ]);

    const logsDir = path.join(ws, ".malaclaw", "flow", "logs");
    const logs = await Promise.all(
      (await fs.readdir(logsDir)).map((name) => fs.readFile(path.join(logsDir, name), "utf-8")),
    );
    expect(logs.join("\n")).toMatch(/ghost-9999/);
  });

  it("honors a lenient config on the same module", async () => {
    const ws = await moduleWorkspace({
      "sources.json": SOURCES,
      "chapters/intro.md": "Intro cites [[smith-2024]] and [[ghost-9999]].\n",
    });

    // 50% support is acceptable here, so the identical input now passes.
    const state = await runFlow({
      workflow: auditWorkflow({ minimumSupportRate: 0.5, requireExactLocators: false }),
      workspaceDir: ws,
      runtime: new ScriptRuntime(),
    });
    // One unknown source is still a finding, so the script exits non-zero.
    expect(state.units.evidence_audit.status).toBe("failed");

    const report = JSON.parse(await fs.readFile(path.join(ws, "reports/evidence-audit.json"), "utf-8"));
    expect(report.minimum_support_rate).toBe(0.5);
    expect(report.require_exact_locators).toBe(false);
  });

  it("is deterministic across runs", async () => {
    const files = { "sources.json": SOURCES, "chapters/a.md": "[[smith-2024]]\n", "chapters/b.md": "[[lee-2023]]\n" };
    const readLedger = async (ws: string) => {
      await runFlow({ workflow: auditWorkflow(), workspaceDir: ws, runtime: new ScriptRuntime() });
      return fs.readFile(path.join(ws, "evidence/citation-ledger.jsonl"), "utf-8");
    };
    expect(await readLedger(await moduleWorkspace(files)))
      .toBe(await readLedger(await moduleWorkspace(files)));
  });
});

describe("modular-report example workflow", () => {
  it("expands both module instances into distinct namespaced stages", () => {
    expect(exampleWorkflow.workflow.stages.map((s) => s.id)).toEqual([
      "draft_outline",
      "draft_chapters",
      "initial_evidence_build_ledger",
      "initial_evidence_audit",
      "revise",
      "final_evidence_build_ledger",
      "final_evidence_audit",
      "approve_release",
      "publish",
    ]);
  });

  it("gives each instance its own configuration and artifact paths", () => {
    const byId = new Map(exampleWorkflow.workflow.stages.map((s) => [s.id, s]));
    const initial = byId.get("initial_evidence_audit")!;
    const final = byId.get("final_evidence_audit")!;

    expect(initial.outputs).toEqual(["reports/initial-evidence-audit.json"]);
    expect(final.outputs).toEqual(["reports/final-evidence-audit.json"]);

    const argsOf = (stage: typeof initial) => (stage.command as { args: string[] }).args;
    expect(argsOf(initial)).toContain("0.5");
    expect(argsOf(initial)).not.toContain("--require-exact-locators");
    expect(argsOf(final)).toContain("0.9");
    expect(argsOf(final)).toContain("--require-exact-locators");
  });

  it("compiles to a parseable manifest with no semantic errors", () => {
    const yaml = emitManifestYaml(exampleWorkflow, { banner: false });
    const manifest = Manifest.parse(YAML.parse(yaml));
    expect(manifest.workflow?.stages).toHaveLength(9);

    const result = exampleWorkflow.validate(exampleWorkflow.owners());
    expect(result.errors).toEqual([]);
  });

  it("carries the module's structured output contract into the IR", () => {
    const audit = exampleWorkflow.workflow.stages.find((s) => s.id === "final_evidence_audit")!;
    expect(audit.output_contracts).toEqual({
      "reports/final-evidence-audit.json": { schema_ref: "scripts/evidence-audit/evidence-audit.schema.json" },
    });
  });
});
