import { loadManifest } from "../lib/loader.js";
import { spawn } from "node:child_process";
import { resolveManifest } from "../lib/resolver.js";
import { readEvents } from "../lib/workflow/state.js";
import { runFlow, approveFlow, approveAllFlow, cancelFlow, recoverOrphanedFlow, getFlowStatus, pauseFlow, resumeFlow, retryFailedFlow, migrateFlow, reopenFlowFrom } from "../lib/workflow/engine.js";
import { getWorkerRuntime, listWorkerRuntimes } from "../lib/workflow/runtimes/registry.js";
import { runRuntimeSmoke } from "../lib/workflow/runtime-smoke.js";
import { isFlowLockAlive, readFlowLock } from "../lib/workflow/lock.js";

export async function runFlowRun(opts: { runtime?: string; reset?: boolean; simulate?: boolean }): Promise<void> {
  const workspaceDir = process.cwd();
  const manifest = await loadManifest(workspaceDir);
  const resolved = await resolveManifest(manifest, { projectDir: workspaceDir });
  if (!resolved.workflow) {
    console.log("No workflow: section in malaclaw.yaml — nothing to run.");
    process.exit(1);
  }
  for (const w of resolved.workflowWarnings) console.log(`⚠ ${w}`);

  const selection = runtimeSelection(opts, resolved.workflow.runtime_policy?.primary);
  const runtime = getWorkerRuntime(selection.baseRuntimeId);
  const health = await runtime.checkAvailable();
  if (!health.available) {
    console.log(`✗ Runtime "${runtime.id}" is not available${health.detail ? `: ${health.detail}` : ""}`);
    process.exit(1);
  }
  if (selection.simulate) console.log(SIMULATE_NOTICE);

  const state = await runFlow({
    workflow: resolved.workflow,
    workspaceDir,
    runtime,
    reset: opts.reset,
    explicitRuntimeId: selection.explicitRuntimeId,
    simulate: selection.simulate,
  });
  printState(state);
  await printUsageSummary(workspaceDir);
  if (state.status === "failed") process.exit(1);
}

const SIMULATE_NOTICE =
  "◐ Simulating: model, API, and remote-job units are served by dry-run; script units still execute.";

/** Separate "the operator named a runtime" from "the manifest defaulted to one".
 *  The engine needs both: an explicit flag outranks `runtime_policy.primary`,
 *  while the base runtime is only what gets health-checked up front. */
function runtimeSelection(
  opts: { runtime?: string; simulate?: boolean },
  policyPrimary: string | undefined,
): { baseRuntimeId: string; explicitRuntimeId?: string; simulate?: boolean } {
  if (opts.simulate) {
    // Health-check dry-run, not a harness the rehearsal will never call.
    return { baseRuntimeId: "dry-run", explicitRuntimeId: opts.runtime, simulate: true };
  }
  return {
    baseRuntimeId: opts.runtime ?? policyPrimary ?? "dry-run",
    explicitRuntimeId: opts.runtime,
  };
}

export async function runFlowStatus(): Promise<void> {
  const state = await getFlowStatus(process.cwd());
  if (!state) {
    console.log("No flow state. Run: malaclaw flow run");
    return;
  }
  printState(state);
  if (state.status === "running" && !(await isFlowLockAlive(process.cwd()))) {
    const lock = await readFlowLock(process.cwd());
    console.log(`\n⚠ Flow appears orphaned: ${lock ? `scheduler pid ${lock.pid} is not alive` : "no scheduler lock exists"}.`);
    console.log("  No new work is running. Inspect logs, then use `malaclaw flow recover-orphan --yes` to preserve completed checkpoints and make the interrupted unit pending.");
  }
  await printUsageSummary(process.cwd());
  const unmetered = state.telemetry.unmeteredAttempts;
  if (unmetered.length > 0) {
    const units = [...new Set(unmetered.map((entry) => entry.unit_key))].join(", ");
    console.log(`  ⚠ ${unmetered.length} attempt(s) with unknown usage (${units}); usage totals and run limits exclude them.`);
  }
}

