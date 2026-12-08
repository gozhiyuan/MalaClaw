# MalaClaw main-v2 audit and Orca simplification proposal

Status: **proposal only**. This document changes no product code.
Inspected: MalaClaw `main-v2` at `73673963ced42c2356c7c03e816d6ab6f39c6259`, MrMaLiang `main-v2` at
`d57fbe98fce3974e20275021decddf316abd4d7b` (read-only), Orca CLI `1.4.296`. Date: 2026-12-08.
Direction (founder-shared review, 2026-12-08): Orca is the agent collaboration and execution platform. MalaClaw is a
thin declarative layer: **Graph Config yes, Graph Engine no**. MrMaLiang provides evidence-grounded research skills,
tools and validators. MalaClaw must not duplicate the Orca scheduler, supervisor, state authority or memory system.

Paths are relative to the MalaClaw repository unless prefixed `MrMaLiang/`.

---

## 1. Stability of main-v2

### 1.1 Offline test suite

| Command | Environment | Result |
| --- | --- | --- |
| `uv run pytest -q` | CPython 3.14.2, uv 0.9.28, macOS 15 (Darwin 24.6) | **147 passed**, 0 failed, 0 skipped, 72.66 s |
| `uv run pytest -q -p no:cacheprovider` (run 2) | same | **147 passed**, 72.3 s |
| `uv run pytest -q -p no:cacheprovider` (run 3) | same | **147 passed**, 72.1 s |
| `uv run pytest --collect-only -q` | same | 147 tests in 17 files |

No failures and no flakes across three consecutive runs. No test needs a live provider. `tests/conftest.py:30-34` sets
`MALACLAW_FORBID_REAL_CLAUDE=1` for every test, and `src/malaclaw/adapters/claude_code.py:37-42` then refuses
the real `claude` binary. All Claude behaviour comes from `tests/fakes/fake_claude.py` (160 LOC).

Tests per file: admission 14, supervise 14, lifecycle 14, claude_adapter 16, qualify 11, process_tree 10, startup 9,
artifacts 8, native_audit 8, budget_ownership 7, cli 7, store 6, guardian_uncertain 5, procs 5, wall_budget 5,
adapters_script 4, snapshot_resume 4.

Coverage limits: the tests are POSIX-only (`procs.py:26-32` uses `/proc` or `ps`). Wall-clock-heavy cases
(process trees, deadlines) take most of the 72 s. No coverage measurement exists in the repository.

### 1.2 Real-run evidence

| Evidence | Where | What it shows | Trust |
| --- | --- | --- | --- |
| None in this repository | No run logs, fixtures from real runs, CHANGELOG or store DB under the MalaClaw tree. `~/.malaclaw` on this host is the **legacy v1 layout** (`agents/`, `workspaces/`, `runtime.json`, March 2026) with no `malaclaw.db`. | — | — |
| Commit messages `62ceeec`, `7367396` | `git log` | A live qualification crashed the parser on a real `system/permission_denied` event (fixed), and a later live run failed on built-in plugins (policy 3). | Low: these are narrative claims only. |
| Live qualification attempts 1–3 | `MrMaLiang/docs/verification/2026-10-18-live-readiness.md:55-80`; `MrMaLiang/evaluation/live/2026-10-18-smoke/qualify-attempt{2,3}.txt` | Claude Code 2.1.302 (sha256 `5262ce9d…`). Attempt 2 **unsupported** (`customisation_isolation`). Attempt 3, at MalaClaw `7367396` (= this HEAD), **supported** with 8/8 probes. | Medium. Raw probe output is checked in, and the record names the exact pair of commits. It was produced on another host (`home: /Users/ll/.malaclaw-eval/home` in `result.json`), so it cannot be reproduced here and the store DB is not available. |
| One live draft through the full core | `MrMaLiang/evaluation/live/2026-10-18-smoke/result.json`, `…/live-readiness.md:82-97` | `run-3db115e967ef`: 1 invocation, exit 0, 40.4 s, usage **known** (12 turns, 5,333 output tokens). It ran through admission, supervisor, guardian, snapshot, validation and publish. 31/31 citations were checked. | Medium. This is n=1, on the happy path, with checked-in artefacts. |
| Paired plain-skill baseline | `MrMaLiang/evaluation/live/2026-10-19-baseline/` | The baseline ran under the MalaClaw guardian and cleanup was `confirmed`. The record says plain `claude -p` produced prose at least as good as the wrapper's. The wrapper's value was checking, packaging, accounting and recovery. | Medium. n=1. |
| **Not evidenced live** | `MrMaLiang/DECISION.md` checklist step 4 | Real interruption and resume, cancellation of a real long job, supervisor or host crash with a real worker, provider quota path, concurrent jobs, budgets under load. | — |

**Verdict.** main-v2 is stable offline: 147/147 tests pass, repeatably. Live evidence is thin but real: one supported
qualification and one happy-path draft on the exact HEAD, both recorded in MrMaLiang. The guarantees that matter for
the Orca decision (cancel, timeout, resume, crash) are proven only against fakes.

---

## 2. Keep / remove / delegate / native-only matrix

Source LOC: 2,216 in `src/malaclaw` (tests: 2,107). Legend: **Keep** = backend-neutral, used in Orca mode.
**Native-only** = optional standalone backend, unused by Orca bots. **Delegate** = Orca's native feature owns it in
Orca mode. **Remove** = nothing qualifies today.

