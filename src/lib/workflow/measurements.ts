import fs from "node:fs/promises";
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

export type IngestResult = {
  appended: Observation[];
  unavailable: string[];
  deferred: string[];
  outcome: ContractOutcome | null;
};

export async function ingestEnvelope(
  canonicalDir: string, storePath: string, envelopePath: string,
  unit: { unitKey: string; writes_observations: string[] },
): Promise<IngestResult> {
  const raw = JSON.parse(await fs.readFile(path.join(canonicalDir, envelopePath), "utf-8"));
  const envelope = MeasurementEnvelope.parse(raw);
  const declared = new Set(unit.writes_observations);

  const result: IngestResult = { appended: [], unavailable: [], deferred: [], outcome: null };
  for (const entry of envelope.measurements) {
    // A unit that records a metric it never declared is writing an observation
    // nobody scheduled, which no contract accounted for.
    if (!declared.has(entry.metric)) {
      throw new Error(`${unit.unitKey} did not declare observation ${entry.metric} in writes_observations`);
    }
    if (entry.status === "unavailable") { result.unavailable.push(entry.metric); continue; }
    if (entry.status === "deferred") { result.deferred.push(entry.metric); continue; }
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
