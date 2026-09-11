import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { canonicalJson } from "./canonical.js";
import type { VerificationOutcome } from "./acceptance.js";

const DIGEST = /^[0-9a-f]{64}$/;
const SCOPE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,120}$|^$/;
/** A verification id becomes a directory name, so it is constrained exactly as
 * a scope key is. It arrives from the domain layer, which is the same trust
 * boundary an LLM-authored plan crosses: `../../..` here would write outside
 * the store, and far enough outside the workspace entirely. */
const VERIFICATION_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,120}$/;

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === "ENOENT";
}

/** A verification criterion is only as trustworthy as the record that satisfies
 * it. Without a stored, sequenced outcome the kernel would take a verifier's
 * word for a pass it never saw — the gap the observation store closes for
 * metrics.
 *
 * `verification_id` stays opaque here: the kernel stores and compares it and
 * never interprets it. */
export const VerificationResult = z.object({
  verification_id: z.string().regex(VERIFICATION_ID),
  scope_key: z.string().regex(SCOPE).default(""),
  /** The request this answers, issued after the attempt's effects were applied.
   * Required: without it a result from an earlier attempt with the same gate
   * and scope would satisfy a later criterion, which is precisely the binding
   * the post-effect request exists to create. */
  request_id: z.string().min(1),
  status: z.enum(["passed", "failed", "unavailable", "deferred"]),
  /** What it ran against. */
  input_digest: z.string().regex(DIGEST),
  /** Identifies the verifier code, so a pass recorded by an older verifier is
   * not silently treated as interchangeable with a newer one. */
  verifier_digest: z.string().regex(DIGEST),
  sequence: z.number().int().nonnegative(),
  recorded_at: z.string().datetime(),
  diagnostic: z.string().max(8_000).optional(),
  reason: z.string().min(1).max(2_000).optional(),
}).strict().superRefine((result, ctx) => {
  if (result.status === "unavailable" && !result.reason) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["reason"],
      message: "an unavailable verification must state why" });
  }
});
export type VerificationResult = z.infer<typeof VerificationResult>;

export const VerificationEnvelope = z.object({
  version: z.literal(1),
  results: z.array(VerificationResult.innerType().omit({ sequence: true, recorded_at: true })).max(500),
}).strict();

const STORE = "verifications";

const storeDir = (workspaceDir: string, storePath: string) =>
  path.join(workspaceDir, storePath, STORE);

async function filesUnder(dir: string): Promise<string[]> {
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (isMissing(error)) return [];
    throw new Error(`cannot read the verification store at ${dir}: ${(error as NodeJS.ErrnoException).code ?? String(error)}`);
  }
  const found: string[] = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) found.push(...await filesUnder(full));
    else found.push(full);
  }
  return found.sort();
}