| Module (path, LOC) | What it does | Evidence | Decision and reason |
| --- | --- | --- | --- |
| **JobSpec** `jobs.py:18-71` (~55) | Declares the unit: app, job_type, inputs, adapter, prompt, workspace plan, outputs, validator, limits, budget | `spec_hash`/`input_hash` (`jobs.py:59-65`) drive reuse | **Keep.** It is the portable unit of work. Change `validator: "module:function"` (`jobs.py:44`, loaded in-process by `jobs.py:402-406`) to a validator-manifest name (§4.4). `adapter`/`adapter_options` become backend-specific. |
| Reuse `jobs.py:170-177` (8) | Returns a completed run with a verified `complete` artifact for an identical spec and inputs | `test_admission.py` (reuse, corrupt skip) | **Keep.** It is cheap, backend-neutral and has no Orca equivalent. |
| **Admission / capacity** `jobs.py:199-202`, `home.py:60-64` (~10) | Global cap on live attempts (default 3) | `test_admission.py` | **Delegate.** The studio cap is enforced by the coordinator's `orca orchestration worker-list --terminal-state active` check (studio operating model §4). Orca does not enforce it, so the adapter runs the same check before `worker-start` and refuses to start above the cap. |
| **Budget** `jobs.py:124-153,203-231`, `store.py:14-15` (~60) | Invocation, token (soft) and cumulative wall limits charged per admitting attempt | `test_budget_ownership.py`, `test_wall_budget.py` | **Native-only** for token and wall limits. Orca exposes no usage receipt or per-task spend cap (CTO report capability matrix, still true on 1.4.296). In Orca mode only the **invocation count** is known: one count per `worker-start`. Tokens stay `unknown` (decision D3). |
| Qualification gate in admission `jobs.py:116-121,232-235` | Blocks unqualified adapter configs | `test_native_audit.py` | **Native-only.** In Orca mode, Orca launches the agent with its own flags, so MalaClaw's `ARG_TEMPLATE` is never applied. |
| **launch / prepare_workdir** `jobs.py:255-374` (~120) | Materialises read-only inputs, seeds `out/`, writes the guard manifest, spawns the detached supervisor | `test_startup.py` | Split. **Keep** `prepare_workdir` + `guard_manifest` (`jobs.py:284-329`): the Orca adapter uses them to stage a per-dispatch directory in the worker's worktree. **Native-only**: `launch` (`jobs.py:340-374`). |
| **reconcile / cancel / settle** `jobs.py:440-597` (~160) | Crash reconciliation by pid and start time, cancel request, `uncertain` quarantine, manual settle | `test_lifecycle.py`, `test_guardian_uncertain.py` | **Native-only**, and replaced in Orca mode by `worker-stop` / `worker-abandon` / `worker-show` after the proof gates in §5. The **semantics** are kept: `stop_unknown` maps to the existing `uncertain` phase, which blocks replacement. |
| **resume** `jobs.py:600-617` (~18) | New attempt seeded from the newest verified snapshot, plus optional `CONTINUE.md` | `test_snapshot_resume.py` | **Keep** the seeding logic, which is backend-neutral. In Orca mode the new attempt is `worker-start --task <id> --retry-of <dispatch>` in the same worktree. |
| **supervise** `supervise.py` (299) | Per-attempt detached process: handshake, guardian launch, deadline, cancel poll, partial snapshots, finalize, crash cleanup | `test_supervise.py`, `test_startup.py` | **Native-only.** Orca supervises workers. Skip it in Orca mode only after gates G1–G6 (§5). Two parts are reused by the Orca collector: `finalize`'s order of checks (`supervise.py:233-248`: guard manifest, then outputs, then validator, then publish) and `validate()` (`supervise.py:275-284`). |
| **guardian** `guardian.py` (144) | Launch shim: waits for "G", writes the launch marker, stops the group on supervisor loss or hard deadline, kills its own group when blind | `test_process_tree.py`, `test_guardian_uncertain.py` | **Native-only.** **Seam:** `MrMaLiang/evaluation/run_case.py:336` invokes `python -m malaclaw.guardian` directly. Do not move it until MrMaLiang drops that call. |
| **procs** `procs.py` (148) | Process identity (pid + start time), group signalling, member enumeration, `stop_worker` | `test_procs.py`, `test_process_tree.py` | **Native-only.** |
| **store** `store.py` (167) | SQLite+WAL: budgets, runs, attempts, usage, artifacts index, migration | `test_store.py` | **Keep, as app-state only.** In Orca mode it holds the run → Orca Run/Task/Dispatch binding, usage (known/unknown) and the artifact index. It is **not** the authority for task or worker state: Orca is. Phase 2 adds `attempts.backend` and `attempts.backend_handle`. pid columns stay null in Orca mode. |
| **artifacts** `artifacts.py` (136) | Content-addressed immutable snapshots, symlink/special-file refusal, fenced publish, verify, orphan scan | `test_artifacts.py` | **Keep.** Orca has no acceptance step. This is MalaClaw's core value in Orca mode. The fence check (`artifacts.py:97-104`) binds publish to the current attempt, which in Orca mode is the current Dispatch. |
| **claude_code** `adapters/claude_code.py` (144) | Flag template, executable identity, stream-JSON usage parser, quota/auth classifier | `test_claude_adapter.py`; live attempt 3 | **Native-only.** This differs from the review's "keep". In Orca mode the session belongs to Orca, so neither the flags nor the `events.jsonl` exist for MalaClaw. `classify_failure` (`claude_code.py:131-137`) is reused on the worker's report text to keep `provider_quota` distinct from other failures. |
| **qualify** `qualify.py` (252) | Live probes (identity, write/read escape, code exec, customisation isolation, accounting, cancellation) | `test_qualify.py`, `test_native_audit.py`; attempt 3 supported | **Native-only, kept.** Its probe design is reused as the template for the Orca canary (§5, G7). It cannot qualify an Orca launch because it builds its own command (`qualify.py:133-144`). |
| adapters/base, script `adapters/base.py`, `script.py`, `__init__.py` (98) | Adapter protocol, `UsageReport`, deterministic script adapter | `test_adapters_script.py` | **Keep.** `UsageReport` truthfulness ("unknown stays unknown", `base.py:25-32`) carries over to Orca mode. |
| home `home.py` (70) | State-home layout, `max_workers` | — | **Keep.** **Seam:** MrMaLiang uses `Home` as its own storage root (`MrMaLiang/src/mrmaliang/{tools,reviews,provenance,export,readiness}.py`). |
| cli `cli.py` (138) | status, cancel, resume, artifacts, accept-usage, settle, qualify, reconcile, budget | `test_cli.py` | **Keep.** Native commands stay. Phase 2 adds `malaclaw orca {plan,start,collect,cancel}` and `malaclaw config validate` (§4). |
| **Remove** | — | — | **Nothing now.** There is no dead code: every module has owning tests and a caller. Trimming happens in phase 4, as packaging (an optional `malaclaw[native]` extra), not deletion. |
| **Do not build** | Graph scheduler, dashboard, agent memory, org management | Review §"Keep, remove or delegate" | **Delegate to Orca**: Runs, Tasks with `--deps`, Items, bots, automations, worktrees. |

