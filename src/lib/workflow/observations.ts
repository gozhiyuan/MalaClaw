import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { canonicalJson } from "./canonical.js";

const SAFE = /^[a-z][a-z0-9_]*$/;
const DIGEST = /^[0-9a-f]{64}$/;
/** Scope keys come from the domain layer; keep them path-safe without
 * constraining their vocabulary. */
const SCOPE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,120}$|^$/;

export const ModelJudgment = z.object({
  reasons: z.array(z.string().min(1)).max(50),
  confidence: z.number().min(0).max(1),
  rubric_version: z.string().min(1),
  evidence_refs: z.array(z.string().min(1)).max(200),
  adjudicated: z.boolean(),
  disagreement: z.enum(["none", "within_tolerance", "material", "unresolved"]),
}).strict();

export const Observation = z.object({
  metric: z.string().regex(SAFE),
  scope_key: z.string().regex(SCOPE),
  value: z.number().finite(),
  target: z.number().finite().optional(),
  operator: z.enum(["at_least", "at_most", "equals"]).optional(),
  tolerance: z.number().nonnegative().optional(),
  direction: z.enum(["maximize", "minimize"]).optional(),
  evaluator: z.string().regex(SAFE),
  evaluator_digest: z.string().regex(DIGEST),
  input_digest: z.string().regex(DIGEST),
  sequence: z.number().int().nonnegative(),
  /** Provenance only. Never used for ordering. */
  measured_at: z.string().datetime(),
  judgment: ModelJudgment.optional(),
}).strict();
export type Observation = z.infer<typeof Observation>;

function sha256(value: string): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}
function scopeDir(scopeKey: string): string {
  return scopeKey === "" ? "_global" : encodeURIComponent(scopeKey);
}
export function snapshotKey(metric: string, scopeKey: string): string {
  return `${metric} ${scopeKey}`;
}

async function filesUnder(dir: string): Promise<string[]> {
  // Only "there is no such directory" means an empty store. A permission or
  // I/O failure read as emptiness turns "I cannot see the observations" into
  // "there are no observations" — and every contract judged on that reports a
  // metric as unmeasured rather than as unreadable.
  const entries = await fs.readdir(dir, { withFileTypes: true })
    .catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [] as import("node:fs").Dirent[];
      throw new Error(`cannot read the observation store at ${dir}: ${error.code ?? String(error)}`);
    });
  const found: string[] = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) found.push(...await filesUnder(full));
    else found.push(full);
  }
  return found.sort();
}

/** Atomic. A read-then-increment over the store races when two measurement
 * units run concurrently; an exclusive create cannot. */
export async function reserveSequence(workspaceDir: string, storePath: string): Promise<number> {
  const dir = path.join(workspaceDir, storePath, ".sequence");
  await fs.mkdir(dir, { recursive: true });
  const claimed = (await fs.readdir(dir)).map(Number).filter(Number.isInteger);
  let next = claimed.length === 0 ? 1 : Math.max(...claimed) + 1;
  for (;;) {
    try {
      const handle = await fs.open(path.join(dir, String(next)), "wx");
      await handle.close();
      return next;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      next += 1;
    }
  }
}

/** The identity of an observation: everything except when it was taken.
 *
 * `measured_at` is provenance. Including it in the content address would make
 * a replayed measurement a different record every time it ran, so idempotency
 * would hold only within a single millisecond. Two records that agree on
 * metric, scope, digests, sequence and value ARE the same observation, however
 * far apart they were taken. */
function identityBody(observation: Observation): string {
  const { measured_at: _measuredAt, ...identity } = observation;
  return `${canonicalJson(identity)}\n`;
}

export async function appendObservation(
  workspaceDir: string, storePath: string, observation: Observation,
): Promise<string> {
  const parsed = Observation.parse(observation);
  const body = `${canonicalJson(parsed)}\n`;
  const identity = identityBody(parsed);
  const dir = path.join(storePath, parsed.metric, scopeDir(parsed.scope_key),
    parsed.input_digest, parsed.evaluator_digest);
  await fs.mkdir(path.join(workspaceDir, dir), { recursive: true });
  const rel = path.join(dir, `${sha256(identity)}.json`);
  const target = path.join(workspaceDir, rel);
  try {
    const handle = await fs.open(target, "wx");
    try { await handle.writeFile(body, "utf-8"); } finally { await handle.close(); }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    // Identical in identity is idempotent: replaying a measurement is not a
    // conflict, and the first writer's timestamp stands.
    const existing = Observation.parse(JSON.parse(await fs.readFile(target, "utf-8")));
    if (identityBody(existing) !== identity) throw new Error(`conflicting observation at ${rel}`);
    return rel;
  }
  for (const name of await fs.readdir(path.join(workspaceDir, dir))) {
    if (!name.endsWith(".json") || name === path.basename(rel)) continue;
    const other = Observation.parse(JSON.parse(await fs.readFile(path.join(workspaceDir, dir, name), "utf-8")));
    // Two different values at one identity and sequence is a measurement bug,
    // and picking either would make the store's history a fiction.
    if (other.sequence === parsed.sequence && other.value !== parsed.value) {
      await fs.rm(target, { force: true });
      throw new Error(`conflicting observation at sequence ${parsed.sequence} in ${rel}`);
    }
  }
  return rel;
}

