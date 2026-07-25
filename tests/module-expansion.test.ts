import { describe, it, expect } from "vitest";
import { z } from "zod";
import { WorkflowDef } from "../src/lib/schema.js";
import {
  composeWorkflow,
  defineModule,
  defineWorkflow,
  stage,
  step,
  subflow,
  useModule,
} from "../src/sdk/index.js";

/** A small, realistic module: build a ledger, then audit it. */
const citationAudit = defineModule({
  id: "citation-audit",
  version: "1.0.0",
  config: z.object({
    requireExactLocators: z.boolean().default(true),
    minimumSupportRate: z.number().min(0).max(1).default(0.9),
  }),
  inputs: ["chapters/*.md"],
  outputs: ["evidence/citation-ledger.jsonl", "reports/evidence-audit.json"],
  requiredCapabilities: ["declared_command_tool"],
  stages(ctx, config) {
    return [
      ctx.script({
        id: "build_ledger",
        owner: "citation-auditor",
        command: ["node", "scripts/citation.mjs", "build-ledger"],
        outputs: ["evidence/citation-ledger.jsonl"],
        validators: ["jsonl_parseable"],
      }),
      ctx.script({
        id: "audit",
        owner: "citation-auditor",
        command: [
          "node", "scripts/citation.mjs", "audit",
          "--minimum-support-rate", String(config.minimumSupportRate),
          ...(config.requireExactLocators ? ["--require-exact-locators"] : []),
        ],
        inputs: ["evidence/citation-ledger.jsonl"],
        outputs: ["reports/evidence-audit.json"],
        validators: ["json_parseable"],
      }),
    ];
  },
});

describe("defineModule", () => {
  it("rejects a non-kebab module id", () => {
    expect(() => defineModule({
      id: "Citation_Audit", version: "1.0.0", config: z.object({}), stages: () => [],
    })).toThrow(/must be lowercase alphanumeric with hyphens/);
  });

  it("rejects a non-semver version", () => {
    expect(() => defineModule({
      id: "citation-audit", version: "v1", config: z.object({}), stages: () => [],
    })).toThrow(/must be semver/);
  });

  it("rejects an empty required capability", () => {
    expect(() => defineModule({
      id: "m", version: "1.0.0", config: z.object({}), requiredCapabilities: [" "], stages: () => [],
    })).toThrow(/empty requiredCapabilities/);
  });
});

describe("useModule", () => {
  it("namespaces every stage id with the instance name", () => {
    const stages = useModule(citationAudit);
    expect(stages.map((s) => s.id)).toEqual(["citation_audit_build_ledger", "citation_audit_audit"]);
  });

  it("uses an explicit instance name when given", () => {
    const stages = useModule(citationAudit, { as: "primary_audit" });
    expect(stages.map((s) => s.id)).toEqual(["primary_audit_build_ledger", "primary_audit_audit"]);
  });

  it("applies config defaults and threads config into commands", () => {
    const [, audit] = useModule(citationAudit);
    expect(audit.command).toMatchObject({
      cmd: "node",
      args: expect.arrayContaining(["--minimum-support-rate", "0.9", "--require-exact-locators"]),
    });
  });

  it("honors overridden config", () => {
    const [, audit] = useModule(citationAudit, {
      config: { requireExactLocators: false, minimumSupportRate: 0.75 },
    });
    const args = (audit.command as { args: string[] }).args;
    expect(args).toContain("0.75");
    expect(args).not.toContain("--require-exact-locators");
  });

  it("rejects invalid config with a module-scoped error", () => {
    expect(() => useModule(citationAudit, { config: { minimumSupportRate: 2 } as never }))
      .toThrow(/Module "citation-audit" received invalid config/);
  });

  it("rejects an unsafe instance name", () => {
    expect(() => useModule(citationAudit, { as: "-bad" }))
      .toThrow(/must start alphanumeric/);
  });

  it("refuses a module that escapes its namespace", () => {
    // Without this guard a module could silently collide with a hand-written
    // stage or with a second instance of itself.
    const escaping = defineModule({
      id: "escaping",
      version: "1.0.0",
      config: z.object({}),
      stages: () => [stage({ id: "global_id", owner: "pm" })],
    });
    expect(() => useModule(escaping)).toThrow(/outside its namespace "escaping_"/);
  });

  it("refuses a module that produces nothing", () => {
    const empty = defineModule({ id: "empty", version: "1.0.0", config: z.object({}), stages: () => [] });
    expect(() => useModule(empty)).toThrow(/produced no stages/);
  });

  it("expands to stages the engine cannot distinguish from hand-written ones", () => {
    const fromModule = useModule(citationAudit, { as: "x" })[0];
    const byHand = stage({
      id: "x_build_ledger",
      owner: "citation-auditor",
      runtime: "script",
      command: { cmd: "node", args: ["scripts/citation.mjs", "build-ledger"] },
      outputs: ["evidence/citation-ledger.jsonl"],
      validators: ["jsonl_parseable"],
    });
    expect(fromModule).toEqual(byHand);
  });

  it("namespaces foreach stages but leaves inner step ids alone", () => {
    const withForeach = defineModule({
      id: "fan-out",
      version: "1.0.0",
      config: z.object({}),
      stages: (ctx) => [
        ctx.foreach({
          id: "per_section",
          foreach: "outline.sections",
          steps: [ctx.step({ id: "draft", owner: "writer", outputs: ["chapters/{{item.id}}.md"] })],
        }),
      ],
    });
    const [foreachStage] = useModule(withForeach);
    expect(foreachStage.id).toBe("fan_out_per_section");
    // Steps are already scoped by their parent stage's unit key.
    expect((foreachStage.steps as Array<{ id: string }>)[0].id).toBe("draft");
  });

  it("produces a workflow that passes strict validation", () => {
    const defined = defineWorkflow({
      id: "modular",
      stages: composeWorkflow(
        stage({ id: "draft", owner: "writer", outputs: ["chapters/one.md"] }),
        useModule(citationAudit),
      ),
    });
    expect(() => WorkflowDef.parse(defined.source)).not.toThrow();
    expect(defined.workflow.stages.map((s) => s.id)).toEqual([
      "draft", "citation_audit_build_ledger", "citation_audit_audit",
    ]);
  });
});

