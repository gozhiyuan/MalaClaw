import { spawn } from "node:child_process";
import type { WorkflowCommand } from "../schema.js";
import {
  BUILTIN_VALIDATOR_IDS,
  getBuiltinValidator,
  isBuiltinValidator,
} from "./validator-registry.js";
import {
  finding,
  isBlocking,
  ValidatorProtocolResponse,
  type ValidatorFinding,
} from "./validator-types.js";

export { BUILTIN_VALIDATOR_IDS, isBuiltinValidator };
export type { ValidatorFinding };

export type ValidatorReport = {
  pass: boolean;
  /** Human-readable lines. Unchanged shape: retry prompts, failure records and
   *  `unit.lastError` all consume this. */
  findings: string[];
  /** Structured view of the same findings, in the same order. */
  items: ValidatorFinding[];
};

const VALIDATOR_TIMEOUT_MS = 120_000;

function outputLines(value: string): string[] {
  // Node runtime chatter (ExperimentalWarning etc.) is not a finding.
  return value.split("\n").map((line) => line.trim())
    .filter(Boolean)
    .filter((line) => !/^\(node:\d+\)|^\(Use `node --trace/.test(line));
}

function commandLabel(command: WorkflowCommand): string {
  return [command.cmd, ...command.args].join(" ");
}

type SubprocessResult = { code: number | null; stdout: string; stderr: string; failedToStart?: string; timedOut?: boolean };

function spawnValidator(
  command: WorkflowCommand,
  outputs: string[],
  workspaceDir: string,
): Promise<SubprocessResult> {
  return new Promise((resolve) => {
    const child = spawn(command.cmd, command.args, {
      cwd: workspaceDir,
      env: {
        ...process.env,
        MALACLAW_WORKSPACE: workspaceDir,
        MALACLAW_VALIDATOR_OUTPUTS: JSON.stringify(outputs),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });

    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      resolve({ code: null, stdout: "", stderr: "", timedOut: true });
    }, VALIDATOR_TIMEOUT_MS);

    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ code: null, stdout: "", stderr: "", failedToStart: err.message });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({
        code,
        stdout: Buffer.concat(stdout).toString("utf-8"),
        stderr: Buffer.concat(stderr).toString("utf-8"),
      });
    });
  });
}

/** Parse a structured protocol response from the final stdout line, if present. */
function parseProtocolResponse(stdout: string): ValidatorProtocolResponse | null {
  const lines = stdout.split("\n").map((line) => line.trim()).filter(Boolean);
  const last = lines.at(-1);
  if (!last || !last.startsWith("{")) return null;
  try {
    const parsed = ValidatorProtocolResponse.safeParse(JSON.parse(last));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

async function runValidatorCommand(
  command: WorkflowCommand,
  outputs: string[],
  workspaceDir: string,
): Promise<ValidatorFinding[]> {
  const label = commandLabel(command);
  const result = await spawnValidator(command, outputs, workspaceDir);

  if (result.timedOut) {
    return [finding("validator_timeout", `external validator timed out: ${label}`, {
      retryable: false, source: label,
    })];
  }
  if (result.failedToStart !== undefined) {
    return [finding(
      "validator_failed_to_start",
      `external validator failed to start: ${label}: ${result.failedToStart}`,
      { retryable: false, source: label },
    )];
  }

  // Mode 2: structured final JSON line. Authoritative when present.
  const structured = parseProtocolResponse(result.stdout);
  if (structured) {
    const items = structured.findings.map((item) => finding(item.code, item.message, {
      severity: item.severity,
      retryable: item.retryable,
      artifact: item.artifact,
      source: label,
    }));
    // Fail closed on a contradiction: a validator that reports pass:true while
    // exiting non-zero is buggy, and trusting the JSON would skip a real gate.
    if (structured.pass && result.code !== 0) {
      return [...items, finding(
        "validator_protocol_conflict",
        `external validator ${label} reported pass but exited with code ${result.code}`,
        { retryable: false, source: label },
      )];
    }
    if (!structured.pass && items.every((item) => !isBlocking(item))) {
      return [...items, finding(
        "validator_failed",
        `external validator ${label} reported failure without an error-severity finding`,
        { retryable: false, source: label },
      )];
    }
    return items;
  }

  // Mode 1 (legacy): exit code is the verdict, text output is the detail.
  if (result.code === 0) return [];
  const lines = [...outputLines(result.stderr), ...outputLines(result.stdout)];
  if (lines.length === 0) {
    return [finding(
      "validator_failed",
      `external validator ${label} exited with code ${result.code}`,
      { source: label },
    )];
  }
  return lines.map((line) => finding("validator_failed", `external validator ${label}: ${line}`, {
    source: label,
  }));
}

/**
 * Run named validators and external validator commands over a unit's outputs.
 *
 * Unknown validator names fail closed — a typo must not silently skip a quality
 * gate. Only error-severity findings block; warnings and info are advisory and
 * still surface to the operator and the retry prompt.
 */
export async function runValidators(
  names: string[],
  outputs: string[],
  workspaceDir: string,
  commands: WorkflowCommand[] = [],
): Promise<ValidatorReport> {
  const items: ValidatorFinding[] = [];

  // Some validator commands are normalizers: they validate an LLM-authored
  // raw artifact and materialize its schema-checked derivative. Run those
  // first so required-output checks verify the current derived artifact, not
  // a stale file from an earlier attempt.
  for (const command of commands) {
    items.push(...(await runValidatorCommand(command, outputs, workspaceDir)));
  }

  for (const name of names) {
    const validator = getBuiltinValidator(name);
    if (!validator) {
      items.push(finding("unknown_validator", `unknown validator "${name}" (fail closed)`, {
        retryable: false, source: name,
      }));
      continue;
    }
    items.push(...(await validator.run(outputs, workspaceDir)));
  }

  return {
    pass: !items.some(isBlocking),
    findings: items.map((item) => item.message),
    items,
  };
}
