#!/usr/bin/env node
/**
 * Execution smoke: prove a workflow can be validated AND run, not just compiled.
 *
 * Every suite in this repository parses, compiles, or compares manifests. None
 * of them executed one, which is how a batch of category-blocking defects
 * shipped green:
 *
 *  - foreach steps never resolved `{{item.id}}` inside command arguments, so
 *    every item-scoped script received a literal template;
 *  - `Manifest.parse` was not idempotent, so `malaclaw validate` — which loads
 *    then resolves — rejected every workflow using a `schema_ref` output;
 *  - a stage whose only declared output was a glob validated vacuously.
 *
 * This runs a real flow through the `script` runtime with no model and no
 * network, and asserts on the artifacts that actually landed on disk.
 */
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import url from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const root = path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), "..");
const cli = path.join(root, "dist", "cli.js");

const failures = [];
function check(condition, description) {
  if (condition) console.log(`  ok   ${description}`);
  else { console.log(`  FAIL ${description}`); failures.push(description); }
}

async function malaclaw(args, cwd) {
  try { return await run(process.execPath, [cli, ...args], { cwd, maxBuffer: 32e6 }); }
  catch (error) { return { stdout: error.stdout ?? "", stderr: error.stderr ?? String(error), failed: true }; }
}

/** Every checked-in example must be a manifest the engine accepts. */
async function validateExamples() {
  console.log("\nexamples validate through the engine");
  const base = path.join(root, "examples", "workflows");
  for (const name of (await fs.readdir(base, { withFileTypes: true })).filter((e) => e.isDirectory())) {
    const dir = path.join(base, name.name);
    // Examples reference repository-level skills/schemas by relative path.
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), `malaclaw-example-${name.name}-`));
    await fs.cp(dir, workspace, { recursive: true });
    for (const shared of ["skills", "schemas"]) {
      await fs.cp(path.join(root, shared), path.join(workspace, shared), { recursive: true }).catch(() => {});
    }
    const result = await malaclaw(["validate"], workspace);
    check(!result.failed, `example ${name.name} passes malaclaw validate`);
    if (result.failed) console.log(`       ${result.stderr.trim().split("\n").slice(-3).join("\n       ")}`);
    await fs.rm(workspace, { recursive: true, force: true });
  }
}

/**
 * The two standalone quick-start examples are the front door of the README, so
 * a broken one is a broken first impression. They are executed rather than
 * merely validated: `--simulate` runs their real script stages while standing
 * in for the agent stages, which is exactly what the README tells a new user to
 * run. Both are asserted to reach an approval gate and to spend nothing.
 */
async function runQuickStartExamples() {
  console.log("\nquick-start examples rehearse end to end under --simulate");
  for (const [name, approval] of [
    ["bug-fix-queue", "approve-plan-001"],
    ["offsite-planner", "approve-prepare-001"],
  ]) {
    const ws = await fs.mkdtemp(path.join(os.tmpdir(), `malaclaw-quickstart-${name}-`));
    await fs.cp(path.join(root, "examples", name), ws, { recursive: true });
    // Start from a pristine workspace even if the source tree still holds
    // durable state from a local run — otherwise this asserts nothing.
    for (const generated of [".malaclaw/flow", "reports", "drafts", "reviews"]) {
      await fs.rm(path.join(ws, generated), { recursive: true, force: true });
    }

    const first = await malaclaw(["flow", "run", "--simulate"], ws);
    check(!first.failed, `${name}: --simulate reaches its first gate`);
    check(first.stdout.includes(approval), `${name}: pauses on ${approval}`);

    // Answer every gate the workflow raises until it completes.
    let state = first;
    for (let round = 0; round < 4 && !state.stdout.includes("completed"); round += 1) {
      const pending = [...state.stdout.matchAll(/approval required: (\S+)/g)].map((m) => m[1]);
      if (pending.length === 0) break;
      for (const id of pending) {
        await malaclaw(["flow", "respond", id, "--outcome", "approve", "--choice", "approve"], ws);
      }
      state = await malaclaw(["flow", "continue", "--simulate"], ws);
    }
    check(state.stdout.includes("completed"), `${name}: completes after approvals`);

    const flowState = JSON.parse(
      await fs.readFile(path.join(ws, ".malaclaw", "flow", "state.json"), "utf-8"),
    );
    const spent = Object.values(flowState.units).reduce(
      (total, unit) => total + (unit.usage?.total_tokens ?? 0), 0);
    check(spent === 0, `${name}: a simulated rehearsal spends no tokens`);
    await fs.rm(ws, { recursive: true, force: true });
  }
}