export async function runFlowApprove(approvalId: string): Promise<void> {
  const state = await approveFlow(process.cwd(), approvalId);
  console.log(`✓ Approved ${approvalId}`);
  printState(state);
}

export async function runFlowFork(options: { from: string; name: string; target: string }): Promise<void> {
  const { forkFlow } = await import("../lib/workflow/engine.js");
  const { loadManifest } = await import("../lib/loader.js");
  const manifest = await loadManifest(process.cwd());
  if (!manifest.workflow) throw new Error("This project has no workflow: block to fork.");

  const result = await forkFlow(process.cwd(), manifest.workflow, {
    fromStage: options.from,
    name: options.name,
    target: options.target,
  });

  console.log(`✓ Forked "${options.name}" from stage ${options.from}`);
  console.log(`  target: ${result.target}`);
  console.log(`  carried ${result.carriedArtifacts.length} artifact(s) from completed stages`);
  console.log(`  reset ${result.resetStages.length} stage(s): ${result.resetStages.join(", ")}`);
  console.log("\nThe source run is unchanged. Continue the fork with:");
  console.log(`  cd ${options.target} && malaclaw flow run --runtime <runtime>`);
}

export type FlowRespondOptions = {
  file?: string;
  outcome?: string;
  feedback?: string;
  choice?: string;
};

/**
 * Record a typed operator response against a pending approval.
 *
 * `--file` is the primary path because a real answer often carries a
 * structured payload; the inline flags exist so a simple approve/reject does
 * not require creating a file first.
 */
