import { describe, it, expect, afterEach, vi } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { runScaffold, SCAFFOLD_KINDS } from "../src/commands/scaffold.js";

const tempDirs: string[] = [];
async function tempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "malaclaw-scaffold-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
});

describe("malaclaw scaffold", () => {
  it("generates a workflow that defaults to dry-run", async () => {
    const dir = await tempDir();
    const result = await runScaffold("workflow", "repo-report", { dir, quiet: true });

    expect(result.files.map((f) => path.basename(f))).toEqual(["repo-report.workflow.ts"]);
    const source = await fs.readFile(result.files[0], "utf-8");

    // The safety property: freshly generated code cannot spend model budget.
    expect(source).toMatch(/runtime_policy:\s*\{\s*primary:\s*"dry-run"/s);
    expect(source).toMatch(/id: "repo-report"/);
    expect(source).toMatch(/name: "Repo Report"/);
    expect(source).toMatch(/packs: \["dev-company"\]/);
    expect(source).toMatch(/from "malaclaw\/sdk"/);
  });

  it("substitutes every placeholder in the module template", async () => {
    const dir = await tempDir();
    const result = await runScaffold("module", "citation-audit", { dir, quiet: true });
    const source = await fs.readFile(result.files[0], "utf-8");

    expect(source).toMatch(/export const citationAuditConfig = z\.object/);
    expect(source).toMatch(/export type CitationAuditConfig/);
    expect(source).toMatch(/export const citationAudit = defineModule/);
    expect(source).toMatch(/id: "citation-audit"/);
    expect(source).toMatch(/as: "citation_audit"/);
    // No placeholder may survive.
    expect(source).not.toMatch(/\{\{(name|Name|nameCamel|NameCamel|nameSnake)\}\}/);
  });

  it("generates a validator honoring the subprocess contract", async () => {
    const dir = await tempDir();
    const result = await runScaffold("validator", "no-todos", { dir, quiet: true });
    const source = await fs.readFile(result.files[0], "utf-8");

    expect(source).toMatch(/MALACLAW_VALIDATOR_OUTPUTS/);
    expect(source).toMatch(/process\.exit\(1\)/);
    expect(source).not.toMatch(/\{\{(name|Name)\}\}/);
  });

  it("generates a Python module with a bounded workspace protocol", async () => {
    const dir = await tempDir();
    const result = await runScaffold("python-module", "spectral-fit", { dir, quiet: true });
    expect(result.files.map((file) => path.basename(file))).toEqual(["spectral_fit_adapter.py", "README.md"]);
    const source = await fs.readFile(result.files[0], "utf-8");
    expect(source).toMatch(/class Request\(BaseModel\)/);
    expect(source).toMatch(/class Response\(BaseModel\)/);
    expect(source).toMatch(/artifact_dir must be workspace-relative/);
    expect(source).toMatch(/model_dump_json/);
  });

  it("generated validator passes and fails against real artifacts", async () => {
    const dir = await tempDir();
    const { files } = await runScaffold("validator", "no-todos", { dir, quiet: true });
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    const run = promisify(execFile);

    await fs.writeFile(path.join(dir, "plan.md"), "# Plan\nAll done.\n", "utf-8");
    const env = { ...process.env, MALACLAW_WORKSPACE: dir, MALACLAW_VALIDATOR_OUTPUTS: JSON.stringify(["plan.md"]) };
    await expect(run("node", [files[0]], { env })).resolves.toBeTruthy();

    await fs.writeFile(path.join(dir, "plan.md"), "# Plan\nTODO: finish\n", "utf-8");
    await expect(run("node", [files[0]], { env })).rejects.toMatchObject({ code: 1 });
  });

  it("keeps literal foreach templates intact", async () => {
    // The renderer must only replace its own known keys, or a generated
    // workflow could not contain {{item.id}} output paths.
    const dir = await tempDir();
    const { files } = await runScaffold("validator", "x-check", { dir, quiet: true });
    expect(await fs.readFile(files[0], "utf-8")).toMatch(/\{\{item\}\} templates/);
  });

  it("refuses to overwrite without --force, and overwrites with it", async () => {
    const dir = await tempDir();
    await runScaffold("workflow", "dup", { dir, quiet: true });
    await expect(runScaffold("workflow", "dup", { dir, quiet: true }))
      .rejects.toThrow(/already exists.*--force/s);
    await expect(runScaffold("workflow", "dup", { dir, quiet: true, force: true })).resolves.toBeTruthy();
  });

  it("rejects an unknown kind and an unsafe name", async () => {
    const dir = await tempDir();
    await expect(runScaffold("crew", "x", { dir, quiet: true }))
      .rejects.toThrow(/Unknown scaffold kind "crew"/);
    await expect(runScaffold("workflow", "Bad_Name", { dir, quiet: true }))
      .rejects.toThrow(/must be lowercase alphanumeric/);
  });

  it("writes files and nothing else — no flow state, no secrets", async () => {
    const dir = await tempDir();
    await runScaffold("workflow", "clean", { dir, quiet: true });
    expect(await fs.readdir(dir)).toEqual(["clean.workflow.ts"]);
    const source = await fs.readFile(path.join(dir, "clean.workflow.ts"), "utf-8");
    expect(source).not.toMatch(/api[_-]?key|secret|token|password/i);
  });

  it("prints next steps unless quiet", async () => {
    const dir = await tempDir();
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => { lines.push(args.join(" ")); });
    await runScaffold("workflow", "loud", { dir });
    const output = lines.join("\n");
    expect(output).toMatch(/created /);
    expect(output).toMatch(/malaclaw compile/);
    expect(output).toMatch(/malaclaw flow run --runtime dry-run/);
  });

  it("exposes exactly the documented kinds", () => {
    expect([...SCAFFOLD_KINDS]).toEqual(["workflow", "module", "validator", "python-module"]);
  });
});
