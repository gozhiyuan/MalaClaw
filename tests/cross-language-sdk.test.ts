import { describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import path from "node:path";
import url from "node:url";
import YAML from "yaml";
import { Manifest } from "../src/lib/schema.js";
import { defineWorkflow, scriptStage } from "../src/sdk/index.js";

const root = path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), "..");
const fixture = path.join(root, "tests", "fixtures", "cross-language", "minimal-python.yaml");

describe("cross-language SDK contract", () => {
  it("accepts the Python-emitted fixture and matches the TypeScript SDK manifest", async () => {
    const pythonManifest = Manifest.parse(YAML.parse(await fs.readFile(fixture, "utf8")));
    const typescriptManifest = defineWorkflow({
      id: "cross-language-minimal",
      stages: [scriptStage({
        id: "prepare",
        owner: "automation",
        command: ["true"],
        outputs: ["reports/prepared.json"],
      })],
    }).manifest({ attachedAgents: ["automation"] });

    // Compare engine-normalized IR, not YAML syntax: emitters may choose a
    // different key order while still producing exactly the same workflow.
    expect(typescriptManifest).toEqual(pythonManifest);
  });
});
