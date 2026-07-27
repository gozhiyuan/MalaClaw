# Overnight bug-fix queue

A self-contained Python repository with three real bugs. MalaClaw plans the
repairs, dispatches one bounded unit per issue, certifies each patch with a
script, and stops for a human before anything ships.

```text
inspect ──▶ plan ──▶ repair × 3 ──▶ verify × 3 ──▶ release
script      Claude   Codex          script         Claude + human
evidence    root     one patch      independent    merge order
first       causes   per issue      re-measurement + approval
```

Nothing here needs a dataset, a service, a cloud account, or JavaScript — only
Python's standard library and `unittest`.

## The three issues

| Issue | Symptom | Real cause |
| --- | --- | --- |
| `BUG-101` | Config file should override environment defaults | `resolve_settings` applies the environment *after* the file |
| `BUG-102` | Pagination skips the final result | The loop guard requires a full page to remain |
| `BUG-103` | Retry performs one extra attempt | `while attempt <= max_attempts` against a total budget |

## Rehearse it, free

`--simulate` serves every agent stage from `dry-run` while the `script` stages
really execute, so the whole pipeline runs end to end with no model spend:

```bash
cd examples/bug-fix-queue
malaclaw validate
malaclaw flow run --simulate
malaclaw flow respond approve-plan-001 --outcome approve --choice approve
malaclaw flow continue --simulate
```

The rehearsal is not a hollow state-machine walk. `inspect` really runs the
suite, and `verify` really applies checked-in fixture patches to a clean copy
and re-measures. It ends the way a real overnight queue ends:

```text
BUG-101: accepted=True   target=passed
BUG-102: accepted=True   target=passed
BUG-103: accepted=False  target=failed
   -> acceptance tests still failing: tests.test_retry...
Σ tokens: 0
```

Two issues ready, one blocked, and a human gate before any of it merges.

## Run it for real

```bash
malaclaw flow run --reset      # plan -> Claude Code, repair -> Codex
```

The runtimes are pinned per stage in `malaclaw.yaml`, so no flag is needed —
and no flag can accidentally send the verifier to a model.

## What each stage is for

**`inspect` — script.** The only stage allowed to decide what "failing" means,
and it decides before any model sees the code. Writes `reports/baseline.json`,
`failures.json`, and `repository-map.json`. Later stages reason *from* these;
none can redefine the baseline to make its own work look successful.

**`plan` — Claude Code.** Investigates all three failures and writes a
schema-validated plan naming suspected files, root causes, and acceptance
tests. Edits nothing. A human gate follows, before any code is touched.

**`repair` — Codex, foreach.** One bounded unit per issue, each with its own
attempts, prompt, log, and output contract. This is the point of the example:
if the process dies after two repairs, MalaClaw resumes at the third instead of
asking one agent to reconstruct an entire session.

**`verify` — script, foreach.** Applies one patch to a pristine copy, re-runs
the suite, and rejects edits outside `src/`. Two things make it trustworthy:

- It **never trusts the implementation report** the model wrote about its own
  work. Only a test run this script performed counts.
- It checks for **regressions, not perfection**. Each issue is verified alone,
  against a tree that still contains its sibling bugs, so demanding a fully
  green suite would make it impossible to ever accept a single patch. The
  question is "did this patch break something that worked?"

A patch that does not fix the bug is recorded as `"accepted": false` and exits
0. That verdict-as-data choice is what lets `release` report "two ready, one
blocked" instead of the whole run dying on the first bad patch.

**`release` — Claude Code + human.** Reviews only the certified verdicts,
reports which issues are ready and which are blocked, recommends a merge order,
then pauses for approval.

## Why this beats one long agent session

A single Codex or Claude Code loop can probably repair three toy bugs. That is
not the differentiator. The demo is a stand-in for a queue of thirty issues
running overnight, where some repairs pass, some fail, some need another
attempt, some conflict, and the process is interrupted partway. Every result
has to stay attributable to its issue, and a human should approve the final
*set* rather than every individual tool call.

> Codex knows how to fix code. Claude knows how to investigate and review it.
> MalaClaw owns the queue, the checkpoints, the contracts, the retries, the
> verification, and the approval boundary.

## Files

```text
malaclaw.yaml              the whole workflow
issues.json                the incoming queue
src/ tests/                the broken repository
scripts/
  inspect_repository.py    stage 1 — baseline evidence
  apply_and_verify.py      stage 4 — independent certification
  _run_suite.py            shared runner, so baseline and verify agree
schemas/                   artifact contracts enforced by the engine
.malaclaw/fixtures/        stand-in model output, for --simulate
```

`scripts/inspect_repository.py` is deliberately **not** named `inspect.py`:
`scripts/` goes on `sys.path`, and that would shadow the standard library's
`inspect` module for everything imported below it.
