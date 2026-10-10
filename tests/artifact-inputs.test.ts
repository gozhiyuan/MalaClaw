import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ArtifactRevisions } from "../src/lib/workflow/artifact-revisions.js";
import { AcceptedArtifactInputs, ArtifactSnapshot, artifactSnapshotIsCurrent } from "../src/lib/workflow/artifact-snapshot.js";
import { createSqliteExecutionStore } from "../src/lib/workflow/sqlite-execution-store.js";
import { TransactionalAttempts } from "../src/lib/workflow/transactional-attempts.js";
import { ArtifactAcceptance } from "../src/lib/workflow/artifact-acceptance.js";
import { stageTaskArtifacts } from "../src/lib/workflow/artifact-task-effects.js";
import { createTaskWorkspace } from "../src/lib/workflow/task-workspace.js";
import { ScriptRuntime } from "../src/lib/workflow/runtimes/script.js";
import { runValidators } from "../src/lib/workflow/validators.js";
import type { ExecutionStore } from "../src/lib/workflow/execution-store.js";

const roots: string[] = [];
const stores: ExecutionStore[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const store of stores.splice(0)) store.close();
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});
const unit = { unitKey: "writer", reads: ["inputs/**"], writes: ["outputs/result.json"], owns: ["outputs/**"] };
async function setup() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "malaclaw-input-revisions-"));
  roots.push(root);
  const store = await createSqliteExecutionStore(path.join(root, "execution.sqlite"));
  stores.push(store);
  const revisions = new ArtifactRevisions(path.join(root, "objects"));
  // Fixture bootstrap inputs, not scientifically certified evidence. Runtime
  // bootstrap/migration must validate and import its own actual input scope.
  const original = await revisions.stage(Buffer.from("accepted input"));
  store.transaction(tx => {
    tx.put("artifact_refs", "inputs/a.txt", 0, { ...original, invocation_id: "bootstrap" });
    tx.put("artifact_refs", "outputs/old.txt", 0, { ...original, invocation_id: "bootstrap" });
    tx.put("artifact_refs", "secrets/token", 0, { ...original, invocation_id: "bootstrap" });
  });
  const source = AcceptedArtifactInputs.capture(store, revisions, unit);
  const protocol = new TransactionalAttempts(store);
  const inputRevision = protocol.setInputs(unit.unitKey, 0, "combined input/prompt identity", source.snapshot);
  const prepare = () => protocol.prepare({ unitKey: unit.unitKey, invocationId: "one", idempotencyKey: "key",
    inputRevision, inputDigest: "combined input/prompt identity", owner: "worker", now: 1000, ttlMs: 100 });
  const task = async (inputSource = source) => {
    const workspace = await createTaskWorkspace(root, unit, { invocationId: "one", snapshotId: "combined input/prompt identity", inputSource });
    roots.push(workspace.root);
    return workspace;
  };
  const acceptance = new ArtifactAcceptance(store, revisions, () => 1002);
  return { root, store, revisions, original, source, protocol, prepare, task, acceptance };
}

