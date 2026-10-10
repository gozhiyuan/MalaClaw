import path from "node:path";
import { z } from "zod";
import { isSafeWorkspacePath } from "./safe-paths.js";

/** One canonical key per workspace file; aliases cannot evade revision CAS. */
export const ArtifactPath = z.string().refine(isSafeWorkspacePath)
  .refine(p => !p.includes("\\") && !p.includes("\0") && p !== "." && !p.endsWith("/") && path.posix.normalize(p) === p)
  .refine(p => p !== ".malaclaw" && !p.startsWith(".malaclaw/"));
