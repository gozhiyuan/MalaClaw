import type { StageRunOutcome } from "../../schema.js";
import type { WorkflowCommand } from "../../schema.js";
import type { WorkerFailure } from "../failure-protocol.js";

/** What a runtime can actually do. The engine validates stage requirements
 *  against these BEFORE execution, so a mismatched stage fails fast with a
 *  clear error instead of a mid-run worker failure. */
export type RuntimeCapabilities = {
  /** Writes exactly one model response into one concrete output file. */
  single_output: boolean;
  /** Can read the workspace and write multiple declared outputs. */
  multi_file_edit: boolean;
  /** Can invoke the stage-declared command as a tool during generation. */
  declared_command_tool: boolean;
  /** Provider-native tool/function calling beyond the declared command. */
  provider_tool_calling: boolean;
  /** Full CLI harness: shell tools, file tools, skills, MCP. */
  cli_harness_tools: boolean;
  /** Can attach workspace image files to a worker prompt as visual input. */
  image_input?: boolean;
  /** Runs with its working directory set to `taskWorkspaceRoot` when the engine
   * supplies one. A runtime that cannot must declare `false` rather than
   * silently writing into the canonical workspace. */
  honours_task_workspace: boolean;
  /** Emits WorkerEvents during a run. A runtime that does not is supervised by
   * process liveness alone, which cannot renew a lease mid-run. */
  emits_progress?: boolean;
  /** Runs a metered model, so an attempt that returns without a token count
   * spent an unknown amount rather than nothing. */
  meters_usage?: boolean;
};

export type RuntimeHealth = {
  available: boolean;
  supports_headless: boolean;
  max_concurrent?: number;
  requires_isolated_workspace?: boolean;
  detail?: string;
};

/** The uniform event stream every runtime may emit. It exists so the engine can
 * renew a lease and record a checkpoint mid-run, which a request/response
 * interface cannot support, and so a future adapter is configuration rather
 * than an architectural change. */
export type WorkerEvent =
  | { type: "started" }
  | { type: "progress"; completed: number; total?: number; checkpoint?: unknown }
  | { type: "tool_call"; tool: string; idempotencyKey: string }
  | { type: "artifact_changed"; path: string; digest: string }
  | { type: "checkpoint"; state: unknown }
  | { type: "completed"; structuredOutput?: unknown }
  | { type: "interrupted"; reason: "quota" | "provider" | "operator" }
  | { type: "failed"; error: { code: string; message: string } };

export type StageRunRequest = {
  workspaceDir: string;
  /** Isolated workspace materialized from the unit's declared reads. When set,
   * every runtime uses it as the working directory; the canonical workspace is
   * never exposed to a worker that declared effects. */
  taskWorkspaceRoot?: string;
  /** Optional. A runtime that does not emit simply never calls it, and the
   * engine falls back to process-liveness heartbeats. */
  onEvent?: (event: WorkerEvent) => void;
  unitKey: string;
  owner: string;
  /** Rendered stage-contract prompt (also persisted to prompts/ by the engine). */
  instructions: string;
  /** Declared output paths; concrete paths are the contract the worker must satisfy. */
  outputs: string[];
  command?: WorkflowCommand;
  /** Stage-granted harness tools (claude-code --allowedTools). Additive to
   *  the runtime's safe defaults; ignored by non-harness runtimes. */
  allowedTools?: string[];
  /** Absolute image paths supplied as first-class visual prompt inputs. */
  imagePaths?: string[];
  timeoutMs: number;
  /** Set by the engine for a confirmed operator cancellation. Runtimes must
   * terminate their child process and return the `cancelled` outcome. */
  abortSignal?: AbortSignal;
  model?: string;
  /** Runtime-specific model thinking budget. Codex maps this to its
   * `model_reasoning_effort` config override. */
  modelReasoningEffort?: string;
  promptPath?: string;
  logPath?: string;
  /** Persisted opaque handle from an earlier remote-job submit/poll call. */
  remoteJob?: { adapter: string; jobId: string; status: "submitted" | "queued" | "running" | "succeeded" | "failed" | "cancelled"; submittedAt: string; command?: WorkflowCommand };
  /** Explicit lifecycle operation used by the engine for durable remote-job
   * cancellation and by the runtime for result collection. */
  remoteOperation?: "submit" | "status" | "collect" | "cancel";
  /** Persist a validated provider handle BEFORE polling/collection continues.
   * The runtime awaits this; emitting a progress event is not durable storage. */
  persistRemoteJob?: (handle: NonNullable<StageRunResult["remoteJob"]>) => Promise<void>;
  /** Persist dispatch intent before the adapter can process a submission.
   * Reject when an earlier submission remains unreconciled. */
  beforeRemoteSubmit?: () => Promise<void>;
};

