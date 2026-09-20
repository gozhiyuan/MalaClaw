import fs from "node:fs/promises";
import crypto from "node:crypto";
import path from "node:path";
import { z } from "zod";
import { Observation, ModelJudgment, appendObservation, reserveSequence } from "./observations.js";
import type { ContractOutcome } from "./outcomes.js";

const Entry = z.object({
  metric: z.string().min(1),
  scope_key: z.string().default(""),
  status: z.enum(["measured", "unavailable", "deferred"]),
  value: z.number().finite().optional(),
  target: z.number().finite().optional(),
  operator: z.enum(["at_least", "at_most", "equals"]).optional(),
  tolerance: z.number().nonnegative().optional(),
  direction: z.enum(["maximize", "minimize"]).optional(),
  evaluator: z.string().min(1),
  evaluator_digest: z.string().regex(/^[0-9a-f]{64}$/),
  input_digest: z.string().regex(/^[0-9a-f]{64}$/),
  measurement_kind: z.enum(["script", "model", "external"]),
  judgment: ModelJudgment.optional(),
  reason: z.string().min(1).optional(),
}).strict().superRefine((entry, ctx) => {
  if (entry.status === "measured" && entry.value === undefined) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["value"], message: "a measured entry must carry a value" });
  }
  // A value on an entry that was not measured is a number nobody took. Storing
  // it would put an invented observation in the store.
  if (entry.status !== "measured" && entry.value !== undefined) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["value"], message: "only a measured entry may carry a value" });
  }
  // An unavailable input is a failure an operator must act on, so it names
  // what was missing rather than reporting a bare absence.
  if (entry.status === "unavailable" && !entry.reason) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["reason"], message: "an unavailable entry must state why" });
  }
  // Trust comes from recorded acquisition, validation and reduction — enforced
  // by measurement_kind, not by convention.
  if (entry.measurement_kind === "model" && entry.status === "measured" && !entry.judgment) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["judgment"], message: "a model measurement must carry judgment" });
  }
  if (entry.measurement_kind === "script" && entry.judgment) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["judgment"], message: "a script measurement must not carry judgment" });
  }
});

export const MeasurementEnvelope = z.object({
  version: z.literal(1),
  as_of_date: z.string().datetime().optional(),
  measurements: z.array(Entry).max(2_000),
}).strict();

/** Identity of a metric that was NOT measured. Scope is carried because a
 * per-section deferral is not a deferral of the whole objective. */
export type UnmeasuredEntry = { metric: string; scope_key: string; reason?: string };

export type IngestResult = {
  appended: Observation[];
  unavailable: UnmeasuredEntry[];
  deferred: UnmeasuredEntry[];
  outcome: ContractOutcome | null;
};

/** `envelopePath` is ABSOLUTE.
 *
 * A measurement unit runs in its own task workspace, so its envelope is never
 * in the canonical workspace when ingestion happens; resolving the path against
 * the canonical directory read a file that was not there — or worse, an older
 * one that was. */
export async function ingestEnvelope(
  canonicalDir: string, storePath: string, envelopePath: string,
  unit: { unitKey: string; writes_observations: string[] },
  /** Entries copied unchanged from the task's input envelope. They are
   * transport only, never observations this unit is allowed to publish. */
  carriedEntries: ReadonlyMap<string, string> = new Map(),
): Promise<IngestResult> {
  const absolute = path.isAbsolute(envelopePath) ? envelopePath : path.join(canonicalDir, envelopePath);
  const raw = JSON.parse(await fs.readFile(absolute, "utf-8"));
  const envelope = MeasurementEnvelope.parse(raw);
  const declared = new Set(unit.writes_observations);

  // The WHOLE envelope is validated before anything is appended. Checking
  // inside the loop meant an invalid later entry left earlier observations
  // permanently stored, so a rejected envelope had still changed the store.
  const seen = new Set<string>();
  for (const entry of envelope.measurements) {
    const identity = `${entry.metric} ${entry.scope_key}`;
    if (seen.has(identity)) {
      throw new Error(`${unit.unitKey} reports ${identity} twice in one envelope; one measurement has one value`);
    }
    seen.add(identity);
    // A unit that records a metric it never declared is writing an observation
    // nobody scheduled, which no contract accounted for. A shared envelope may
    // preserve another unit's byte-identical prior entry; that is transport,
    // not a new claim. A changed or newly inserted undeclared entry still
    // fails closed.
    if (!declared.has(entry.metric)) {
      const digest = crypto.createHash("sha256").update(JSON.stringify(entry)).digest("hex");
      if (carriedEntries.get(identity) !== digest) {
        throw new Error(`${unit.unitKey} did not declare observation ${entry.metric} in writes_observations`);
      }
    }
  }

  const result: IngestResult = { appended: [], unavailable: [], deferred: [], outcome: null };
  for (const entry of envelope.measurements) {
    if (!declared.has(entry.metric)) continue;
    if (entry.status === "unavailable") {
      result.unavailable.push({ metric: entry.metric, scope_key: entry.scope_key, reason: entry.reason });
      continue;
    }
    if (entry.status === "deferred") {
      result.deferred.push({ metric: entry.metric, scope_key: entry.scope_key });
      continue;
    }
    const observation = Observation.parse({
      metric: entry.metric, scope_key: entry.scope_key, value: entry.value,
      target: entry.target, operator: entry.operator, tolerance: entry.tolerance, direction: entry.direction,
      evaluator: entry.evaluator, evaluator_digest: entry.evaluator_digest, input_digest: entry.input_digest,
      // The kernel allocates every sequence; a producer never chooses one.
      sequence: await reserveSequence(canonicalDir, storePath),
      measured_at: new Date().toISOString(),
      judgment: entry.judgment,
    });
    await appendObservation(canonicalDir, storePath, observation);
    result.appended.push(observation);
  }

  // An unavailable input is a failure; a deferral is not. Conflating them is
  // how "the measurement did not run" became indistinguishable from
  // "the measurement is scheduled later".
  if (result.unavailable.length > 0) result.outcome = "measurement_failed";
  else if (result.deferred.length > 0) result.outcome = "pending_verification";
  return result;
}
