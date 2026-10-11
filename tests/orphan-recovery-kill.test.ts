import { it, expect, afterEach } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

/** Before dispatch, the attempt identity a lease names must already be durable.
 *
 * The scheduler wrote the unit's lease under a fresh invocation id but kept
 * that id only in memory until the worker returned. A real kill during the
 * worker left a lease whose owner flow state had never recorded, so the public
 * orphan recovery refused it as a foreign lease and the run could not resume.
 * This exercises the compiled CLI in a child process, not engine helpers. */

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await fs.rm(dirs.pop()!, { recursive: true, force: true });
});

it.skipIf(process.platform === "win32")("recovers a killed mutation through public commands without a foreign lease", async () => {
  const ws = await fs.mkdtemp(path.join(os.tmpdir(), "malaclaw-orphan-kill-"));
  dirs.push(ws);
  const ready = path.join(ws, "worker-ready");
  // Blocks only while PAUSE is set, so the same manifest completes on rerun.
  const body = `const fs=require("node:fs");` +
    `if(process.env.ORPHAN_PAUSE==="yes"){fs.writeFileSync(${JSON.stringify(ready)},String(process.pid));setInterval(()=>{},1000);}` +
    `else{fs.mkdirSync("out",{recursive:true});fs.writeFileSync("out/result.txt","done");}`;
  await fs.writeFile(path.join(ws, "malaclaw.yaml"), `${JSON.stringify({
    version: 1,
    project: { id: "orphan-kill", attached_agents: ["eng"] },
    workflow: { ir_version: 2, stages: [{
      id: "produce", owner: "eng", kind: "mutation", runtime: "script",
      owns: ["out/**"], writes: ["out/result.txt"], outputs: ["out/result.txt"],
      command: { cmd: process.execPath, args: ["-e", body] },
    }] },
  }, null, 2)}\n`, "utf-8");

  const child = spawn(process.execPath, [cli, "flow", "run"], {
    cwd: ws, env: { ...process.env, ORPHAN_PAUSE: "yes" }, detached: true, stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (d) => { output += d; });
  child.stderr.on("data", (d) => { output += d; });
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  let killed = "";
  try {
    const deadline = Date.now() + 20_000;
    while (!(await fs.stat(ready).then(() => true, () => false))) {
      if (child.exitCode !== null || Date.now() > deadline) throw new Error(`worker never started:\n${output}`);
      await new Promise((r) => setTimeout(r, 25));
    }
    // The invariant itself, observed at the kill boundary.
    const state = JSON.parse(await fs.readFile(path.join(ws, ".malaclaw", "flow", "state.json"), "utf-8"));
    const lease = JSON.parse(await fs.readFile(path.join(ws, ".malaclaw", "leases", "produce.json"), "utf-8"));
    expect(state.units.produce.status).toBe("running");
    expect(state.units.produce.invocationId).toBe(lease.invocation_id);
    killed = lease.invocation_id;
  } finally {
    try { process.kill(-child.pid!, "SIGKILL"); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ESRCH") throw e; }
    await exited;
    // The worker leads its own process group, so the scheduler's death leaves
    // it running — the orphan this test is about. recover-orphan requires an
    // operator to confirm none remains; so must the test.
    const worker = Number(await fs.readFile(ready, "utf-8").catch(() => ""));
    if (worker > 0) { try { process.kill(worker, "SIGKILL"); } catch { /* already gone */ } }
  }

  const flow = (...args: string[]) => execFileSync(process.execPath, [cli, "flow", ...args], {
    cwd: ws, env: { ...process.env, ORPHAN_PAUSE: "no" }, stdio: "pipe", timeout: 30_000,
  }).toString();
  flow("recover-orphan", "--yes");
  await expect(fs.stat(path.join(ws, ".malaclaw", "leases", "produce.json"))).rejects.toMatchObject({ code: "ENOENT" });
  // Whatever the lost worker spent was never reported; record that, not zero.
  const recovered = JSON.parse(await fs.readFile(path.join(ws, ".malaclaw", "flow", "state.json"), "utf-8"));
  expect(recovered.telemetry.unmeteredAttempts).toEqual([
    expect.objectContaining({ unit_key: "produce", invocation_id: killed, reason: "worker_lost" }),
  ]);
  expect(flow("status")).toContain("1 attempt(s) with unknown usage (produce)");
  flow("resume");
  // A dispatched worker that vanished is uncertain, not "never ran": the next
  // run must stop on that exact invocation rather than silently repeat it,
  // and say which command clears it.
  const failure = (args: string[]) => {
    try { flow(...args); return ""; } catch (e) { const r = e as { stdout?: Buffer; stderr?: Buffer }; return `${r.stdout}${r.stderr}`; }
  };
  expect(failure(["run"])).toContain(`malaclaw flow reconcile-attempt produce --invocation ${killed}`);
  const stopped = JSON.parse(await fs.readFile(path.join(ws, ".malaclaw", "flow", "state.json"), "utf-8"));
  expect(stopped.status).toBe("paused_blocker");
  const [block] = stopped.blocks;
  expect(block.outcome).toBe("requires_reconciliation");
  await expect(fs.stat(path.join(ws, "out", "result.txt"))).rejects.toMatchObject({ code: "ENOENT" });

  // An override is not a reconciliation: forcing the block would leave the
  // attempt uncertain and the next run would raise it again.
  expect(failure(["resolve-block", block.id, "--resolution", "x", "--force"])).toContain("reconcile-attempt");

  flow("reconcile-attempt", "produce", "--invocation", killed, "--not-applied",
    "--reason", "worker killed inside its isolated workspace before commit", "--yes");
  flow("run");
  const final = JSON.parse(await fs.readFile(path.join(ws, ".malaclaw", "flow", "state.json"), "utf-8"));
  expect(final.status).toBe("completed");
  expect(await fs.readFile(path.join(ws, "out", "result.txt"), "utf-8")).toBe("done");
  // The lost attempt still counts, and the journal says how it was settled.
  expect(final.units.produce.attempts).toBe(2);
  const journal = (await fs.readFile(path.join(ws, ".malaclaw", "attempts", "produce.ndjson"), "utf-8"))
    .split("\n").filter(Boolean).map((line) => JSON.parse(line));
  expect(journal.filter((e) => e.invocation_id === killed).map((e) => e.to)).toEqual(["prepared", "dispatched", "reconciled"]);
}, 60_000);