export type StageRunResult = {
  outcome: StageRunOutcome;
  /** Optional structured failure; never substitutes for validation on success. */
  failure?: WorkerFailure;
  /** Concrete files the runtime claims to have produced. */
  producedFiles: string[];
  message?: string;
  logRef?: string;
  /** Provider-reported wait before a quota retry, when a concrete reset time
   * can be parsed from the CLI failure output. */
  retryAfterMs?: number;
  remoteJob?: { adapter: string; jobId: string; status: "submitted" | "queued" | "running" | "succeeded" | "failed" | "cancelled"; submittedAt: string; command?: WorkflowCommand };
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    /** Some CLIs (codex) only report a combined total. */
    total_tokens?: number;
    cost_usd?: number;
  };
};

/** The execution boundary. The engine owns scheduling, retries, validation,
 *  and state; a runtime only knows how to run one unit of work headlessly. */
export interface WorkerRuntime {
  readonly id: string;
  readonly capabilities: RuntimeCapabilities;
  /**
   * True only when the runtime actually enforces a stage's `allowed_tools`.
   *
   * `allowed_tools` is Claude-Code-shaped (`--allowedTools`). A runtime that
   * ignores it must not have those names presented to its worker as an
   * exhaustive whitelist, or the worker concludes it may use nothing.
   */
  readonly enforcesToolGrant?: boolean;
  checkAvailable(): Promise<RuntimeHealth>;
  runStage(req: StageRunRequest): Promise<StageRunResult>;
}

export const SINGLE_OUTPUT_API_CAPABILITIES: RuntimeCapabilities = {
  single_output: true,
  multi_file_edit: false,
  declared_command_tool: false,
  provider_tool_calling: false,
  cli_harness_tools: false,
  // The engine writes the single output; the worker never chooses a path.
  honours_task_workspace: true,
  emits_progress: true,
  meters_usage: true,
};

export const CLI_HARNESS_CAPABILITIES: RuntimeCapabilities = {
  single_output: true,
  multi_file_edit: true,
  declared_command_tool: true, // the harness can run the declared command itself
  provider_tool_calling: true,
  cli_harness_tools: true,
  honours_task_workspace: true,
  emits_progress: true,
  meters_usage: true,
};

export const DETERMINISTIC_CAPABILITIES: RuntimeCapabilities = {
  single_output: true,
  multi_file_edit: true,
  declared_command_tool: true,
  provider_tool_calling: false,
  cli_harness_tools: false,
  honours_task_workspace: true,
  emits_progress: true,
};

/** Where a worker's EFFECTS go.
 *
 * Everything a worker reads or writes resolves against this: its working
 * directory, its declared outputs, the root it is told about. The canonical
 * workspace is reserved for engine-owned artifacts — logs, prompts, flow state
 * — which are not worker effects and must not travel into an isolated copy.
 *
 * Resolving an output against the canonical workspace while running the process
 * in the task copy is the specific bug this exists to prevent: the file lands
 * outside the isolated tree, so the diff sees nothing, ownership is never
 * validated, and neither rollback nor the commit journal knows it happened. */
export function effectRoot(req: Pick<StageRunRequest, "workspaceDir" | "taskWorkspaceRoot">): string {
  return req.taskWorkspaceRoot ?? req.workspaceDir;
}
