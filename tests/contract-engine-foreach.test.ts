import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { WorkflowDef } from "../src/lib/schema.js";
import { runFlow } from "../src/lib/workflow/engine.js";
import { loadFlowState, saveFlowState } from "../src/lib/workflow/state.js";

async function events(dir: string): Promise<Array<Record<string, unknown>>> {
  const raw = await fs.readFile(path.join(dir, ".malaclaw", "flow", "events.jsonl"), "utf-8").catch(() => "");
  return raw.split("\n").filter(Boolean).map((line) => JSON.parse(line));
}
import { ScriptRuntime } from "../src/lib/workflow/runtimes/script.js";

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await fs.rm(dirs.pop()!, { recursive: true, force: true });
});

/** Three items to fan out over. */
async function workspace(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "malaclaw-foreach-"));
  dirs.push(dir);
  await fs.mkdir(path.join(dir, "items"), { recursive: true });
  await fs.writeFile(path.join(dir, "outline.json"),
    JSON.stringify({ sections: [{ id: "one" }, { id: "two" }, { id: "three" }] }), "utf-8");
  for (const id of ["one", "two", "three"]) {
    await fs.writeFile(path.join(dir, "items", `${id}.md`), `${id}\n`, "utf-8");
  }
  await fs.writeFile(path.join(dir, "shared.json"), "{}", "utf-8");
  return dir;
}

const run = (dir: string, wf: WorkflowDef) =>
  runFlow({ workflow: wf, workspaceDir: dir, runtime: new ScriptRuntime() }).catch(() => {});

/** Writes a start/end marker so overlapping execution is visible afterwards. */
function tracedCommand(trace: string) {
  return { cmd: "node", args: ["-e",
    `const fs=require("fs");const id="{{item.id}}";` +
    `fs.appendFileSync(${JSON.stringify(trace)}, "start "+id+"\\n");` +
    `const t=Date.now()+120;while(Date.now()<t);` +
    `fs.writeFileSync("items/"+id+".md","drafted "+id+" "+Date.now()+"\\n");` +
    `fs.appendFileSync(${JSON.stringify(trace)}, "end "+id+"\\n");`] };
}

/** True when any item's window overlaps another's. */
function overlapped(lines: string[]): boolean {
  const open = new Set<string>();
  for (const line of lines) {
    const [event, id] = line.split(" ");
    if (event === "start") {
      if (open.size > 0) return true;
      open.add(id!);
    } else open.delete(id!);
  }
  return false;
}

