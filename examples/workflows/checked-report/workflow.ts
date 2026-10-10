import { z } from "zod";
import { artifactStage, composeModules, defineModule, defineWorkflow, moduleInstance } from "malaclaw/sdk";

const report = { path: "report.json", schema_ref: "scripts/report.schema.json" };
const summarize = defineModule({
  id: "summarize", version: "1.0.0", config: z.object({}).strict(),
  artifacts: { inputs: [{ path: "brief.json" }], outputs: [report] },
  stages: (ctx) => [artifactStage({ id: ctx.id("report"), owner: "automation", runtime: "script",
    command: ["node", "scripts/summarize.mjs"], inputs: ["brief.json"], outputs: [report],
    additionalReads: ["scripts/summarize.mjs"], validators: ["required_output_exists"], retry: 1 })],
});
const publish = defineModule({
  id: "publish", version: "1.0.0", config: z.object({}).strict(),
  artifacts: { inputs: [report], outputs: [{ path: "release.md" }] },
  stages: (ctx) => [artifactStage({ id: ctx.id("release"), owner: "automation", runtime: "script",
    command: ["node", "scripts/publish.mjs"], inputs: ["report.json"], outputs: ["release.md"],
    additionalReads: ["scripts/publish.mjs"], validators: ["non_empty_markdown"], retry: 1 })],
});

export default defineWorkflow({
  id: "checked-report", attachedAgents: ["automation"], external_inputs: ["brief.json"],
  stages: composeModules({ externalInputs: [{ path: "brief.json" }],
    modules: [moduleInstance(summarize), moduleInstance(publish)] }),
});
