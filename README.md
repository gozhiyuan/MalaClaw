# MalaClaw v2

Execution core for single-session agent jobs: durable runs and attempts (SQLite, WAL), content-addressed
immutable artifacts with fenced publication, a detached per-attempt supervisor (deadline, cancellation,
partial snapshots), explicit resume, admission with worker limits and budget reservations, and truthful
usage accounting (unknown stays unknown). Adapters: a deterministic script adapter and a qualified
Claude Code adapter.

Design spec: MrMaLiang `docs/specs/2026-10-17-greenfield-v2-design.md` (§3–§5).
Legacy implementation: tag `legacy-final`.

```bash
malaclaw status [RUN] | cancel RUN | resume RUN [--note] [--budget] | artifacts RUN
malaclaw accept-usage ATTEMPT --by NAME     # explicit disposition; usage stays recorded as unknown
malaclaw settle ATTEMPT --by NAME           # end an `uncertain` worker after confirming it is stopped
malaclaw qualify --live                     # live probes; required before any claude_code job
malaclaw budget create [--tokens N] [--invocations N] [--wall S]
malaclaw reconcile
```

State lives in `$MALACLAW_HOME` (default `~/.malaclaw`). No job is retried automatically.

Lifecycle guarantees:
- Workers start through a guardian that runs nothing until the supervisor has durably registered it and sent
  "go". A missing launch marker therefore proves non-dispatch. The guardian stops the worker if the supervisor
  disappears, or at a hard deadline.
- A worker that cannot be confirmed stopped puts its attempt in `uncertain`, which blocks the run and holds
  capacity until `settle`. Accepting unknown usage does not settle a worker.
- Each attempt is charged to the budget that admitted it (`attempts.budget_id`). Budgets enforce invocation,
  token (soft) and wall-time limits.
- Resume uses the newest verified snapshot as authoritative input.

Tests set `MALACLAW_FORBID_REAL_CLAUDE=1`, which refuses the real `claude` executable.

Development: `uv run pytest -q` (fake Claude CLI; no live calls).

Install `malaclaw[config]` for offline Application validation and planning. The `validators` block points to a MrMaLiang contract directory relative to the YAML file and records the upstream commit and SHA-256 digests of the manifest, both schemas, five example reports and the contract document. Templates and briefs are relative to the YAML file. An `input:<relative-path>` reference names a file supplied at run time, and `artifact:<id>` stages an accepted upstream output. Any other input value is a local path, and an unknown `word:` prefix is rejected. Each path under `artifacts.<id>.paths` is an output of a job that lists that artifact in `outputs`. Producer and validator inputs bind manifest placeholder names to a declared artifact and a concrete path relative to its job output.

The plan shows Orca commands with placeholders and describes the planned validator steps. Pass `--trust-manifest` to print argv for implemented entries from a manifest you trust. The plan refuses command lines for unimplemented entries.

```bash
uv run --extra config malaclaw config validate examples/research-paper.yaml
uv run --extra config malaclaw config plan examples/research-paper.yaml
uv run --extra config pytest -q
```

## Orca backend (optional)

`native` stays the default backend. The optional `orca` backend hands the worker session to Orca and keeps
staging and acceptance in MalaClaw. A job file holds the `spec` (a `JobSpec`), `orca` options (`run`,
`worktree`, `agent`, optional `model` and `cap`) and the `contract` (the pinned `validators` block and the
ordered `checks`, each a manifest name, a mode of `producer`, `deliverable` or `advisory`, and inputs bound to
paths under `out/`).

```bash
malaclaw orca start job.json                     # preflight cap, stage, create the Task, start one worker
malaclaw orca collect RUN [--dispatch D]         # after worker_done: inspect, accept, publish (idempotent)
malaclaw orca cancel RUN                         # worker-stop; an unconfirmed stop leaves the attempt uncertain
malaclaw orca pending                            # attempts still waiting for collection
malaclaw orca start --resume RUN [--fallback-agent codex]   # explicit fallback linked with --retry-of
malaclaw orca reconcile RUN [--request-id ID]    # settle an unconfirmed start by dispatch
```

- Staging lives in `$MALACLAW_HOME/stages/<run>/<attempt>/`, outside any worktree's tracked tree.
- The Task ID, the dispatches already known for it and any expected predecessor are stored before a worker
  is started. A lost start reply makes the attempt `uncertain`. It is resolved only when a complete
  `worker-list --run` inventory shows exactly one new dispatch for the Task (linked to the predecessor for a
  fallback). MalaClaw never sends a fresh start to recover.