describe("fan-out scheduling respects declared envelopes", () => {
  it("runs items with disjoint envelopes together", async () => {
    const dir = await workspace();
    const trace = path.join(dir, "trace.log");
    const wf = WorkflowDef.parse({ ir_version: 2, max_parallel: 3, stages: [
      { type: "foreach", id: "write", foreach: "outline.sections", item_name: "item", max_parallel: 3,
        steps: [{ id: "draft", owner: "eng", kind: "mutation", runtime: "script",
          // Each item owns only its own file.
          reads: ["items/{{item.id}}.md"], writes: ["items/{{item.id}}.md"],
          owns: ["items/{{item.id}}.md"], outputs: ["items/{{item.id}}.md"],
          command: tracedCommand(trace) }] },
    ] });
    await run(dir, wf);
    const lines = (await fs.readFile(trace, "utf-8")).split("\n").filter(Boolean);
    expect(lines.filter((line) => line.startsWith("start"))).toHaveLength(3);
    expect(overlapped(lines)).toBe(true);
  });

  it("serializes items whose envelopes overlap", async () => {
    const dir = await workspace();
    const trace = path.join(dir, "trace.log");
    const wf = WorkflowDef.parse({ ir_version: 2, max_parallel: 3, stages: [
      { type: "foreach", id: "write", foreach: "outline.sections", item_name: "item", max_parallel: 3,
        steps: [{ id: "draft", owner: "eng", kind: "mutation", runtime: "script",
          // Every item claims the same file. They are not three pieces of
          // work that happen to be parallel; they are one file being written
          // three times.
          reads: ["shared.json"], writes: ["shared.json"], owns: ["shared.json"],
          outputs: ["shared.json"],
          command: { cmd: "node", args: ["-e",
            `const fs=require("fs");const id="{{item.id}}";` +
            `fs.appendFileSync(${JSON.stringify(trace)}, "start "+id+"\\n");` +
            `const t=Date.now()+60;while(Date.now()<t);` +
            `fs.writeFileSync("shared.json",JSON.stringify({last:id}));` +
            `fs.appendFileSync(${JSON.stringify(trace)}, "end "+id+"\\n");`] } }] },
    ] });
    await run(dir, wf);
    const lines = (await fs.readFile(trace, "utf-8")).split("\n").filter(Boolean);
    // Left to run concurrently, the exclusive lease arbitrates and an item
    // fails with requires_reconciliation for no reason but scheduling.
    expect(overlapped(lines)).toBe(false);
    const state = await loadFlowState(dir);
    for (const id of ["one", "two", "three"]) {
      expect(state?.units[`write.draft[${id}]`]?.status).toBe("succeeded");
    }
  });

  it("resumes only the items that did not finish", async () => {
    const dir = await workspace();
    const trace = path.join(dir, "trace.log");
    const wf = WorkflowDef.parse({ ir_version: 2, max_parallel: 1, stages: [
      { type: "foreach", id: "write", foreach: "outline.sections", item_name: "item", max_parallel: 1,
        steps: [{ id: "draft", owner: "eng", kind: "mutation", runtime: "script",
          reads: ["items/{{item.id}}.md"], writes: ["items/{{item.id}}.md"],
          owns: ["items/{{item.id}}.md"], outputs: ["items/{{item.id}}.md"],
          command: tracedCommand(trace) }] },
    ] });
    await run(dir, wf);
    await fs.writeFile(trace, "", "utf-8");
    // One item is put back to pending, as a crash mid-fan-out would leave it.
    const state = await loadFlowState(dir);
    state!.units["write.draft[two]"]!.status = "pending";
    state!.units["write.draft[two]"]!.attempts = 0;
    state!.units.write.status = "pending";
    state!.status = "idle";
    await saveFlowState(dir, state!);

    await run(dir, wf);
    const lines = (await fs.readFile(trace, "utf-8")).split("\n").filter(Boolean);
    // Only the incomplete item is paid for again.
    expect(lines.filter((line) => line.startsWith("start"))).toEqual(["start two"]);
  });

  it("gives the join reducer the declared snapshot rather than whatever exists", async () => {
    const dir = await workspace();
    const wf = WorkflowDef.parse({ ir_version: 2, stages: [
      { type: "foreach", id: "write", foreach: "outline.sections", item_name: "item",
        steps: [{ id: "draft", owner: "eng", kind: "mutation", runtime: "script",
          reads: ["items/{{item.id}}.md"], writes: ["items/{{item.id}}.md"],
          owns: ["items/{{item.id}}.md"], outputs: ["items/{{item.id}}.md"],
          command: { cmd: "node", args: ["-e",
            `require("fs").writeFileSync("items/{{item.id}}.md","drafted {{item.id}}\\n")`] } }] },
      // The reducer declares what it reads. A stray file nobody declared must
      // not reach it, or the join silently depends on workspace litter.
      { id: "join", owner: "eng", kind: "mutation", runtime: "script",
        reads: ["items/**"], writes: ["joined.md"], owns: ["joined.md"], outputs: ["joined.md"],
        command: { cmd: "node", args: ["-e",
          `const fs=require("fs");` +
          `const names=fs.readdirSync("items").sort().join(",");` +
          `fs.writeFileSync("joined.md",names+"|"+(fs.existsSync("stray.md")?"stray":"clean"))`] } },
    ] });
    await fs.writeFile(path.join(dir, "stray.md"), "litter", "utf-8");
    await run(dir, wf);
    const joined = await fs.readFile(path.join(dir, "joined.md"), "utf-8");
    expect(joined).toBe("one.md,three.md,two.md|clean");

    // The batch has ONE id, over the bytes its items committed, and the
    // reducer is bound to it. Without that, a join cannot tell a complete
    // fan-out from a partial one, or this run's outputs from the last run's.
    const state = await loadFlowState(dir);
    const snapshot = state!.units.write.joinSnapshot;
    expect(snapshot).toBeTruthy();
    expect(state!.units.join.joinSnapshot).toBe(snapshot);
    const event = (await events(dir)).find((e) => e.type === "foreach_join_snapshot");
    expect(event?.snapshot).toBe(snapshot);
    expect(event?.items).toBe(3);
  });

  it("gives a different batch id when the items produce different bytes", async () => {
    const snapshots: string[] = [];
    for (const marker of ["first", "second"]) {
      const dir = await workspace();
      const wf = WorkflowDef.parse({ ir_version: 2, stages: [
        { type: "foreach", id: "write", foreach: "outline.sections", item_name: "item",
          steps: [{ id: "draft", owner: "eng", kind: "mutation", runtime: "script",
            reads: ["items/{{item.id}}.md"], writes: ["items/{{item.id}}.md"],
            owns: ["items/{{item.id}}.md"], outputs: ["items/{{item.id}}.md"],
            command: { cmd: "node", args: ["-e",
              `require("fs").writeFileSync("items/{{item.id}}.md","${marker} {{item.id}}")`] } }] },
      ] });
      await run(dir, wf);
      snapshots.push((await loadFlowState(dir))!.units.write.joinSnapshot!);
    }
    // Hashing the membership list alone would call these the same snapshot:
    // same stage, same three items, different content.
    expect(snapshots[0]).toBeTruthy();
    expect(snapshots[0]).not.toBe(snapshots[1]);
  });
});
