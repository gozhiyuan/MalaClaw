"""Optional Orca backend: Orca owns sessions and dispatch, MalaClaw owns staging and acceptance.

MalaClaw sends no signal to any worker-side process. The only way it stops a worker is Orca's `worker-stop`.

Each attempt has its own Orca Task and a fresh 0700 folder. Before `worker-start`, one transaction writes the
attempt's start record (request id, exact argv and its SHA-256, runtime installation and profile, Task and
expected predecessor) and moves the attempt to `dispatching`; only then is `worker-start --retry-request <id>`
sent with exactly those arguments. A lost or unparseable reply makes the attempt `uncertain`. Recovery is
serialized by a durable claim. It replays the stored request only inside a configured, proven window (zero, the
default, means never); otherwise it reconciles by dispatch from a complete inventory, and zero, several or an
incomplete inventory quarantine the attempt. A fresh start is never sent to recover.

While the attempt runs it is observed (see `sweep`); when it ends, a complete inventory decides between collecting
it and quarantining it. Output is validated and published only from a bounded staged copy (see `staging`).
Every result reports containment as unverified. The wall limit is soft: `collect` stops a dispatch past its
deadline when it runs.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import stat
import subprocess
import time
import uuid
from pathlib import Path, PurePosixPath

from .. import artifacts, procs, quarantine, staging, sweep
from ..accept import Contract, accept
from ..adapters.claude_code import QUOTA_RE
from ..home import Home
from ..jobs import GUARD_FILE, UNKNOWN_ROWS, AlreadyActive, JobSpec, NotResumable, is_resumable, prepare_workdir
from ..quarantine import QUARANTINED
from ..store import Store, new_id
from ..sweep import GAP
from .base import CancelResult, Handle, Observation

# Until an execution-layer boundary can contain a worker's descendants, at most one Orca attempt is live at a time
# across every run and restart; quarantined attempts count.
LIVE_ATTEMPT_LIMIT = 1

FORBID_ENV = "MALACLAW_FORBID_REAL_ORCA"
FAKE_MARKER = b"MALACLAW-FAKE-ORCA"
MAX_PAGES = 1000
OK_STATES, FAILED_STATES = {"succeeded", "completed", "done"}, {"failed", "cancelled", "stopped", "abandoned"}
PENDING_STATES, RUNNING_STATES = {"pending", "queued", "starting"}, {"ready", "running", "working"}
FAILURE_KEYS = {"lastFailure", "terminationReason", "stopReason"}
# An agent that stops on a provider limit says so on its terminal, while Orca only records that it exited. The
# terminal is free text, so only complete provider messages that were actually observed count: each pattern must
# match a whole line (after stripping terminal escapes and surrounding blanks), and only in the last lines.
TAIL_QUOTA_LINES = (
    # Claude Code, as recorded from a worker's terminal (tests/fixtures/orca/worker-read-usage-limit-tail.json)
    re.compile(r"Claude usage limit reached\. Your limit will reset at \d{1,2}(?::\d{2})?\s?(?:am|pm) \([^()]+\)\."),
)
ANSI_RE = re.compile(r"\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07")
TAIL_LINES = 6


def tail_says_quota(lines: list[str]) -> bool:
    return any(rx.fullmatch(ANSI_RE.sub("", ln).strip()) for ln in lines for rx in TAIL_QUOTA_LINES)
# worker-start errors that Orca (1.4.306) returns before it creates a dispatch, as observed against a real
# runtime; any other error may follow a dispatch and is reconciled by dispatch.
PRE_DISPATCH_CODES = {"invalid_argument", "task_not_found", "task_not_startable", "run_not_found", "run_required",
                      "consumer_fenced", "agent_unconfigured", "selector_not_found", "no_active_sender_terminal"}
# Environment the orca CLI uses to find the calling terminal. Without --run, worker-list is scoped to the Run
# bound to that terminal, so a machine-wide count must be made without it.
CALLER_ENV = ("ORCA_TERMINAL_HANDLE", "ORCA_PANE_KEY", "CODEX_THREAD_ID")


def resume_hint(run_id: str) -> str:
    return f"`malaclaw orca start --resume {run_id}`"


def _option(name: str, value) -> str:
    """Values passed to orca as separate argv items must not look like options."""
    if not isinstance(value, str) or not value or value.startswith("-"):
        raise Refused(f"{name} must be a nonempty value that does not start with '-': {value!r}")
    return value


def _clear(path: Path) -> None:
    """Remove a directory tree, including the read-only inputs prepare_workdir left in it.

    Only directory modes change (so their entries can be listed and unlinked). Files are unlinked, never
    chmodded: a hard link to a file outside the tree must not have its mode widened."""
    if path.is_symlink() or not path.is_dir():
        path.unlink(missing_ok=True)
        return

    def fix(func, failed, _exc):  # a directory that could not be listed or emptied: open it up and retry
        failed = Path(failed)
        if not failed.exists() and not failed.is_symlink():
            return  # already removed by an earlier retry
        os.chmod(failed.parent, 0o700)  # the parent is a real directory rmtree descended into
        if stat.S_ISDIR(failed.lstat().st_mode):
            os.chmod(failed, 0o700)
            shutil.rmtree(failed, onexc=fix)
        else:
            func(failed)

    for dirpath, _dirs, _files in os.walk(path):  # never yields a symlinked directory as dirpath
        os.chmod(dirpath, 0o700)
    shutil.rmtree(path, onexc=fix)


class OrcaError(Exception):
    """Orca answered with an error, or could not be reached before anything was sent."""

    def __init__(self, message: str, code: str | None = None):
        super().__init__(message)
        self.code = code


class ReplyLost(OrcaError):
    """A request may have taken effect, but no parseable reply came back."""


class Refused(Exception):
    """Nothing was started: the request was refused before any dispatch."""


def _get(d, *paths):
    for path in paths:
        cur = d
        for part in path.split("."):
            cur = cur.get(part) if isinstance(cur, dict) else None
        if cur is not None:
            return cur
    return None


def _walk(obj, key=None):
    if isinstance(obj, dict):
        for k, v in obj.items():
            yield from _walk(v, k)
    elif isinstance(obj, list):
        for v in obj:
            yield from _walk(v, key)
    yield key, obj


class OrcaCLI:
    def __init__(self, executable: str | None = None, timeout: float = 60.0):
        self.executable = executable or os.environ.get("MALACLAW_ORCA", "orca")
        self.timeout = timeout

    def resolve(self) -> str:
        found = shutil.which(self.executable)
        if not found:
            raise OrcaError(f"orca executable not found: {self.executable}")
        # Fail closed under pytest too: PYTEST_CURRENT_TEST is set by pytest itself, so undoing a test's
        # environment patches cannot lift the guard.
        guard = [v for v in (FORBID_ENV, "PYTEST_CURRENT_TEST") if os.environ.get(v)]
        if guard:
            with open(os.path.realpath(found), "rb") as f:
                if FAKE_MARKER not in f.read(4096):
                    raise RuntimeError(f"refusing to use a real orca executable ({found}) while {guard[0]} "
                                       "is set (tests must use the fake)")
        return found

    def call(self, *args: str, timeout: float | None = None, unbound: bool = False) -> dict:
        """Run one orchestration command; `unbound` hides the calling terminal from orca."""
        exe = self.resolve()
        env = {k: v for k, v in os.environ.items() if k not in CALLER_ENV} if unbound else None
        try:
            p = subprocess.run([exe, "orchestration", *args, "--json"], capture_output=True, text=True,
                               stdin=subprocess.DEVNULL, timeout=timeout or self.timeout, env=env)
        except subprocess.TimeoutExpired as e:
            raise ReplyLost(f"{args[0]}: no reply within {e.timeout}s") from e
        except OSError as e:
            raise OrcaError(f"{args[0]}: could not run orca: {e}") from e
        try:
            data = json.loads(p.stdout)
        except ValueError:
            raise ReplyLost(f"{args[0]}: unparseable reply (exit {p.returncode})") from None
        if not isinstance(data, dict):
            raise ReplyLost(f"{args[0]}: unexpected reply")
        if p.returncode != 0 or not data.get("ok"):
            err = data.get("error") if isinstance(data.get("error"), dict) else {}
            raise OrcaError(f"{args[0]}: {err.get('message', f'exit {p.returncode}')}", err.get("code"))
        return data.get("result") if isinstance(data.get("result"), dict) else {}


def render_brief(spec: JobSpec, stage: Path, attempt_id: str, request_id: str) -> str:
    """The Task brief. Each attempt has its own Task, so the brief names the attempt's own folder, and the attempt
    and request ids double as the correlation key for reconciliation."""
    outputs = "\n".join(f"- {o}" for o in spec.outputs) or "- (none declared)"
    return (f"{spec.prompt}\n\n---\nMALACLAW-STAGE: {stage}\nMALACLAW-ATTEMPT: {attempt_id}\n"
            f"MALACLAW-REQUEST: {request_id}\n"
            f"Work in the stage directory above. Its inputs are read-only.\n"
            f"Write every output file under {stage}/out/ and nowhere else.\n"
            f"Required outputs, relative to out/:\n{outputs}\n"
            "When you are done, finish with worker_done.\n")


# Where a worker-show --full receipt may carry the agent's process id. Orca 1.4.306 reports none of them, so on
# that version provenance is missing and every attempt ends in an observation-gap quarantine.
AGENT_PID_PATHS = ("worker.agentPid", "dispatch.agentPid", "agentPid", "process.pid", "agent.pid")


def _agent_pid(res: dict) -> int | None:
    for path in AGENT_PID_PATHS:
        v = _get(res, path)
        if isinstance(v, int) and not isinstance(v, bool) and v > 0:
            return v
    return None


def _sha(data: str) -> str:
    return hashlib.sha256(data.encode()).hexdigest()


class OrcaBackend:
    id = "orca"

    def __init__(self, store: Store, home: Home, cli: OrcaCLI | None = None, scanner: sweep.Scanner | None = None):
        self.store, self.home, self.cli = store, home, cli or OrcaCLI()
        self.scanner = scanner

    def _scanner(self) -> sweep.Scanner:
        if self.scanner is None:
            self.scanner = sweep.default_scanner()
        return self.scanner

    # -- Orca reads -------------------------------------------------------------------------------
    def _pages(self, *args: str, scope: str | None = None) -> list[dict]:
        """Every row of a worker-list; with `scope`, each page must say it covered that scope."""
        rows, cursor, seen = [], None, set()
        for _ in range(MAX_PAGES):
            page = self.cli.call("worker-list", *args, *(["--cursor", cursor] if cursor else []),
                                 unbound=scope == "all")
            got = _get(page, "scope.source")
            if scope and got != scope:
                raise OrcaError(f"incomplete inventory: worker-list covered scope {got!r}, not {scope!r}")
            workers = page.get("workers")
            if not isinstance(workers, list) or not all(isinstance(w, dict) and w.get("dispatchId")
                                                        for w in workers):
                raise OrcaError("incomplete inventory: a page has no usable workers list")
            rows += workers
            cursor = _get(page, "nextCursor", "page.nextCursor")
            if not cursor:
                return rows
            if cursor in seen:
                raise OrcaError("incomplete inventory: a cursor repeated")
            seen.add(cursor)
        raise OrcaError("incomplete inventory: too many pages")

    def inventory(self, orca_run: str) -> list[dict]:
        """Every dispatch of the Run, across all pages and all terminal states."""
        return self._pages("--run", orca_run)

    def active_count(self) -> int:
        """Active workers across every Run on this machine, not only the caller's bound Run."""
        return len(self._pages("--terminal-state", "active", "--environment", "local", scope="all"))

    def probe(self) -> dict:
        try:
            return {"backend": self.id, "executable": self.cli.resolve(), "active": self.active_count()}
        except OrcaError as e:
            return {"backend": self.id, "executable": None, "active": None, "error": str(e)}

    def runtime_identity(self, opts: dict) -> dict:
        """The installation (resolved executable and its SHA-256) and profile a start record is bound to."""
        exe = os.path.realpath(self.cli.resolve())
        h = hashlib.sha256()
        try:
            with open(exe, "rb") as f:
                for chunk in iter(lambda: f.read(1 << 20), b""):
                    h.update(chunk)
        except OSError as e:
            raise OrcaError(f"cannot read the orca executable {exe}: {e}") from e
        return {"executable": exe, "sha256": h.hexdigest(), "profile": str(opts.get("profile", "default"))}

    def inspect(self, h: Handle) -> Observation:
        res = self.cli.call("worker-show", "--dispatch", h.dispatch_id)
        state = str(res.get("state") or _get(res, "worker.state") or "")
        liveness = res.get("liveness")
        failure = " ".join(v for k, v in _walk(res) if k in FAILURE_KEYS and isinstance(v, str))
        continues = any(k == "orcaContinues" and v is True for k, v in _walk(res))
        if state == "abandoned" and liveness != "exited":
            obs = "lost"  # Orca stopped tracking it but left the process running: nothing was reported
        elif state in OK_STATES:
            obs = "reported_ok"
        elif state in FAILED_STATES:
            obs = "reported_failed"
        elif liveness in ("lost", "unverifiable") or any(k == "stopReason" and v == "lost" for k, v in _walk(res)):
            obs = "lost"
        else:
            obs = "pending" if state in PENDING_STATES else "running" if state in RUNNING_STATES else "unknown"
        # orcaContinues applies in any state; quota text counts only in the failure fields of a failed worker.
        limit = continues or (obs in ("reported_failed", "lost") and bool(QUOTA_RE.search(failure)))
        # The terminal is the worker's own free text: it may only explain a failure whose process has exited,
        # never end a lost or still-live dispatch.
        if obs == "reported_failed" and liveness == "exited" and not limit:
            tail = self._tail(h)
            limit = tail_says_quota(tail)
            if limit:
                failure = (failure + " " + " | ".join(tail)).strip()
        return Observation(obs, liveness, limit, failure[:500])

    def _tail(self, h: Handle) -> list[str]:
        """The last nonempty lines of the worker's terminal; empty when Orca cannot show them."""
        try:
            res = self.cli.call("worker-read", "--dispatch", h.dispatch_id, "--source", "terminal",
                                "--limit", "50")
        except OrcaError:
            return []
        lines = _get(res, "terminal.tail")
        if not isinstance(lines, list):
            return []
        return [ln for ln in lines if isinstance(ln, str) and ln.strip()][-TAIL_LINES:]

    # -- attempt state ----------------------------------------------------------------------------
    def handle(self, attempt_id: str) -> Handle:
        return Handle.from_json(self.store.get_attempt(attempt_id)["backend_handle"])

    def _save(self, h: Handle, **fields) -> None:
        with self.store.tx() as c:
            self.store.set_attempt(c, h.attempt_id, backend_handle=h.to_json(), **fields)

    def start_record(self, attempt_id: str) -> dict | None:
        with self.store.read() as c:
            r = c.execute("SELECT * FROM start_records WHERE attempt_id=?", (attempt_id,)).fetchone()
        if r is None:
            return None
        return {**dict(r), "argv": json.loads(r["argv_json"]), "runtime": json.loads(r["runtime_json"])}

    def _claim(self, attempt_id: str, owner: str) -> str | None:
        """Take the attempt's durable recovery claim and return its token, or None while another holder whose
        process is alive has it; that holder's state is then left alone."""
        me, token = os.getpid(), f"{owner}:{uuid.uuid4().hex}"
        with self.store.tx() as c:
            row = c.execute("SELECT * FROM recovery_claims WHERE attempt_id=?", (attempt_id,)).fetchone()
            if row is not None and procs.alive(row["pid"], row["pid_start"]):
                return None
            c.execute("INSERT OR REPLACE INTO recovery_claims VALUES(?,?,?,?,?)",
                      (attempt_id, token, me, procs.start_time(me), time.time()))
        return token

    def _release(self, attempt_id: str, token: str) -> None:
        with self.store.tx() as c:
            c.execute("DELETE FROM recovery_claims WHERE attempt_id=? AND owner=?", (attempt_id, token))

    def _finish(self, h: Handle, outcome: str, run_status: tuple, *, dispatched: bool = True,
                bump_fence: bool = False) -> bool:
        """End an attempt; the run follows only if the attempt is still current."""
        status, reason, nxt = run_status
        with self.store.tx() as c:
            a = c.execute("SELECT phase, fence FROM attempts WHERE id=?", (h.attempt_id,)).fetchone()
            if a["phase"] in ("ended", QUARANTINED):
                return False
            rows = UNKNOWN_ROWS if dispatched else [("invocations", 0, True)]
            for kind, value, known in rows:
                self.store.add_usage(c, h.attempt_id, kind, value, known)
            self.store.set_attempt(c, h.attempt_id, phase="ended", outcome=outcome, reason=reason,
                                   backend_handle=h.to_json(), ended_at=time.time(),
                                   dispatch="dispatched" if dispatched else "known_not_dispatched")
            r = c.execute("SELECT current_fence FROM runs WHERE id=?", (h.run_id,)).fetchone()
            if a["fence"] == r["current_fence"]:
                self.store.set_run(c, h.run_id, exec_status=status, reason=reason, next_action=nxt)
                if bump_fence:  # nothing from this dispatch may publish again
                    self.store.set_run(c, h.run_id, current_fence=r["current_fence"] + 1)
        return True

    def _uncertain(self, h: Handle, why: str) -> None:
        nxt = (f"The Orca dispatch of attempt {h.attempt_id} is not confirmed ({why}). Run `malaclaw orca collect "
               f"{h.run_id}` to reconcile it by dispatch. Zero, several or an incomplete inventory quarantines the "
               "attempt; no new start is ever sent for it.")
        with self.store.tx() as c:
            a = c.execute("SELECT phase, fence FROM attempts WHERE id=?", (h.attempt_id,)).fetchone()
            if a["phase"] in ("ended", QUARANTINED):
                return
            self.store.set_attempt(c, h.attempt_id, phase="uncertain", dispatch="uncertain",
                                   reason="dispatch_uncertain", backend_handle=h.to_json())
            r = c.execute("SELECT current_fence FROM runs WHERE id=?", (h.run_id,)).fetchone()
            if a["fence"] == r["current_fence"]:
                self.store.set_run(c, h.run_id, exec_status="interrupted", reason="dispatch_uncertain",
                                   next_action=nxt)

    def _quarantine(self, h: Handle, cls: str, reasons: list[str], evidence: dict | None = None) -> dict:
        evidence = {"attempt_id": h.attempt_id, "dispatch_id": h.dispatch_id, "request_id": h.request_id,
                    "task_id": h.task_id, "folders": [h.stage] if h.stage else [], "containment": "unverified",
                    **(evidence or {})}
        with self.store.tx() as c:
            a = c.execute("SELECT phase FROM attempts WHERE id=?", (h.attempt_id,)).fetchone()
            if a["phase"] == "ended":
                return {"result": "already_ended", "containment": "unverified"}
            for kind, value, known in UNKNOWN_ROWS:
                self.store.add_usage(c, h.attempt_id, kind, value, known)
            self.store.set_attempt(c, h.attempt_id, backend_handle=h.to_json())
            q = quarantine.put(self.store, c, h.attempt_id, cls, reasons, evidence)
        return {"result": "quarantined", "class": q["class"], "reasons": q["reasons"],
                "evidence_sha256": q["evidence_sha256"], "containment": "unverified"}

    # -- observation --------------------------------------------------------------------------------
    def _observe(self, h: Handle) -> None:
        """Record the agent root's launch provenance, take the first poll and start the watcher."""
        pid = None
        try:
            pid = _agent_pid(self.cli.call("worker-show", "--dispatch", h.dispatch_id, "--full"))
        except OrcaError:
            pass  # recorded as missing provenance
        sweep.begin(self.store, h.attempt_id, h.dispatch_id, pid, self.home.observe_interval())
        sweep.poll(self.store, h.attempt_id, self._scanner(), Path(h.stage))
        try:
            sweep.spawn_watcher(self.home, h.attempt_id)
        except OSError:
            pass  # without the watcher the next poll is late, which is recorded as a gap

    def _inventory(self, h: Handle) -> dict | None:
        """The end-of-attempt inventory. A quarantine result, or None when no survivor was observed."""
        inv = sweep.inventory(self.store, h.attempt_id, self._scanner(), [Path(h.stage)])
        if inv.cls is None:
            return None
        return self._quarantine(h, inv.cls, inv.reasons, inv.evidence)

    # -- start and reconcile ----------------------------------------------------------------------
    def start(self, run_id: str, attempt_id: str, spec: JobSpec, stage: Path) -> Handle:
        """Dispatch an admitted attempt. Idempotent: an attempt past `reserved` is never started again."""
        h = self.handle(attempt_id)
        if self.store.get_attempt(attempt_id)["phase"] != "reserved":
            return h
        opts = h.job["orca"]
        try:
            if not h.task_id:
                brief = stage.parent / f"{stage.name}.task.md"  # outside the worker's folder
                brief.write_text(render_brief(spec, stage, attempt_id, h.request_id))
                res = self.cli.call("task-create", "--spec-file", str(brief), "--task-title", spec.job_type,
                                    "--run", opts["run"])
                h.task_id = _get(res, "taskId", "task.id", "id")
                if not h.task_id:
                    raise OrcaError("task-create reply has no task id")
                self._save(h)
            known = {w["dispatchId"] for w in self.inventory(opts["run"]) if w.get("taskId") == h.task_id}
            identity = self.runtime_identity(opts)
        except OrcaError as e:  # no worker-start was sent
            self._finish(h, "spawn_refused", ("failed", "spawn_refused", f"Orca refused the task ({e}). Nothing "
                         f"was dispatched; fix the cause, then {resume_hint(h.run_id)}."), dispatched=False)
            return h
        h.known_dispatches = sorted(known)
        if known:  # this attempt's own Task, never started by it, already has a dispatch
            self._quarantine(h, GAP, [f"unexpected_dispatch: the attempt's Task already lists {sorted(known)}"])
            return h
        args = ["worker-start", "--task", h.task_id, "--worktree", opts["worktree"], "--agent", opts["agent"]]
        args += (["--model", opts["model"]] if opts.get("model") else []) + ["--run", opts["run"]]
        args += ["--retry-request", h.request_id]
        h.job["start_args"] = args
        pid, now = os.getpid(), time.time()
        with self.store.tx() as c:  # the write-ahead record: `dispatching` is durable before worker-start
            if c.execute("SELECT phase FROM attempts WHERE id=?", (attempt_id,)).fetchone()["phase"] != "reserved":
                return h  # cancelled meanwhile
            argv = json.dumps(args)
            c.execute("INSERT INTO start_records VALUES(?,?,?,?,?,?,?,?)",
                      (attempt_id, h.request_id, argv, _sha(argv), json.dumps(identity, sort_keys=True),
                       h.task_id, h.predecessor, now))
            token = f"start:{uuid.uuid4().hex}"
            c.execute("INSERT OR REPLACE INTO recovery_claims VALUES(?,?,?,?,?)",
                      (attempt_id, token, pid, procs.start_time(pid), now))
            self.store.set_attempt(c, attempt_id, phase="dispatching", sup_pid=pid, sup_start=procs.start_time(pid),
                                   started_at=now, backend_handle=h.to_json())
        try:
            try:
                res = self.cli.call(*args, timeout=opts.get("start_timeout", 120))
            except ReplyLost as e:
                self._uncertain(h, str(e))
                return h
            except OrcaError as e:
                if e.code not in PRE_DISPATCH_CODES:  # it may have dispatched: reconcile by dispatch
                    self._uncertain(h, f"worker-start answered with an error that may follow a dispatch ({e})")
                    return h
                self._finish(h, "spawn_refused", ("failed", "spawn_refused", f"Orca refused the start ({e}). "
                             f"Nothing was dispatched; fix the cause, then {resume_hint(h.run_id)}."),
                             dispatched=False)
                return h
            dispatch = _get(res, "dispatchId", "dispatch.id")
            echoed = _get(res, "requestId", "request.id")
            if not dispatch:
                self._uncertain(h, "start reply has no dispatch id")
                return h
            if echoed and echoed != h.request_id:
                h.dispatch_id = dispatch
                self._quarantine(h, GAP, [f"conflicting_identity: the start reply names request {echoed}, "
                                          f"not {h.request_id}"])
                return h
            return self._adopt(h, dispatch)
        finally:
            self._release(attempt_id, token)

    def _adopt(self, h: Handle, dispatch: str) -> Handle:
        h.dispatch_id = dispatch
        with self.store.tx() as c:
            a = c.execute("SELECT phase, fence FROM attempts WHERE id=?", (h.attempt_id,)).fetchone()
            if a["phase"] not in ("dispatching", "uncertain"):
                return h
            self.store.set_attempt(c, h.attempt_id, phase="running", dispatch="dispatched", reason=None,
                                   backend_handle=h.to_json())
            r = c.execute("SELECT current_fence FROM runs WHERE id=?", (h.run_id,)).fetchone()
            if a["fence"] == r["current_fence"]:
                self.store.set_run(c, h.run_id, exec_status="running", reason=None, next_action=None)
        self._observe(h)
        return h

    def _expected_predecessor(self, h: Handle) -> str | None:
        seq = self.store.get_attempt(h.attempt_id)["seq"]
        prev = [a for a in self.store.attempts_for(h.run_id) if a["seq"] < seq and a["backend"] == "orca"]
        if not prev:
            return None
        ph = Handle.from_json(prev[-1]["backend_handle"])
        return ph.dispatch_id or ph.predecessor

    def _replay_certified(self, rec: dict) -> bool:
        """Replay only inside the configured (proven) window, measured from the persisted first send, and only
        against the same installation, profile and arguments."""
        window = self.home.replay_window()
        if window <= 0 or time.time() - rec["first_send_at"] > window:
            return False
        try:
            identity = self.runtime_identity(self.handle(rec["attempt_id"]).job["orca"])
        except OrcaError:
            return False
        return identity == rec["runtime"] and _sha(rec["argv_json"]) == rec["argv_sha256"]

    def _correlated(self, dispatch: str, rec: dict) -> bool:
        """The dispatch belongs to this attempt: it is a dispatch of the attempt's own Task (whose brief carries
        the attempt and request ids), it was not linked to any other dispatch, and any request id Orca shows for
        it is the stored one. Raises OrcaError when Orca cannot show it."""
        full = self.cli.call("worker-show", "--dispatch", dispatch, "--full")
        task = _get(full, "dispatch.taskId", "taskId", "worker.taskId")
        retry = _get(full, "dispatch.retryOfDispatchId", "retryOfDispatchId")
        rid = _get(full, "dispatch.requestId", "requestId")
        return task == rec["task_id"] and retry is None and rid in (None, rec["request_id"])

    def reconcile(self, attempt_id: str) -> str:
        """Settle an unconfirmed start. Returns adopted | quarantined | locked | <phase>.

        Recovery is serialized by the durable claim; a concurrent caller gets `locked` and changes nothing. A
        certified replay of the stored request is tried only inside the proven window; otherwise, or when the
        replay does not prove the dispatch, a complete inventory of the attempt's Task must show exactly one
        correlated dispatch. Zero, several or an incomplete inventory quarantines the attempt. No new request id
        is minted and no fresh start is sent."""
        a = self.store.get_attempt(attempt_id)
        h = Handle.from_json(a["backend_handle"])
        if h.dispatch_id or a["phase"] not in ("dispatching", "uncertain"):
            return a["phase"]
        token = self._claim(attempt_id, "reconcile")
        if token is None:
            return "locked"
        try:
            a = self.store.get_attempt(attempt_id)
            h = Handle.from_json(a["backend_handle"])
            if h.dispatch_id or a["phase"] not in ("dispatching", "uncertain"):
                return a["phase"]
            if a["phase"] == "dispatching":
                self._uncertain(h, "the starting command ended without recording a reply")
            rec = self.start_record(attempt_id)
            if rec is None:
                self._quarantine(h, GAP, ["missing_start_record: no write-ahead start record for the attempt"])
                return QUARANTINED
            if rec["predecessor"] != self._expected_predecessor(h):
                self._quarantine(h, GAP, [f"predecessor_changed: the start record names {rec['predecessor']}"])
                return QUARANTINED
            if self._replay_certified(rec):
                try:
                    res = self.cli.call(*rec["argv"], timeout=h.job["orca"].get("start_timeout", 120))
                    dispatch = _get(res, "dispatchId", "dispatch.id")
                    if dispatch and self._correlated(dispatch, rec):
                        self._adopt(h, dispatch)
                        return "adopted"
                except OrcaError:
                    pass  # not proven by the replay: reconcile by dispatch
            try:
                rows = [w for w in self.inventory(h.job["orca"]["run"]) if w.get("taskId") == rec["task_id"]]
                new = sorted({w["dispatchId"] for w in rows} - set(h.known_dispatches))
                matched = [d for d in new if self._correlated(d, rec)]
            except OrcaError as e:
                self._quarantine(h, GAP, [f"incomplete_dispatch_inventory: {e}"])
                return QUARANTINED
            if len(matched) != 1:
                what = "no dispatch" if not matched else f"several dispatches ({', '.join(matched)})"
                self._quarantine(h, GAP, [f"unresolved_dispatch: the Task's complete inventory shows {what} for "
                                          f"request {rec['request_id']}"])
                return QUARANTINED
            self._adopt(h, matched[0])
            return "adopted"
        finally:
            self._release(attempt_id, token)

    # -- collect and cancel -----------------------------------------------------------------------
    def collect(self, h: Handle) -> Path:
        return Path(h.stage) / "out"

    def _declared(self, spec: JobSpec) -> list[str]:
        return [*spec.outputs, *spec.workspace.seed_out]

    def _stage_copy(self, h: Handle, spec: JobSpec) -> tuple[Path, dict]:
        """A bounded, descriptor-relative copy of the attempt's out/ in a private folder."""
        folder = Path(h.stage)
        private = self.home.tmp / f"accept-{h.attempt_id}-{uuid.uuid4().hex[:8]}"
        try:
            files = staging.stage_out(folder.parent, PurePosixPath(folder.name) / "out", private / "out",
                                      self._declared(spec))
        except BaseException:
            shutil.rmtree(private, ignore_errors=True)
            raise
        return private, files

    def collect_run(self, run_id: str, dispatch: str | None = None) -> dict:
        res = self._collect(run_id, dispatch)
        return {**res, "containment": "unverified"}

    def _collect(self, run_id: str, dispatch: str | None) -> dict:
        atts = [a for a in self.store.attempts_for(run_id) if a["backend"] == "orca"]
        if not atts:
            raise KeyError(run_id)
        a = atts[-1]
        h = Handle.from_json(a["backend_handle"])
        unconfirmed = not h.dispatch_id and a["phase"] in ("reserved", "dispatching", "uncertain")
        if dispatch and dispatch != h.dispatch_id:
            if unconfirmed:
                return {"result": "refused", "why": f"the current attempt has no confirmed dispatch yet; run "
                        f"`malaclaw orca reconcile {run_id}` (or collect without --dispatch) first"}
            return {"result": "refused", "why": f"dispatch {dispatch} is not the current attempt's (stale fence)"}
        if a["phase"] == "ended":
            return {"result": "already_collected", "outcome": a["outcome"]}
        if a["phase"] == QUARANTINED:
            q = quarantine.get(self.store, a["id"])
            return {"result": QUARANTINED, "class": q["class"], "evidence_sha256": q["evidence_sha256"]}
        if a["phase"] == "reserved":
            if self.close_dead_reservation(a):
                return {"result": "spawn_lost", "next": resume_hint(run_id)}
            return {"result": "in_flight"}
        if unconfirmed:
            r = self.reconcile(a["id"])
            if r == QUARANTINED:
                q = quarantine.get(self.store, a["id"])
                return {"result": QUARANTINED, "class": q["class"], "evidence_sha256": q["evidence_sha256"]}
            if r != "adopted":
                return {"result": r}
            a, h = self.store.get_attempt(a["id"]), self.handle(a["id"])
        if a["phase"] != "running":
            return {"result": a["phase"]}
        sweep.poll(self.store, h.attempt_id, self._scanner(), Path(h.stage))
        try:
            obs = self.inspect(h)
        except OrcaError as e:
            return {"result": "unknown", "why": str(e)}
        if obs.usage_limit:
            return self._stop_and_end(h, "provider_quota", ("blocked", "provider_quota", "Provider usage limit "
                                      f"reached. Partial files saved; later, {resume_hint(run_id)}."),
                                      bump_fence=True)
        if obs.state == "lost":
            return self._quarantine(h, GAP, [f"worker_lost: Orca reports the worker {obs.liveness or 'lost'}"])
        if obs.state in ("pending", "running", "unknown"):
            if time.time() > a["deadline_at"]:
                return self._stop_and_end(h, "timeout", ("interrupted", "timeout", "The soft wall-clock limit "
                                          "passed; the dispatch was stopped and partial files saved. To continue, "
                                          f"{resume_hint(run_id)}."))
            return {"result": obs.state}
        if obs.liveness != "exited":  # after worker_done Orca keeps the agent until it releases the terminal
            return {"result": "awaiting_exit", "state": obs.state}
        q = self._inventory(h)
        if q:
            return q
        if obs.state == "reported_failed":
            self._publish_partial(h)
            self._finish(h, "worker_failed", ("failed", "worker_failed", f"The worker reported failure "
                         f"({obs.detail or 'no detail'}). Partial files saved; to retry, {resume_hint(run_id)}."))
            return {"result": "failed"}
        spec = JobSpec.from_json(self.store.get_run(run_id)["spec_json"])
        c = h.job["contract"]
        try:
            private, _files = self._stage_copy(h, spec)
        except (artifacts.UnsafeArtifact, OSError) as e:
            self._finish(h, "unsafe_output", ("failed", "unsafe_output", f"The output is unsafe to publish ({e})."))
            return {"result": "unsafe_output"}
        try:
            v = accept(self.store, self.home, run_id, a["id"], a["fence"], Path(h.stage), spec,
                       Contract.load(c["validators"], c["checks"], Path("/")), guard=h.job["guard"],
                       staged=private, binding={"dispatch_id": h.dispatch_id, "request_id": h.request_id})
        except artifacts.StaleFence as e:
            return {"result": "refused", "why": str(e)}
        except artifacts.UnsafeArtifact as e:
            self._finish(h, "unsafe_output", ("failed", "unsafe_output", f"The output is unsafe to publish ({e})."))
            return {"result": "unsafe_output"}
        finally:
            shutil.rmtree(private, ignore_errors=True)
        self._finish(h, v.outcome, v.run_status)
        result = {"result": v.outcome, "problems": v.problems, "sha": v.sha}
        return {**result, "delivery": v.delivery} if v.delivery else result

    def _publish_partial(self, h: Handle) -> None:
        """Publish what the attempt left in out/, from a staged copy, while the fence and quarantine allow it."""
        try:
            spec = JobSpec.from_json(self.store.get_run(h.run_id)["spec_json"])
            private, files = self._stage_copy(h, spec)
        except (artifacts.UnsafeArtifact, OSError):
            return
        try:
            if files:
                a = self.store.get_attempt(h.attempt_id)
                artifacts.publish(self.store, self.home, h.run_id, h.attempt_id, private / "out", "partial",
                                  fence=a["fence"])
        except (artifacts.StaleFence, artifacts.UnsafeArtifact, OSError):
            pass
        finally:
            shutil.rmtree(private, ignore_errors=True)

    def _stop_and_end(self, h: Handle, outcome: str, run_status: tuple, bump_fence: bool = False) -> dict:
        if self._stop(h) != "stopped":
            return self._quarantine(h, GAP, ["stop_unconfirmed: worker-stop could not confirm the stop"])
        q = self._inventory(h)
        if q:
            return q
        self._publish_partial(h)
        self._finish(h, outcome, run_status, bump_fence=bump_fence)
        return {"result": outcome}

    def _stop(self, h: Handle) -> CancelResult:
        """The only way MalaClaw stops a worker: Orca's worker-stop. MalaClaw never signals a worker process."""
        try:
            res = self.cli.call("worker-stop", "--dispatch", h.dispatch_id)
        except OrcaError:
            return "unknown"
        return "unknown" if "stop_unknown" in json.dumps(res) else "stopped"

    def cancel(self, h: Handle) -> CancelResult:
        try:
            obs = self.inspect(h)
            if obs.state in ("reported_ok", "reported_failed") and obs.liveness == "exited":
                return "already_ended"
        except OrcaError:
            pass
        return self._stop(h)

    def cancel_run(self, run_id: str) -> str:
        a = self.store.live_attempt(run_id)
        if a is None:
            return "nothing_to_cancel"
        h = Handle.from_json(a["backend_handle"])
        if a["phase"] == "reserved":
            self._finish(h, "cancelled", ("cancelled", "cancelled", "Cancelled before dispatch."), dispatched=False)
            return "cancelled"
        if a["phase"] == QUARANTINED:
            return f"quarantined: nothing to stop; see `malaclaw quarantine show {a['id']}`"
        if a["phase"] == "dispatching" and not h.dispatch_id:
            if procs.alive(a["sup_pid"], a["sup_start"]):
                return "start_in_flight: nothing changed; cancel again once `malaclaw orca start` returns"
            self._uncertain(h, "cancel found a start that never recorded its reply")
            return "uncertain"
        if a["phase"] == "uncertain" or not h.dispatch_id:
            return "uncertain"
        res = self.cancel(h)
        if res == "already_ended":
            return "already_ended"
        if res == "stopped":
            if self._inventory(h):
                return QUARANTINED
            self._publish_partial(h)
            self._finish(h, "cancelled", ("cancelled", "cancelled", "Cancelled; partial files saved."))
            return "cancelled"
        self._quarantine(h, GAP, ["stop_unconfirmed: worker-stop could not confirm the stop"])
        return QUARANTINED

    def close_dead_reservation(self, a: dict) -> bool:
        """A `reserved` attempt whose starting command is gone never sent worker-start: end it as not
        dispatched so an explicit resume can start again."""
        if a["phase"] != "reserved" or procs.alive(a["sup_pid"], a["sup_start"]):
            return False
        return self._finish(Handle.from_json(a["backend_handle"]), "spawn_lost", (
            "interrupted", "spawn_lost", f"The start command ended before any worker-start; nothing was "
            f"dispatched. To start it, {resume_hint(a['run_id'])}."), dispatched=False)

    def pending(self) -> list[dict]:
        with self.store.read() as c:
            rows = c.execute("SELECT * FROM attempts WHERE backend='orca' AND phase!='ended' ORDER BY reserved_at")
            return [{"run": a["run_id"], "attempt": a["id"], "phase": a["phase"],
                     "dispatch": json.loads(a["backend_handle"]).get("dispatch_id"),
                     "overdue": bool(a["deadline_at"] and time.time() > a["deadline_at"])} for a in rows]