---

## 3. Declarative application config (Graph Config, no engine)

### 3.1 Principles

- A config is **data that compiles to Orca commands**. MalaClaw never schedules, waits or polls. `depends_on` becomes
  `task-create --deps`, and Orca and the coordinator bot run the graph.
- MalaClaw holds only role templates (referenced by path), artifact contracts that reference **MrMaLiang validators by
  name**, org config, and the thin adapter. It copies no domain logic, and no SOUL or MEMORY content.
- Orca remains the source of truth for live bots. The org config is **checked against** `~/.orca/bots/*/bot.json`
  (a drift report) before anything is applied (decision D7).

### 3.2 Schema sketch (`malaclaw/v1`)

```yaml
apiVersion: malaclaw/v1
kind: Application | Organization
metadata: { name: str, version: semver, owner: bot-name }
backend: orca | native                      # native = optional standalone job core
validators: { manifest: path-or-package }   # MrMaLiang validators.json (§4.4)
roles:                                      # -> Orca bots (Organization) or worker profiles (Application)
  <role-id>:
    kind: bot | worker
    template: path                          # role brief / SOUL template file, referenced, never inlined
    agent: { primary: claude|codex, fallback: claude|codex, model_class: strong|light }
    owns: [str]                             # short ownership tags
groups: { <group-id>: { members: [role-id] } }
policies:
  worker_cap: int                           # checked via `worker-list --terminal-state active` before worker-start
  review_by_risk: [ { change: str, reviewers: [role-id] } ]
  retry: { mode: explicit, max_failed_starts: 3, on_provider_limit: fallback_agent }
  checkpoints: { file: .orca-checkpoint.md }
artifacts:
  <artifact-id>:
    paths: [glob]                           # relative to the job's out/
    contract:
      validators: [ { name: mrmaliang.<noun>.<verb>, gate: deliverable|advisory, after: [validator-name] } ]
jobs:                                       # Application only -> Orca Tasks
  <job-id>:
    role: role-id
    brief: path                             # prompt template
    inputs: { <name>: path | artifact:<artifact-id> }
    outputs: [artifact-id]
    depends_on: [job-id]                    # -> --deps; data only, no engine
    limits: { wall_seconds: int }           # enforced per §5 G2
automations: [ { name, bot: role-id, trigger: cron|preset, prompt: path } ]
```

### 3.3 Example: `research-paper`

The validator names follow the **provisional** MrMaLiang contract (PO-MrMaLiang, pending their audit at
`MrMaLiang/…/mrmaliang-main-v2-audit/investigation/MAIN-V2-AUDIT.md`, which does not exist yet).

```yaml
apiVersion: malaclaw/v1
kind: Application
metadata: { name: research-paper, version: 0.1.0, owner: po-mrmaliang }
backend: orca
validators: { manifest: mrmaliang:validators.json }
roles:
  researcher: { kind: worker, template: templates/roles/researcher.md, agent: { primary: claude, fallback: codex, model_class: strong } }
  writer:     { kind: worker, template: templates/roles/writer.md,     agent: { primary: claude, fallback: codex, model_class: strong } }
artifacts:
  sources:    { paths: ["sources/**"], contract: { validators: [ { name: mrmaliang.sources.check, gate: deliverable } ] } }
  manuscript:
    paths: ["manuscript.md", "refs.bib"]
    contract:
      validators:
        - { name: mrmaliang.citations.validate,  gate: deliverable }
        - { name: mrmaliang.manuscript.render,   gate: deliverable }                      # delivery-first
        - { name: mrmaliang.readiness.validate,  gate: advisory, after: [mrmaliang.manuscript.render] }
jobs:
  gather: { role: researcher, brief: briefs/gather.md, inputs: { brief: input:brief.md }, outputs: [sources], limits: { wall_seconds: 1800 } }
  draft:  { role: writer, brief: briefs/draft.md, inputs: { sources: artifact:sources }, outputs: [manuscript], depends_on: [gather], limits: { wall_seconds: 2400 } }
```

