import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { listComputeJobs } from "../services/compute-reader.js";

const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true }))); });

describe("compute reader", () => {
  it("normalizes durable handles without exposing opaque provider data", async () => {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "malaclaw-compute-")); dirs.push(workspace);
    await fs.mkdir(path.join(workspace, "runs", "remote-jobs"), { recursive: true });
    await fs.writeFile(path.join(workspace, "runs", "remote-jobs", "primary.json"), JSON.stringify({ version: 1, study_id: "primary", submitted_at: "2026-07-25T00:00:00.000Z", handle: { version: 1, adapter_id: "modal", job_id: "job-7", opaque: { token: "never expose" } } }));
    await expect(listComputeJobs(workspace)).resolves.toEqual([{ studyId: "primary", adapterId: "modal", jobId: "job-7", submittedAt: "2026-07-25T00:00:00.000Z" }]);
  });
});