export async function runFlowRespond(approvalId: string, options: FlowRespondOptions): Promise<void> {
  const { respondToApproval } = await import("../lib/workflow/engine.js");

  let input: unknown;
  if (options.file) {
    const fs = await import("node:fs/promises");
    const raw = await fs.readFile(options.file, "utf-8").catch(() => {
      throw new Error(`Cannot read response file: ${options.file}`);
    });
    try {
      input = JSON.parse(raw);
    } catch (error) {
      throw new Error(`Response file is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
    }
  } else {
    if (!options.outcome) {
      throw new Error("Provide --file <response.json>, or --outcome approve|reject|revise.");
    }
    input = {
      outcome: options.outcome,
      ...(options.feedback ? { feedback: options.feedback } : {}),
      ...(options.choice ? { choice: options.choice } : {}),
    };
  }

  const { state, response, artifact } = await respondToApproval(process.cwd(), approvalId, input);
  console.log(`✓ Recorded ${response.outcome} for ${approvalId}`);
  console.log(`  ${artifact}`);
  if (response.outcome === "revise") {
    console.log("  The unit will re-run with your feedback in its prompt.");
  } else if (response.outcome === "reject") {
    console.log("  The unit is marked failed. Use `malaclaw flow reopen <stage>` to re-run it after changes.");
  }
  printState(state);
}

export async function runFlowReviewBatch(): Promise<void> {
  const state = await approveAllFlow(process.cwd());
  console.log("✓ Approved all pending review items");
  printState(state);
}

export async function runFlowPause(): Promise<void> {
  const state = await pauseFlow(process.cwd());
  console.log("✓ Pause requested. The in-flight unit may finish; no new unit will start.");
  printState(state);
}

export async function runFlowCancel(): Promise<void> {
  const state = await cancelFlow(process.cwd());
  console.log("✓ Cancellation requested. In-flight CLI work is terminated; run `flow resume` to retry its pending unit.");
  printState(state);
}

export async function runFlowRecoverOrphan(): Promise<void> {
  const state = await recoverOrphanedFlow(process.cwd());
  console.log("✓ Recovered orphaned running unit(s). Completed checkpoints are preserved.");
  printState(state);
}

export async function runFlowResume(opts: { runtime?: string; simulate?: boolean }): Promise<void> {
  const state = await resumeFlow(process.cwd());
  console.log("✓ Operator control cleared; resuming from preserved state.");
  printState(state);
  await runFlowRun({ runtime: opts.runtime, simulate: opts.simulate });
}

export async function runFlowRetry(): Promise<void> {
  const before = await getFlowStatus(process.cwd());
  const retried = before
    ? Object.entries(before.units).filter(([, unit]) => unit.status === "failed").map(([key]) => key)
    : [];
  const state = await retryFailedFlow(process.cwd());
  console.log(`✓ Reset failed unit(s) for retry: ${retried.join(", ")}`);
  printState(state);
}

export async function runFlowMigrate(): Promise<void> {
  const workspaceDir = process.cwd();
  const manifest = await loadManifest(workspaceDir);
  const resolved = await resolveManifest(manifest, { projectDir: workspaceDir });
  if (!resolved.workflow) {
    console.log("No workflow: section in malaclaw.yaml — nothing to migrate.");
    process.exit(1);
  }
  const state = await migrateFlow(workspaceDir, resolved.workflow);
  console.log("✓ Flow state migrated to the current workflow definition");
  printState(state);
}

export async function runFlowReopen(stageId: string): Promise<void> {
  const workspaceDir = process.cwd();
  const manifest = await loadManifest(workspaceDir);
  const resolved = await resolveManifest(manifest, { projectDir: workspaceDir });
  if (!resolved.workflow) {
    console.log("No workflow: section in malaclaw.yaml — nothing to reopen.");
    process.exit(1);
  }
  const state = await reopenFlowFrom(workspaceDir, resolved.workflow, stageId);
  console.log(`✓ Reopened ${stageId} and downstream stages`);
  printState(state);
}

export async function runFlowOperatorBrief(): Promise<void> {
  const { renderOperatorBrief } = await import("../lib/workflow/operator-brief.js");
  process.stdout.write(await renderOperatorBrief(process.cwd()));
}

/**
 * Explain why the run is where it is, in terms of supported next actions.
 *
 * Deliberately separate from `operator-brief`: the brief describes the whole
 * run, while this answers the one question an operator has when something
 * stopped. It is read-only and never approves, retries or mutates anything.
 */
export async function runFlowDiagnose(): Promise<void> {
  const [{ readFlowFailures }, { diagnoseRun, renderDiagnosis }] = await Promise.all([
    import("../lib/workflow/failures.js"),
    import("../lib/workflow/diagnosis.js"),
  ]);
  const failures = await readFlowFailures(process.cwd());
  if (failures.length === 0) {
    console.log("No recorded failures. If the run is stopped, check `malaclaw flow status` for a pending approval or a run limit.");
    return;
  }
  const diagnoses = diagnoseRun(failures);
  const body = diagnoses.map(renderDiagnosis).join("\n");
  process.stdout.write(`# Flow diagnosis\n\n${body}`);
  // A blocking diagnosis is a real stop, and a script wrapping this should be
  // able to tell that apart from an advisory one without parsing prose.
  if (diagnoses.some((diagnosis) => diagnosis.blocksContinuation)) process.exitCode = 1;
}

export async function runFlowReport(): Promise<void> {
  const state = await getFlowStatus(process.cwd());
  if (!state || state.pendingApprovals.length === 0) {
    console.log("No pending approvals.");
    return;
  }
  console.log("# Pending review\n");
  for (const approval of state.pendingApprovals) {
    const scope = [
      `stage: ${approval.stageId}`,
      approval.stepId ? `step: ${approval.stepId}` : null,
      approval.itemId ? `item: ${approval.itemId}` : null,
    ].filter(Boolean).join(", ");
    console.log(`- ${approval.id} (${scope})`);
    for (const artifact of approval.artifacts) console.log(`    artifact: ${artifact}`);
    console.log(`    approve with: malaclaw flow approve ${approval.id}`);
  }
  console.log("\nBatch approve with: malaclaw flow review --batch");
}

export async function runFlowSupervise(opts: {
  runtime?: string;
  retryMinutes: number;
  maxRetryMinutes: number;
  maxHours: number;
  detach?: boolean;
}): Promise<void> {
  const workspaceDir = process.cwd();
  const manifest = await loadManifest(workspaceDir);
  const resolved = await resolveManifest(manifest, { projectDir: workspaceDir });
  if (!resolved.workflow) {
    console.log("No workflow: section in malaclaw.yaml — nothing to supervise.");
    process.exit(1);
  }
  const runtime = getWorkerRuntime(opts.runtime ?? resolved.workflow.runtime_policy?.primary ?? "dry-run");
  const health = await runtime.checkAvailable();
  if (!health.available) {
    console.log(`✗ Runtime "${runtime.id}" is not available${health.detail ? `: ${health.detail}` : ""}`);
    process.exit(1);
  }
  if (opts.detach) {
    // A detached Node child survives the invoking terminal/tool process. The
    // child deliberately runs the normal foreground supervisor, so there is
    // one implementation of retry/approval semantics and one lock owner.
    const child = spawn(
      process.execPath,
      [
        process.argv[1], "flow", "supervise",
        "--runtime", runtime.id,
        "--retry-minutes", String(opts.retryMinutes),
        "--max-retry-minutes", String(opts.maxRetryMinutes),
        "--max-hours", String(opts.maxHours),
      ],
      { cwd: workspaceDir, detached: true, stdio: "ignore", env: process.env },
    );
    child.unref();
    console.log(`✓ Started detached supervisor (pid ${child.pid ?? "unknown"})`);
    console.log("Check with: malaclaw flow operator-brief");
    return;
  }
  const { superviseFlow } = await import("../lib/workflow/supervisor.js");
  console.log("Supervising flow (Ctrl-C leaves the flow paused and resumable)...");
  const state = await superviseFlow({
    workflow: resolved.workflow,
    workspaceDir,
    runtime,
    explicitRuntimeId: opts.runtime,
    baseRetryMs: opts.retryMinutes * 60_000,
    maxRetryMs: opts.maxRetryMinutes * 60_000,
    maxDurationMs: opts.maxHours * 60 * 60_000,
    onEvent: (event) => {
      if (event.type === "retry_scheduled") {
        console.log(`⏳ blocked; retry #${event.attempt} in ${((event.delayMs ?? 0) / 60_000).toFixed(1)} min`);
      } else if (event.type === "waiting_approval") {
        console.log("⏸ awaiting human approval (malaclaw flow report)");
      } else if (event.type === "run_finished") {
        console.log(`→ flow status: ${event.status}`);
      } else if (event.type === "deadline_reached") {
        console.log("supervision deadline reached; flow left paused");
      }
    },
  });
  printState(state);
  await printUsageSummary(workspaceDir);
  if (state.status === "failed") process.exit(1);
}

export async function runFlowRuntimes(opts: { runtime?: string }): Promise<void> {
  const runtimes = opts.runtime ? [getWorkerRuntime(opts.runtime)] : listWorkerRuntimes();
  console.log("# Worker runtimes\n");
  for (const runtime of runtimes) {
    const health = await runtime.checkAvailable();
    console.log(`- ${runtime.id}: ${health.available ? "available" : "unavailable"}`);
    console.log(`  headless: ${health.supports_headless ? "yes" : "no"}`);
    console.log(`  max_concurrent: ${health.max_concurrent ?? "unknown"}`);
    console.log(`  isolated_workspace: ${health.requires_isolated_workspace ? "required" : "no"}`);
    const caps = Object.entries(runtime.capabilities)
      .filter(([, enabled]) => enabled)
      .map(([name]) => name);
    console.log(`  capabilities: ${caps.join(", ") || "none"}`);
    if (health.detail) console.log(`  detail: ${health.detail}`);
  }
}

export async function runFlowRuntimeSmoke(opts: {
  runtime: string;
  workspace?: string;
  reportDir?: string;
  model?: string;
  cleanup?: boolean;
}): Promise<void> {
  const result = await runRuntimeSmoke({
    runtime: opts.runtime,
    workspaceDir: opts.workspace,
    reportDir: opts.reportDir,
    model: opts.model,
    keepWorkspace: !opts.cleanup,
  });
  console.log(`Runtime smoke report: ${result.reportPath}`);
  console.log(`Workspace: ${result.workspaceDir}${opts.cleanup && !opts.workspace ? " (removed)" : ""}`);
  console.log(`Flow status: ${result.state?.status ?? "not_run"}`);
  console.log(`Artifact smoke.md: ${result.artifactExists ? "present" : "missing"}`);
  if (!result.health.available) {
    console.log(`Runtime unavailable: ${result.health.detail ?? result.runtime}`);
    process.exit(1);
  }
  if (result.state?.status !== "completed" || !result.artifactExists) process.exit(1);
}

type UsageEvent = {
  type: string;
  usage?: { input_tokens?: number; output_tokens?: number; total_tokens?: number; cost_usd?: number };
};

/** Sum usage across ALL usage-carrying events — successes, validation
 *  failures, and worker errors — so retried work is never undercounted. */
export async function summarizeUsage(workspaceDir: string): Promise<{
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  costUsd: number;
  unitsWithUsage: number;
}> {
  const events = (await readEvents(workspaceDir)) as UsageEvent[];
  const summary = { inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0, unitsWithUsage: 0 };
  // New event logs contain one usage event for every worker attempt, including
  // quota/rate-limit pauses. Keep historical logs readable as a fallback.
  const hasAttemptEvents = events.some((event) => event.type === "unit_attempt_finished");
  const USAGE_EVENTS = hasAttemptEvents
    ? new Set(["unit_attempt_finished"])
    : new Set(["unit_succeeded", "unit_validation_failed", "unit_attempt_failed"]);
  for (const event of events) {
    if (!USAGE_EVENTS.has(event.type) || !event.usage) continue;
    summary.unitsWithUsage += 1;
    summary.inputTokens += event.usage.input_tokens ?? 0;
    summary.outputTokens += event.usage.output_tokens ?? 0;
    summary.totalTokens +=
      event.usage.total_tokens ?? (event.usage.input_tokens ?? 0) + (event.usage.output_tokens ?? 0);
    summary.costUsd += event.usage.cost_usd ?? 0;
  }
  return summary;
}

async function printUsageSummary(workspaceDir: string): Promise<void> {
  const usage = await summarizeUsage(workspaceDir);
  if (usage.unitsWithUsage === 0) return;
  const parts = [`units: ${usage.unitsWithUsage}`, `tokens: ${usage.totalTokens.toLocaleString("en-US")}`];
  if (usage.costUsd > 0) parts.push(`cost: $${usage.costUsd.toFixed(4)}`);
  console.log(`  Σ usage — ${parts.join(", ")}`);
}

function printState(state: {
  status: string;
  units: Record<string, { status: string; attempts: number; remoteSubmissionIntent?: { id: string } }>;
  pendingApprovals: Array<{
    id: string;
    stageId: string;
    stepId?: string;
    itemId?: string;
    request?: { question: string; choices?: string[] };
  }>;
}): void {
  console.log(`\nFlow status: ${state.status}`);
  for (const [key, unit] of Object.entries(state.units)) {
    const mark = unit.status === "succeeded" ? "✓" : unit.status === "skipped" ? "⊘" : unit.status === "failed" ? "✗" : "·";
    console.log(`  ${mark} ${key} (${unit.status}, attempts: ${unit.attempts})`);
    if (unit.remoteSubmissionIntent) {
      console.log(`     remote submission unresolved: ${unit.remoteSubmissionIntent.id}`);
      console.log("     Inspect the provider, then use malaclaw flow reconcile-remote with this unit and intent ID.");
    }
  }
  for (const approval of state.pendingApprovals) {
    const target = [approval.stageId, approval.stepId, approval.itemId].filter(Boolean).join(" / ");
    console.log(`  ⏸ approval required: ${approval.id} (${target}) — malaclaw flow approve ${approval.id}`);
    // A review that asked a question should surface the question, and point at
    // the command that can actually answer it.
    if (approval.request) {
      console.log(`     Q: ${approval.request.question}`);
      if (approval.request.choices?.length) {
        console.log(`     choices: ${approval.request.choices.join(" | ")}`);
      }
      console.log(`     answer: malaclaw flow respond ${approval.id} --outcome <approve|revise|reject>`);
    }
  }
}

/** Lists the blocks standing on this workspace, so an operator can see what
 * happened before deciding how to correct it. */
export async function runFlowBlocks(): Promise<void> {
  const { loadFlowState } = await import("../lib/workflow/state.js");
  const { activeBlocks, describeCriterion } = await import("../lib/workflow/blocks.js");
  const workspaceDir = process.cwd();
  const state = await loadFlowState(workspaceDir);
  const standing = state ? activeBlocks(state) : [];
  if (standing.length === 0) {
    console.log("No blocks are standing on this workspace.");
    return;
  }
  console.log(`${standing.length} block(s) standing:`);
  for (const block of standing) {
    console.log(`  ${block.id}  ${block.outcome} on ${block.unit_key} (${block.objective})`);
    for (const [key, before] of Object.entries(block.before)) {
      console.log(`    ${key}: ${before} -> ${block.after[key] ?? "not measured"}`);
    }
    for (const criterion of block.criteria) {
      console.log(`    requires: ${criterion.metric}${criterion.scope_key ? ` ${criterion.scope_key}` : ""} ` +
        `${describeCriterion(criterion)} (${criterion.direction ?? "maximize"})`);
    }
    if (block.criteria.length === 0) {
      console.log("    requires: no typed criteria recorded; only an operator override can clear it");
    }
    if (block.changed_files.length > 0) {
      console.log(`    changed: ${block.changed_files.join(", ")}`);
    }
    console.log(`    corrective capability: ${block.corrective_capability}`);
  }
  console.log("\nRun `malaclaw flow repair-block <blockId> --capability <name>` to correct one.");
}

/** The CLI entry point for a corrective subflow.
 *
 * It resolves the block and the declared capability, then RUNS the corrective
 * unit through `runFlowRepairBlock` — which owns the rule that only a fresh
 * measurement clears a block. Printing "Dispatching…" and returning, which is
 * what this used to do, told an operator the repair had started when nothing
 * had: the block stayed standing, the workspace stayed marked, and the only
 * exercise the corrective path ever got was a unit test.
 *
 * The corrective unit comes from the workflow's tool catalog, so an operator
 * cannot invent one at the command line, and the run takes the ordinary flow
 * lock: a repair mutating the workspace while a flow run is in progress is two
 * writers on one workspace. */
export async function runFlowRepairBlockCommand(
  blockId: string, capability: string, opts: { acceptRebasedEvaluator?: boolean } = {},
): Promise<void> {
  const { loadManifest } = await import("../lib/loader.js");
  const { loadFlowState, appendEvent } = await import("../lib/workflow/state.js");
  const { activeBlocks, describeCriterion } = await import("../lib/workflow/blocks.js");
  const { runFlowRepairBlock } = await import("../lib/workflow/repair-block.js");
  const { acquireFlowLock, releaseFlowLock } = await import("../lib/workflow/lock.js");
  const { getWorkerRuntime } = await import("../lib/workflow/runtimes/registry.js");
  const { snapshotKey } = await import("../lib/workflow/observations.js");

  const workspaceDir = process.cwd();
  const state = await loadFlowState(workspaceDir);
  const block = state ? activeBlocks(state).find((candidate) => candidate.id === blockId) : undefined;
  if (!block) throw new Error(`no standing block ${blockId}; run \`malaclaw flow blocks\` to list them`);

  const manifest = await loadManifest(workspaceDir);
  const workflow = manifest.workflow;
  if (!workflow) throw new Error("this workspace declares no workflow to repair a block in");
  const action = (workflow.tool_catalog ?? []).find((entry) => entry.id === capability);
  if (!action) {
    throw new Error(
      `capability ${capability} is not in this workflow's tool catalog; ` +
      `a corrective action must be a declared capability, not one invented at the command line`);
  }

  // Checked here, before a model call is spent, though the kernel refuses the
  // same cases itself. The block names the stages that produce its criteria;
  // if the manifest has since dropped one, nothing can produce the fresh
  // observation the block clears on and the repair is pointless.
  if (block.criteria.length === 0) {
    throw new Error(
      `block ${blockId} records no typed criteria, so no measurement can be judged against what it ` +
      `was raised on; run \`malaclaw flow resolve-block ${blockId} --force "<what you did>"\` instead`);
  }
  const declared = new Set(workflow.stages
    .filter((stage) => !("type" in stage && stage.type === "foreach") && !("stages" in stage))
    .map((stage) => stage.id));
  for (const stage of workflow.stages) {
    if ("stages" in stage) for (const child of stage.stages) declared.add(child.id);
    if ("steps" in stage) for (const step of stage.steps) declared.add(step.id);
  }
  const missing = block.measurement_stages.filter((stage) => !declared.has(stage));
  if (block.measurement_stages.length === 0 || missing.length > 0) {
    throw new Error(
      `block ${blockId} is measured by ${block.measurement_stages.join(", ") || "no declared stage"}` +
      `${missing.length > 0 ? ` and this workflow no longer declares ${missing.join(", ")}` : ""}; ` +
      `nothing can produce the fresh observation it clears on`);
  }

  const lock = await acquireFlowLock(workspaceDir, "repair-block");
  try {
    const result = await runFlowRepairBlock({
      workspaceDir, blockId, capability, workflow,
      acceptRebasedEvaluator: opts.acceptRebasedEvaluator,
      runtime: getWorkerRuntime(action.runtime ?? workflow.runtime_policy?.primary ?? "dry-run"),
      unit: {
        unitKey: `repair-block.${capability}[${blockId}]`,
        title: action.title, owner: action.owner,
        reads: action.reads, writes: action.writes, owns: action.owns,
        inputs: action.inputs, optional_inputs: action.optional_inputs,
        outputs: action.outputs,
        command: action.command,
        tools: action.tools,
        allowed_tools: action.allowed_tools,
        // Declared validators run before the repair commits, exactly as they
        // do for the unit that raised the block.
        validators: action.validators,
        validator_commands: action.validator_commands,
        instructions: action.instructions,
        runtime: action.runtime,
      },
    });
    await appendEvent(workspaceDir, {
      type: "block_repair_attempted", key: blockId, capability,
      cleared: result.cleared, outcome: result.outcome,
    });
    console.log(`Dispatched ${capability} for block ${blockId}.`);
    if (result.remeasured.length > 0) {
      console.log(`  remeasured: ${result.remeasured.join(", ")}`);
    }
    if (result.cleared) {
      console.log(`\u2713 Block ${blockId} cleared: a fresh measurement satisfies ${block.criteria
        .map((criterion) => `${snapshotKey(criterion.metric, criterion.scope_key).trimEnd()} ` +
          `${describeCriterion(criterion)}`)
        .join(", ")}.`);
      return;
    }
    // Left standing, and the reason named. The workspace still holds changes
    // nobody decided to keep, and reporting anything else would be the
    // "the stage succeeded, the gate is still failing" inference this whole
    // design removes.
    console.log(`\u2717 Block ${blockId} still stands (${result.outcome}).`);
    if (result.detail) console.log(`  ${result.detail}`);
    if (result.detail?.includes("different evaluator")) {
      console.log("  Pass --accept-rebased-evaluator if the evaluator was revised deliberately.");
    }
    if (!result.dispatched) console.log("  the corrective action did not run");
    process.exitCode = 1;
  } finally {
    await releaseFlowLock(workspaceDir, lock);
  }
}

/** Records an OPERATOR's resolution of a block no capability can clear.
 *
 * `operator` is not a tool-catalog action and must never be made one: there is
 * no command to dispatch, and inventing a capability name would produce a
 * corrective path that runs nothing. What actually resolves such a block is a
 * person doing something outside this workspace — installing a toolchain,
 * supplying a licence, deciding the objective is no longer required — and the
 * honest record is who, when and what they did.
 *
 * It still requires a FRESH measurement to agree, for the same reason every
 * other clearance does: an operator's assertion that the environment is fixed
 * is a claim about the world, and the metric is how the workspace checks it.
 * The one thing this command does that a repair cannot is clear a block whose
 * declared capability is `operator`. */
export async function runFlowResolveBlockCommand(
  blockId: string, resolution: string, opts: { force?: boolean } = {},
): Promise<void> {
  const { loadFlowState, saveFlowState, appendEvent } = await import("../lib/workflow/state.js");
  const { activeBlocks, blockClearance, clearBlock } = await import("../lib/workflow/blocks.js");
  const { acquireFlowLock, releaseFlowLock } = await import("../lib/workflow/lock.js");
  const { readAllObservations } = await import("../lib/workflow/observations.js");
  const { loadManifest } = await import("../lib/loader.js");
  const { OPERATOR_CAPABILITY } = await import("../lib/workflow/engine.js");

  if (!resolution.trim()) {
    throw new Error("resolving a block requires a recorded resolution: say what was actually done");
  }
  const workspaceDir = process.cwd();
  const lock = await acquireFlowLock(workspaceDir, "resolve-block");
  try {
    const state = await loadFlowState(workspaceDir);
    const block = state ? activeBlocks(state).find((candidate) => candidate.id === blockId) : undefined;
    if (!block) throw new Error(`no standing block ${blockId}; run \`malaclaw flow blocks\` to list them`);
    // Clearing this block without settling its attempt leaves the attempt
    // uncertain, and the next run raises the block again.
    if (block.outcome === "requires_reconciliation") {
      throw new Error(`block ${blockId} stands for an uncertain attempt; inspect it and use ` +
        "`malaclaw flow reconcile-attempt` rather than resolving the block");
    }
    // A block that a repair CAN clear must go through the repair, so an
    // operator does not assert what a measurement would have decided. A block a
    // repair cannot clear is an operator's either way — and refusing both is
    // how a block became impossible to clear at all.
    if (block.corrective_capability !== OPERATOR_CAPABILITY && block.unbindable === undefined) {
      throw new Error(
        `block ${blockId} declares the corrective capability "${block.corrective_capability}"; ` +
        `run \`malaclaw flow repair-block ${blockId} --capability ${block.corrective_capability}\` ` +
        `so the repair is dispatched and measured rather than asserted`);
    }

    const manifest = await loadManifest(workspaceDir);
    const store = manifest.workflow?.observation_store ?? ".malaclaw/observations";
    // The SAME rule the corrective dispatch applies. Comparing raw numbers
    // here — `current < before`, against every record in the store — was wrong
    // twice over: it read every objective as maximizing, so a minimizing metric
    // that was repaired but left worse than it started satisfied it, and it
    // applied no freshness floor, so a measurement taken long before the block
    // was raised could clear it.
    const clearance = blockClearance(block, await readAllObservations(workspaceDir, store));
    if (!clearance.cleared && opts.force !== true) {
      // An operator saying the environment is fixed is a claim about the world.
      // The measurement is how the workspace checks it, and clearing without
      // one is the "the stage succeeded, the gate is still failing" inference
      // in operator form.
      console.log(`✗ Block ${blockId} still stands: ${clearance.reason}`);
      for (const entry of clearance.unsatisfied) {
        console.log(`    ${entry.key.trimEnd()}: ` +
          `${entry.observed ?? "no measurement newer than the block"} (needs ${entry.needs})`);
      }
      console.log("  Re-run the measurement that produces them, or pass --force to record an");
      console.log("  explicit override, which is stored as such in the block's history.");
      process.exitCode = 1;
      return;
    }

    await saveFlowState(workspaceDir, clearBlock(state!, blockId, OPERATOR_CAPABILITY,
      opts.force === true ? `operator override (unmeasured): ${resolution}` : resolution));
    await appendEvent(workspaceDir, {
      type: "block_resolved_by_operator", key: blockId,
      forced: opts.force === true, resolution,
    });
    console.log(`✓ Block ${blockId} resolved by operator: ${resolution}`);
  } finally {
    await releaseFlowLock(workspaceDir, lock);
  }
}