| Config element | Native Orca object |
| --- | --- |
| Application instance | `orchestration run-create --objective "research-paper <run_id>"` (one Orca Run) |
| `jobs.gather`, `jobs.draft` | `task-create --spec-file <rendered brief> --deps '["<gather task>"]'` |
| `roles.*.agent` | `worker-start --task … --agent claude --model <strong>`. Fallback: `--retry-of <dispatch> --agent codex` |
| Artifact contract | Run by `malaclaw orca collect` after `worker_done`. Deliverable gates decide `complete` vs `rejected`. Advisory results are recorded and never block. |
| Owner | `po-mrmaliang` bot Item, linked with `bot item link <n> dispatch:<id>` |

### 3.4 Example: `software-studio` (derived from the studio Orca org)

Derived from `bot.json` files and `studio-operating-model.md`, summarised here. Role templates are referenced by path.
No SOUL or MEMORY text is copied.

```yaml
apiVersion: malaclaw/v1
kind: Organization
metadata: { name: software-studio, version: 0.1.0, owner: ceo }
backend: orca
roles:
  ceo:             { kind: bot, template: templates/studio/ceo.md,     agent: { primary: codex,  fallback: claude }, owns: [strategy, portfolio, capacity-priorities] }
  cto:             { kind: bot, template: templates/studio/cto.md,     agent: { primary: claude, fallback: codex  }, owns: [architecture, standards, capacity-ledger] }
  staff-tech-lead: { kind: bot, template: templates/studio/stl.md,     agent: { primary: codex,  fallback: claude }, owns: [hard-problems, design] }
  po-malaclaw:     { kind: bot, template: templates/studio/po.md,      agent: { primary: claude, fallback: codex  }, owns: [repo:MalaClaw] }
  po-mrmaliang:    { kind: bot, template: templates/studio/po.md,      agent: { primary: claude, fallback: codex  }, owns: [repo:MrMaLiang] }
  po-gifbattle:    { kind: bot, template: templates/studio/po.md,      agent: { primary: claude, fallback: codex  }, owns: [repo:GIFBattle] }
  po-omnimemory:   { kind: bot, template: templates/studio/po.md,      agent: { primary: codex,  fallback: claude }, owns: [repo:OmniMemory], private_data: true }
  po-chessai:      { kind: bot, template: templates/studio/po.md,      agent: { primary: codex,  fallback: claude }, owns: [repo:ChessAI] }
  po-blog:         { kind: bot, template: templates/studio/po.md,      agent: { primary: codex,  fallback: claude }, owns: [repo:Blog] }
  reviewer-1:      { kind: bot, template: templates/studio/reviewer.md, agent: { primary: codex, fallback: claude }, owns: [correctness, tests] }
  reviewer-2:      { kind: bot, template: templates/studio/reviewer.md, agent: { primary: claude, fallback: codex }, owns: [architecture, performance] }
  security:        { kind: bot, template: templates/studio/security.md, agent: { primary: codex, fallback: claude }, owns: [security, privacy] }
  growth:          { kind: bot, template: templates/studio/growth.md,  agent: { primary: claude, fallback: codex  }, owns: [gtm, content] }
  implementer:     { kind: worker, agent: { primary: any, model_class: strong|light } }   # dispatched, never a bot
groups:
  studio-hq:   { members: [ceo, cto, po-*, growth] }
  engineering: { members: [cto, staff-tech-lead, po-*, reviewer-1, reviewer-2, security] }
policies:
  worker_cap: 3
  review_by_risk:
    - { change: docs-or-config-no-behaviour,          reviewers: [] }            # PO self-check
    - { change: feature-or-bugfix,                    reviewers: [reviewer-1] }
    - { change: interface-datamodel-migration-perf,   reviewers: [reviewer-1, reviewer-2] }
    - { change: auth-secrets-sensitive-deps-network,  reviewers: [+security] }
    - { change: cross-project-or-infra,               reviewers: [+cto] }
  retry: { mode: explicit, max_failed_starts: 3, on_provider_limit: fallback_agent }
  checkpoints: { file: .orca-checkpoint.md }
  approvals_required: [merge, deploy, publish, spend, irreversible]
automations:
  - { name: weekly-portfolio-review, bot: ceo, trigger: weekly, prompt: templates/studio/portfolio-review.md }
```

