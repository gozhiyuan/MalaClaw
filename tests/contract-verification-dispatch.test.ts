import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  issueVerificationRequests, requestIndex, appendVerification, verificationsFor,
  toOutcome, VerificationResult,
} from "../src/lib/workflow/verifications.js";
import { evaluateContract, verificationKey } from "../src/lib/workflow/acceptance.js";

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await fs.rm(dirs.pop()!, { recursive: true, force: true });
});
const STORE = ".malaclaw/observations";
const criterion = { kind: "verification" as const, verification_id: "figure_references",
                    scope_key: "", expect_pass: true };
const known = new Set(["figure_references"]);
const digests = { input: "a".repeat(64), verifier: "c".repeat(64) };
const context = { unitKey: "repair", invocationId: "inv-1", known, digestsFor: () => digests };

describe("verification dispatch", () => {
  it("issues exactly one request per verification and scope", () => {
    const requests = issueVerificationRequests(
      [criterion, criterion, { ...criterion, scope_key: "section-03" }], context);
    expect(requests).toHaveLength(2);
  });

  it("fails on an unrecognised verification id, naming it", () => {
    // A criterion nobody can verify can never be satisfied; discovering that at
    // the end of a run is far worse than refusing at the start.
    expect(() => issueVerificationRequests([{ ...criterion, verification_id: "nowhere" }], context))
      .toThrow(/nowhere/);
  });

  it("carries the post-effect digests supplied by the domain layer", () => {
    const [request] = issueVerificationRequests([criterion], context);
    expect(request.input_digest).toBe(digests.input);
    expect(request.verifier_digest).toBe(digests.verifier);
  });

  it("accepts only a result carrying this attempt's request id", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "malaclaw-vd-"));
    dirs.push(dir);
    const [request] = issueVerificationRequests([criterion], context);
    await appendVerification(dir, STORE, VerificationResult.parse({
      verification_id: "figure_references", scope_key: "", request_id: request.request_id,
      status: "passed", input_digest: digests.input, verifier_digest: digests.verifier,
      sequence: 1, recorded_at: new Date().toISOString(),
    }));
    const stored = (await verificationsFor(dir, STORE, {
      verification_id: "figure_references", scope_key: "",
      input_digest: digests.input, verifier_digest: digests.verifier,
    }))!;
    const id = verificationKey(criterion);
    expect(evaluateContract({
      acceptance: [criterion], must_improve: [], must_preserve: [],
      before: new Map(), after: new Map(), attempts: 1, pending: [], unavailable: [],
      verifications: new Map([[id, toOutcome(stored)]]),
      verification_requests: requestIndex([request]),
    })).toBe("accepted");
  });

  it("does not let a previous attempt's answer satisfy this one", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "malaclaw-vd2-"));
    dirs.push(dir);
    const earlier = issueVerificationRequests([criterion], context)[0];
    const current = issueVerificationRequests([criterion], context)[0];
    expect(current.request_id).not.toBe(earlier.request_id);
    await appendVerification(dir, STORE, VerificationResult.parse({
      verification_id: "figure_references", scope_key: "", request_id: earlier.request_id,
      status: "passed", input_digest: digests.input, verifier_digest: digests.verifier,
      sequence: 1, recorded_at: new Date().toISOString(),
    }));
    const stored = (await verificationsFor(dir, STORE, {
      verification_id: "figure_references", scope_key: "",
      input_digest: digests.input, verifier_digest: digests.verifier,
    }))!;
    const id = verificationKey(criterion);
    // Same gate, same scope, same digests — but an earlier request, so it
    // describes an earlier workspace.
    expect(evaluateContract({
      acceptance: [criterion], must_improve: [], must_preserve: [],
      before: new Map(), after: new Map(), attempts: 1, pending: [], unavailable: [],
      verifications: new Map([[id, toOutcome(stored)]]),
      verification_requests: requestIndex([current]),
    })).toBe("measurement_failed");
  });

  it("indexes requests by the key contract evaluation looks up", () => {
    const [request] = issueVerificationRequests([criterion], context);
    expect(requestIndex([request]).get(verificationKey(criterion))).toBe(request.request_id);
  });
});
