import { it, expect, afterEach } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { FAILPOINTS, type Failpoint } from "../src/lib/workflow/failpoints.js";

/** A real kill at every lifecycle boundary, recovered through public commands.
 *
 * Before the commit, nothing the attempt did is canonical, but the worker may
 * have reached external services: recovery stops and an operator settles it.
 * From the commit on, the attempt was validated and its effects are recorded:
 * recovery finishes it without running the worker again. At no boundary may
 * completed work be repeated, or an operator be asked to attest something the
 * engine knows is false. */

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await fs.rm(dirs.pop()!, { recursive: true, force: true });
});

const script = (name: string, body: string) => ({ cmd: process.execPath, args: ["-e",
  `const fs=require("node:fs");fs.appendFileSync(process.env.RUN_LOG,"${name}\\n");${body}`] });
const BEFORE_COMMIT: Failpoint[] = ["dispatched", "worker-returned", "validated"];

it.skipIf(process.platform === "win32").each(FAILPOINTS)("recovers a kill at %s without repeating accepted work", async (point) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), `malaclaw-kill-${point}-`));
  dirs.push(root);
  const ws = path.join(root, "ws");
  await fs.mkdir(ws);
  const log = path.join(root, "runs.log");
  const marker = path.join(root, "marker");
  await fs.writeFile(path.join(ws, "malaclaw.yaml"), JSON.stringify({
    version: 1, project: { id: "kill-matrix", attached_agents: ["eng"] },
    workflow: { ir_version: 2, stages: [
      { id: "produce", owner: "eng", kind: "mutation", runtime: "script",
        owns: ["out/**"], writes: ["out/result.txt"], outputs: ["out/result.txt"],
        command: script("produce", `fs.mkdirSync("out",{recursive:true});fs.writeFileSync("out/result.txt","v1")`) },
      { id: "consume", owner: "eng", kind: "mutation", runtime: "script", reads: ["out/result.txt"],
        owns: ["final/**"], writes: ["final/final.txt"], outputs: ["final/final.txt"],
        command: script("consume", `fs.mkdirSync("final",{recursive:true});` +
          `fs.writeFileSync("final/final.txt",fs.readFileSync("out/result.txt","utf8")+"+c")`) },
    ] },
  }));

  const child = spawn(process.execPath, [cli, "flow", "run"], {
    cwd: ws, detached: true, stdio: "ignore",
    env: { ...process.env, RUN_LOG: log, MALACLAW_FAILPOINT: point, MALACLAW_FAILPOINT_MARKER: marker },
  });
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  try {
    const deadline = Date.now() + 20_000;
    while (!(await fs.stat(marker).then(() => true, () => false))) {
      if (child.exitCode !== null || Date.now() > deadline) throw new Error(`never reached failpoint ${point}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  } finally {
    try { process.kill(-child.pid!, "SIGKILL"); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ESRCH") throw e; }
    await exited;
  }

  const env = { ...process.env, RUN_LOG: log };
  const flow = (...args: string[]) => execFileSync(process.execPath, [cli, "flow", ...args],
    { cwd: ws, env, stdio: "pipe", timeout: 30_000 }).toString();
  const failure = (...args: string[]) => {
    try { flow(...args); return ""; } catch (e) { const r = e as { stdout?: Buffer; stderr?: Buffer }; return `${r.stdout}${r.stderr}`; }
  };
  const state = async () => JSON.parse(await fs.readFile(path.join(ws, ".malaclaw", "flow", "state.json"), "utf-8"));
  const runs = async (name: string) => (await fs.readFile(log, "utf-8").catch(() => ""))
    .split("\n").filter((line) => line === name).length;

  const killed = await state();
  const invocation: string = killed.units.produce.invocationId;
  const workerRan = await runs("produce");
  if (Object.values(killed.units).some((unit) => (unit as { status: string }).status === "running")) {
    flow("recover-orphan", "--yes");
    flow("resume");
  }

  if (BEFORE_COMMIT.includes(point)) {
    // Nothing canonical changed, so "not applied" is true, but the worker may
    // have reached a provider: an operator decides, not the engine.
    expect(failure("run")).toContain(`reconcile-attempt produce --invocation ${invocation}`);
    await expect(fs.stat(path.join(ws, "out", "result.txt"))).rejects.toMatchObject({ code: "ENOENT" });
    flow("reconcile-attempt", "produce", "--invocation", invocation, "--not-applied",
      "--reason", "killed before commit; canonical workspace unchanged", "--yes");
    flow("run");
    expect(await runs("produce")).toBe(workerRan + 1);
  } else {
    flow("run");
    // Validated and committed: finishing it must not run the worker again.
    expect(await runs("produce")).toBe(1);
  }

  const final = await state();
  expect(final.status).toBe("completed");
  expect(final.blocks.filter((block: { cleared_at?: string }) => !block.cleared_at)).toEqual([]);
  expect(await runs("consume")).toBe(1);
  expect(await fs.readFile(path.join(ws, "out", "result.txt"), "utf-8")).toBe("v1");
  expect(await fs.readFile(path.join(ws, "final", "final.txt"), "utf-8")).toBe("v1+c");
  await expect(fs.readdir(path.join(ws, ".malaclaw", "leases"))).resolves.toEqual([]);
  // Every attempt the journal holds is settled; none is left looking resumable.
  const journal = (await fs.readFile(path.join(ws, ".malaclaw", "attempts", "produce.ndjson"), "utf-8"))
    .split("\n").filter(Boolean).map((line) => JSON.parse(line) as { invocation_id: string; to: string });
  const last = new Map(journal.map((entry) => [entry.invocation_id, entry.to]));
  expect([...last.values()].every((to) => to === "committed" || to === "reconciled")).toBe(true);
  if (!BEFORE_COMMIT.includes(point)) expect([...last.keys()]).toEqual([invocation]);
}, 60_000);

const D = "a".repeat(64);
const envelope = (value: string) => `fs.mkdirSync("reports",{recursive:true});` +
  `fs.writeFileSync("reports/m.json",JSON.stringify({version:1,measurements:[{metric:"coverage",scope_key:"",` +
  `status:"measured",value:${value},evaluator:"e",evaluator_digest:"${D}",input_digest:"${"b".repeat(64)}",measurement_kind:"script"}]}))`;

/** A repair judged by a measurement. Killed after its effects committed, the
 * repair is finished by measuring and judging what it committed, not by
 * running the repair again; a killed measurement is simply taken again. */
it.skipIf(process.platform === "win32").each([
  ["repair", "the repair is judged on its committed effects"],
  ["measure", "the interrupted baseline is superseded and retaken"],
] as const)("finishes a measured contract when %s is killed after applying: %s", async (unit) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), `malaclaw-kill-contract-${unit}-`));
  dirs.push(root);
  const ws = path.join(root, "ws");
  await fs.mkdir(path.join(ws, "src"), { recursive: true });
  await fs.writeFile(path.join(ws, "src", "a.ts"), "broken", "utf-8");
  const log = path.join(root, "runs.log");
  const marker = path.join(root, "marker");
  await fs.writeFile(path.join(ws, "malaclaw.yaml"), JSON.stringify({
    version: 1, project: { id: "kill-contract", attached_agents: ["eng", "ci"] },
    workflow: { ir_version: 2, stages: [
      { id: "repair", owner: "eng", kind: "mutation", runtime: "script", reads: ["src/**"],
        writes: ["src/a.ts"], owns: ["src/**"], outputs: ["src/a.ts"], evaluate_with: ["measure"],
        acceptance: [{ kind: "metric", metric: "coverage", scope_key: "", operator: "at_least",
          target: 0.9, tolerance: 1e-6, direction: "maximize" }],
        command: script("repair", `fs.writeFileSync("src/a.ts","repaired")`) },
      { id: "measure", owner: "ci", kind: "measurement", runtime: "script", reads: ["src/**"],
        writes_observations: ["coverage"], outputs: ["reports/m.json"],
        command: script("measure", envelope(`fs.readFileSync("src/a.ts","utf-8").includes("repaired")?0.95:0.4`)) },
    ] },
  }));
  // The measurement runs as a baseline before the repair and again after it;
  // stop the measurement's own post-repair attempt, or the repair itself.
  const env = { ...process.env, RUN_LOG: log, MALACLAW_FAILPOINT: "applied", MALACLAW_FAILPOINT_MARKER: marker };
  // The measurement first runs as a baseline; a later attempt is the one
  // judging the repair. Stopping at the measurement's first commit covers the
  // superseded-measurement path either way.
  const child = spawn(process.execPath, [cli, "flow", "run"], { cwd: ws, detached: true, stdio: "ignore",
    env: { ...env, MALACLAW_FAILPOINT_UNIT: unit } });
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  const runs = async (name: string) => (await fs.readFile(log, "utf-8").catch(() => ""))
    .split("\n").filter((line) => line === name).length;
  try {
    const deadline = Date.now() + 20_000;
    while (!(await fs.stat(marker).then(() => true, () => false))) {
      if (child.exitCode !== null || Date.now() > deadline) throw new Error("never reached failpoint");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  } finally {
    try { process.kill(-child.pid!, "SIGKILL"); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ESRCH") throw e; }
    await exited;
  }
  const flow = (...args: string[]) => execFileSync(process.execPath, [cli, "flow", ...args],
    { cwd: ws, env: { ...process.env, RUN_LOG: log }, stdio: "pipe", timeout: 30_000 }).toString();
  const killed = JSON.parse(await fs.readFile(path.join(ws, ".malaclaw", "flow", "state.json"), "utf-8"));
  const before = { repair: await runs("repair"), measure: await runs("measure") };
  if (Object.values(killed.units).some((u) => (u as { status: string }).status === "running")) {
    flow("recover-orphan", "--yes");
    flow("resume");
  }
  let stopped = "";
  try { flow("run"); } catch (e) { const r = e as { stdout?: Buffer; stderr?: Buffer }; stopped = `${r.stdout}${r.stderr}`; }
  if (unit === "measure") {
    // The baseline measurement runs inside the repair's open attempt, which is
    // journaled dispatched before its worker starts: that attempt is the
    // operator's to settle, and here it truly applied nothing.
    const reconcile = /reconcile-attempt repair --invocation (\S+)/.exec(stopped);
    expect(reconcile, stopped).not.toBeNull();
    expect(await fs.readFile(path.join(ws, "src", "a.ts"), "utf-8")).toBe("broken");
    flow("reconcile-attempt", "repair", "--invocation", reconcile![1]!, "--not-applied",
      "--reason", "killed during its baseline measurement; repair worker never started", "--yes");
    flow("run");
  } else {
    expect(stopped).toBe("");
  }
  const final = JSON.parse(await fs.readFile(path.join(ws, ".malaclaw", "flow", "state.json"), "utf-8"));
  expect(final.status).toBe("completed");
  expect(final.units.repair.contractOutcome).toBe("accepted");
  expect(await fs.readFile(path.join(ws, "src", "a.ts"), "utf-8")).toBe("repaired");
  // The repair ran exactly once, whoever was interrupted.
  expect(await runs("repair")).toBe(1);
  expect(before.repair).toBeLessThanOrEqual(1);
  for (const key of ["repair", "measure"]) {
    const journal = (await fs.readFile(path.join(ws, ".malaclaw", "attempts", `${key}.ndjson`), "utf-8").catch(() => ""))
      .split("\n").filter(Boolean).map((line) => JSON.parse(line) as { invocation_id: string; to: string });
    const last = new Map(journal.map((entry) => [entry.invocation_id, entry.to]));
    expect([...last.values()].every((to) => to === "committed" || to === "reconciled")).toBe(true);
  }
}, 60_000);