describe("accepted task inputs and stale-dependency fences", () => {
  it("materializes accepted revisions, not missing, partial or extra canonical projections", async () => {
    const { root, source, task } = await setup();
    await fs.mkdir(path.join(root, "inputs"));
    await fs.writeFile(path.join(root, "inputs/a.txt"), "partial corrupted projection");
    await fs.writeFile(path.join(root, "inputs/not-accepted.txt"), "not an accepted input");
    const workspace = await task();
    expect(await fs.readFile(path.join(workspace.root, "inputs/a.txt"), "utf8")).toBe("accepted input");
    await expect(fs.access(path.join(workspace.root, "inputs/not-accepted.txt"))).rejects.toThrow();
    await expect(fs.access(path.join(workspace.root, "outputs/old.txt"))).rejects.toThrow();
    await expect(fs.access(path.join(workspace.root, "secrets/token"))).rejects.toThrow();
    await expect(source.read("outputs/old.txt")).rejects.toThrow("outside");
    await fs.unlink(path.join(root, "inputs/a.txt"));
    expect(await fs.readFile(path.join((await task()).root, "inputs/a.txt"), "utf8")).toBe("accepted input");
  });

  it("retains a captured snapshot after catalog changes but refuses stale preparation", async () => {
    const { store, revisions, task, prepare } = await setup();
    const newer = await revisions.stage(Buffer.from("new accepted input"));
    store.transaction(tx => tx.put("artifact_refs", "inputs/a.txt", 1, { ...newer, invocation_id: "new" }));
    expect(await fs.readFile(path.join((await task()).root, "inputs/a.txt"), "utf8")).toBe("accepted input");
    expect(() => prepare()).toThrow("not current");
    expect(store.transaction(tx => tx.get("claims", "key").value)).toBeNull();
  });

  it.each(["changed", "new_glob_match", "deleted", "same_bytes_new_revision", "output_base_changed"])
    ("rejects acceptance after %s without accepting any output", async reason => {
      const { store, original, protocol, prepare, task, acceptance, revisions } = await setup();
      const ticket = prepare();
      const workspace = await task();
      protocol.markDispatch(ticket, "isolated", 1001);
      await fs.mkdir(path.join(workspace.root, "outputs"));
      await fs.writeFile(path.join(workspace.root, "outputs/result.json"), '{"valid":true}');
      const changes = await stageTaskArtifacts(revisions, workspace, unit);
      const replacement = reason === "changed" ? await revisions.stage(Buffer.from("different accepted bytes")) : original;
      store.transaction(tx => {
        const blob = { ...replacement, invocation_id: "different" };
        if (reason === "changed" || reason === "same_bytes_new_revision") tx.put("artifact_refs", "inputs/a.txt", 1, blob);
        if (reason === "new_glob_match") tx.put("artifact_refs", "inputs/new.txt", 0, blob);
        if (reason === "deleted") tx.put("artifact_refs", "inputs/a.txt", 1, null);
        if (reason === "output_base_changed") tx.put("artifact_refs", "outputs/old.txt", 1, blob);
      });
      await expect(acceptance.accept(ticket, changes, unit)).rejects.toThrow("dependencies or output bases changed");
      expect(store.transaction(tx => tx.get("artifact_refs", "outputs/result.json").value)).toBeNull();
      expect(store.transaction(tx => tx.get("acceptance_receipts", "one").value)).toBeNull();
    });

  it("checks accepted dependencies before dispatch without consuming dispatch permission", async () => {
    const { protocol, prepare, store, original } = await setup();
    const ticket = prepare();
    store.transaction(tx => tx.put("artifact_refs", "inputs/new.txt", 0, { ...original, invocation_id: "different" }));
    expect(() => protocol.markDispatch(ticket, "isolated", 1001)).toThrow("dependencies");
    expect(store.transaction(tx => tx.get("dispatch_intents", "one").value)).toBeNull();
  });

  it("permits unrelated revisions without broadening task reads", async () => {
    const { source, store, original, prepare, protocol } = await setup();
    store.transaction(tx => tx.put("artifact_refs", "secrets/token", 1, { ...original, invocation_id: "unrelated" }));
    expect(store.transaction(tx => artifactSnapshotIsCurrent(tx, source.snapshot))).toBe(true);
    protocol.markDispatch(prepare(), "isolated", 1001);
    await expect(source.read("secrets/token")).rejects.toThrow();
  });

  it("preserves tombstones and rejects delete/recreate even when content is identical", async () => {
    const { store, source, original } = await setup();
    store.transaction(tx => tx.put("artifact_refs", "inputs/a.txt", 1, null));
    store.transaction(tx => tx.put("artifact_refs", "inputs/a.txt", 2, { ...original, invocation_id: "recreated" }));
    expect(store.transaction(tx => artifactSnapshotIsCurrent(tx, source.snapshot))).toBe(false);
  });

  it("snapshot copies cannot rebind the source, and widened grants are refused", async () => {
    const { root, source } = await setup();
    const exposed = source.snapshot;
    exposed.entries[0].blob = null;
    expect((await source.read("inputs/a.txt")).toString()).toBe("accepted input");
    await expect(createTaskWorkspace(root, { ...unit, reads: ["**"] },
      { invocationId: "one", snapshotId: "s", inputSource: source })).rejects.toThrow("declared grant");
    expect(() => ArtifactSnapshot.parse({ ...source.snapshot, digest: "0".repeat(64) })).toThrow("digest mismatch");
  });

  it("never falls back to a valid canonical projection if an accepted blob is missing", async () => {
    const { root, original, task } = await setup();
    await fs.mkdir(path.join(root, "inputs"));
    await fs.writeFile(path.join(root, "inputs/a.txt"), "accepted input");
    await fs.unlink(path.join(root, "objects", original.digest));
    await expect(task()).rejects.toThrow();
  });

  it("checks source bytes and removes partial task copies when materialization fails", async () => {
    const { root, source } = await setup();
    const allocated = vi.spyOn(fs, "mkdtemp");
    await expect(createTaskWorkspace(root, unit, { invocationId: "one", snapshotId: "s",
      inputSource: { snapshot: source.snapshot, read: async () => Buffer.from("wrong bytes") } }))
      .rejects.toThrow("do not match");
    const taskRoot = await allocated.mock.results.at(-1)!.value;
    await expect(fs.access(taskRoot)).rejects.toThrow();
  });

  it("uses deterministic snapshot ordering even when UTF-8 and UTF-16 path orders differ", async () => {
    const { store, revisions, original, task } = await setup();
    const unicode = ["inputs/\uE000.txt", "inputs/\u{10000}.txt"];
    store.transaction(tx => {
      for (const name of unicode) tx.put("artifact_refs", name, 0, { ...original, invocation_id: "bootstrap" });
    });
    const source = AcceptedArtifactInputs.capture(store, revisions, unit);
    expect(source.snapshot.entries.map(entry => entry.path)).toEqual(source.snapshot.entries.map(entry => entry.path).sort());
    const workspace = await task(source);
    for (const name of unicode) expect(await fs.readFile(path.join(workspace.root, name), "utf8")).toBe("accepted input");
  });

  it("stages output CAS bases from the captured grant and refuses undeclared task edits", async () => {
    const { task, revisions } = await setup();
    const workspace = await task();
    await fs.mkdir(path.join(workspace.root, "outputs"));
    await fs.writeFile(path.join(workspace.root, "outputs/old.txt"), "replacement output");
    expect((await stageTaskArtifacts(revisions, workspace, unit))[0].previous_revision).toBe(1);
    await fs.writeFile(path.join(workspace.root, "inputs/a.txt"), "undeclared input edit");
    await expect(stageTaskArtifacts(revisions, workspace, unit)).rejects.toThrow("undeclared_write");
  });

  it("uses the real failing validator result without accepting malformed output", async () => {
    const { store, task } = await setup();
    const workspace = await task();
    await fs.mkdir(path.join(workspace.root, "outputs"));
    await fs.writeFile(path.join(workspace.root, "outputs/result.json"), "not JSON");
    const validation = await runValidators(["required_output_exists", "json_parseable"], ["outputs/result.json"], workspace.root);
    expect(validation.pass).toBe(false);
    expect(store.transaction(tx => tx.get("artifact_refs", "outputs/result.json").value)).toBeNull();
  });

  it("executes a real script, validates, stages, accepts, and rematerializes downstream without projection", async () => {
    const { root, task, prepare, protocol, acceptance, revisions, store } = await setup();
    const ticket = prepare();
    const workspace = await task();
    protocol.markDispatch(ticket, "isolated", 1001);
    const result = await new ScriptRuntime().runStage({ workspaceDir: root, taskWorkspaceRoot: workspace.root,
      unitKey: unit.unitKey, owner: "worker", instructions: "fixture", outputs: ["outputs/result.json"], timeoutMs: 5000,
      command: { cmd: process.execPath, args: ["-e", `const fs=require('fs');fs.mkdirSync('outputs',{recursive:true});fs.writeFileSync('outputs/result.json',JSON.stringify({body:fs.readFileSync('inputs/a.txt','utf8')}));`] } });
    expect(result.outcome).toBe("success");
    expect((await runValidators(["required_output_exists", "json_parseable"], ["outputs/result.json"], workspace.root)).pass).toBe(true);
    const changes = await stageTaskArtifacts(revisions, workspace, unit);
    const receipt = await acceptance.accept(ticket, changes, unit);
    expect(receipt.artifact_input_digest).toBe(workspace.artifactSnapshot?.digest);
    await expect(fs.access(path.join(root, "outputs/result.json"))).rejects.toThrow();
    const consumer = { unitKey: "review", reads: ["outputs/result.json"], writes: [], owns: [] };
    const next = await createTaskWorkspace(root, consumer, { invocationId: "two", snapshotId: "next",
      inputSource: AcceptedArtifactInputs.capture(store, revisions, consumer) });
    roots.push(next.root);
    expect(JSON.parse(await fs.readFile(path.join(next.root, "outputs/result.json"), "utf8"))).toEqual({ body: "accepted input" });
    expect(await acceptance.accept(ticket, changes, unit)).toEqual(receipt);
  });
});
