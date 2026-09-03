import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createTaskWorkspace } from "../src/lib/workflow/task-workspace.js";
import {
  diffTaskWorkspace, validateDiff, commitEffects, pendingCommits, reconcileCommit,
} from "../src/lib/workflow/effects.js";

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await fs.rm(dirs.pop()!, { recursive: true, force: true });
});
async function canonical(files: Record<string, string>): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "malaclaw-commit-"));
  dirs.push(dir);
  for (const [rel, body] of Object.entries(files)) {
    await fs.mkdir(path.join(dir, path.dirname(rel)), { recursive: true });
    await fs.writeFile(path.join(dir, rel), body, "utf-8");
  }
  return dir;
}
const unit = { unitKey: "repair", reads: ["src/**"], writes: ["src/a.ts"], owns: ["src/**"] };

async function prepared(files: Record<string, string>) {
  const dir = await canonical(files);
  const ws = await createTaskWorkspace(dir, unit, { invocationId: "i1", snapshotId: "s1" });
  dirs.push(ws.root);
  return { dir, ws };
}

describe("effect commit", () => {
  it("classifies a declared change", async () => {
    const { ws } = await prepared({ "src/a.ts": "one" });
    await fs.writeFile(path.join(ws.root, "src/a.ts"), "changed", "utf-8");
    const diff = await diffTaskWorkspace(ws, unit);
    expect(diff.declared).toEqual(["src/a.ts"]);
    expect(validateDiff(diff, unit)).toBeNull();
  });

  it("permits an owned but undeclared change inside the envelope", async () => {
    const { ws } = await prepared({ "src/a.ts": "one", "src/b.ts": "two" });
    await fs.writeFile(path.join(ws.root, "src/b.ts"), "changed", "utf-8");
    const diff = await diffTaskWorkspace(ws, unit);
    expect(diff.owned).toEqual(["src/b.ts"]);
    expect(validateDiff(diff, unit)).toBeNull();
  });

  it("rejects a change outside the envelope", async () => {
    const { ws } = await prepared({ "src/a.ts": "one" });
    await fs.mkdir(path.join(ws.root, "docs"), { recursive: true });
    await fs.writeFile(path.join(ws.root, "docs/new.md"), "smuggled", "utf-8");
    const diff = await diffTaskWorkspace(ws, unit);
    expect(diff.undeclared).toEqual(["docs/new.md"]);
    expect(validateDiff(diff, unit)).toBe("undeclared_write");
  });

  it("rejects a mutation with an empty envelope rather than exempting it", async () => {
    // The previous design skipped enforcement when owns was empty, which let a
    // mutation escape the contract entirely.
    const { ws } = await prepared({ "src/a.ts": "one" });
    await fs.writeFile(path.join(ws.root, "src/a.ts"), "changed", "utf-8");
    const bare = { ...unit, owns: [], writes: [] };
    const diff = await diffTaskWorkspace(ws, bare);
    expect(validateDiff(diff, bare)).toBe("undeclared_write");
  });

  it("commits only declared and owned changes to the canonical workspace", async () => {
    const { dir, ws } = await prepared({ "src/a.ts": "one", "src/b.ts": "two" });
    await fs.writeFile(path.join(ws.root, "src/a.ts"), "changed", "utf-8");
    await fs.writeFile(path.join(ws.root, "src/b.ts"), "also", "utf-8");
    const diff = await diffTaskWorkspace(ws, unit);
    const committed = await commitEffects(dir, ws, diff);
    expect(committed.sort()).toEqual(["src/a.ts", "src/b.ts"]);
    expect(await fs.readFile(path.join(dir, "src/a.ts"), "utf-8")).toBe("changed");
  });

  it("commits nothing when the diff is invalid", async () => {
    const { dir, ws } = await prepared({ "src/a.ts": "one" });
    await fs.writeFile(path.join(ws.root, "src/a.ts"), "changed", "utf-8");
    await fs.mkdir(path.join(ws.root, "docs"), { recursive: true });
    await fs.writeFile(path.join(ws.root, "docs/new.md"), "smuggled", "utf-8");
    const diff = await diffTaskWorkspace(ws, unit);
    expect(validateDiff(diff, unit)).toBe("undeclared_write");
    await expect(commitEffects(dir, ws, diff)).rejects.toThrow();
    // The canonical workspace never saw the valid half either: a rejected
    // attempt commits nothing at all.
    expect(await fs.readFile(path.join(dir, "src/a.ts"), "utf-8")).toBe("one");
    await expect(fs.access(path.join(dir, "docs/new.md"))).rejects.toThrow();
  });

  it("clears the commit manifest on success", async () => {
    const { dir, ws } = await prepared({ "src/a.ts": "one", "src/b.ts": "two" });
    await fs.writeFile(path.join(ws.root, "src/a.ts"), "changed", "utf-8");
    await commitEffects(dir, ws, await diffTaskWorkspace(ws, unit));
    expect(await pendingCommits(dir)).toEqual([]);
  });

  it("leaves a manifest naming what was done when a commit is interrupted", async () => {
    const { dir, ws } = await prepared({ "src/a.ts": "one", "src/b.ts": "two" });
    await fs.writeFile(path.join(ws.root, "src/a.ts"), "changed", "utf-8");
    await fs.writeFile(path.join(ws.root, "src/b.ts"), "also", "utf-8");
    await expect(commitEffects(dir, ws, await diffTaskWorkspace(ws, unit), { failAfter: 1 })).rejects.toThrow();
    const [manifest] = await pendingCommits(dir);
    expect(manifest.planned).toHaveLength(2);
    expect(manifest.done).toHaveLength(1);
  });

  it("rolls a partial commit back to the bytes it started from", async () => {
    const { dir, ws } = await prepared({ "src/a.ts": "one", "src/b.ts": "two" });
    await fs.writeFile(path.join(ws.root, "src/a.ts"), "changed", "utf-8");
    await fs.writeFile(path.join(ws.root, "src/b.ts"), "also", "utf-8");
    await expect(commitEffects(dir, ws, await diffTaskWorkspace(ws, unit), { failAfter: 1 })).rejects.toThrow();
    await reconcileCommit(dir, (await pendingCommits(dir))[0], "rollback");
    // Detecting a partial commit is not enough; it must be reversible.
    expect(await fs.readFile(path.join(dir, "src/a.ts"), "utf-8")).toBe("one");
    expect(await fs.readFile(path.join(dir, "src/b.ts"), "utf-8")).toBe("two");
  });

  it("removes a file that did not exist before the commit", async () => {
    const { dir, ws } = await prepared({ "src/a.ts": "one" });
    await fs.writeFile(path.join(ws.root, "src/a.ts"), "changed", "utf-8");
    await fs.writeFile(path.join(ws.root, "src/new.ts"), "new", "utf-8");
    await expect(commitEffects(dir, ws, await diffTaskWorkspace(ws, unit), { failAfter: 2 })).rejects.toThrow();
    await reconcileCommit(dir, (await pendingCommits(dir))[0], "rollback");
    await expect(fs.access(path.join(dir, "src/new.ts"))).rejects.toThrow();
  });

  it("journals a deletion as a completed step", async () => {
    const { dir, ws } = await prepared({ "src/a.ts": "one", "src/b.ts": "two" });
    await fs.rm(path.join(ws.root, "src/b.ts"));
    await fs.writeFile(path.join(ws.root, "src/a.ts"), "changed", "utf-8");
    await expect(commitEffects(dir, ws, await diffTaskWorkspace(ws, unit), { failAfter: 1 })).rejects.toThrow();
    expect((await pendingCommits(dir))[0].done).toHaveLength(1);
  });

  it("finishes an interrupted commit after the task workspace is gone", async () => {
    const { dir, ws } = await prepared({ "src/a.ts": "one", "src/b.ts": "two" });
    await fs.writeFile(path.join(ws.root, "src/a.ts"), "changed", "utf-8");
    await fs.writeFile(path.join(ws.root, "src/b.ts"), "also", "utf-8");
    await expect(commitEffects(dir, ws, await diffTaskWorkspace(ws, unit), { failAfter: 1 })).rejects.toThrow();
    // A restart destroys the temp task workspace; recovery must not need it.
    await fs.rm(ws.root, { recursive: true, force: true });
    await reconcileCommit(dir, (await pendingCommits(dir))[0], "finish");
    expect(await fs.readFile(path.join(dir, "src/b.ts"), "utf-8")).toBe("also");
  });

  it("keeps deletions in the manifest across every rewrite", async () => {
    const { dir, ws } = await prepared({ "src/a.ts": "one", "src/b.ts": "two", "src/c.ts": "three" });
    await fs.rm(path.join(ws.root, "src/c.ts"));
    await fs.writeFile(path.join(ws.root, "src/a.ts"), "changed", "utf-8");
    await fs.writeFile(path.join(ws.root, "src/b.ts"), "also", "utf-8");
    await expect(commitEffects(dir, ws, await diffTaskWorkspace(ws, unit), { failAfter: 2 })).rejects.toThrow();
    // The regular-file branch used to rebuild the manifest without deletions,
    // so recovery lost half the plan.
    expect((await pendingCommits(dir))[0].deletions).toEqual(["src/c.ts"]);
  });

  it("propagates a deletion inside the envelope", async () => {
    const { dir, ws } = await prepared({ "src/a.ts": "one", "src/b.ts": "two" });
    await fs.rm(path.join(ws.root, "src/b.ts"));
    const diff = await diffTaskWorkspace(ws, unit);
    await commitEffects(dir, ws, diff);
    await expect(fs.access(path.join(dir, "src/b.ts"))).rejects.toThrow();
  });
});

