import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fork } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FlowState, createFileFlowPersistence, controlPath, readFlowControl, type FlowControl } from "../src/lib/workflow/state.js";
import { TransactionalFlowPersistence } from "../src/lib/workflow/transactional-flow-persistence.js";
import { createSqliteExecutionStore, openSqliteExecutionStore } from "../src/lib/workflow/sqlite-execution-store.js";
import type { ExecutionStore } from "../src/lib/workflow/execution-store.js";
import type { FlowPersistence } from "../src/lib/workflow/flow-persistence.js";

const roots: string[] = [];
const stores: ExecutionStore[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const store of stores.splice(0)) store.close();
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});
const fresh = () => FlowState.parse({ workflowHash: "workflow", irVersion: 2, units: { writer: {} }, updatedAt: "initial" });
async function setup(kind: "file" | "transactional") {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "malaclaw-flow-persistence-"));
  roots.push(root);
  const file = path.join(root, "execution.sqlite");
  const store = kind === "transactional" ? await createSqliteExecutionStore(file) : undefined;
  if (store) stores.push(store);
  const repository: FlowPersistence = store ? new TransactionalFlowPersistence(store, () => 10_000) : createFileFlowPersistence(root);
  return { root, file, store, repository };
}

describe.each(["file", "transactional"] as const)("%s flow persistence", kind => {
  it("round-trips the real state schema and rejects a stale concurrent save", async () => {
    const { repository } = await setup(kind);
    expect(await repository.load()).toBeNull();
    const state = fresh();
    await repository.save(state);
    const stale = (await repository.load())!;
    state.units.writer.status = "succeeded";
    await repository.save(state);
    stale.units.writer.status = "failed";
    await expect(repository.save(stale)).rejects.toThrow("generation");
    expect((await repository.load())!.units.writer.status).toBe("succeeded");
  });

  it("does not consume a newer request when acknowledging an older one", async () => {
    const { repository } = await setup(kind);
    const pause = await repository.request("pause");
    const cancel = await repository.request("cancel");
    expect(cancel.requestId).not.toBe(pause.requestId);
    await expect(repository.clear(pause)).rejects.toThrow("changed before acknowledgement");
    expect(await repository.control()).toEqual(cancel);
    await repository.clear(cancel);
    expect(await repository.control()).toBeNull();
  });

  it("preserves pending approvals when a separate operator request arrives", async () => {
    const { repository } = await setup(kind);
    const state = fresh();
    state.pendingApprovals = [{ id: "outline", kind: "human", stageId: "approve", artifacts: ["outline.md"] }];
    state.status = "paused_for_approval";
    await repository.save(state);
    const cancel = await repository.request("cancel");
    state.units.writer.attempts = 1;
    await repository.save(state);
    expect((await repository.load())!.pendingApprovals).toEqual(state.pendingApprovals);
    expect(await repository.control()).toEqual(cancel);
  });
});

