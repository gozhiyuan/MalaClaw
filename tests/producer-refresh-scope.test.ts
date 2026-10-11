import { it, expect, afterEach } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { WorkflowDef } from "../src/lib/schema.js";
import { runFlow } from "../src/lib/workflow/engine.js";
import { loadFlowState } from "../src/lib/workflow/state.js";
import { ScriptRuntime } from "../src/lib/workflow/runtimes/script.js";

/** A producer refresh inside a loop round uses the round's own producers.
 *
 * When the same artifact is produced both before the loop and inside it, a
 * repair measured inside a round must refresh it through that round's stage:
 * re-running the outer one too reset and repeated finished work outside the
 * round, and could leave the artifact in whichever order the two happened to
 * run. */

const dirs: string[] = [];
afterEach(async () => { while (dirs.length > 0) await fs.rm(dirs.pop()!, { recursive: true, force: true }); });

const D = "a".repeat(64);
const logged = (name: string, body: string) => ({ cmd: process.execPath, args: ["-e",
  `const fs=require("node:fs");fs.appendFileSync(process.env.RUN_LOG,"${name}\\n");${body}`] });

it("refreshes an in-round producer without re-running the same output's outer producer", async () => {
  const ws = await fs.mkdtemp(path.join(os.tmpdir(), "malaclaw-producer-scope-"));
  dirs.push(ws);
  const log = path.join(ws, "..", `${path.basename(ws)}.runs`);
  process.env.RUN_LOG = log;
  const judge = (who: string) => ({ id: "judge", owner: "eng", kind: "mutation", runtime: "script",
    owns: ["j.txt"], writes: ["j.txt"], outputs: ["j.txt"], reads: ["out/**"],
    command: logged(`judge-${who}`, `fs.writeFileSync("j.txt","${who}")`) });
  const wf = WorkflowDef.parse({ ir_version: 2, stages: [
    judge("top"),
    { id: "improve", type: "loop", max_rounds: 1, stages: [
      { id: "revise", owner: "eng", kind: "mutation", runtime: "script", owns: ["out/**"], writes: ["out/a.txt"],
        outputs: ["out/a.txt"], evaluate_with: ["acquire"],
        acceptance: [{ kind: "metric", metric: "score", scope_key: "", operator: "at_least", target: 1, tolerance: 0, direction: "maximize" }],
        command: logged("revise", `fs.mkdirSync("out",{recursive:true});fs.writeFileSync("out/a.txt","revised")`) },
      judge("loop"),
    ] },
    { id: "acquire", owner: "ci", kind: "measurement", runtime: "script", reads: ["j.txt"],
      refresh_producers: true, refresh_producer_outputs: ["j.txt"],
      writes_observations: ["score"], outputs: ["reports/m.json"],
      command: logged("acquire", `const v=fs.readFileSync("j.txt","utf8")==="loop"?1:0;fs.mkdirSync("reports",{recursive:true});` +
        `fs.writeFileSync("reports/m.json",JSON.stringify({version:1,measurements:[{metric:"score",scope_key:"",status:"measured",value:v,` +
        `evaluator:"e",evaluator_digest:"${D}",input_digest:"${"b".repeat(64)}",measurement_kind:"script"}]}))`) },
  ] });
  await runFlow({ workflow: wf, workspaceDir: ws, runtime: new ScriptRuntime() }).catch(() => {});
  const runs = (await fs.readFile(log, "utf-8")).split("\n").filter(Boolean);
  const state = (await loadFlowState(ws))!;
  // The repair was judged on the round's own judgment...
  expect(state.units["improve-r1-revise"]?.contractOutcome).toBe("accepted");
  // ...and the judgment made before the loop was not redone.
  expect(runs.filter((r) => r === "judge-top")).toHaveLength(1);
});
