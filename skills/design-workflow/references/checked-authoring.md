# Checked application authoring

Start from the tested [checked-report example](../../../examples/workflows/checked-report/workflow.ts).
It runs ordinary IR through the real engine; it is not a scientific workflow.

Use `artifactStage` to name each input/output once. Output `schema_ref` becomes
a runtime output contract and a declared schema read. `additionalReads` covers
scripts, tools' data and transitive dependencies; `additionalWrites` covers
reports, caches, backups and intermediates. The default kind is `mutation`, so
the engine actually isolates and commits these effects. Do not override it to
`plain` to bypass isolation.

Add an `artifacts` interface to reusable modules. Instantiate with
`moduleInstance(module, { as, config })`, then `composeModules({ externalInputs,
modules })`. External input schema identity is supplied by the caller, not
automatically verified against its bytes: validate external data at runtime.

Checked composition refuses missing/late producers, absent promised outputs,
schema-identity mismatches, duplicate producers and conditional/skippable
stages. Schema identity is not JSON-schema subtyping. For dynamic workflows or
in-place repairs, use ordinary `composeWorkflow`/`useModule` with explicit
contracts and engine validation; do not invent a second scheduling path.

Authoring feedback loop:

1. Compile to canonical IR and run `malaclaw validate`.
2. Resolve diagnostics at the capability/module source, not generated YAML.
3. Run the application with deterministic workers through commit and resume.
4. Inject malformed output and an undeclared helper write: both must refuse
   downstream progress and leave accepted canonical work intact.
5. Present the capability grants, acceptance requirements and ceilings before
   requesting live execution. Passing fixtures does not grant paid-run authority.

Keep semantic judgments separate from deterministic checks. A model can choose
a plan and assess an argument; scripts can validate artifact schemas and exact
locators. Neither a schema-valid judgment nor an exact quote proves truth.
