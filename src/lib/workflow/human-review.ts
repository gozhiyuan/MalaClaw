import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { z } from "zod";
import type { HumanReviewRequest } from "../schema.js";
import { resolveWithin } from "./safe-paths.js";
import { validateArtifactSchemas } from "./json-schema-validator.js";

/**
 * A recorded human decision.
 *
 * `approve` behaves exactly like the historical boolean approval. `revise`
 * releases the unit for another attempt with the feedback injected into its
 * prompt. `reject` fails the unit with a durable reason rather than looping.
 */
export const ReviewResponse = z
  .object({
    version: z.literal(1).default(1),
    outcome: z.enum(["approve", "reject", "revise"]),
    /** Free-text guidance injected into the next attempt. */
    feedback: z.string().min(1).optional(),
    /** Selected value when the request declared `choices`. */
    choice: z.string().min(1).optional(),
    /** Domain-specific answer, validated against `response_schema_ref`. */
    structured: z.record(z.unknown()).optional(),
    /** Artifact digests the reviewer actually looked at, for audit. */
    reviewed_artifact_hashes: z.record(z.string()).default({}),
    responded_at: z.string().datetime().optional(),
    responder: z.string().min(1).optional(),
  })
  .strict();
export type ReviewResponse = z.infer<typeof ReviewResponse>;

export function reviewResponsesDir(workspaceDir: string): string {
  return path.join(workspaceDir, "reviews", "responses");
}

export function reviewResponsePath(workspaceDir: string, approvalId: string): string {
  return path.join(reviewResponsesDir(workspaceDir), `${approvalId}.json`);
}

/** Approval ids are used as filenames; refuse anything that could escape. */
const SAFE_APPROVAL_ID = /^[A-Za-z0-9][A-Za-z0-9._[\]-]*$/;

export function assertSafeApprovalId(approvalId: string): void {
  if (!SAFE_APPROVAL_ID.test(approvalId)) {
    throw new Error(`Unsafe approval id "${approvalId}" (it becomes a filename).`);
  }
}

/**
 * Validate a response against the request that produced it.
 *
 * A `choices` list that the response ignores, or a `response_schema_ref` the
 * structured payload violates, is rejected here — before the unit is released.
 * Accepting an off-contract answer would let a reviewer silently bypass the
 * question the workflow author actually asked.
 */
export async function validateReviewResponse(
  workspaceDir: string,
  request: HumanReviewRequest | undefined,
  response: ReviewResponse,
): Promise<string[]> {
  const problems: string[] = [];

  if (request?.choices && response.outcome !== "reject") {
    if (response.choice === undefined) {
      problems.push(`this review requires one of: ${request.choices.join(", ")}`);
    } else if (!request.choices.includes(response.choice)) {
      problems.push(
        `choice "${response.choice}" is not one of: ${request.choices.join(", ")}`,
      );
    }
  }

  if (response.outcome === "revise" && !response.feedback) {
    problems.push("a revise response must include feedback explaining what to change");
  }

  if (request?.response_schema_ref) {
    if (response.structured === undefined) {
      problems.push(`this review requires a structured response matching ${request.response_schema_ref}`);
    } else {
      // Reuse the artifact schema validator by writing the structured payload
      // to a temp file inside the workspace: one JSON Schema implementation,
      // one set of error messages, one dialect-selection rule.
      const relative = path.join("reviews", "responses", `.validate-${crypto.randomUUID()}.json`);
      const absolute = resolveWithin(workspaceDir, relative);
      await fs.mkdir(path.dirname(absolute), { recursive: true });
      await fs.writeFile(absolute, JSON.stringify(response.structured), "utf-8");
      try {
        const findings = await validateArtifactSchemas(
          workspaceDir,
          { [relative]: { schema_ref: request.response_schema_ref } },
          [relative],
        );
        problems.push(...findings.map((item) => item.message.replace(relative, "structured response")));
      } finally {
        await fs.rm(absolute, { force: true });
      }
    }
  }

  return problems;
}

/** Digest declared artifacts so a response records what was actually reviewed. */
export async function hashReviewedArtifacts(
  workspaceDir: string,
  artifacts: string[],
): Promise<Record<string, string>> {
  const hashes: Record<string, string> = {};
  for (const artifact of artifacts) {
    if (artifact.includes("*") || artifact.includes("{{")) continue;
    try {
      const content = await fs.readFile(resolveWithin(workspaceDir, artifact));
      hashes[artifact] = `sha256:${crypto.createHash("sha256").update(content).digest("hex")}`;
    } catch {
      /* absent artifacts simply are not hashed */
    }
  }
  return hashes;
}

/** Where the nth response to one approval lives; the first keeps the bare name. */
function reviewResponseRevisionPath(workspaceDir: string, approvalId: string, revision: number): string {
  return revision === 1
    ? reviewResponsePath(workspaceDir, approvalId)
    : path.join(reviewResponsesDir(workspaceDir), `${approvalId}.${revision}.json`);
}

/**
 * Persist the response as an immutable workspace artifact.
 *
 * A `revise` outcome re-runs the unit and re-raises an approval under the same
 * id, so the same approval legitimately collects several human decisions. Each
 * is written under its own revision with the exclusive `wx` flag: a recorded
 * decision is never overwritten, and the full review history stays auditable
 * rather than collapsing to whichever answer came last.
 */
export async function writeReviewResponse(
  workspaceDir: string,
  approvalId: string,
  response: ReviewResponse,
): Promise<string> {
  assertSafeApprovalId(approvalId);
  await fs.mkdir(reviewResponsesDir(workspaceDir), { recursive: true });
  for (let revision = 1; revision <= 1000; revision += 1) {
    const target = reviewResponseRevisionPath(workspaceDir, approvalId, revision);
    try {
      await fs.writeFile(target, `${JSON.stringify(response, null, 2)}\n`, { encoding: "utf-8", flag: "wx" });
      return path.relative(workspaceDir, target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  throw new Error(`Refusing to record more than 1000 review responses for ${approvalId}`);
}

/** The highest revision recorded for an approval, or 0 when there is none. */
async function latestReviewRevision(workspaceDir: string, approvalId: string): Promise<number> {
  let latest = 0;
  for (let revision = 1; revision <= 1000; revision += 1) {
    try {
      await fs.access(reviewResponseRevisionPath(workspaceDir, approvalId, revision));
      latest = revision;
    } catch { break; }
  }
  return latest;
}

/** Read the most recent decision; earlier revisions remain on disk for audit. */
export async function readReviewResponse(
  workspaceDir: string,
  approvalId: string,
): Promise<ReviewResponse | null> {
  try {
    const latest = await latestReviewRevision(workspaceDir, approvalId);
    if (latest === 0) return null;
    const raw = await fs.readFile(reviewResponseRevisionPath(workspaceDir, approvalId, latest), "utf-8");
    return ReviewResponse.parse(JSON.parse(raw));
  } catch {
    return null;
  }
}

/** Render a response as prompt feedback lines for the next attempt. */
export function reviewResponseFeedback(response: ReviewResponse): string[] {
  const lines: string[] = [`operator_response: ${response.outcome}`];
  if (response.choice) lines.push(`operator_choice: ${response.choice}`);
  if (response.feedback) lines.push(`operator_feedback: ${response.feedback}`);
  if (response.structured && Object.keys(response.structured).length > 0) {
    lines.push(`operator_structured_response: ${JSON.stringify(response.structured)}`);
  }
  return lines;
}