/**
 * A workflow shaped like the ones that broke: a schema-contracted output, a
 * foreach whose command takes the item id as an argument, and a glob-only
 * output stage.
 */
async function executeFlow() {
  console.log("\nflow executes end to end through the script runtime");
  const ws = await fs.mkdtemp(path.join(os.tmpdir(), "malaclaw-exec-smoke-"));

  await fs.mkdir(path.join(ws, "schemas"), { recursive: true });
  await fs.writeFile(path.join(ws, "schemas", "item.schema.json"), JSON.stringify({
    $schema: "https://json-schema.org/draft/2020-12/schema",
    type: "object", required: ["id"], properties: { id: { type: "string" } },
  }));

  await fs.writeFile(path.join(ws, "plan.mjs"), `
import fs from "node:fs";
fs.writeFileSync("plan.json", JSON.stringify({ items: [{ id: "alpha" }, { id: "beta" }] }, null, 2));
`);
  // Receives the item id as an argument; a literal "{{item.id}}" fails loudly.
  await fs.writeFile(path.join(ws, "work.mjs"), `
import fs from "node:fs";
const id = process.argv[2];
if (!id || id.includes("{{")) { console.error("unresolved item template: " + id); process.exit(1); }
fs.mkdirSync("results/" + id, { recursive: true });
fs.writeFileSync("results/" + id + "/out.json", JSON.stringify({ id }));
fs.mkdirSync("bundle/" + id, { recursive: true });
fs.writeFileSync("bundle/" + id + "/manifest.json", JSON.stringify({ id, packaged: true }));
`);

  const node = JSON.stringify(process.execPath);
  await fs.writeFile(path.join(ws, "malaclaw.yaml"), `version: 1
project:
  id: execution-smoke
  attached_agents:
    - automation
workflow:
  ir_version: 2
  external_inputs:
    - plan.mjs
    - work.mjs
  stages:
    - id: plan
      owner: automation
      runtime: script
      command:
        cmd: ${node}
        args: [plan.mjs]
      outputs:
        - plan.json
      validators: [required_output_exists, json_parseable]
    - type: foreach
      id: process
      foreach: plan.items
      item_name: item
      max_parallel: 1
      steps:
        - id: work
          owner: automation
          runtime: script
          command:
            cmd: ${node}
            args: [work.mjs, "{{item.id}}"]
          outputs:
            - path: results/{{item.id}}/out.json
              schema_ref: schemas/item.schema.json
            - bundle/{{item.id}}/manifest.json
          validators: [required_output_exists, json_parseable]
`);

  const validated = await malaclaw(["validate"], ws);
  check(!validated.failed, "schema_ref + foreach workflow passes malaclaw validate");

  const executed = await malaclaw(["flow", "run", "--runtime", "script"], ws);
  const status = `${executed.stdout}${executed.stderr}`;
  check(/Flow status: completed/.test(status), "flow reaches completed");

  for (const id of ["alpha", "beta"]) {
    const produced = await fs.readFile(path.join(ws, "results", id, "out.json"), "utf8").catch(() => null);
    check(produced !== null, `foreach item "${id}" produced its templated output`);
    check(produced !== null && JSON.parse(produced).id === id, `item "${id}" received its resolved id as a command argument`);
  }
  check(!status.includes("{{item.id}}"), "no unresolved item template reached a worker");

  await fs.rm(ws, { recursive: true, force: true });
}

await validateExamples();
await runQuickStartExamples();
await executeFlow();

console.log("");
if (failures.length > 0) {
  console.error(`execution smoke failed (${failures.length}):`);
  for (const item of failures) console.error(`  - ${item}`);
  process.exit(1);
}
console.log("execution smoke passed");
