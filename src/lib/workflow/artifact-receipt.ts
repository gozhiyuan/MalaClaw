import { z } from "zod";
import { ArtifactPath } from "./artifact-paths.js";
import { BlobReference } from "./artifact-revisions.js";

export const ArtifactChange = z.object({
  path: ArtifactPath,
  previous_revision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  blob: BlobReference.nullable(),
}).strict();
export type ArtifactChange = z.infer<typeof ArtifactChange>;
export const ArtifactReceipt = z.object({
  invocation_id: z.string().min(1), unit_key: z.string().min(1),
  input_revision: z.number().int().positive(), input_digest: z.string().min(1),
  artifact_input_digest: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  changes: z.array(ArtifactChange), accepted_at: z.string().datetime(),
}).strict();
export type ArtifactReceipt = z.infer<typeof ArtifactReceipt>;
