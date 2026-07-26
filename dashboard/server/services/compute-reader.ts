import fs from "node:fs/promises";
import path from "node:path";
import { resolveWithin } from "../../../dist/lib/workflow/safe-paths.js";

export type ComputeJobView = {
  studyId: string;
  adapterId: string;
  jobId: string;
  submittedAt: string;
};

/** Read durable remote-job handles without returning their opaque provider
 * payload. A dashboard operator can correlate a job, but cannot retrieve
 * credentials, signed URLs, or adapter-private scheduling metadata. */
export async function listComputeJobs(workspace: string): Promise<ComputeJobView[]> {
  const directory = resolveWithin(workspace, "runs/remote-jobs");
  let names: string[];
  try { names = await fs.readdir(directory); } catch { return []; }
  const jobs = await Promise.all(names.filter((name) => /^[A-Za-z0-9._-]+\.json$/.test(name)).map(async (name) => {
    try {
      const raw: unknown = JSON.parse(await fs.readFile(path.join(directory, name), "utf8"));
      if (!raw || typeof raw !== "object") return null;
      const value = raw as { study_id?: unknown; submitted_at?: unknown; handle?: { adapter_id?: unknown; job_id?: unknown } };
      if (typeof value.study_id !== "string" || typeof value.submitted_at !== "string" || typeof value.handle?.adapter_id !== "string" || typeof value.handle.job_id !== "string") return null;
      return { studyId: value.study_id, adapterId: value.handle.adapter_id, jobId: value.handle.job_id, submittedAt: value.submitted_at };
    } catch { return null; }
  }));
  return jobs.filter((job): job is ComputeJobView => job !== null).sort((left, right) => right.submittedAt.localeCompare(left.submittedAt));
}