| Config element | Native Orca object | Enforced by |
| --- | --- | --- |
| `roles.<id>` with `kind: bot` | Bot home `~/.orca/bots/<id>/` (`bot.json` `agent` = `primary`, SOUL from `template`) | Orca. MalaClaw only reports drift (P1). Creation goes through `orca bot create`, which needs owner acceptance. |
| `agent.fallback` | `worker-start --retry-of <dispatch> --agent <fallback>`. A bot's own chat has no automatic fallback (model §5). | Coordinator bot |
| `groups` | Group bots (`~/.orca/bots/group-*`) | Orca |
| `worker_cap` | `orchestration worker-list --terminal-state active --environment local` checked before each start | Adapter preflight (Orca does not enforce it) |
| `review_by_risk` | `orchestration send --type question` to reviewer bots, and a reviewer worker if needed | Coordinator bot. The config is the single readable table. |
| `retry.max_failed_starts: 3` | Orca's `circuit_broken` after 3 failed Dispatches in a `--retry-of` chain | Orca (native) |
| `checkpoints` | `.orca-checkpoint.md` + Item comments | Convention |
| `approvals_required` | `orchestration gate-create` / Item "Needs you" | Orca gate + founder |
| `automations` | `orca automations create --bot ceo --trigger weekly …` | Orca |

---

## 4. Minimal Orca adapter POC

### 4.1 Interface

This adopts the CTO report's "minimum interface for another execution backend" (probe/start/inspect/collect/cancel),
which still applies.

```python
class Backend(Protocol):
    id: str                                   # "native" | "orca"
    def probe(self) -> BackendInfo: ...       # version, agents, cap headroom; unknowns explicit
    def start(self, run_id: str, attempt_id: str, spec: JobSpec, stage: Path) -> Handle: ...   # idempotent per attempt_id
    def inspect(self, h: Handle) -> Observation: ...   # pending|running|reported_ok|reported_failed|lost|unknown + liveness
    def collect(self, h: Handle) -> Path: ...           # the out/ dir to hand to accept()
    def cancel(self, h: Handle) -> Literal["stopped", "already_ended", "unknown"]: ...
```

`accept(run, attempt, out_dir)` is **shared** and backend-independent. It checks the guard manifest, then required
outputs, then contract validators, then `artifacts.publish` (fenced). This is today's `finalize` order
(`supervise.py:233-248`), lifted out.

### 4.2 Smallest code surface

| File | Approx LOC | Content |
| --- | --- | --- |
| `src/malaclaw/backends/base.py` | 50 | `Backend`, `Handle`, `Observation` |
| `src/malaclaw/backends/native.py` | 60 | Wraps `jobs.submit/status/cancel/resume`. It changes no native code. |
| `src/malaclaw/backends/orca.py` | 200 | Shells out to `orca orchestration … --json`. Maps receipts to `Observation`. Uses `--retry-request <attempt_id>` for idempotency. |
| `src/malaclaw/accept.py` | 80 | Shared acceptance. Runs validators from the MrMaLiang manifest by name, as subprocesses with exit code + JSON report. |
| `src/malaclaw/config.py` | 150 | Loads and validates `malaclaw/v1`. `plan()` emits the Orca command list (dry run). `drift()` compares the result with `bot.json`. |
| `src/malaclaw/store.py` migration | 20 | `attempts.backend`, `attempts.backend_handle` (JSON: run/task/dispatch ids) |
| `src/malaclaw/cli.py` | 40 | `config validate|plan|drift`, `orca start|collect|cancel` |
| `tests/fakes/fake_orca.py` + tests | 300 | Fake `orca` CLI with scripted receipts (`stop_unknown`, `lost`, late `worker_done`, replayed request) |

Total: about 600 LOC of production code, plus about 300 LOC of tests. The native core is unchanged.

### 4.3 JobSpec → Orca, and results back

| Step | MalaClaw | Orca |
| --- | --- | --- |
| 1 Admit | `admit()` reuse check, then record a run with `backend=orca`. No capacity or budget admission (§2). | — |
| 2 Preflight | Cap check | `worker-list --terminal-state active --environment local --json`; refuse if ≥ `worker_cap` |
| 3 Stage | `prepare_workdir` into `<worktree>/.malaclaw/<run>/<attempt>/` (read-only inputs, `out/`, guard manifest) | Worktree from `--worktree` selector |
| 4 Task | Render the brief: `spec.prompt`, the stage path, and "write only under `out/`, finish with `worker_done`" | `task-create --spec-file brief.md --task-title <job> [--deps …] --run <run>` |
| 5 Dispatch | Store the handle `{run, task, dispatch}`, fenced by attempt | `worker-start --task <t> --worktree <sel> --agent <role.primary> --model … --retry-request <attempt_id> --json` |
| 6 Wake | **No polling.** The coordinator bot is woken by `worker_done`, then runs `malaclaw orca collect <run>`. | `worker_done` mail; `worker-show --dispatch <d> --json` |
| 7 Accept | `accept()`: guard manifest, outputs, deliverable validators, then publish `complete` or `rejected`. Advisory validators are recorded. Usage: `invocations=1` known, tokens `unknown`. | Report text kept only as a diagnostic |
| 8 Cancel | `stopped` → `cancelled` + partial publish. `unknown` → phase `uncertain` (existing semantics, `jobs.py:491-497`). | `worker-stop --dispatch <d>`: confirmed or `stop_unknown` |
| 9 Resume | Seed `out/` from the newest verified snapshot (`jobs.py:606-614`), new attempt and fence | `worker-start --task <t> --retry-of <d> --worktree <same> [--agent <fallback>]` |

The coordinator is **a bot chat** (the owning PO), not a headless MalaClaw daemon. That avoids a second supervisor and
the CTO report's open question about a stable non-interactive coordinator (decision D5). `worker_done` is a
transport outcome. Only `accept()` produces an accepted artifact.