/** The kernel allocates every sequence; an emitter never chooses one. */
export async function reserveVerificationSequence(
  workspaceDir: string, storePath: string,
): Promise<number> {
  const dir = path.join(storeDir(workspaceDir, storePath), ".sequence");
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

export async function appendVerification(
  workspaceDir: string, storePath: string, result: VerificationResult,
): Promise<string> {
  const parsed = VerificationResult.parse(result);
  const root = storeDir(workspaceDir, storePath);
  // Encoded like the scope key beside it, so a separator in an id is a
  // character in a directory name rather than a new path segment.
  const dir = path.join(root, encodeURIComponent(parsed.verification_id),
    parsed.scope_key === "" ? "_global" : encodeURIComponent(parsed.scope_key));
  const body = `${canonicalJson(parsed)}\n`;
  const file = path.join(dir, `${crypto.createHash("sha256").update(body).digest("hex")}.json`);
  // Defence in depth: the schema and the encoding should each be sufficient, so
  // reaching this throw means one of them regressed. Checked before mkdir,
  // because creating the directory is already the escape.
  const resolvedRoot = path.resolve(root);
  if (!path.resolve(file).startsWith(`${resolvedRoot}${path.sep}`)) {
    throw new Error(`refusing to write a verification result outside the store: ${parsed.verification_id}`);
  }
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(file, body, "utf-8");
  return path.relative(workspaceDir, file).split(path.sep).join("/");
}

/** Rejects a result that arrives carrying its own sequence, exactly as the
 * observation store does: ordering is the engine's to assign. */
export async function ingestVerificationEnvelope(
  workspaceDir: string, storePath: string, envelopeAbsPath: string,
): Promise<VerificationResult[]> {
  const raw = JSON.parse(await fs.readFile(envelopeAbsPath, "utf-8"));
  for (const entry of (raw as { results?: unknown[] }).results ?? []) {
    if (entry && typeof entry === "object" && "sequence" in entry) {
      throw new Error("a verification result may not carry its own sequence; the engine allocates them");
    }
  }
  const envelope = VerificationEnvelope.parse(raw);
  const appended: VerificationResult[] = [];
  for (const entry of envelope.results) {
    const result = VerificationResult.parse({
      ...entry,
      sequence: await reserveVerificationSequence(workspaceDir, storePath),
      recorded_at: new Date().toISOString(),
    });
    await appendVerification(workspaceDir, storePath, result);
    appended.push(result);
  }
  return appended;
}

export async function readAllVerifications(
  workspaceDir: string, storePath: string,
): Promise<VerificationResult[]> {
  const records: VerificationResult[] = [];
  for (const file of await filesUnder(storeDir(workspaceDir, storePath))) {
    if (!file.endsWith(".json")) continue;
    const parsed = VerificationResult.safeParse(JSON.parse(await fs.readFile(file, "utf-8")));
    if (!parsed.success) {
      throw new Error(`malformed verification result: ${path.relative(workspaceDir, file)}`);
    }
    records.push(parsed.data);
  }
  return records;
}

/** Selection is NOT "the latest".
 *
 * Inputs move A → B → A: a manuscript is edited and reverted, a template is
 * swapped back. Taking the highest sequence would return the stale B result and
 * hide the A result that is currently valid. The digests are FILTERS, not
 * tie-breakers, and a result failing either is not a candidate at all.
 * `verifier_digest` participates because a pass recorded by verifier code that
 * has since changed says nothing about the check as it exists now. */
export async function verificationsFor(
  workspaceDir: string, storePath: string,
  request: {
    request_id?: string;
    verification_id: string; scope_key: string; input_digest: string; verifier_digest: string;
  },
): Promise<VerificationResult | null> {
  const matching = (await readAllVerifications(workspaceDir, storePath)).filter((record) =>
    // The request THIS attempt issued, when the caller knows it. Two concurrent
    // attempts over identical bytes and identical verifier code produce
    // identical digests, so digest matching alone lets one attempt's answer
    // satisfy the other's criterion — the answers are interchangeable only if
    // the questions were, and "which attempt asked" is precisely what the
    // request id records.
    (request.request_id === undefined || record.request_id === request.request_id)
    && record.verification_id === request.verification_id
    && record.scope_key === request.scope_key
    && record.input_digest === request.input_digest
    && record.verifier_digest === request.verifier_digest);
  if (matching.length === 0) return null;
  return matching.reduce((best, record) => (record.sequence > best.sequence ? record : best));
}

/** What evaluateContract consumes. The status is preserved rather than
 * collapsed to a boolean: passed, failed, deferred and unavailable send a round
 * four different ways. */
export function toOutcome(result: VerificationResult): VerificationOutcome {
  return { status: result.status, request_id: result.request_id };
}

export const VerificationRequest = z.object({
  request_id: z.string().min(1),
  verification_id: z.string().regex(VERIFICATION_ID),
  scope_key: z.string().regex(SCOPE).default(""),
  /** Computed AFTER the attempt's effects were applied. A criterion is compiled
   * before the repair runs, so the bytes it must be checked against do not
   * exist at compile time; this is where freshness is bound. */
  input_digest: z.string().regex(DIGEST),
  verifier_digest: z.string().regex(DIGEST),
  unit_key: z.string().min(1),
  invocation_id: z.string().min(1),
  issued_at: z.string().datetime(),
}).strict();
export type VerificationRequest = z.infer<typeof VerificationRequest>;

/** Issues one request per (verification_id, scope_key), AFTER effects are
 * applied.
 *
 * The ordering is the whole point: a result carried over from an earlier
 * attempt answers an earlier request and describes an earlier workspace, so
 * only a result carrying this request's id can satisfy this attempt's
 * criterion.
 *
 * A `verification_id` the domain layer does not recognise fails here, not
 * later: a criterion nobody can verify can never be satisfied, and discovering
 * that at the end of a run is far worse than refusing at the start. */
export function issueVerificationRequests(
  criteria: Array<{ verification_id: string; scope_key: string }>,
  context: {
    unitKey: string; invocationId: string;
    known: ReadonlySet<string>;
    /** Post-effect digests, supplied by the domain layer. */
    digestsFor: (verificationId: string, scopeKey: string) => { input: string; verifier: string };
    now?: () => string;
  },
): VerificationRequest[] {
  const issued = new Map<string, VerificationRequest>();
  for (const criterion of criteria) {
    if (!context.known.has(criterion.verification_id)) {
      throw new Error(
        `no verifier is registered for ${criterion.verification_id}; ` +
        `a criterion naming it could never be satisfied`);
    }
    const key = `${criterion.verification_id}:${criterion.scope_key}`;
    if (issued.has(key)) continue;
    const digests = context.digestsFor(criterion.verification_id, criterion.scope_key);
    issued.set(key, VerificationRequest.parse({
      request_id: crypto.randomUUID(),
      verification_id: criterion.verification_id,
      scope_key: criterion.scope_key,
      input_digest: digests.input,
      verifier_digest: digests.verifier,
      unit_key: context.unitKey,
      invocation_id: context.invocationId,
      issued_at: (context.now ?? (() => new Date().toISOString()))(),
    }));
  }
  return [...issued.values()];
}

/** The map evaluateContract consults: criterion key -> the request THIS attempt
 * issued. A criterion absent from it was never requested, and nothing could
 * have answered it. */
export function requestIndex(requests: VerificationRequest[]): Map<string, string> {
  return new Map(requests.map((request) =>
    [`verification:${request.verification_id}:${request.scope_key}`, request.request_id]));
}
