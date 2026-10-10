import crypto from "node:crypto";
import fs from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import { z } from "zod";

export const BlobReference = z.object({ digest: z.string().regex(/^[a-f0-9]{64}$/),
  bytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER) }).strict();
export type BlobReference = z.infer<typeof BlobReference>;
const digestOf = (bytes: Uint8Array) => crypto.createHash("sha256").update(bytes).digest("hex");

/** Engine-owned immutable bytes, independent of canonical workspace projections.
 * No garbage collection is permitted until transactional references are known. */
export class ArtifactRevisions {
  constructor(private readonly root: string) {}

  async stage(input: Uint8Array): Promise<BlobReference> {
    const bytes = Buffer.from(input);
    const reference = BlobReference.parse({ digest: digestOf(bytes), bytes: bytes.length });
    await fs.mkdir(this.root, { recursive: true, mode: 0o700 });
    if (!(await fs.lstat(this.root)).isDirectory()) throw new Error("Artifact repository must be a real directory");
    const temporary = path.join(this.root, `.staging-${crypto.randomUUID()}`);
    const destination = path.join(this.root, reference.digest);
    const handle = await fs.open(temporary, "wx", 0o600);
    try {
      try {
        await handle.writeFile(bytes);
        await handle.chmod(0o400);
        await handle.sync();
      } finally { await handle.close(); }
      try {
        // link publishes a complete, synced file without ever replacing a
        // previously published revision. rename would silently overwrite it.
        await fs.link(temporary, destination);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      await this.read(reference);
      const directory = await fs.open(this.root, "r");
      try { await directory.sync(); } finally { await directory.close(); }
      return reference;
    } finally { await fs.unlink(temporary); }
  }

  async read(input: BlobReference): Promise<Buffer> {
    const reference = BlobReference.parse(input);
    if (!(await fs.lstat(this.root)).isDirectory()) throw new Error("Artifact repository must be a real directory");
    const handle = await fs.open(path.join(this.root, reference.digest), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size !== reference.bytes) throw new Error("Artifact revision size or type mismatch");
      const bytes = await handle.readFile();
      if (digestOf(bytes) !== reference.digest) throw new Error("Artifact revision checksum mismatch");
      return bytes;
    } finally { await handle.close(); }
  }
}
