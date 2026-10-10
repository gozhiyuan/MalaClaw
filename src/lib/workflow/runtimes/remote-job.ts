import path from "node:path";
import { z } from "zod";
import type { RuntimeHealth, StageRunRequest, StageRunResult, WorkerRuntime } from "./base.js";
import { DETERMINISTIC_CAPABILITIES, effectRoot } from "./base.js";
import { runSubprocess } from "./subprocess.js";

const AdapterResponse = z.object({
  version: z.literal(1), status: z.enum(["queued", "running", "succeeded", "failed", "cancelled"]),
  job_id: z.string().min(1), adapter: z.string().min(1).optional(),
  retry_after_seconds: z.number().finite().nonnegative().optional(), message: z.string().optional(),
});
type AdapterResponse = z.infer<typeof AdapterResponse>;

function parseAdapterResponse(output: string): AdapterResponse | null {
  const responses: AdapterResponse[] = [];
  for (const line of output.trim().split("\n")) {
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === "object" && "job_id" in parsed) {
        const response = AdapterResponse.safeParse(parsed);
        if (!response.success) return null;
        responses.push(response.data);
      }
    } catch { /* adapter logs may precede its machine-readable response */ }
  }
  return responses.length === 1 ? responses[0]! : null;
}

function receiptFailure(code: "invalid_remote_receipt" | "remote_identity_mismatch" | "remote_receipt_unpersisted" | "remote_submit_uncertain",
  remoteJob?: StageRunResult["remoteJob"]): StageRunResult {
  const message = code === "remote_submit_uncertain" ? "Remote submission outcome is unknown; provider processing is not confirmed."
    : code === "remote_receipt_unpersisted" ? "Remote provider receipt could not be persisted; collection was not continued."
    : code === "remote_identity_mismatch" ? "Remote adapter response belongs to a different job or provider."
    : "Remote adapter emitted an invalid or ambiguous version-1 receipt.";
  return { outcome: "worker_error", producedFiles: [], message, ...(remoteJob ? { remoteJob } : {}), failure: {
    version: 1, code, failure_class: "operator_state", message,
    remediation: "Reconcile the provider's job and durable handle before retrying; do not blindly submit another job.", retryable: false,
  } };
}

/** A generic external-job bridge. A workspace-owned adapter receives one JSON
 * request (`submit`, `status`, `collect`, or `cancel`) and returns one JSON
 * response line. The engine owns the persisted handle; provider credentials
 * never enter state, telemetry, or publication artifacts. */
export class RemoteJobRuntime implements WorkerRuntime {
  readonly id = "remote-job";
  readonly capabilities = DETERMINISTIC_CAPABILITIES;

  async checkAvailable(): Promise<RuntimeHealth> { return { available: true, supports_headless: true, max_concurrent: 4 }; }

  private async invoke(req: StageRunRequest, operation: "submit" | "status" | "collect" | "cancel", logPath: string, abortSignal?: AbortSignal) {
    if (!req.command) throw new Error("remote-job runtime requires an adapter command");
    return runSubprocess({
      bin: req.command.cmd, args: req.command.args, cwd: effectRoot(req), timeoutMs: req.timeoutMs, logPath, abortSignal,
      stdinText: JSON.stringify({ version: 1, operation, workspace: effectRoot(req), unit_key: req.unitKey, outputs: req.outputs, job: req.remoteJob ?? null }),
      env: { MALACLAW_REMOTE_OPERATION: operation },
    });
  }

  private handle(req: StageRunRequest, response: AdapterResponse): { remoteJob: NonNullable<StageRunResult["remoteJob"]> } {
    return { remoteJob: { adapter: response.adapter ?? req.remoteJob?.adapter ?? req.command!.cmd, jobId: response.job_id, status: response.status, submittedAt: req.remoteJob?.submittedAt ?? new Date().toISOString(), command: req.command } };
  }

  private matches(req: StageRunRequest, response: AdapterResponse): boolean {
    return !req.remoteJob || (response.job_id === req.remoteJob.jobId && (!response.adapter || response.adapter === req.remoteJob.adapter));
  }

  private async persist(req: StageRunRequest, handle: NonNullable<StageRunResult["remoteJob"]>): Promise<boolean> {
    try { await req.persistRemoteJob?.(handle); return true; }
    catch { return false; }
  }

  async runStage(req: StageRunRequest): Promise<StageRunResult> {
    const emit = req.onEvent ?? (() => {});
    emit({ type: "started" });
    const result = await this.execute(req);
    // Reports what the runtime actually returned. A runtime that emits nothing
    // can be supervised only by process liveness, which cannot renew a lease
    // or record a checkpoint mid-run.
    if (result.outcome === "success") emit({ type: "completed" });
    else if (result.outcome === "cancelled") emit({ type: "interrupted", reason: "operator" });
    else emit({ type: "failed", error: { code: result.outcome, message: result.message ?? result.outcome } });
    return result;
  }