describe("composeWorkflow", () => {
  it("flattens groups and single stages in order", () => {
    const stages = composeWorkflow(
      stage({ id: "a", owner: "pm" }),
      [stage({ id: "b", owner: "pm" }), stage({ id: "c", owner: "pm" })],
      useModule(citationAudit, { as: "z" }),
    );
    expect(stages.map((s) => s.id)).toEqual(["a", "b", "c", "z_build_ledger", "z_audit"]);
  });

  it("reports which composed group reintroduced a duplicate id", () => {
    expect(() => composeWorkflow(
      useModule(citationAudit),
      useModule(citationAudit),
    )).toThrow(/duplicate stage id "citation_audit_build_ledger".*distinct instance name/s);
  });

  it("lets the same module be configured twice under different instance names", () => {
    const stages = composeWorkflow(
      useModule(citationAudit, { as: "initial", config: { minimumSupportRate: 0.6 } }),
      useModule(citationAudit, { as: "final", config: { minimumSupportRate: 0.95 } }),
    );
    expect(stages.map((s) => s.id)).toEqual([
      "initial_build_ledger", "initial_audit", "final_build_ledger", "final_audit",
    ]);

    // Both instances keep their own configuration.
    const argsOf = (id: string) =>
      (stages.find((s) => s.id === id)!.command as { args: string[] }).args;
    expect(argsOf("initial_audit")).toContain("0.6");
    expect(argsOf("final_audit")).toContain("0.95");

    // And the composed result is a valid workflow.
    expect(() => defineWorkflow({ stages })).not.toThrow();
  });

  it("rejects a stage without an id", () => {
    expect(() => composeWorkflow({ owner: "pm" } as never)).toThrow(/without an id/);
  });
});

describe("subflow", () => {
  it("namespaces stage ids without declaring a module", () => {
    const stages = subflow("intake", (ctx) => [
      ctx.agent({ id: "collect", owner: "researcher", outputs: ["sources.jsonl"] }),
      ctx.script({ id: "gate", owner: "pm", command: ["node", "gate.mjs"] }),
    ]);
    expect(stages.map((s) => s.id)).toEqual(["intake_collect", "intake_gate"]);
  });

  it("leaves artifact paths untouched so cross-subflow wiring still works", () => {
    const producer = subflow("intake", (ctx) => [
      ctx.agent({ id: "collect", owner: "researcher", outputs: ["sources.jsonl"] }),
    ]);
    const consumer = subflow("screen", (ctx) => [
      ctx.script({ id: "filter", owner: "pm", command: ["node", "f.mjs"], inputs: ["sources.jsonl"] }),
    ]);
    const defined = defineWorkflow({ stages: composeWorkflow(producer, consumer) });
    // No provenance warning means the producer/consumer link survived namespacing.
    expect(defined.validate(["researcher", "pm"]).warnings).toEqual([]);
  });

  it("refuses an empty subflow", () => {
    expect(() => subflow("empty", () => [])).toThrow(/produced no stages/);
  });
});