describe("startup reconciliation", () => {
  it("rolls back an incomplete commit before any unit is scheduled", async () => {
    const { dir, ws } = await prepared({ "src/a.ts": "one", "src/b.ts": "two" });
    await fs.writeFile(path.join(ws.root, "src/a.ts"), "changed", "utf-8");
    await fs.writeFile(path.join(ws.root, "src/b.ts"), "also", "utf-8");
    await expect(commitEffects(dir, ws, await diffTaskWorkspace(ws, unit), { failAfter: 1 })).rejects.toThrow();
    const { reconcilePendingCommits } = await import("../src/lib/workflow/engine.js");
    expect(await reconcilePendingCommits(dir)).toEqual([expect.stringContaining("rolled back")]);
    expect(await fs.readFile(path.join(dir, "src/a.ts"), "utf-8")).toBe("one");
    expect(await pendingCommits(dir)).toEqual([]);
  });

  it("finishes a commit that journaled every planned path", async () => {
    const { dir, ws } = await prepared({ "src/a.ts": "one" });
    await fs.writeFile(path.join(ws.root, "src/a.ts"), "changed", "utf-8");
    const diff = await diffTaskWorkspace(ws, unit);
    // Journaled complete, then interrupted before the manifest was cleared.
    await expect(commitEffects(dir, ws, diff, { failAfter: 1 })).rejects.toThrow();
    const { reconcilePendingCommits } = await import("../src/lib/workflow/engine.js");
    expect(await reconcilePendingCommits(dir)).toEqual([expect.stringContaining("finished")]);
    expect(await fs.readFile(path.join(dir, "src/a.ts"), "utf-8")).toBe("changed");
  });
});

