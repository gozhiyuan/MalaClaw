import fs from "node:fs/promises";
import { parse as parseYaml, stringify } from "yaml";
import { Manifest } from "./schema.js";
import { resolveManifestPath } from "./paths.js";

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

/** Read the only project-level MalaClaw contract: a durable workflow manifest. */
export async function loadManifest(projectDir?: string): Promise<Manifest> {
  const filePath = resolveManifestPath(projectDir);
  if (!(await fileExists(filePath))) {
    throw new Error(
      `No malaclaw.yaml found in ${projectDir ?? process.cwd()}.\nCreate one with the SDK or copy a workflow example.`,
    );
  }
  return Manifest.parse(parseYaml(await fs.readFile(filePath, "utf-8")));
}

export async function writeManifest(manifest: Manifest, projectDir?: string): Promise<void> {
  await fs.writeFile(resolveManifestPath(projectDir), stringify(Manifest.parse(manifest)), "utf-8");
}
