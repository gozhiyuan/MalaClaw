import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { downloadArtifact, listArtifacts, readArtifact } from "../services/artifact-reader.js";

const dirs: string[] = [];
afterEach(async () => { while (dirs.length) await fs.rm(dirs.pop()!, { recursive: true, force: true }); });
describe("artifact reader", () => {
  it("lists only declared outputs and refuses undeclared files", async () => {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "malaclaw-artifacts-")); dirs.push(workspace);
    await fs.mkdir(path.join(workspace, "reports"), { recursive: true });
    await fs.writeFile(path.join(workspace, "malaclaw.yaml"), "version: 1\nproject:\n  id: artifact-fixture\nworkflow:\n  ir_version: 2\n  stages:\n    - id: report\n      owner: pm\n      outputs: [reports/report.md]\n");
    await fs.writeFile(path.join(workspace, "reports", "report.md"), "# declared\n");
    await fs.writeFile(path.join(workspace, ".env"), "SECRET=never-preview\n");
    const artifacts = await listArtifacts(workspace);
    expect(artifacts).toHaveLength(1); expect(artifacts[0].path).toBe("reports/report.md");
    await expect(downloadArtifact(workspace, artifacts[0].id)).resolves.toMatchObject({ artifact: { path: "reports/report.md" } });
    await expect(downloadArtifact(workspace, Buffer.from(".env").toString("base64url"))).rejects.toMatchObject({ statusCode: 404 });
    await expect(readArtifact(workspace, Buffer.from(".env").toString("base64url"))).rejects.toThrow(/not declared/);
  });

  it("bounds a large preview and never splits a multi-byte character", async () => {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "malaclaw-artifacts-big-")); dirs.push(workspace);
    await fs.mkdir(path.join(workspace, "reports"), { recursive: true });
    await fs.writeFile(path.join(workspace, "malaclaw.yaml"), "version: 1\nproject:\n  id: artifact-fixture\nworkflow:\n  ir_version: 2\n  stages:\n    - id: report\n      owner: pm\n      outputs: [reports/big.md]\n");
    // Three-byte characters guarantee the 256_000-byte cut lands mid-sequence.
    await fs.writeFile(path.join(workspace, "reports", "big.md"), "汉".repeat(200_000), "utf8");

    const [artifact] = await listArtifacts(workspace);
    const preview = await readArtifact(workspace, artifact.id);

    expect(preview.truncated).toBe(true);
    expect(Buffer.byteLength(preview.content, "utf8")).toBeLessThanOrEqual(256_000);
    // A byte-level cut would leave U+FFFD; a codepoint-safe cut cannot.
    expect(preview.content).not.toContain("�");
    expect(new Set(preview.content)).toEqual(new Set(["汉"]));
  });

  it("refuses to buffer a download above the size limit", async () => {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "malaclaw-artifacts-huge-")); dirs.push(workspace);
    await fs.mkdir(path.join(workspace, "reports"), { recursive: true });
    await fs.writeFile(path.join(workspace, "malaclaw.yaml"), "version: 1\nproject:\n  id: artifact-fixture\nworkflow:\n  ir_version: 2\n  stages:\n    - id: report\n      owner: pm\n      outputs: [reports/huge.jsonl]\n");
    const handle = await fs.open(path.join(workspace, "reports", "huge.jsonl"), "w");
    await handle.truncate(64 * 1024 * 1024 + 1); // sparse: large apparent size, no real disk cost
    await handle.close();

    const [artifact] = await listArtifacts(workspace);
    await expect(downloadArtifact(workspace, artifact.id)).rejects.toMatchObject({ statusCode: 413 });
  });
});