describe("crash between a canonical write and its journal entry", () => {
  it("rolls back a write the manifest never recorded", async () => {
    const { dir, ws } = await prepared({ "src/a.ts": "one", "src/b.ts": "two" });
    await fs.writeFile(path.join(ws.root, "src/a.ts"), "changed", "utf-8");
    await fs.writeFile(path.join(ws.root, "src/b.ts"), "also", "utf-8");
    // The window: the bytes have landed, `done` does not name the path.
    await expect(commitEffects(dir, ws, await diffTaskWorkspace(ws, unit), { failBetween: 0 }))
      .rejects.toThrow(/before journaling/);
    const [manifest] = await pendingCommits(dir);
    expect(manifest.done).toEqual([]);
    // Restoring only `done` would preserve the unrecorded write.
    await reconcileCommit(dir, manifest, "rollback");
    expect(await fs.readFile(path.join(dir, "src/a.ts"), "utf-8")).toBe("one");
    expect(await fs.readFile(path.join(dir, "src/b.ts"), "utf-8")).toBe("two");
  });

  it("commits from the staged copy, so recovery applies identical bytes", async () => {
    const { dir, ws } = await prepared({ "src/a.ts": "one", "src/b.ts": "two" });
    await fs.writeFile(path.join(ws.root, "src/a.ts"), "changed", "utf-8");
    await fs.writeFile(path.join(ws.root, "src/b.ts"), "also", "utf-8");
    await expect(commitEffects(dir, ws, await diffTaskWorkspace(ws, unit), { failAfter: 1 })).rejects.toThrow();
    const [manifest] = await pendingCommits(dir);
    // The task workspace is gone after a restart; the staged copy is not.
    await fs.rm(ws.root, { recursive: true, force: true });
    await reconcileCommit(dir, manifest, "finish");
    expect(await fs.readFile(path.join(dir, "src/a.ts"), "utf-8")).toBe("changed");
    expect(await fs.readFile(path.join(dir, "src/b.ts"), "utf-8")).toBe("also");
  });
});

describe("durable state reads fail closed", () => {
  it("refuses to report an unreadable commit journal as nothing to recover", async () => {
    const { dir } = await prepared({ "src/a.ts": "one" });
    const commits = path.join(dir, ".malaclaw", "commits");
    await fs.mkdir(commits, { recursive: true });
    await fs.chmod(commits, 0o000);
    try {
      // "No recovery needed" about a workspace nobody could inspect is the
      // most dangerous possible answer here.
      await expect(pendingCommits(dir)).rejects.toThrow(/cannot read/i);
    } finally {
      await fs.chmod(commits, 0o755);
    }
  });
});