- A usage limit (including Orca's own auto-continue) blocks the run as `blocked/provider_quota`, stops the
  dispatch and fences it, so later output from it is refused.
- The wall limit is soft: `collect` stops a dispatch past its deadline when it runs. Usage is one known
  invocation with unknown tokens; budgets stay native-only.
- `cancel` and the soft deadline stop the dispatch with `worker-stop`. Orca ends the agent and its direct
  children; processes the agent detached (backgrounded, `nohup`, `setsid`) can keep running. The fence refuses
  later publication under the ended attempt's identity, but it does not stop such a survivor from writing
  through the stage path (see the fallback note below). After `worker_done`, Orca keeps the agent idle until it releases the
  terminal on its own (about two minutes); a resume waits for that.
- A usage limit is also recognised from the provider's message in the last lines of the worker's terminal,
  because Orca itself records only that the agent exited.
- An abandoned dispatch whose process Orca still reports live is `uncertain`, not `failed`.
- The worker cap counts active Orca workers across every Run on the machine, even when `malaclaw` runs inside
  an Orca terminal (where `worker-list` would otherwise list only that terminal's Run); if Orca reports a
  narrower scope, the start is refused.
- `accept()` checks the guard manifest, required outputs and the contract validators, then publishes with the
  attempt's fence. Validator exit codes map 0 pass, 1 fail, 2 invalid, 3 blocked, 4 error; anything else,
  a timeout, or a missing, malformed or mismatched report is `error`. Advisory results are recorded and
  never block. Output is `complete` only after a deliverable gate passed.
- Each producer run gets a new output folder. MalaClaw refuses to start it unless the folder is absent or
  empty and the report path is outside it. Only a `pass` is read. Its folder (mode 0700, as the producer
  publishes it) must match the report's `outputs` and `out_dir` digest byte for byte, and any mismatch is
  `error`. A matching folder goes into the validation artifact under `outputs/<name>/`. Output left by any
  other result, exit 4 above all, is never read, and a retry uses a new folder.
- A `pass` with `delivery: partial` from a producer that writes files (for example a render with no PDF
  engine, which writes HTML only) keeps its outputs, but the run ends `failed/partial_delivery` with a
  `partial` artifact, even when the gates pass or no gate is configured. A report-only producer such as
  `doctor` that passes does not hold completion back, whatever delivery it reports; any other result
  stops the run like any other producer. Each producer's delivery is in `verdict.json` and in the
  `collect` result.
- On macOS with Python before 3.13, MalaClaw needs `ps` on `PATH` to wait for a validator. If `ps` cannot
  be run, exits nonzero, or prints anything but one well-formed process state, the validator is stopped
  and the check is `error`, saying so.
- `render` gets `TECTONIC_CACHE_DIR` set explicitly, so Tectonic never falls back to a platform cache. When
  render would select Tectonic (the engine frozen under `MRMALIANG_HOME`, else the first of `xelatex`,
  `tectonic` on `PATH`), it needs a pre-provisioned cache named by `MALACLAW_TECTONIC_CACHE`. Without one
  the check is blocked. An empty cache makes render report `blocked` (exit 3), and MalaClaw never downloads
  one or retries. XeLaTeX and the HTML-only path need no cache. The manifest's `network: false` is a guard on
  the tools MrMaLiang launches, not a sandbox. MalaClaw does not enforce egress.

- A fallback keeps the same Orca Task, whose brief names one stage. That stage is reused for the fallback and
  re-seeded from the newest verified snapshot, so the directory the worker writes is the one `collect` accepts.
  The previous contents move aside to `<stage>.prev-<attempt>` (recorded as that attempt's workdir) and stay
  until you delete them. A process the previous worker detached can still write through the stage path once
  the resume has recreated it, and those files are then accepted as the new attempt's output: the fence does
  not cover that. Check that no detached process of an ended attempt survives before resuming.
- A resume never sends a fresh `worker-start` for an attempt that may have dispatched. Without a confirmed
  dispatch, it starts the Task afresh only when the previous attempt provably never sent `worker-start`
  (refused, lost before the start, preparation failed, or cancelled while reserved). An attempt that reached
  the start and whose dispatch Orca does not list stays unresumable, even after `settle`, until the dispatch is
  visible; the resume then links to it with `--retry-of`.
- Tests refuse any `orca` executable without the fake's marker whenever pytest is running.
- Do not downgrade MalaClaw while Orca attempts are live (`malaclaw orca pending` lists them). Older versions
  do not know `attempts.backend`: their `reconcile` would treat an Orca attempt as a native worker.

Tests set `MALACLAW_FORBID_REAL_ORCA=1` and run against a fake `orca` CLI. `tests/isolated_orca/` holds
opt-in proofs against a real `orca serve` started in its own temporary profile, with scripted fake agents
(no provider calls). They are skipped unless `MALACLAW_ISOLATED_ORCA` names a runtime directory:

```bash
export MALACLAW_ISOLATED_ORCA=$(uv run python tests/isolated_orca/runtime.py up)
uv run pytest -q tests/isolated_orca
uv run python tests/isolated_orca/runtime.py down "$MALACLAW_ISOLATED_ORCA"
```

The harness signals only processes it started itself, through their `Popen` handles. A keeper process owns the
runtime. After the first start, the keeper runs the runtime directly with Orca's bundled Node, bypassing the
`orca serve` launcher (which only re-spawns the runtime and forwards signals), so the crash proof covers the
runtime but not the launcher. Every Orca call first checks that the runtime and its keeper are still the ones
bound at launch, then carries Orca's runtime-source stamp (installation id and runtime id) so that any other
runtime refuses it; remote routing variables are stripped. MalaClaw and the fake agents reach Orca only through
a wrapper that also allows only the local argument forms they use. The fake agent exits when one of its lease
files is deleted, after a 300 s bound, or when its parent dies; the sleepers it starts are detached and exit only
when their lease is deleted or after the same bound, not when their parent dies. `down` stops workers and terminals
through Orca, deletes the leases and waits. If any process still refers to the directory, or the process table
cannot be read completely, `down` keeps the directory and reports what is left; it never kills anything.