### 4.4 Boundary with MrMaLiang (agreed with PO-MrMaLiang)

| MrMaLiang exposes | MalaClaw references |
| --- | --- |
| CLI verbs `mrmaliang <noun> <verb> --json --out <path>`; exit 0 pass, 1 fail, 2 error | Validator **names** in artifact contracts |
| `validators.json` manifest: name, command, input paths, report schema path | `validators.manifest` in config. MalaClaw resolves name → command and **copies no logic**. |
| Report `{validator, version, status, inputs[{path, sha256}], findings[{id, severity, claim_ref, source_ref, message}], summary}` | `accept()` stores the report in the artifact and gates on `status` and the gate type |
| Orca skills (`SKILL.md`) with the same names, for bots to call directly | Role templates may list skills by name |
| Sources, evidence store, citation and claim validation, render, templates | Nothing. MrMaLiang depends on nothing in MalaClaw for domain capability. |

The native job core stays an optional standalone backend that no Orca bot is required to use.

**Migration seams found** (MrMaLiang main-v2 imports MalaClaw today; `MrMaLiang/pyproject.toml:6,15` declares
`malaclaw` as an editable path dependency):

| Seam | Location | Migration |
| --- | --- | --- |
| In-process validator type | `MrMaLiang/src/mrmaliang/validate.py:10` returns `malaclaw.jobs.Validation`. MalaClaw calls `module:function` (`jobs.py:44,402-406`; `supervise.py:275-284`). | Wrap each validator as a CLI verb with an exit code. Keep the `module:function` path for native mode during the transition. |
| Job submission | `MrMaLiang/src/mrmaliang/app.py:13-16,135,235`, `research.py:15-17,112` (`jobs.submit`, `JobSpec`, `Store`) | Becomes a MalaClaw `research-paper` config (P3), or stays native-only. |
| Artifact store reads | `package.py:18,89`, `assessment.py:10,40-43`, `cli.py:187-189` (`artifact_path`, `verify`, `latest`) | MrMaLiang verbs take plain paths (`--in`), and MalaClaw passes the collected directory. |
| Storage root | `tools.py`, `reviews.py`, `provenance.py`, `export.py`, `readiness.py` import `malaclaw.home.Home` (`reviews.py` also `store.new_id`) | MrMaLiang gets its own home. |
| Evaluation runner | `MrMaLiang/evaluation/run_case.py:204-206,237,273,336,412`: `qualify`, `ClaudeCodeAdapter`, a direct read of `malaclaw.db`, `python -m malaclaw.guardian` | Keep against the native backend. This blocks any phase-4 move of `guardian`/`qualify`. |
| Duplicated validation | None found. MalaClaw's own validation only checks that outputs exist (`supervise.py:276-279`). | — |

---

## 5. Proof gates before skipping supervise and guardian in Orca mode

The rule: Orca mode may run without `supervise.py`/`guardian.py`/`procs.py` only after G1–G6 pass against the
**installed Orca**. The tests use **fake workers, with no provider**. Shell scripts run in Orca terminals through
`orca terminal create` + `worker-start --terminal <handle>`, and some use an isolated `orca serve` runtime. Whether a
`--terminal`-bound shell counts as a supervised worker for `worker-stop` is itself the first thing G1 must establish.