describe("transactional run authority", () => {
  it.each(["uncommitted", "committed"])("recovers state and events together after SIGKILL at %s boundary", async phase => {
    const { file, repository } = await setup("transactional");
    const moduleUrl = pathToFileURL(path.resolve("dist/lib/workflow/sqlite-execution-store.js")).href;
    const child = fork(fileURLToPath(new URL("./fixtures/flow-persistence-crash.mjs", import.meta.url)),
      [moduleUrl, file, phase], { stdio: ["ignore", "ignore", "pipe", "ipc"] });
    let stderr = "";
    child.stderr!.on("data", chunk => { stderr += chunk; });
    const exited = new Promise<void>((resolve, reject) => {
      child.once("exit", (_code, signal) => signal === "SIGKILL" ? resolve() : reject(new Error(stderr)));
    });
    void exited.catch(() => {});
    try {
      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error(`Crash fixture timed out: ${stderr}`)), 5000);
        child.once("error", error => { clearTimeout(timeout); reject(error); });
        child.once("exit", () => { clearTimeout(timeout); reject(new Error(stderr)); });
        child.once("message", () => { clearTimeout(timeout); resolve(); });
      });
    } finally { child.kill("SIGKILL"); await exited; }
    if (phase === "uncommitted") {
      expect(await repository.load()).toBeNull();
      expect(await repository.events()).toEqual([]);
    } else {
      expect((await repository.load())!.units.writer.status).toBe("succeeded");
      expect((await repository.load())!.generation).toBe(1);
      expect((await repository.events()).map(event => event.type)).toEqual(["writer_completed"]);
    }
  });

  it("atomically commits state and events, and does not advance the caller after rollback", async () => {
    const { repository } = await setup("transactional");
    const state = fresh();
    await repository.save(state, [{ type: "initialized" }]);
    const before = await repository.load();
    state.status = "running";
    await expect(repository.save(state, [{ type: "unserializable", payload: 1n }])).rejects.toThrow();
    expect(state.generation).toBe(before!.generation);
    expect(await repository.load()).toEqual(before);
    expect((await repository.events()).map(event => event.type)).toEqual(["initialized"]);
    await repository.save(state, [{ type: "running" }]);
    expect((await repository.load())!.status).toBe("running");
    expect((await repository.events()).map(event => event.type)).toEqual(["initialized", "running"]);
  });

  it("preserves state and control after reopening the same authoritative store", async () => {
    const { repository, file, store } = await setup("transactional");
    await repository.save(fresh());
    const pause = await repository.request("pause");
    store!.close();
    stores.splice(stores.indexOf(store!), 1);
    const reopened = await openSqliteExecutionStore(file);
    stores.push(reopened);
    const recovered = new TransactionalFlowPersistence(reopened);
    expect((await recovered.load())!.generation).toBe(1);
    expect(await recovered.control()).toEqual(pause);
    expect((await recovered.events()).at(-1)?.type).toBe("operator_pause_requested");
  });

  it("refuses implicit reset, identity drift and deleted-run recreation", async () => {
    const { repository, store } = await setup("transactional");
    const state = fresh();
    await repository.save(state);
    await expect(repository.save(fresh())).rejects.toThrow("generation");
    const drifted = structuredClone(state);
    drifted.workflowHash = "changed";
    await expect(repository.save(drifted)).rejects.toThrow("migration");
    store!.transaction(tx => tx.put("runs", "flow", 1, null));
    await expect(repository.load()).rejects.toThrow("removed");
    state.generation = 2;
    await expect(repository.save(state)).rejects.toThrow("recreate");
  });

  it("does not mask a corrupt operator record as absence", async () => {
    const { repository, store } = await setup("transactional");
    store!.transaction(tx => tx.put("controls", "operator", 0, { action: "not-an-action" }));
    await expect(repository.control()).rejects.toThrow();
    await expect(repository.clear()).rejects.toThrow();
  });
});

describe("file operator control safety", () => {
  it("treats only ENOENT as absence; corrupt or unreadable control blocks execution", async () => {
    const { root } = await setup("file");
    expect(await readFlowControl(root)).toBeNull();
    await fs.mkdir(path.dirname(controlPath(root)), { recursive: true });
    await fs.writeFile(controlPath(root), "{truncated");
    await expect(readFlowControl(root)).rejects.toThrow("refusing to ignore");
    vi.spyOn(fs, "readFile").mockRejectedValueOnce(Object.assign(new Error("permission"), { code: "EACCES" }));
    await expect(readFlowControl(root)).rejects.toThrow("refusing to ignore");
  });

  it("does not expose a new request until its atomic rename", async () => {
    const { root, repository } = await setup("file");
    const previous = await repository.request("pause");
    const rename = fs.rename.bind(fs);
    let observed: FlowControl | null = null;
    vi.spyOn(fs, "rename").mockImplementationOnce(async (from, to) => {
      observed = await readFlowControl(root);
      await rename(from, to);
    });
    const current = await repository.request("cancel");
    expect(observed).toEqual(previous);
    expect(await repository.control()).toEqual(current);
  });
});
