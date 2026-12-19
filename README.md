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
malaclaw settle ATTEMPT --by NAME           # end an `uncertain` native worker after confirming it is stopped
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
malaclaw orca start job.json                     # preflight cap and live limit, stage, create the Task, start one worker
malaclaw orca collect RUN [--dispatch D]         # after worker_done: inspect, inventory, accept, publish (idempotent)
malaclaw orca cancel RUN                         # worker-stop; an unconfirmed stop quarantines the attempt
malaclaw orca pending                            # attempts not yet ended, quarantined ones included
malaclaw orca start --resume RUN [--fallback-agent codex]   # explicit retry: a new Task and a new folder
malaclaw orca reconcile RUN                      # settle an unconfirmed start by dispatch
malaclaw quarantine list | show ATTEMPT          # open quarantines, with their evidence digest and fence
malaclaw quarantine settle ATTEMPT --approval REF --evidence DIGEST --fence N --operator NAME --reason TEXT
```

**Containment is unverified.** Every Orca result says so (`"containment": "unverified"`). MalaClaw sends no
signal to any worker-side process; the only way it stops a worker is Orca's `worker-stop`. Orca ends the agent
and its direct child, so processes the agent detached (backgrounded, `nohup`, `setsid`) can keep running. MalaClaw
observes and quarantines what it can see; it cannot stop a process running as the same user, which can still
read or write anywhere that user can, including the attempt folder, the store and the state database.

- Attempt folders. Each attempt gets its own Orca Task and a fresh folder,
  `$MALACLAW_HOME/stages/<run>/attempt-<n>-<request id>/`, created with mode 0700 by an exclusive mkdir (an
  existing folder is refused, never reused). The Task's brief names that folder and carries the attempt and
  request ids. A retry gets a new Task and a new folder seeded from the newest verified snapshot in the store;
  an earlier attempt's folder is never collected, moved or reused, and an artifact of an attempt that was ever
  quarantined (settled or not) is never a seed or reused. Each attempt's publication is recorded on its own, even
  of bytes already stored, so a clean retry that produces identical output makes it eligible through the retry. Folder permissions prevent accidents, not a
  writer running as the same user.
- Write-ahead start record. Before `worker-start`, one transaction records the request id (a UUIDv4), the exact
  argv and its SHA-256, the runtime identity (resolved `orca` executable and its SHA-256, and the profile), the
  Task and the expected predecessor, moves the attempt to `dispatching` and opens its observation. A first poll
  is taken and the watcher started; only then is `worker-start --retry-request <id>` sent with exactly those
  arguments.
- Recovery. A lost or unparseable start reply makes the attempt `uncertain`. Recovery is serialized by a
  durable claim in the store. A second process finds it `locked` and changes nothing, and so does one that
  cannot tell whether the holder is alive (a failed or inconclusive process probe never counts as "gone").
  Every recovery transition, and the start's own send, is fenced on still owning the claim. A stored request is
  never replayed: Orca does not report the runtime identity, version, routed profile and request retention a
  replay would have to match, so any replay window setting (`orca_replay_window_seconds`,
  `MALACLAW_ORCA_REPLAY_WINDOW`) other than 0 is refused before anything is sent. The attempt is reconciled by
  dispatch instead. A complete `worker-list --run` inventory (every page, the explicit Run scope, a Task id on
  every row) must show exactly one new dispatch of the attempt's own Task. That dispatch's detail must name
  the same dispatch, Run and Task, be linked to no other dispatch, carry no other request id, and its brief
  must carry the attempt's MALACLAW-ATTEMPT and MALACLAW-REQUEST lines. Zero or several new dispatches, an
  incomplete inventory, or any mismatch quarantines the attempt. Cancelling a start that never recorded its reply
  takes the same claim and changes the attempt only while it is still `dispatching` with no dispatch adopted. MalaClaw never mints a new request id and
  never sends a fresh `worker-start` for an attempt that may have dispatched. An attempt an earlier version
  left `starting` (it has no start record) is quarantined the same way, never replayed.
- Observation (observe only). Orca sets `ORCA_TERMINAL_HANDLE` in each worker terminal's environment, and its
  receipts (the `worker-start` reply and `worker-show --full`) name the dispatch's terminal handle. The agent
  root is the process whose marker equals that handle; every receipt must name the same handle, and a handle
  an earlier attempt used is a gap (one terminal per attempt, never reused), as is a receipt whose terminal
  field is not a handle string or sits in a container that is present but not an object (never read as
  absent, so another field's valid handle cannot outvote it). The marker proves the root only:
  macOS withholds the environment of platform binaries (`/bin/sh`, `/bin/zsh`, `/bin/sleep`) from other
  processes, so descendants are linked by the parent chain while attached, by the root's controlling terminal
  (a process on it that started after the attempt began, even once reparented), and by the process groups and
  sessions recorded for every attempt-owned process. An unreadable environment on a descendant is not a gap. A
  detached watcher polls every second (`observe_interval` or `MALACLAW_OBSERVE_INTERVAL`) from before
  `worker-start` is sent until the attempt ends or is quarantined, and records all of this plus the device and
  inode of everything in the folder. Until the reply names the terminal handle, polls keep this user's
  processes that started after the send, each with every parent, process group and session seen and the digest
  (never the value) of its marker; once the handle is known, the root and its descendants among them are
  linked; a marker that could not be read yet is read again, and the buffer is kept until the root is linked.
  Whatever it still holds about unrelated processes is dropped when the attempt is quarantined or ends, and it
  is never part of quarantine evidence. The
  dispatch is adopted (`running`) and its handle attached in one transaction, and nothing is attached to an
  observation once it is closed. The first poll is measured from the recorded send: one more than twice the interval later is a gap,
  as is an attempt (recorded by an earlier version) that is first observed only when it is adopted. A watcher
  keeps polling while a start reply is lost, so a later reconciliation inherits that coverage.
- Environments hold credentials. They are read in memory only to extract the marker (`KERN_PROCARGS2` on
  macOS, `/proc/<pid>/environ` on Linux, both bounded, and only for this user's processes started after the
  attempt began); nothing else from an environment is kept, logged, stored, printed, or put into a receipt,
  quarantine record or error.
- End-of-attempt inventory. When the dispatch has ended (reported and exited, stopped through Orca, or
  cancelled or timed out), `collect` takes a complete inventory: the process table (`ps`, parsed strictly, with
  session ids from `getsid`), every signal above plus the marker of any readable process, and every open
  handle on the machine that refers to the folder (`lsof` without `+D` pruning on macOS; `/proc/*/fd`, `cwd`
  and `maps` on Linux), matched by device and inode so renamed files count, and by path so unlinked files
  count. Memory mappings count. After `worker_done`, Orca keeps the agent until it releases the terminal on its
  own (about two minutes); until Orca shows it exited, `collect` answers `awaiting_exit`. After a confirmed
  stop, the processes Orca closed get up to 10 seconds to exit before the inventory decides. The validation
  reports, the output and the attempt's end are committed in one transaction, bound to the clean inventory:
  just before it, after validation, a fresh complete inventory must be clean, and the transaction checks, before
  the rows and after them, that the observation has no gap and owns exactly what the clean inventory saw (the record that inventory
  scanned, never a later update) (a
  process newly seen under a recorded terminal, group or session changes that even without a gap). Anything else
  refuses the whole commit and quarantines the attempt, so no output of it is visible. An end without output is
  bound the same way. A poll never records anything on an attempt
  that has ended or is quarantined (it checks in its own transaction).
- Quarantine. An attempt-owned process still alive, or any handle into the folder, is a **known survivor**.
  Anything unknown is an **observation gap**: no terminal handle, a reused one, or no process carrying its
  marker; a root without a single controlling terminal; a terminal, process group or session shared with an
  older process or another open attempt; a missed or late poll (more than twice the interval); a process-table,
  handle or folder scan that failed, was denied, timed out, printed warnings, was cut short or is unsupported
  on the platform; a holder missing from the process table; or a process id seen with a different start time.
  A quarantine is stored with its reasons and evidence, survives restarts, keeps the attempt's slot against the
  worker cap and the live limit, and blocks resume. A quarantined attempt's folder is never collected,
  validated or reused, and nothing of it is published.
- Settlement. `malaclaw quarantine settle` takes a fresh complete inventory itself (every signal above) and
  refuses unless it shows no attempt-owned process and no handle into the folder. Survivors, an unconfirmed
  stop, a lost worker, or an end-of-attempt scan that failed are settled by that re-scan. A gap that means
  something may have run unobserved (a missed poll, a failed scan during the attempt, missing provenance, a
  collision) is never cleared by a later scan: it also needs evidence that resolves its cause, which today
  means the machine restarted after the quarantine was recorded (its boot time is later). That rule follows
  every piece of gap evidence (the quarantine's reasons and the observation's recorded gaps), whatever class
  the quarantine was saved with, and is decided again in the settlement transaction. If the observation changed
  while the inventory was taken, the settlement is refused as stale. The command needs an
  approval reference from a channel workers cannot reach; that approval names the attempt, the evidence digest
  and the current fence, and the command refuses any that do not match (a stale approval). Typing the attempt
  id again (`--confirm`, or at the prompt) only confirms intent; it is not authentication. The record
  (operator, time, reason, approval, evidence and inventory digests, fence) and the slot release are one
  transaction. The settlement table is an application audit trail: MalaClaw does not rewrite it, but a process
  running as the same user can. The generic `malaclaw settle` refuses Orca attempts.
- Residual risk. On macOS, an accidental descendant that starts a new session or daemonises between 1-second
  polls, and holds no open file in the attempt folders, can go undetected and keep running. Containment is
  reported as unverified. An opt-in harness proof builds such a descendant on purpose and shows the attempt
  completing without it, with containment reported as unverified.
- One live attempt. At most one Orca attempt is live at a time across every run, enforced in the store across
  restarts; reserved, dispatching, uncertain, running and quarantined attempts all count.
- Collection and publication. Output is copied from the attempt's `out/` into a private 0700 folder under
  `$MALACLAW_HOME/tmp` with bounded reads, opening every path relative to a directory descriptor with
  `O_NOFOLLOW` from the run's folder. Symlinks, hard links, special files, files the job does not declare
  (outputs and `seed_out` entries) and files that change while being copied are refused. Short writes are
  completed, and the copy is checked against the digests of what was read before anything reads it. Validators
  run on that copy, and only that copy is published. A `binding.json` in the validation artifact ties its digest to the
  attempt, dispatch, request id and fence. Publication renames into the content-addressed store inside the
  same transaction that checks the fence and the quarantine state. The store shares the worker's user, so it
  is logically sealed against normal workflows only: a process running as the same user can still tamper with
  it.
- A stop counts only with a receipt that names the dispatch and a settled state; an empty or unfamiliar reply
  quarantines the attempt.
- A usage limit (including Orca's own auto-continue) blocks the run as `blocked/provider_quota`, stops the
  dispatch and fences it, so later output from it is refused. A usage limit is also recognised from the
  provider's message in the last lines of the worker's terminal, because Orca itself records only that the
  agent exited.
- The wall limit is soft: `collect` stops a dispatch past its deadline when it runs. Usage is one known
  invocation with unknown tokens; budgets stay native-only.
- A lost, unverifiable or abandoned-but-live worker is an observation gap and is quarantined.
- The worker cap counts active Orca workers across every Run on the machine, even when `malaclaw` runs inside
  an Orca terminal (where `worker-list` would otherwise list only that terminal's Run), plus quarantined
  attempts; if Orca reports a narrower scope, the start is refused.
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
- Tests refuse any `orca` executable without the fake's marker whenever pytest is running.
- Do not downgrade MalaClaw while Orca attempts are live (`malaclaw orca pending` lists them). Older versions
  do not know `attempts.backend`: their `reconcile` would treat an Orca attempt as a native worker.

Tests set `MALACLAW_FORBID_REAL_ORCA=1` and run against a fake `orca` CLI. `tests/isolated_orca/` holds
opt-in proofs against a real `orca serve` started in its own temporary profile, with scripted fake agents
(no provider calls), pinned to the Orca version they last passed on (1.4.308; another version is refused). They
are skipped unless `MALACLAW_ISOLATED_ORCA` names a runtime directory:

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

Besides the lifecycle and recovery proofs, the harness checks what the observer sees on the real machine: which
ownership signal links each kind of descendant, that an unrelated sentinel is never counted (it is still running
when its lease is deleted and then exits with status 0), that an attempt folder the scanner is denied is an observation gap and a
quarantine, and that a daemon started between two polls is missed. It also records what the installed Orca keeps
for a caller-chosen request id across a stop and a crash of the runtime; MalaClaw itself never replays. Set
`MALACLAW_ISOLATED_ORCA_EVIDENCE` to keep the proofs' JSON evidence outside the runtime directory, which `down`
deletes.