/**
 * Namespaces under the observation store that hold something else.
 *
 * `appendVerification` writes to `<observation_store>/verifications/...`, so
 * the two typed stores share a root. This reader walked everything below that
 * root and parsed each file as an `Observation`, which made a schema-valid
 * verification result indistinguishable from a corrupt observation: recording
 * a passed verification was enough to make the whole store unreadable.
 *
 * Skipped by name at the ROOT only. A metric directory nested deeper is a
 * metric, and narrowing it this way keeps the alternative — relaxing the
 * parse so anything unrecognized is ignored — off the table, because that
 * would silently drop genuinely malformed observations too.
 */
const RESERVED_ROOT_NAMESPACES = new Set(["verifications"]);

export async function readAllObservations(workspaceDir: string, storePath: string): Promise<Observation[]> {
  const records: Observation[] = [];
  const root = path.join(workspaceDir, storePath);
  const reserved = [...RESERVED_ROOT_NAMESPACES].map((name) => path.join(root, name));
  const inReserved = (file: string) => reserved.some((dir) => file === dir || file.startsWith(`${dir}${path.sep}`));
  for (const file of (await filesUnder(root)).filter((file) => !inReserved(file))) {
    if (!file.endsWith(".json")) continue;
    let raw: unknown;
    try { raw = JSON.parse(await fs.readFile(file, "utf-8")); }
    catch { throw new Error(`malformed observation: ${path.relative(workspaceDir, file)} is not valid JSON`); }
    const parsed = Observation.safeParse(raw);
    if (!parsed.success) {
      throw new Error(`malformed observation: ${path.relative(workspaceDir, file)} — ${parsed.error.issues[0]?.message}`);
    }
    records.push(parsed.data);
  }
  return records;
}

/** Digests first, sequence second. Selecting by sequence alone returns a stale
 * value whenever a workspace changes and reverts. */
export async function currentObservation(
  workspaceDir: string, storePath: string,
  metric: string, scopeKey: string, inputDigest: string, evaluatorDigest: string,
): Promise<Observation | null> {
  const matching = (await readAllObservations(workspaceDir, storePath)).filter((record) =>
    record.metric === metric && record.scope_key === scopeKey
    && record.input_digest === inputDigest && record.evaluator_digest === evaluatorDigest);
  if (matching.length === 0) return null;
  return matching.reduce((best, record) => (record.sequence > best.sequence ? record : best));
}

export async function snapshotFor(
  workspaceDir: string, storePath: string,
  criteria: Array<{ metric: string; scope_key: string; input_digest: string; evaluator_digest: string }>,
): Promise<Map<string, number>> {
  const snapshot = new Map<string, number>();
  for (const criterion of criteria) {
    const observation = await currentObservation(workspaceDir, storePath,
      criterion.metric, criterion.scope_key, criterion.input_digest, criterion.evaluator_digest);
    if (observation) snapshot.set(snapshotKey(criterion.metric, criterion.scope_key), observation.value);
  }
  return snapshot;
}

export type ObservationBinding = {
  metric: string;
  scope_key: string;
  /** The exact record this attempt is measured against, or null when no
   * observation matched the expected identity. */
  record_id: string | null;
};

/** A record's content address — the same digest its filename carries. */
export function observationRecordId(observation: Observation): string {
  return sha256(identityBody(Observation.parse(observation)));
}

/** The BEFORE state, bound by the digests the domain layer expects rather than
 * by "newest for this metric".
 *
 * A compiled criterion carries no digests, so the expectations come from the
 * action instance: the same four-tuple the store is keyed by, computed by the
 * registry that will compute them again at measurement time. Querying newest
 * instead would bind a record taken against different inputs — the A to B to A
 * case binds the stale B record every time. */
export async function bindBefore(
  workspaceDir: string, storePath: string,
  expectations: Array<{ metric: string; scope_key: string; input_digest: string; evaluator_digest: string }>,
): Promise<ObservationBinding[]> {
  const all = await readAllObservations(workspaceDir, storePath);
  return expectations.map((expected) => {
    const matching = all.filter((record) =>
      record.metric === expected.metric && record.scope_key === expected.scope_key
      && record.input_digest === expected.input_digest
      && record.evaluator_digest === expected.evaluator_digest);
    if (matching.length === 0) {
      return { metric: expected.metric, scope_key: expected.scope_key, record_id: null };
    }
    const best = matching.reduce((a, b) => (b.sequence > a.sequence ? b : a));
    return { metric: expected.metric, scope_key: expected.scope_key, record_id: observationRecordId(best) };
  });
}

/** The AFTER state, bound from the records ingestion just appended.
 *
 * A pure function over those records, never a second query. Re-querying could
 * pick up a record a concurrent measurement unit appended for the same metric,
 * and the attempt would then be judged against someone else's measurement. */
export function bindFrom(appended: Observation[]): ObservationBinding[] {
  return appended.map((record) => ({
    metric: record.metric, scope_key: record.scope_key, record_id: observationRecordId(record),
  }));
}

export async function resolveBinding(
  workspaceDir: string, storePath: string, binding: ObservationBinding,
): Promise<Observation | null> {
  if (binding.record_id === null) return null;
  const found = (await readAllObservations(workspaceDir, storePath))
    .find((record) => observationRecordId(record) === binding.record_id);
  return found ?? null;
}
