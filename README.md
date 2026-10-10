<div align="center">
  <img src="docs/images/malaclaw-logo.png" alt="MalaClaw" width="820">
</div>

<div align="center">
  <p><b>🦞 A durable orchestration layer for tool-using agents.</b></p>
  <h3>One agent finds. Another agent reasons. A script checks.<br>A human decides. MalaClaw remembers.</h3>
  <p>Claude Code, Codex, and OpenClaw-style assistants already have skills, MCP servers, web search, browsers,
  shells, and your subscription. What they don't have is a system of record. MalaClaw supplies one: write a single
  <code>malaclaw.yaml</code> and get a resumable workflow that decides <b>which worker runs next, what evidence it
  must produce, how that output is validated, when retries stop, and which actions need a human.</b></p>
  <p>Close your laptop mid-run. Nothing is lost — no agent session is the source of truth.</p>
  <p><i>Named after 麻辣小龙虾 — mala crayfish. Numbing-spicy, and you work through it one claw at a time.</i></p>
</div>

<p align="center">
  <a href="#-what-is-malaclaw">What is MalaClaw</a> |
  <a href="#-key-applications">Key Applications</a> |
  <a href="#-quick-start">Quick Start</a> |
  <a href="#-beyond-coding">Beyond Coding</a> |
  <a href="docs/use-cases.md">Workflow Gallery ↗</a> |
  <a href="#-let-an-agent-write-it">Let an Agent Write It</a> |
  <a href="#-why-malaclaw">Why MalaClaw</a> |
  <a href="#-core-concepts">Core Concepts</a> |
  <a href="#-worker-runtimes">Worker Runtimes</a> |
  <a href="#-dashboard">Dashboard</a> |
  <a href="#-authoring">Authoring</a> |
  <a href="#-commands">Commands</a> |
  <a href="#-repository-layout">Repository Layout</a> |
  <a href="#-documentation">Documentation</a>
</p>

---

## 🦞 What is MalaClaw

MalaClaw is **not another agent.** It is the thing that keeps agents honest over long horizons.

Codex and Claude Code already bring file editing, shell access, skills, MCP servers, and your subscription. What
they don't bring is durability: a crashed terminal loses the run, nothing enforces that a claimed artifact exists,
and there is no gate between "the model said it's done" and "it's done."

MalaClaw supplies that layer and nothing more:

- **`malaclaw.yaml` is the only contract.** A strict [Zod](https://zod.dev)-validated IR of stages, artifacts,
  owners, runtimes, validators, and limits. The SDK and dashboard *emit* this file — nothing keeps a second copy
  of the graph.
- **Bounded control flow.** Ordered stages, `foreach` fan-out, `loop` rounds with a stop condition, allowlisted
  `action_dispatch`. No unbounded construct exists: a loop without `max_rounds` will not compile.
- **File-backed state.** Units, attempts, approvals, usage, events, logs, and checkpoints live under `.malaclaw/`.
  No database, no daemon — the audit story is "read the files."
- **Scripts certify what models propose.** Declared outputs are the contract. Validators and JSON Schema run after
  every worker, and failures become structured findings in the retry prompt.
- **Approvals are data, not a boolean.** A gate asks a question with choices and a response schema; answers persist
  as immutable artifacts.
- **Remote jobs survive restarts.** `submit → status → collect → cancel` with a persisted handle, so a multi-hour
  GPU run outlives the process that launched it.

One division explains most of the design: **a harness worker makes the judgment; a script enforces the contract.**
That is why validators and release gates are code, never prompts.

## 🤔 Why MalaClaw

<div align="center">
  <img src="docs/images/why-malaclaw.png" alt="MalaClaw" width="820">
</div>

### It builds on what you already have

**MalaClaw composes your agents, subagents, skills, tools, MCP servers, and schedulers. It replaces none of them.**

| You already have | MalaClaw adds |
| --- | --- |
| **Claude Code / Codex** | They stay the workers, with your subscription, sandbox, and permissions |
| **Subagents** | They still run inside a stage; MalaClaw adds a durable boundary around it, so a crash resumes at the stage rather than the conversation |
| **Skills** | A stage's `skills:` field injects your existing documents into the worker's prompt |
| **Tools & MCP servers** | Untouched. `allowed_tools` only declares which ones a stage may reach |
| **Schedule / loop / goal wrappers** | Point them at `malaclaw flow continue` — they decide *when*, MalaClaw knows *what is left* |

That last row is the crux. A `--loop` wrapper re-issues a prompt and has no idea what already finished. MalaClaw
does, so retrying is cheap and interrupting is safe.

### Compared with the alternatives

| Approach | Great at | Falls short when |
| --- | --- | --- |
| **Codex / Claude Code alone** | Work you supervise in one sitting | The session dies and the run is gone |
| **Subagents** | Parallel exploration sharing the parent's context | A sub-result must survive a crash or be independently verified — its output is a message, not an artifact |
| **Skills / plugins** | Teaching an agent *how* to do something | You must enforce that it *did*; guidance cannot fail a release gate |
| **Loop, cron, or "goal" wrappers** | Repeating a prompt on a schedule | Retries redo finished work, and a failure is a log line rather than a classified outcome |
| **Kimi Agent Swarm** | Wide exploration a human reviews afterwards | You need reproducibility, budget ceilings, or an audit trail |
| **CrewAI** | Python apps with in-process agent delegation | You want harnesses as workers, multi-day runs, or artifacts as the audit interface |
| **MalaClaw** | Long, multi-step work where scripts certify what models claim | It's a one-off you'll review yourself |

Concretely:

- *"Refactor this module and explain it."* → **Codex directly.**
- *"Explore three approaches and summarise."* → **subagents.** You're reviewing the answer right now.
- *"Always write commits this way."* → **a skill.** Guidance, not a gate.
- *"Check the deploy every 5 minutes."* → **cron.** No artifact contract to enforce.
- *"Work a queue of 30 bug reports overnight; each fix must pass its tests before I see it."* → **MalaClaw.**
- *"Research 40 vendors, have a second agent check every claim, reject anything over budget, then draft the emails
  for me to approve."* → **MalaClaw.**
- *"Run 40 GPU trials over three days and emit a manifest a paper can cite."* → **MalaClaw.**

Reach for MalaClaw when the work **runs longer than one sitting**, has **steps that must not redo each other**, and
makes claims where **being wrong costs more than declaring a workflow.**

## 🚀 Key Applications

MalaClaw is the runtime. The interesting things are built *on* it.

### 📄 MrMaLiang — evidence-first research papers

[MrMaLiang](https://github.com/gozhiyuan/MrMaLiang) compiles scholarly writing and computational research contracts
into MalaClaw workflows. It owns scientific meaning; MalaClaw owns execution.

- **📚 Long survey papers.** Literature recall across arXiv / Semantic Scholar / OpenAlex / DBLP / Crossref, semantic
  screening, full-text evidence packets with exact locators, a citation ledger, outline review, drafting, adversarial
  review rounds, LaTeX/PDF, and deterministic release gates. Comparable in spirit to AutoResearch V2 — with the
  difference that every claim must resolve to a verified locator or the corpus gate stops the run.
  <br><sub>📝 *Operator documentation: [MrMaLiang flagship runbooks](https://github.com/gozhiyuan/MrMaLiang/tree/main/docs/flagships)*</sub>
- **🧬 Autonomous experiments.** A bounded champion/candidate search: propose → critique → materialize an immutable
  candidate commit → verify against a mutation policy → execute on GPU → audit → promote or record a dead end.
  Verified end to end on a nanochat-style optimization target.
  <br><sub>📝 *Operator documentation: [MrMaLiang empirical runbooks](https://github.com/gozhiyuan/MrMaLiang/tree/main/docs/flagships)*</sub>
- **🔬 Paper reproduction.** Claim-by-claim reproduction with anchored claims, artifact-availability audits, and
  verdicts that distinguish exact from reduced-scale, mechanism-only, and blocked — aimed at challenges like the
  ICML agent reproduction track.
  <br><sub>📝 *Operator documentation: [MrMaLiang template catalog](https://github.com/gozhiyuan/MrMaLiang/blob/main/docs/templates.md)*</sub>

### 🏁 Verified flagship runs

Real runs, not demos. Highlights from the most recent verification pass:

| Run | What it proved |
| --- | --- |
| **Modal GPU smoke** | Real `submit → status → collect → cancel` on an NVIDIA A10 / CUDA 12.8 sandbox against a pinned revision |
| **Bounded optimization pilot** | A real search: baseline `1.536` → champion `1.344`, with two tied candidates correctly recorded as dead ends |
| **Harness-native crew** | One durable unit running researcher / critic / synthesizer, returning a schema-valid synthesis |
| **Live survey** | 33 stages on live providers — then the corpus gate *correctly refused* to draft on one evidence-backed source |

That last row is the point. A run that stops because a gate held is a successful run.

## ⚡ Quick Start

**Requires Node.js 22+** (the CLI strips TypeScript natively).

```bash
git clone https://github.com/gozhiyuan/MalaClaw && cd MalaClaw
npm install && npm run build && npm link
malaclaw flow runtimes          # which workers your machine actually has
```

### 🐛 The overnight bug-fix queue

A complete example ships in [`examples/bug-fix-queue/`](examples/bug-fix-queue): a small Python repository with
three real bugs, repaired by two different agents and certified by a script. **Python standard library only** — no
dataset, no service, no cloud account, no JavaScript.

```text
inspect ──▶ plan ──▶ repair × 3 ──▶ verify × 3 ──▶ release
script      Claude   Codex          script         Claude + human
evidence    root     one bounded    independent    merge order
first       causes   unit per bug   re-measurement + approval
```

| Issue | Symptom | Real cause |
| --- | --- | --- |
| `BUG-101` | Config file should override environment defaults | environment applied *after* the file |
| `BUG-102` | Pagination skips the final result | loop guard requires a full page to remain |
| `BUG-103` | Retry performs one extra attempt | `while attempt <= max_attempts` on a total budget |

**Rehearse the whole thing for free.** `--simulate` serves every agent stage from `dry-run` while `script` stages
really execute — so this is not a hollow state-machine walk. `inspect` genuinely runs the suite, and `verify`
genuinely applies patches to a clean copy and re-measures:

```bash
cd examples/bug-fix-queue
malaclaw validate
malaclaw flow run --simulate
malaclaw flow respond approve-plan-001 --outcome approve --choice approve
malaclaw flow continue --simulate
```

```text
✓ inspect                    ✓ repair.patch[BUG-101]      ✓ verify.certify[BUG-101]
✓ plan                       ✓ repair.patch[BUG-102]      ✓ verify.certify[BUG-102]
✓ release                    ✓ repair.patch[BUG-103]      ✓ verify.certify[BUG-103]

BUG-101: accepted=True   BUG-102: accepted=True   BUG-103: accepted=False
   └─ acceptance tests still failing: tests.test_retry…
⏸ approval required: approve-release-001
Σ tokens: 0
```

Two issues ready, one blocked with a precise reason, and a human gate before anything merges. Then run it for real:

```bash
malaclaw flow run --reset       # plan → Claude Code, repair → Codex
```

### What this shows that a single agent session cannot

A Codex or Claude Code loop can probably fix three toy bugs. **That is not the differentiator.** Picture the same
queue with thirty issues running overnight: some repairs pass, some fail their tests, some need another attempt,
some conflict, and the process dies partway through. Every result still has to stay attributable to its issue, and
a human should approve the final *set* — not every individual tool call.

- 🧩 **One bounded unit per issue.** Each gets its own attempts, prompt, log, and output contract. Die after two
  repairs and MalaClaw resumes at the third rather than asking an agent to reconstruct the session.
- 🧾 **The verifier never trusts the fixer.** Codex writes an implementation report; the script ignores it and
  re-runs the tests itself on a pristine tree.
- 📉 **It checks for regressions, not perfection.** Each patch is verified against a tree that still contains its
  sibling bugs, so "the whole suite must be green" would make any single fix impossible to accept. The real
  question is whether the patch broke something that worked.
- 🧯 **A failed fix is data, not a crash.** `"accepted": false` is a verdict, which is why one blocked issue does
  not stop the other two from reaching release.
- ✋ **`release` reviews evidence it did not produce**, then stops for a human.

> Codex knows how to fix code. Claude knows how to investigate and review it.
> **MalaClaw owns the queue, the checkpoints, the contracts, the retries, the verification, and the approval boundary.**

### 🔒 Pinned vs. steerable runtimes

A stage's own `runtime:` is a contract, not a default — it outranks the `--runtime` flag, so `verify` can never be
sent to a model by accident. That is also why `--simulate` exists: it is the one switch that stands in for pinned
agent stages, and it only ever downgrades. A rehearsal cannot start spending.

```yaml
- id: plan
  runtime: claude-code     # pinned: investigation
- id: repair
  runtime: codex           # pinned: implementation
- id: verify
  runtime: script          # pinned: nothing may promote this to a model
```

## 🌍 Beyond Coding

MalaClaw is **not** mainly a way to make Claude and Codex collaborate on code. Those harnesses already reach web
search, MCP servers, browsers, mail, calendars, and databases — so anything they can *do*, MalaClaw can *sequence,
verify, and gate.* The [workflow gallery](docs/use-cases.md) catalogues **68 workflows** built on that idea, from
vendor selection to incident postmortems to regulatory monitoring.

The second shipped example, [`examples/offsite-planner/`](examples/offsite-planner), has nothing to do with
programming: **plan a team offsite in five stages.**

```text
scope  ──▶  discover  ──▶  verify × N  ──▶  rank  ──▶  prepare
script      Claude        Codex           script      Claude + human
freeze      search        independently   enforce     draft plan
constraints venues        check claims    the rules   and messages
```

It ships eight local HTML listings, so fixture mode needs **no accounts, no MCP setup, no paid APIs, and no
network**:

```bash
cd examples/offsite-planner
malaclaw flow run --simulate
```

```text
✓ garden-table        score 86  $  696
✓ headlands-hike      score 78  $  540
✓ harbor-view-hotel   score 51  $3,780  unverified: ['Rooms available on the requested dates']

✗ mission-loft-hotel  verification contradicted: Private meeting room included
✗ grand-central-hotel projected total $7,110 exceeds the hotel budget of $4,400
✗ pier-grill          verification contradicted: Extensive vegetarian menu
✗ bay-sail            projected total $1,850 exceeds the activity budget of $960
```

That output *is* the argument. Two candidates were caught overselling — the researcher claimed a private meeting
room and an extensive vegetarian menu; the fact-checker opened the same pages and found a co-working lounge and
*limited* vegetarian options. Two more were rejected on arithmetic nobody can argue with. And the recommended
hotel carries an **open question** forward, because the listing never published availability and nothing was
allowed to quietly resolve it into confidence.

> Claude discovers. Codex challenges. Scripts enforce. Humans authorize. **MalaClaw remembers.**

In live mode you swap fixtures for real web tools. MalaClaw never implements search, mail, or a browser — those
belong to the worker runtime. The workflow only declares that a stage is *allowed* to use them.

### The shape almost everything shares

```text
collect evidence  →  an agent interprets it  →  another worker challenges it
                  →  a script validates it   →  a human authorises the consequential action
```

The middle three steps are what a single agent session cannot do honestly, because the same actor would be
producing the evidence, judging it, and deciding what to do about it.

That skeleton transfers almost mechanically — to vendor selection, contract review, incident postmortems, RFP
responses, newsletter production, insurance claims, regulatory monitoring, hiring pipelines, and more.
**[📖 The workflow gallery](docs/use-cases.md) catalogues 68 of them**, with the six that generalise furthest
called out.

## 🧩 Let an Agent Write It

You do not have to hand-write any of the above. Install the skills and your coding agent authors the workflow
for you — with the artifact contracts, bounded limits, and approval gates already in place. Use the installation
path for your client:

```bash
# Claude Code
/plugin marketplace add gozhiyuan/MalaClaw
/plugin install malaclaw-skills

# Codex
# In a Codex prompt, invoke the built-in installer:
$skill-installer install the skills from gozhiyuan/MalaClaw
```

For repository-local Codex use, place or link the desired skill directories under `.agents/skills/`.
Codex discovers those skills automatically. Cursor and other clients have separate plugin/skill formats;
follow their documented repository-installation flow rather than assuming the Codex or Claude command applies.

| Skill | Ask it for |
| --- | --- |
| `malaclaw-getting-started` | "Is this even a workflow, or just an agent task?" |
| `design-workflow` | "Turn this process into stages, artifacts, and gates." |
| `design-validator` | "Make this check deterministic and fail closed." |
| `operate-flow` | "This run is stuck — what do I actually run?" |
| `research-team` | "Delegate this investigation with a bounded budget." |

A skill is **injected guidance, never granted capability.** A stage's `skills:` field renders the document into
that worker's prompt; it does not run code or hand out tools. Tool access stays an explicit `allowed_tools` and
runtime contract, so a skill can never widen a stage's blast radius.


## 🧱 Core Concepts

**Four unit types, all bounded**

| Type | What it is | Bounded by |
| --- | --- | --- |
| `stage` | One unit of work by one owner | `retry.max_attempts` |
| `foreach` | Fan-out over a declared item list | `max_parallel` |
| `loop` | Repeat until a metric threshold | `max_rounds` + `stop_when` |
| `action_dispatch` | A planner picks from an allowlisted catalog | `max_actions` |

**Objectives are the contract (IR v2).** A manifest declares `ir_version: 2`. Beyond artifacts, a unit can declare
what it changes and how it is judged — and success is never inferred from the fact that a file changed:

```yaml
workflow:
  ir_version: 2
  stages:
    - id: raise_coverage
      owner: engineer
      kind: mutation
      reads: [src/**]
      writes: [src/index.ts]        # its effect envelope; anything outside it is refused
      owns: [src/**]
      evaluate_with: [measure]      # runs AFTER the effect, so it measures what the attempt produced
      acceptance:
        - kind: metric
          metric: coverage
          operator: at_least
          target: 0.9
          direction: maximize
      on_diagnose: triage           # runs when the objective is unmet — retrying the same repair is not a plan
```

A mutation executes against an isolated copy of exactly what it declared it reads, validators inspect that copy,
and only then does it commit — so a rejected attempt leaves nothing behind. Two axes are recorded separately:
whether the unit **ran**, and whether its **objective was met**. See [`docs/workflow-ir.md`](docs/workflow-ir.md).

**Artifacts are the contract.** A stage declares `inputs` and `outputs` as paths and succeeds only if its declared
outputs exist and pass validation. An output can carry a JSON Schema:

```yaml
outputs:
  - draft.md
  - path: reports/scorecard.json
    schema_ref: schemas/scorecard.schema.json
```

Schema violations become structured findings injected into the retry prompt — the worker is told which field was
wrong, not merely "try again."

**Durable state on disk**

```text
.malaclaw/flow/
  state.json        # units, attempts, approvals, usage — the source of truth
  events.jsonl      # append-only ordered history
  control.json      # operator intent: pause / cancel
  lock.json         # single-writer guard
  supervisor.json   # backoff state for quota blockers
  prompts/  logs/  checkpoints/  artifacts/
reports/
  failures.ndjson   # classified failures
```

> ⚠️ **Stage IDs are keys, not labels.** A stage ID is the unit key in `state.json`, the prompt and log filename, and
> the approval ID. Renaming a stage orphans the durable state of every in-flight run.

**Operator verbs**

| Command | Effect |
| --- | --- |
| `flow run` / `continue` | Advance from wherever state left off |
| `flow pause` / `resume` | Set operator intent in `control.json` |
| `flow retry` | Re-run failed units only |
| `flow reopen` | Reset a stage *and everything downstream* |
| `flow migrate` | Apply an edited workflow to an existing run |
| `flow fork` | Branch into a new workspace with recorded provenance |
| `flow recover-orphan` | Reclaim a run whose process died holding the lock |
| `flow reconcile-attempt <unit> --invocation <id> --not-applied` | Settle an interrupted attempt you inspected and found applied nothing; the unit reruns as a new, counted attempt |
| `flow blocks` | List unresolved contract blocks, their criteria, changed files, and declared corrective capability |
| `flow repair-block <id> --capability <name>` | Run only the block's declared corrective action, then remeasure its protected criteria |
| `flow resolve-block <id> --resolution <text>` | Record an operator resolution for a block no declared capability can clear; `--force` records an explicit override |

**After a crash.** Run `recover-orphan --yes` once no worker remains, then `resume` and `run`. An attempt
interrupted *after* its effects were committed is finished (measured and judged) without running its worker again.
One interrupted *before* commit stops on a `requires_reconciliation` block: its worker may have reached an external
service, so the engine will not repeat it until you inspect it and run the `reconcile-attempt` command the block
names. Attempts whose usage was never reported are listed by `flow status` and excluded from token totals.

**Reopen is not fork.** Reopen mutates this run; fork creates an independent workspace with a recorded parent —
which is how you try a different runtime without destroying the original.

**Blocks are not ordinary failed units.** Run `malaclaw flow blocks` first. For a repairable block, use exactly the
capability it declares; the corrective subflow must produce a fresh measurement that satisfies the original criteria.
If a deliberately revised evaluator differs from the evaluator that raised the block, review the change and rerun
`flow repair-block` with `--accept-rebased-evaluator`; without that explicit acknowledgement the block remains
standing. Use `flow resolve-block --resolution "…" --force` only for work that no declared capability can perform,
and treat the recorded resolution as an operator decision rather than a measurement result.

## 🔌 Worker Runtimes

A `WorkerRuntime` runs one unit and returns. MalaClaw never re-implements a harness.

| Runtime | Use for |
| --- | --- |
| `dry-run` | Rehearse the whole engine — state, gates, validators — with no spend |
| `script` | Deterministic commands; the default for anything verifiable |
| `codex` · `claude-code` | Multi-file agent work with native tools, skills, MCP, and your subscription |
| `openai-api` · `anthropic-api` · `gemini-api` · `ollama` · `openai-compatible` | Bounded single-output API calls |
| `remote-job` | Durable submit/status/collect/cancel against an external compute adapter |

```bash
malaclaw flow runtimes                             # availability + capabilities
malaclaw flow smoke-runtime --runtime codex        # one cheap end-to-end check
malaclaw flow run --simulate                       # rehearse a pinned workflow, free
```

Always rehearse before spending. `--simulate` stands in for every model, API, and remote-job unit — including
stages pinned to `codex` or `claude-code` — while `script` units still execute, so validators, gates, and
artifact contracts are all exercised for real. It only ever downgrades: a rehearsal cannot start spending.

## 📊 Dashboard

```bash
malaclaw dashboard                                 # http://127.0.0.1:3456
malaclaw dashboard --auth-token "$TOKEN"           # required for any non-loopback bind
```

| Route | Answers |
| --- | --- |
| `/` | What's running, blocked, or waiting on me? |
| `/runs`, `/runs/:id` | Graph or timeline, unit inspector, artifacts, raw state |
| `/reviews` | Every pending approval across all projects |
| `/artifacts` | Declared outputs, previews, attempt-to-attempt diffs |
| `/experiments` | Lineage, champion path, dead ends, compute, authorization lease |
| `/studio` | Read the compiled graph; edit YAML behind a save preflight |

The dashboard is a **projection**, not a second control plane: it reads the same files the CLI does, and every
mutating button maps to a CLI operation. Read [`docs/remote-access.md`](docs/remote-access.md) before exposing it.

## ✍️ Authoring

Hand-written YAML is the default and stays readable. Reach for the SDK when the graph varies with config.

```typescript
// workflow.ts
import { defineWorkflow, agentStage, scriptStage, humanReview } from "malaclaw/sdk";

export default defineWorkflow({
  id: "repository-report",
  stages: [
    // Unpinned: steered by --runtime. Owner must exist in project.attached_agents.
    agentStage({ id: "analyze", owner: "architect",
                 outputs: ["reports/architecture.json"] }),
    // Defaults the owner to `reviewer` and sets requires_human_approval.
    humanReview({ id: "approve", inputs: ["reports/architecture.json"] }),
    // Pins runtime: script and defaults the owner to `automation`.
    scriptStage({ id: "publish", command: ["node", "scripts/publish.mjs"],
                  outputs: ["build/report.pdf"] }),
  ],
});
```

```bash
malaclaw compile workflow.ts --output malaclaw.yaml
malaclaw scaffold workflow my-pipeline     # also: module | validator | python-module
```

> ℹ️ `compile` executes the authoring file as trusted local code. It never starts a workflow, and generated scaffolds
> default to `dry-run`.

Reusable **modules** (`defineModule`, `useModule`) expand at compile time, so the engine only ever sees ordinary
validated stages. A schema-derived **Python SDK** in `python/` emits the identical IR from the same exported JSON
Schema.

## 🛠️ Commands

```bash
# author and check
malaclaw validate                       # strict schema + semantics + capability preflight
malaclaw compile workflow.ts            # SDK -> malaclaw.yaml
malaclaw scaffold workflow my-pipeline  # kind: workflow|module|validator|python-module

# run and steer
malaclaw flow run --simulate            # rehearse: agents simulated, scripts real
malaclaw flow continue --runtime codex
malaclaw flow status | report | operator-brief
malaclaw flow pause | resume | cancel | retry
malaclaw flow reopen <stage> | migrate | fork
malaclaw flow recover-orphan --yes
malaclaw flow reconcile-attempt <unit> --invocation <id> --not-applied --reason "<what you checked>" --yes

# review
malaclaw flow review --batch
malaclaw flow approve <approval-id>
malaclaw flow respond <approval-id> --file response.json

# runtimes and dashboard
malaclaw flow runtimes
malaclaw flow smoke-runtime --runtime codex
malaclaw dashboard
```

## 📁 Repository Layout

```text
src/
  cli.ts                    Commander entry point
  lib/schema.ts             Canonical Zod IR — the compatibility contract
  lib/workflow/             Validation, state, scheduling, approvals, supervision
  lib/workflow/runtimes/    WorkerRuntime implementations
  sdk/                      Typed authoring surface (malaclaw/sdk)
dashboard/                  Optional Fastify + React observer and control surface
python/                     Schema-derived Python authoring SDK
schemas/                    Exported JSON Schema — the cross-language contract
skills/                     Installable operator and workflow skills
examples/                   Runnable workflow and module examples
tests/                      Engine, SDK, and integration regression tests
docs/                       Operator and architecture documentation
```

## 📚 Documentation

| Doc | What's in it |
| --- | --- |
| [`docs/getting-started.md`](docs/getting-started.md) | Canonical quickstart with copy-paste YAML |
| [`docs/use-cases.md`](docs/use-cases.md) | Workflow gallery — 68 use cases across seven domains |
| [`docs/how-it-works.md`](docs/how-it-works.md) | Architecture, validators, artifact contracts, approvals |
| [`docs/workflow-runtime.md`](docs/workflow-runtime.md) | Deep reference on runtimes and unit semantics |
| [`docs/sdk.md`](docs/sdk.md) | Typed authoring and module composition |
| [`docs/workflow-ir.md`](docs/workflow-ir.md) | IR versioning — what requires migrate / reopen / reset |
| [`docs/remote-access.md`](docs/remote-access.md) | Binding, tokens, and safe remote exposure |
| [`docs/crew-level1-evaluation.md`](docs/crew-level1-evaluation.md) | Measured harness-native crew evaluation |
| [`AGENTS.md`](AGENTS.md) | Single source of truth for coding agents contributing here |

## 🤝 Contributing

Read [`AGENTS.md`](AGENTS.md) first — it is the single source of truth for both humans and coding harnesses.

```bash
npm install && npm run build && npm test
npm run smoke:execution      # validates every example and executes a real flow
cd dashboard && npm test && npm run build
```

Treat these as contracts rather than snapshots: `tests/workflow-compatibility.test.ts`,
`tests/sdk-golden.test.ts`, and `tests/manifest-schema-export.test.ts`. If one fails, it is a design question —
regenerate goldens only when the IR change is intended and reviewed.

## 📄 License

See [LICENSE](LICENSE).
