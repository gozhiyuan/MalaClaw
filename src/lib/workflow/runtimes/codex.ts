import path from "node:path";
import fs from "node:fs";
import type { RuntimeHealth, StageRunRequest, StageRunResult, WorkerRuntime } from "./base.js";
import { CLI_HARNESS_CAPABILITIES, effectRoot } from "./base.js";
import { classifyCliFailure, collectProducedFiles, quotaRetryAfterMs } from "./classify.js";
import { runSubprocess } from "./subprocess.js";

export type CodexOptions = {
  /** CLI binary (default "codex"). Tests point this at a stub. */
  bin?: string;
  /** Replace the entire argument list (tests / CLI-version drift escape hatch). */
  argsOverride?: string[];
  /** Extra args inserted before the trailing "-" (stdin prompt marker). */
  extraArgs?: string[];
};

// Known macOS bundle locations, newest first: the codex CLI ships inside
// ChatGPT.app since late 2026; older installs used a standalone Codex.app.
const MACOS_CODEX_APP_BINS = [
  "/Applications/ChatGPT.app/Contents/Resources/codex",
  "/Applications/Codex.app/Contents/Resources/codex",
];

function defaultCodexBin(): string {
  const envBin = process.env.MALACLAW_CODEX_BIN?.trim();
  if (envBin) return envBin;
  for (const bin of MACOS_CODEX_APP_BINS) {
    if (fs.existsSync(bin)) return bin;
  }
  return "codex";
}

/** `codex exec` prints a "tokens used" trailer. The format varies by CLI
 *  version: "tokens used: 1,234" on one line, or the number on the next line.
 *  Returns the last match so intermediate progress lines don't win. */
export function parseCodexTokensUsed(output: string): number | undefined {
  const matches = [...output.matchAll(/tokens used:?\s*[\r\n]*\s*(\d[\d,]*)/gi)];
  if (matches.length === 0) return undefined;
  const value = Number(matches[matches.length - 1][1].replace(/,/g, ""));
  return Number.isFinite(value) && value > 0 ? value : undefined;
}

/** Extract the terminal usage envelope from `codex exec --json`.
 *
 * The CLI's JSONL stream has useful progress items, but the authoritative
 * usage is only published on `turn.completed`. Cached input is a subset of
 * input tokens, so it is deliberately not added a second time. Reasoning
 * tokens are a separate output category and are included in the recorded
 * total. Malformed/interleaved lines are ignored to retain the text-trailer
 * fallback for older CLI versions and wrapper scripts. */
export function parseCodexJsonUsage(output: string): StageRunResult["usage"] | undefined {
  let latest: { input?: number; output?: number; reasoning?: number } | undefined;
  const finite = (value: unknown): number | undefined =>
    typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
  for (const line of output.split(/\r?\n/)) {
    try {
      const event = JSON.parse(line) as {
        type?: unknown;
        usage?: { input_tokens?: unknown; output_tokens?: unknown; reasoning_output_tokens?: unknown };
      };
      if (event.type !== "turn.completed" || !event.usage) continue;
      const input = finite(event.usage.input_tokens);
      const outputTokens = finite(event.usage.output_tokens);
      const reasoning = finite(event.usage.reasoning_output_tokens);
      if (input !== undefined || outputTokens !== undefined || reasoning !== undefined) {
        latest = { input, output: outputTokens, reasoning };
      }
    } catch {
      // JSONL may be interleaved with a wrapper's diagnostic output.
    }
  }
  if (!latest) return undefined;
  const input = latest.input ?? 0;
  const outputTokens = (latest.output ?? 0) + (latest.reasoning ?? 0);
  return {
    ...(latest.input !== undefined ? { input_tokens: input } : {}),
    ...(latest.output !== undefined || latest.reasoning !== undefined ? { output_tokens: outputTokens } : {}),
    total_tokens: input + outputTokens,
  };
}

export function buildCodexArgs(req: StageRunRequest, options: CodexOptions = {}): string[] {
  return options.argsOverride ?? [
    "exec",
    "--json",
    "--sandbox", "workspace-write",
    "--skip-git-repo-check",
    "--ephemeral",
    ...(req.model ? ["-m", req.model] : []),
    ...(req.modelReasoningEffort ? ["-c", `model_reasoning_effort=${JSON.stringify(req.modelReasoningEffort)}`] : []),
    ...(options.extraArgs ?? []),
    ...(req.imagePaths ?? []).flatMap((image) => ["--image", image]),
    "-", // read the prompt from stdin
  ];
}

/** Headless Codex worker: `codex exec` (non-interactive by design) with a
 *  workspace-write sandbox. The stage contract goes in via stdin. Flags
 *  current as of 2026-07 — adjust via options if the CLI changes. */
export class CodexRuntime implements WorkerRuntime {
  readonly id = "codex";
  // `codex exec --image <file>` is a real multimodal prompt attachment, not
  // a textual path hint. Visual review stages therefore get image evidence.
  readonly capabilities = { ...CLI_HARNESS_CAPABILITIES, image_input: true };
  private readonly options: CodexOptions;

  constructor(options: CodexOptions = {}) {
    this.options = options;
  }

  private bin(): string {
    return this.options.bin ?? defaultCodexBin();
  }

  async checkAvailable(): Promise<RuntimeHealth> {
    const probe = await runSubprocess({
      bin: this.bin(),
      args: ["--version"],
      cwd: process.cwd(),
      timeoutMs: 5_000,
      logPath: path.join(process.env.TMPDIR ?? "/tmp", "malaclaw-codex-probe.log"),
    });
    const available = probe.code === 0 && !probe.spawnError;
    return {
      available,
      supports_headless: true,
      max_concurrent: 2,
      requires_isolated_workspace: false,
      detail: available ? probe.output.trim().split("\n")[0] : probe.spawnError ?? "codex CLI not found",
    };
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
    const logPath =
      req.logPath ?? path.join(req.workspaceDir, ".malaclaw", "flow", "logs", `${req.unitKey}.log`);
    const args = buildCodexArgs(req, this.options);

    const result = await runSubprocess({
      bin: this.bin(),
      args,
      cwd: effectRoot(req),
      stdinText: req.instructions,
      timeoutMs: req.timeoutMs,
      logPath,
      abortSignal: req.abortSignal,
    });

    if (result.timedOut) {
      return { outcome: "timeout", producedFiles: [], message: "codex timed out", logRef: logPath };
    }
    if (result.aborted) {
      return { outcome: "cancelled", producedFiles: [], message: "operator cancelled Codex", logRef: logPath };
    }
    if (result.spawnError) {
      return { outcome: "worker_error", producedFiles: [], message: result.spawnError, logRef: logPath };
    }
    if (result.code === 0) {
      const usage = parseCodexJsonUsage(result.output);
      const totalTokens = usage?.total_tokens ?? parseCodexTokensUsed(result.output);
      return {
        outcome: "success",
        producedFiles: await collectProducedFiles(effectRoot(req), req.outputs),
        logRef: logPath,
        usage: usage ?? (totalTokens !== undefined ? { total_tokens: totalTokens } : undefined),
      };
    }
    const outcome = classifyCliFailure(result.output);
    // A failed call can still have spent tokens; what the CLI reported counts.
    const usage = parseCodexJsonUsage(result.output);
    return {
      outcome,
      producedFiles: [],
      message: result.output.slice(0, 500),
      logRef: logPath,
      ...(usage ? { usage } : {}),
      ...(outcome === "quota_exhausted" ? { retryAfterMs: quotaRetryAfterMs(result.output) } : {}),
    };
  }
}