def live_attempts(c) -> int:
    """Orca attempts that are not ended, across every run: reserved, dispatching, uncertain, running and
    quarantined ones all count."""
    return c.execute("SELECT COUNT(*) FROM attempts WHERE backend='orca' AND phase!='ended'").fetchone()[0]


def start_job(store: Store, home: Home, job: dict, base: Path, *, cli: OrcaCLI | None = None,
              resume_run: str | None = None, fallback_agent: str | None = None,
              scanner: sweep.Scanner | None = None) -> dict:
    """Admit, preflight, stage and dispatch one job. `job` holds `spec`, `orca` and `contract`.

    Each attempt gets its own Task and a fresh folder, `stages/<run>/attempt-<n>-<request id>/`, created with mode
    0700 by an exclusive mkdir. A resume seeds the new folder from the newest verified snapshot in the store and
    never reuses an earlier attempt's folder. At most LIVE_ATTEMPT_LIMIT Orca attempts are live at once, across
    runs and restarts; quarantined attempts count."""
    backend = OrcaBackend(store, home, cli, scanner)
    predecessor = None
    if resume_run:
        run = store.get_run(resume_run)
        if run is None:
            raise NotResumable(f"no such run {resume_run}")
        live = store.live_attempt(resume_run)
        if live and backend.close_dead_reservation(live):
            live, run = None, store.get_run(resume_run)
        if live:  # an uncertain, running or quarantined attempt blocks any new start before Orca is asked
            raise AlreadyActive(live["id"])
        if not (is_resumable(run) or (run["exec_status"], run["reason"]) == ("blocked", "validator_blocked")):
            raise NotResumable(f"run {resume_run} is {run['exec_status']}/{run['reason']}")
        prev = [a for a in store.attempts_for(resume_run) if a["backend"] == "orca"]
        if not prev:
            raise NotResumable(f"run {resume_run} has no Orca attempt")
        ph = Handle.from_json(prev[-1]["backend_handle"])
        job = ph.job
        job.pop("start_args", None)
        predecessor = ph.dispatch_id or ph.predecessor
        if fallback_agent:
            job["orca"]["agent"] = _option("agent", fallback_agent)
        spec = JobSpec.from_json(run["spec_json"])
    else:
        spec = JobSpec.from_json(json.dumps(job["spec"]))
        _option("job_type", spec.job_type)
        for key in ("run", "worktree", "agent") + (("model",) if job["orca"].get("model") else ()):
            _option(key, job["orca"].get(key))
        v = dict(job["contract"]["validators"])
        v["directory"] = str((base / v["directory"]).resolve())
        job["contract"]["validators"] = v
        Contract.load(v, job["contract"]["checks"], Path("/"))  # refuse a bad contract before dispatch
    with store.read() as c:
        if live_attempts(c) >= LIVE_ATTEMPT_LIMIT:
            raise Refused(f"another Orca attempt is live or quarantined; at most {LIVE_ATTEMPT_LIMIT} at a time")
        held = c.execute("SELECT COUNT(*) FROM attempts WHERE backend='orca' AND phase=?",
                         (QUARANTINED,)).fetchone()[0]
    try:
        active = backend.active_count()
    except OrcaError as e:
        raise Refused(f"cannot check the worker cap: {e}") from e
    cap = job.get("orca", {}).get("cap", home.max_workers())
    if active + held >= cap:
        raise Refused(f"{active} active Orca workers and {held} quarantined attempts, at or above the cap of {cap}")
    t, pid = time.time(), os.getpid()
    with store.tx() as c:
        if live_attempts(c) >= LIVE_ATTEMPT_LIMIT:  # checked again under the write lock
            raise Refused(f"another Orca attempt is live or quarantined; at most {LIVE_ATTEMPT_LIMIT} at a time")
        if resume_run:
            run_id = resume_run
        else:
            for row in c.execute("SELECT id FROM runs WHERE job_type=? AND input_hash=? AND spec_hash=? AND "
                                 "exec_status='completed' ORDER BY created_at DESC",
                                 (spec.job_type, spec.input_hash(), spec.spec_hash())).fetchall():
                sha = artifacts.latest(store, row["id"], ("complete",))
                if spec.reuse and sha and artifacts.verify(home, sha):
                    return {"run": row["id"], "attempt": None, "result": "reused", "containment": "unverified"}
            run_id = new_id("run")
            c.execute("INSERT INTO runs(id, app, job_type, input_hash, spec_hash, spec_json, exec_status,"
                      " created_at, updated_at) VALUES(?,?,?,?,?,?,?,?,?)",
                      (run_id, spec.app, spec.job_type, spec.input_hash(), spec.spec_hash(), spec.to_json(),
                       "queued", t, t))
        fence = c.execute("SELECT current_fence FROM runs WHERE id=?", (run_id,)).fetchone()[0] + 1
        seq = c.execute("SELECT COUNT(*) FROM attempts WHERE run_id=?", (run_id,)).fetchone()[0] + 1
        attempt_id, request_id = new_id("att"), str(uuid.uuid4())
        stage = home.root / "stages" / run_id / f"attempt-{seq}-{request_id}"
        h = Handle(run_id, attempt_id, predecessor=predecessor, request_id=request_id, stage=str(stage), job=job)
        c.execute("INSERT INTO attempts(id, run_id, seq, fence, phase, dispatch, deadline_at, adapter_id,"
                  " reserved_at, updated_at, backend, backend_handle, sup_pid, sup_start)"
                  " VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                  (attempt_id, run_id, seq, fence, "reserved", "none", t + spec.limits.wall_seconds, "orca",
                   t, t, "orca", h.to_json(), pid, procs.start_time(pid)))
        store.set_run(c, run_id, current_fence=fence, exec_status="running", reason=None, next_action=None)
    seed = artifacts.latest(store, run_id, ("partial", "rejected", "complete")) if resume_run else None
    if seed and not artifacts.verify(home, seed):
        backend._finish(h, "preparation_failed", ("failed", "preparation_failed", f"Snapshot {seed} fails its "
                        "hash check; inspect it before resuming."), dispatched=False)
        return {"run": run_id, "attempt": attempt_id, "result": "preparation_failed", "containment": "unverified"}
    try:
        stage.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        os.mkdir(stage, 0o700)  # exclusive: an existing folder is never reused
        prepare_workdir(home, attempt_id, spec, seed_dir=artifacts.artifact_path(home, seed) if seed else None,
                        workdir=stage)
    except (OSError, ValueError) as e:
        backend._finish(h, "preparation_failed", ("failed", "preparation_failed", f"The attempt folder could not "
                        f"be prepared ({e}); nothing ran."), dispatched=False)
        return {"run": run_id, "attempt": attempt_id, "result": "preparation_failed", "containment": "unverified"}
    h.job["guard"] = json.loads((stage / GUARD_FILE).read_text())  # baseline kept where the worker cannot write
    with store.tx() as c:
        store.set_attempt(c, attempt_id, workdir=str(stage), backend_handle=h.to_json())
    h = backend.start(run_id, attempt_id, spec, stage)
    a = store.get_attempt(attempt_id)
    return {"run": run_id, "attempt": attempt_id, "result": a["phase"], "dispatch": h.dispatch_id,
            "containment": "unverified"}
