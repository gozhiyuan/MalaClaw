import path from "node:path";
import fsp from "node:fs/promises";
import { createHash } from "node:crypto";
import type { RuntimeHealth, StageRunRequest, StageRunResult, WorkerRuntime } from "./base.js";
import { DETERMINISTIC_CAPABILITIES, effectRoot } from "./base.js";
import { runSubprocess } from "./subprocess.js";
import { decodeWorkerFailure } from "../failure-protocol.js";

/** Deterministic-script worker: runs the stage's structured command
 *  (no shell interpolation) with the stage contract exposed via env vars.
 *  Use this for reproducible local tools, data preparation, and build steps. */
export class ScriptRuntime implements WorkerRuntime {
  readonly id = "script";
  readonly capabilities = DETERMINISTIC_CAPABILITIES;

  async checkAvailable(): Promise<RuntimeHealth> {
    return { available: true, supports_headless: true, max_concurrent: 2 };
  }

  async runStage(req: StageRunRequest): Promise<StageRunResult> {
    if (!req.command) {
      return { outcome: "tool_missing", producedFiles: [], message: "script runtime requires command" };
    }

    const emit = req.onEvent ?? (() => {});
    emit({ type: "started" });
    const logPath = req.logPath ?? path.join(req.workspaceDir, ".malaclaw", "flow", "logs", `${req.unitKey}.log`);
    const result = await runSubprocess({
      bin: req.command.cmd,
      args: req.command.args,
      cwd: effectRoot(req),
      timeoutMs: req.timeoutMs,
      logPath,
      abortSignal: req.abortSignal,
      env: {
        MALACLAW_WORKSPACE: effectRoot(req),
        MALACLAW_UNIT_KEY: req.unitKey,
        MALACLAW_STAGE_OUTPUTS: JSON.stringify(req.outputs),
        ...(req.promptPath ? { MALACLAW_PROMPT_PATH: req.promptPath } : {}),
        ...(req.logPath ? { MALACLAW_LOG_PATH: req.logPath } : {}),
        ...(req.model ? { MALACLAW_MODEL: req.model } : {}),
      },
    });

    if (result.timedOut) {
      emit({ type: "failed", error: { code: "timeout", message: "script timed out" } });
      return { outcome: "timeout", producedFiles: [], message: "script timed out", logRef: logPath };
    }
    if (result.aborted) {
      // An operator stop is an interruption, not a failed strategy.
      emit({ type: "interrupted", reason: "operator" });
      return { outcome: "cancelled", producedFiles: [], message: "operator cancelled script", logRef: logPath };
    }
    if (result.spawnError) {
      emit({ type: "failed", error: { code: "spawn_error", message: result.spawnError } });
      return { outcome: "worker_error", producedFiles: [], message: result.spawnError, logRef: logPath };
    }
    if (result.code === 0) {
      // Report only the declared outputs the run actually produced; announcing
      // one that is absent would let a downstream unit read a promise as a fact.
      for (const rel of req.outputs) {
        const full = path.join(effectRoot(req), rel);
        const bytes = await fsp.readFile(full).catch(() => null);
        if (bytes === null) continue;
        emit({ type: "artifact_changed", path: rel, digest: createHash("sha256").update(bytes).digest("hex") });
      }
      emit({ type: "completed" });
      return { outcome: "success", producedFiles: req.outputs, logRef: logPath };
    }
    const failure = decodeWorkerFailure(result.output);
    emit({ type: "failed", error: { code: failure?.code ?? `exit_${result.code}`,
      message: failure?.message ?? `script exited with code ${result.code}` } });
    return {
      outcome: "worker_error",
      producedFiles: [],
      message: failure?.message ?? `script exited with code ${result.code}`,
      ...(failure ? { failure } : {}),
      logRef: logPath,
    };
  }
}