  private async execute(req: StageRunRequest): Promise<StageRunResult> {
    if (!req.command) return { outcome: "tool_missing", producedFiles: [], message: "remote-job runtime requires an adapter command" };
    const logPath = req.logPath ?? path.join(req.workspaceDir, ".malaclaw", "flow", "logs", `${req.unitKey}.log`);
    const operation = req.remoteOperation ?? (req.remoteJob ? "status" : "submit");
    if (operation === "submit") {
      try { await req.beforeRemoteSubmit?.(); }
      catch { return receiptFailure("remote_submit_uncertain", req.remoteJob); }
    }
    const result = await this.invoke(req, operation, logPath, req.abortSignal);
    if (result.timedOut || result.aborted) {
      const early = parseAdapterResponse(result.output);
      if (early) {
        if (!this.matches(req, early)) return receiptFailure("remote_identity_mismatch", req.remoteJob);
        const handle = this.handle(req, early);
        if (!await this.persist(req, handle.remoteJob)) return receiptFailure("remote_receipt_unpersisted", handle.remoteJob);
        req = { ...req, remoteJob: handle.remoteJob };
      }
    }
    if (result.timedOut) return !req.remoteJob && operation === "submit" ? receiptFailure("remote_submit_uncertain")
      : { outcome: "timeout", producedFiles: [], message: `remote adapter ${operation} timed out`, logRef: logPath, remoteJob: req.remoteJob };
    if (result.aborted) {
      // An aborted local poll must not strand a remote GPU job. Use a fresh
      // signal for best-effort provider cancellation, then preserve the handle.
      if (req.remoteJob) {
        const cancelled = await this.invoke(req, "cancel", logPath).catch(() => null);
        const response = cancelled ? parseAdapterResponse(cancelled.output) : null;
        if (response && !this.matches(req, response)) return receiptFailure("remote_identity_mismatch", req.remoteJob);
        if (response) {
          const handle = this.handle(req, response);
          if (!await this.persist(req, handle.remoteJob)) return receiptFailure("remote_receipt_unpersisted", handle.remoteJob);
          return { outcome: "cancelled", producedFiles: [], message: response.message ?? "remote job cancellation requested", logRef: logPath, ...handle };
        }
      }
      if (!req.remoteJob && operation === "submit") return receiptFailure("remote_submit_uncertain");
      return { outcome: "cancelled", producedFiles: [], message: "remote adapter cancelled", logRef: logPath, remoteJob: req.remoteJob };
    }
    if (result.spawnError) return { outcome: "worker_error", producedFiles: [], message: result.spawnError, logRef: logPath };
    const response = parseAdapterResponse(result.output);
    if (!response) return receiptFailure("invalid_remote_receipt", req.remoteJob);
    if (!this.matches(req, response)) return receiptFailure("remote_identity_mismatch", req.remoteJob);
    const handle = this.handle(req, response);
    if (!await this.persist(req, handle.remoteJob)) return receiptFailure("remote_receipt_unpersisted", handle.remoteJob);
    if (operation === "cancel") {
      return response.status === "cancelled" || response.status === "succeeded"
        ? { outcome: "cancelled", producedFiles: [], message: response.message ?? `remote job ${response.status}`, logRef: logPath, ...handle }
        : { outcome: "worker_error", producedFiles: [], message: response.message ?? `remote job did not cancel (${response.status})`, logRef: logPath, ...handle };
    }
    if (response.status === "queued" || response.status === "running") return { outcome: "remote_pending", producedFiles: [], message: response.message, logRef: logPath, ...handle, retryAfterMs: Math.min(2_147_483_647, Math.max(1, response.retry_after_seconds ?? 30) * 1000) };
    if (response.status === "cancelled") return { outcome: "cancelled", producedFiles: [], message: response.message ?? "remote job cancelled", logRef: logPath, ...handle };
    if (response.status === "failed" || result.code !== 0) return { outcome: "worker_error", producedFiles: [], message: response.message ?? `remote job ${response.status}`, logRef: logPath, ...handle };
    if (operation === "collect") return { outcome: "success", producedFiles: req.outputs, message: response.message, logRef: logPath, ...handle };
    // A provider reporting completed only proves compute finished. A separate
    // collect call must materialize declared artifacts before validators run.
    const collected = await this.invoke({ ...req, remoteJob: handle.remoteJob }, "collect", logPath, req.abortSignal);
    if (collected.timedOut || collected.spawnError || collected.aborted) return { outcome: collected.aborted ? "cancelled" : collected.timedOut ? "timeout" : "worker_error", producedFiles: [], message: "remote result collection did not complete", logRef: logPath, ...handle };
    const collection = parseAdapterResponse(collected.output);
    if (!collection) return receiptFailure("invalid_remote_receipt", handle.remoteJob);
    if (!this.matches({ ...req, remoteJob: handle.remoteJob }, collection)) return receiptFailure("remote_identity_mismatch", handle.remoteJob);
    if (collection.status !== "succeeded" || collected.code !== 0) return { outcome: "worker_error", producedFiles: [], message: collection.message ?? "remote adapter collect must report succeeded", logRef: logPath, ...handle };
    const final = this.handle({ ...req, remoteJob: handle.remoteJob }, collection);
    if (!await this.persist(req, final.remoteJob)) return receiptFailure("remote_receipt_unpersisted", final.remoteJob);
    return { outcome: "success", producedFiles: req.outputs, message: collection.message, logRef: logPath, ...final };
  }
}