| Gate | main-v2 guarantee today (code) | Orca mechanism that would replace it | Offline test that proves it |
| --- | --- | --- | --- |
| **G1 Cancel** | `cancel_requested` is polled every 0.25 s and the group is terminated (`supervise.py:166-172`, `procs.py:60-76`). A partial snapshot is published (`supervise.py:219-222`). A worker that cannot be stopped goes to `uncertain`, which blocks the run and capacity (`jobs.py:565-567,491-497`). Cancel before "go" proves non-dispatch (`supervise.py:144-153`). | `worker-stop --dispatch` returns a confirmed stop or `stop_unknown` (exit 1). `worker-abandon` fences without claiming a stop. | Fake worker: writes `out/a`, spawns a child, then sleeps. `malaclaw orca cancel` → assert the receipt is a confirmed stop, no pid from the worker's tree is alive (checked with `ps` against a pidfile), and `out/a` is published as `partial`. Variant: the worker ignores SIGTERM and SIGHUP → expect either a confirmed stop or `stop_unknown`, which MalaClaw must map to `uncertain`, with no new dispatch allowed. |
| **G2 Timeout** | Soft deadline `deadline_at` (`supervise.py:168`). Hard backstop: the guardian kills at `deadline+60 s` even if the supervisor hangs (`supervise.py:24,124`, `guardian.py:135`). A budget wall cap shortens the deadline (`jobs.py:221-243`). | **No native per-worker wall clock found.** `worker-start --timeout-ms` is the start-wait limit (CTO report capability matrix). Candidates: an `automations create --once --by <deadline>` that runs `malaclaw orca enforce <run>` (which calls `worker-stop`), or an Orca feature request (D2). | Fake worker that never finishes, with `limits.wall_seconds=20`. Assert a stop is issued within 20 s + poll slack, the run ends `interrupted/timeout`, and partial output is published. Kill the enforcer path itself → assert a second mechanism (the automation) still stops the worker, the equivalent of the guardian backstop. |
| **G3 Resume** | Explicit only (`README`: "No job is retried automatically"). Only states in `RESUMABLE` (`jobs.py:99-101`). The newest verified snapshot is authoritative, including deletions (`jobs.py:313-317,606-614`). One live attempt per run (unique index, `store.py:29`). Fencing rejects late publishes (`artifacts.py:97-104`). | `worker-start --task --retry-of <dispatch> --worktree <same>`. The circuit breaker trips after 3 failures. `--retry-request` gives idempotent starts. | (a) Interrupt after a partial publish, resume → the new dispatch sees the seeded `out/`, and a file deleted in the snapshot stays deleted. (b) The old dispatch sends a late `worker_done` after the retry → `accept()` refuses it (stale fence), and the run state is unchanged. (c) Replay `worker-start` with the same `--retry-request` → the same dispatch id, and no second worker appears in `worker-list`. |
| **G4 Orphans** | The guardian is group leader and stops every group member on exit, deadline or cancel, escalating to SIGKILL (`guardian.py:35-86`). If it cannot inspect the group it kills its own group (`guardian.py:89-100`). `stop_worker` trusts pid + start time, never a bare pid (`procs.py:113-148`). Known gap: `setsid`-detached processes are not contained (commit `84d4d36`). | `worker-stop` closes the agent terminal and its helpers and "never touches unrelated processes". The process-tree semantics behind the PTY are unverified. | Fake worker spawns (i) a child, (ii) a grandchild in a background job, (iii) a `nohup` grandchild, (iv) a `setsid` grandchild. Then `worker_done` and `worker-stop`. Assert which survive, and that `worker-list` liveness is `exited` only when none survive. Pass bar: at least main-v2 parity (i–iii stopped, iv documented). |
| **G5 Host crash** | If the supervisor dies, the guardian stops the worker (`guardian.py:113-115,134`). `reconcile` runs on every CLI command (`cli.py:66`): reserved/starting → `known_not_dispatched` (`jobs.py:507-528`); running → stop, or `uncertain` (`jobs.py:529-533`). The launch marker proves non-dispatch (`guardian.py:116`, `jobs.py:455-461`). | Orca restart recovery: `stopReason=lost`, liveness `unverifiable`, which must not be relaunched (worker-teardown reference). `request-show` covers lost receipts. | In an **isolated** `orca serve` instance (never the user's app): start a fake worker that writes a heartbeat file, then SIGKILL the runtime and restart it. Assert `worker-show` reports `lost` or `exited` truthfully, the heartbeat stops or `unverifiable` is reported, and `malaclaw orca collect` maps `unverifiable` to `uncertain` and refuses a resume. Variant: kill the MalaClaw CLI between `worker-start` request and receipt → `request-show` resolves it, and there is no duplicate. |
| **G6 Provider usage limit** | `classify_failure` maps quota and rate-limit text to `blocked/provider_quota` (`claude_code.py:25,131-137`; `supervise.py:224-231`). A partial snapshot is saved. Nothing is retried automatically. Resume is allowed (`jobs.py:99`). | The worker reports `worker_done --outcome failed`, or it exits without a report and the Dispatch fails. Studio policy: retry the same Task on the fallback agent (`--retry-of`). | The fake worker prints "usage limit reached" and exits 1 without `worker_done`. Assert the Dispatch is failed, MalaClaw records `blocked/provider_quota`, **no automatic retry**, and partial output is published. Explicit resume with `--agent codex` keeps the same worktree and Task, and the circuit-breaker count advances correctly. |
| G7 Containment (canary, live, later) | `qualify.py` probes: write/read escape, code execution, customisation isolation (`qualify.py:153-252`). The record is "permission-rule confinement, not OS isolation" (`qualify.py:248`). | Orca's agent launch settings; unknown | Port the probe prompts to an Orca-launched agent. This is a **live** run, so it needs founder approval and a spend cap. Not needed for skipping supervise; it is needed before untrusted or private workloads. |

Accounting is not a gate for skipping supervise. In Orca mode, usage is `invocations` known and tokens `unknown` until
Orca exposes usage. Budget enforcement of tokens and wall time therefore stays native-only (D3).

---

## 6. Incremental migration plan

| Phase (review) | Work | Entry | Exit | Reversal |
| --- | --- | --- | --- | --- |
| **0** Validate main-v2 | This audit. 3× offline suite. Evidence catalogue (§1). | main-v2 `7367396` | 147/147 ×3 (done). Founder accepts §8 decisions. | Docs only |
| **1** Extract org config; MrMaLiang skills | `software-studio.yaml` + `config validate|plan|drift` (read-only: prints Orca commands, writes nothing to Orca). MrMaLiang (its PO): CLI verbs + `validators.json` + skills. | P0 accepted | `drift` against live `bot.json` reports 0 unexplained differences. The `validators.json` schema is agreed. Native tests 147/147. | Delete the new files. Orca is untouched. |
| **2** Adapter POC + real paper in Orca | `backends/`, `accept.py`, the store migration, fake-orca tests (§4.2). Then G1–G6 against the installed Orca with fake workers. Then **one** founder-approved real paper with ceilings. | P1 exit; D2, D5 decided | Fake-orca suite green. G1–G6 pass or each has a documented, accepted mitigation. One accepted manuscript with known invocations. Native suite unchanged. | `backend: native` is the default. The migration only adds nullable columns, and the backup follows the existing `_migrate` pattern (`store.py:50-71`). |
| **3** Declarative app config + research template | `research-paper.yaml` drives Orca Tasks with `--deps`. Contracts use validator names. MrMaLiang removes domain imports of MalaClaw (§4.4 seams). | P2 exit | `research-paper` runs end-to-end on fake agents. MrMaLiang `src/` imports nothing from `malaclaw` except via the optional native path. | The config is additive. The native MrMaLiang path is kept. |
| **4** Trim native core | Move `supervise`, `guardian`, `procs`, `qualify`, `claude_code`, budget admission into a `malaclaw[native]` extra (packaging, **not deletion**). | P3 exit; MrMaLiang `evaluation/run_case.py` no longer calls `malaclaw.guardian` directly, or pins `malaclaw[native]` | `pip install malaclaw` (Orca mode) works without native modules. `malaclaw[native]` passes all 147 current tests. | Re-merge the extra |
| **5** Other backends | Deferred. Only if a second backend shows the same probe/start/inspect/collect/cancel semantics. | Demand | — | — |

---

## 7. Reuse of the CTO 2026-12-07 reports

Both reports inspected the **old `main`**: MalaClaw `05f62ce` (TypeScript, IR v2 graph engine, dashboard) and
MrMaLiang `c5eca19` (TypeScript 0.5.2, LongWrite). main-v2 of both is a Python rewrite (MalaClaw 2.0.0a1,
MrMaLiang 2.0.0a1).

| Finding (source) | Still applies to main-v2? | Note |
| --- | --- | --- |
| Orca owns sessions, provider access and worker resources; MalaClaw owns acceptance (MalaClaw report, "Decision") | **Yes** | It is the basis of §4. |
| Installed Orca capability matrix: `worker-stop`/`stop_unknown`, `worker-abandon`, `request-show`, no usage receipt / tool grants / per-task spend cap (MalaClaw report) | **Yes** | Same Orca `1.4.296` installed today. Re-checked `--help` for worker-start, worker-stop, worker-abandon and worker-list. |
| Failure and recovery table: crash before receipt, `stop_unknown`, cancel after success, late or mismatched completion (MalaClaw report) | **Yes, conceptually** | Reused as G1, G3, G5. Its MalaClaw code citations are old-main only. |
| Minimum backend interface probe/start/inspect/collect/cancel | **Yes** | Adopted in §4.1. |
| Redact by construction; never forward Task bodies | **Yes** | It applies to the brief rendering in §4.3. |
| One team as one application node | Deferred | main-v2 has no multi-agent run. Revisit after P3. |
| `remote-job` bridge, `WorkerRuntime`, IR v2, `engine.ts`, `TransactionalFlowPersistence`, TS/Python SDK, dashboard | **No (old main only)** | None of these exist in main-v2. |
| Gate 1 pinned fixtures (`fulltext-item-restart.test.ts`, `05f62ce`) | **No** | MrMaLiang main-v2 has its own `evaluation/` and journeys tests. |
| Gates 0–3 sequence and the relative kill rule | **Partly** | The "Orca-native first, keep Native as fallback" idea holds. The numeric margins and arms were defined for old-main artefacts. Re-size them from main-v2's evaluation. |
| "No post-0.4.0 live manuscript failure evidenced" (MrMaLiang report) | **Superseded** | main-v2 has live qualification plus one draft and one baseline (§1.2). |
| Safeguards for both arms: evidence sufficiency, fail-closed release, current digests (MrMaLiang report) | **Yes** | They become requirements on the MrMaLiang validator contract, not on MalaClaw. |
| LongWrite and apps/maliang reuse map (MrMaLiang report) | **No (old main only)** | — |

---

## 8. Open decisions for the founder

| # | Decision | Recommendation |
| --- | --- | --- |
| D1 | Adopt the matrix in §2: Orca mode does not use supervise, guardian or procs (after G1–G6); the native core stays an optional backend; `claude_code` and `qualify` are native-only. | **Yes.** No code is removed before phase 4, and then only by repackaging. |
| D2 | Orca has no per-worker wall-clock deadline. | Use **adapter-side enforcement** (a one-shot automation calling `worker-stop`) for the POC. File an Orca feature request for a native `--deadline` on `worker-start`. |
| D3 | Orca exposes no token usage. | Accept **record-only** usage in Orca mode: invocations known, tokens `unknown`. Token and wall budgets stay native-only. Live spend is capped by founder-approved invocation ceilings. |
| D4 | Config format. | **YAML** (as the review names it), with PyYAML as an optional `malaclaw[config]` extra. The core stays dependency-free (`pyproject.toml` `dependencies = []`). |
| D5 | Who coordinates an Orca-mode run. | **The owning PO bot's chat**, woken by `worker_done`. No headless MalaClaw daemon, which would be a second supervisor. |
| D6 | Live work in phase 2. | Approve **one** real paper in Orca only after G1–G6 pass offline, with a per-run invocation and wall ceiling. The G7 canary needs its own approval. |
| D7 | Source of truth for the studio org. | **Orca bot homes stay authoritative.** `software-studio.yaml` is checked by `drift` in P1. Applying the config (`orca bot create` proposals) is a later, separate decision. |
| D8 | MrMaLiang decoupling timeline. | Done by **PO-MrMaLiang in P1–P3**, verb by verb. MalaClaw keeps `module:function` validators until the manifest covers all four names. |
