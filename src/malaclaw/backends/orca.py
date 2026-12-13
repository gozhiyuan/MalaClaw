"""Optional Orca backend: Orca owns sessions and dispatch, MalaClaw owns staging and acceptance.

Before any `worker-start` the attempt durably records the Orca Task, the dispatches already known for it
and, for a fallback, the expected predecessor. A lost or unparseable start reply makes the attempt
`uncertain`; it is reconciled only from a complete `worker-list --run` inventory (never by a fresh start).
The wall limit is soft here: `collect` stops a dispatch past its deadline when it runs.
"""

from __future__ import annotations

import json
import os
import re
import shutil
import stat
import subprocess
import time
from pathlib import Path

from .. import artifacts, procs
from ..accept import Contract, accept
from ..adapters.claude_code import QUOTA_RE
from ..home import Home
from ..jobs import (GUARD_FILE, UNKNOWN_ROWS, AlreadyActive, JobSpec, NotResumable, is_resumable, prepare_workdir)
from ..store import Store, new_id
from .base import CancelResult, Handle, Observation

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


# A start that reached worker-start but whose dispatch Orca does not list may still be starting.
UNSEEN_START = ("the previous attempt sent worker-start, but Orca lists no dispatch of it yet, so a worker may "
                "still appear; a resume waits until that dispatch is visible and then links to it with --retry-of")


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


def render_brief(spec: JobSpec, stage: Path) -> str:
    outputs = "\n".join(f"- {o}" for o in spec.outputs) or "- (none declared)"
    return (f"{spec.prompt}\n\n---\nMALACLAW-STAGE: {stage}\n"
            f"Work in the stage directory above. Its inputs are read-only.\n"
            f"Write every output file under {stage}/out/ and nowhere else.\n"
            f"Required outputs, relative to out/:\n{outputs}\n"
            "When you are done, finish with worker_done.\n")


class OrcaBackend:
    id = "orca"

    def __init__(self, store: Store, home: Home, cli: OrcaCLI | None = None):
        self.store, self.home, self.cli = store, home, cli or OrcaCLI()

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

    def _finish(self, h: Handle, outcome: str, run_status: tuple, *, phase: str = "ended",
                dispatched: bool = True, bump_fence: bool = False) -> bool:
        """End (or park as uncertain) an attempt; the run follows only if the attempt is still current."""
        status, reason, nxt = run_status
        with self.store.tx() as c:
            a = c.execute("SELECT phase, fence FROM attempts WHERE id=?", (h.attempt_id,)).fetchone()
            if a["phase"] == "ended":
                return False
            rows = UNKNOWN_ROWS if dispatched else [("invocations", 0, True)]
            for kind, value, known in rows:
                self.store.add_usage(c, h.attempt_id, kind, value, known)
            fields = dict(phase=phase, outcome=outcome, reason=reason, backend_handle=h.to_json(),
                          dispatch=("dispatched" if dispatched else "known_not_dispatched")
                          if phase == "ended" else "uncertain")
            if phase == "ended":
                fields["ended_at"] = time.time()
            self.store.set_attempt(c, h.attempt_id, **fields)
            r = c.execute("SELECT current_fence FROM runs WHERE id=?", (h.run_id,)).fetchone()
            if a["fence"] == r["current_fence"]:
                self.store.set_run(c, h.run_id, exec_status=status, reason=reason, next_action=nxt)
                if bump_fence:  # nothing from this dispatch may publish again
                    self.store.set_run(c, h.run_id, current_fence=r["current_fence"] + 1)
        return True

    def _uncertain(self, h: Handle, why: str, reason: str = "dispatch_uncertain") -> None:
        nxt = (f"The Orca dispatch of attempt {h.attempt_id} is not confirmed ({why}). Run `malaclaw orca collect "
               f"{h.run_id}` to reconcile by dispatch. Once Orca shows its dispatch exited, `malaclaw settle "
               f"{h.attempt_id} --by NAME`, then {resume_hint(h.run_id)} links to it with --retry-of. While Orca "
               "lists no dispatch of it, no new start or fallback is allowed, even after settle.")
        with self.store.tx() as c:
            a = c.execute("SELECT fence FROM attempts WHERE id=?", (h.attempt_id,)).fetchone()
            self.store.set_attempt(c, h.attempt_id, phase="uncertain", dispatch="uncertain", reason=reason,
                                   backend_handle=h.to_json())
            r = c.execute("SELECT current_fence FROM runs WHERE id=?", (h.run_id,)).fetchone()
            if a["fence"] == r["current_fence"]:
                self.store.set_run(c, h.run_id, exec_status="interrupted", reason=reason, next_action=nxt)

    def _publish_partial(self, h: Handle) -> None:
        out = Path(h.stage) / "out"
        if not out.is_symlink() and out.is_dir() and any(p.is_file() for p in out.rglob("*")):
            try:
                a = self.store.get_attempt(h.attempt_id)
                artifacts.publish(self.store, self.home, h.run_id, h.attempt_id, out, "partial", fence=a["fence"])
            except (artifacts.StaleFence, artifacts.UnsafeArtifact, OSError):
                pass

    # -- start and reconcile ----------------------------------------------------------------------
    def start(self, run_id: str, attempt_id: str, spec: JobSpec, stage: Path) -> Handle:
        """Dispatch an admitted attempt. Idempotent: an attempt past `reserved` is never started again."""
        h = self.handle(attempt_id)
        if self.store.get_attempt(attempt_id)["phase"] != "reserved":
            return h
        opts = h.job["orca"]
        try:
            if not h.task_id:
                brief = stage / "brief.md"
                brief.write_text(render_brief(spec, stage))
                res = self.cli.call("task-create", "--spec-file", str(brief), "--task-title", spec.job_type,
                                    "--run", opts["run"])
                h.task_id = _get(res, "taskId", "task.id", "id")
                if not h.task_id:
                    raise OrcaError("task-create reply has no task id")
                self._save(h)
            known = {w["dispatchId"] for w in self.inventory(opts["run"]) if w.get("taskId") == h.task_id}
        except OrcaError as e:  # no worker-start was sent
            self._finish(h, "spawn_refused", ("failed", "spawn_refused", f"Orca refused the task ({e}). Nothing "
                         f"was dispatched; fix the cause, then {resume_hint(h.run_id)}."), dispatched=False)
            return h
        h.known_dispatches = sorted(known | set(h.known_dispatches) | ({h.predecessor} if h.predecessor else set()))
        args = ["worker-start", "--task", h.task_id, "--worktree", opts["worktree"], "--agent", opts["agent"]]
        args += (["--model", opts["model"]] if opts.get("model") else []) + ["--run", opts["run"]]
        args += ["--retry-of", h.predecessor] if h.predecessor else []
        h.job["start_args"] = args
        pid = os.getpid()
        with self.store.tx() as c:  # `starting` is durable before worker-start, so `reserved` proves no start
            if c.execute("SELECT phase FROM attempts WHERE id=?", (attempt_id,)).fetchone()["phase"] != "reserved":
                return h  # cancelled meanwhile
            self.store.set_attempt(c, attempt_id, phase="starting", sup_pid=pid, sup_start=procs.start_time(pid),
                                   started_at=time.time(), backend_handle=h.to_json())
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
                         f"Nothing was dispatched; fix the cause, then {resume_hint(h.run_id)}."), dispatched=False)
            return h
        dispatch = _get(res, "dispatchId", "dispatch.id")
        if not dispatch:
            self._uncertain(h, "start reply has no dispatch id")
            return h
        return self._adopt(h, dispatch, _get(res, "requestId", "request.id"))

    def _adopt(self, h: Handle, dispatch: str, request_id: str | None = None) -> Handle:
        h.dispatch_id, h.request_id = dispatch, request_id or h.request_id
        with self.store.tx() as c:
            a = c.execute("SELECT phase, fence FROM attempts WHERE id=?", (h.attempt_id,)).fetchone()
            if a["phase"] == "ended":
                return h
            self.store.set_attempt(c, h.attempt_id, phase="running", dispatch="dispatched", reason=None,
                                   backend_handle=h.to_json())
            r = c.execute("SELECT current_fence FROM runs WHERE id=?", (h.run_id,)).fetchone()
            if a["fence"] == r["current_fence"]:
                self.store.set_run(c, h.run_id, exec_status="running", reason=None, next_action=None)
        return h

    def reconcile(self, attempt_id: str, request_id: str | None = None) -> str:
        """Settle an unconfirmed start by dispatch only. Returns adopted | uncertain | in_flight | <phase>."""
        a = self.store.get_attempt(attempt_id)
        h = Handle.from_json(a["backend_handle"])
        if h.dispatch_id or a["phase"] not in ("starting", "uncertain"):
            return a["phase"]
        if a["phase"] == "starting":
            if procs.alive(a["sup_pid"], a["sup_start"]):
                return "in_flight"
            self._uncertain(h, "the starting command ended without recording a reply")
        if request_id:
            h.request_id = request_id
            self._save(h)
        try:
            if h.request_id:  # replay returns the original dispatch without starting a second worker
                res = self.cli.call(*h.job["start_args"], "--retry-request", h.request_id)
                dispatch = _get(res, "dispatchId", "dispatch.id")
                return "adopted" if dispatch and self._adopt(h, dispatch) else "uncertain"
            run = h.job["orca"]["run"]
            new = sorted({w["dispatchId"] for w in self.inventory(run) if w.get("taskId") == h.task_id}
                         - set(h.known_dispatches))
            if len(new) != 1:
                return "uncertain"
            if h.predecessor:
                full = self.cli.call("worker-show", "--dispatch", new[0], "--full")
                if _get(full, "dispatch.retryOfDispatchId", "retryOfDispatchId") != h.predecessor:
                    return "uncertain"
        except OrcaError:
            return "uncertain"
        self._adopt(h, new[0])
        return "adopted"

    # -- collect and cancel -----------------------------------------------------------------------
    def collect(self, h: Handle) -> Path:
        return Path(h.stage) / "out"

    def collect_run(self, run_id: str, dispatch: str | None = None) -> dict:
        atts = [a for a in self.store.attempts_for(run_id) if a["backend"] == "orca"]
        if not atts:
            raise KeyError(run_id)
        a = atts[-1]
        h = Handle.from_json(a["backend_handle"])
        unconfirmed = not h.dispatch_id and a["phase"] in ("reserved", "starting", "uncertain")
        if dispatch and dispatch != h.dispatch_id:
            if unconfirmed:
                return {"result": "refused", "why": f"the current attempt has no confirmed dispatch yet; run "
                        f"`malaclaw orca reconcile {run_id}` (or collect without --dispatch) first"}
            return {"result": "refused", "why": f"dispatch {dispatch} is not the current attempt's (stale fence)"}
        if a["phase"] == "ended":
            return {"result": "already_collected", "outcome": a["outcome"]}
        if a["phase"] == "reserved":
            if self.close_dead_reservation(a):
                return {"result": "spawn_lost", "next": resume_hint(run_id)}
            return {"result": "in_flight"}
        if not h.dispatch_id and a["phase"] in ("starting", "uncertain"):
            r = self.reconcile(a["id"])
            if r != "adopted":
                return {"result": r}
            a, h = self.store.get_attempt(a["id"]), self.handle(a["id"])
        if a["phase"] != "running":
            return {"result": a["phase"]}
        try:
            obs = self.inspect(h)
        except OrcaError as e:
            return {"result": "unknown", "why": str(e)}
        if obs.usage_limit:
            return self._stop_and_end(h, "provider_quota", ("blocked", "provider_quota", "Provider usage limit "
                                      f"reached. Partial files saved; later, {resume_hint(run_id)}."),
                                      bump_fence=True)
        if obs.state == "lost":
            self._uncertain(h, f"worker {obs.liveness or 'lost'}", reason="worker_uncertain")
            return {"result": "uncertain"}
        if obs.state in ("pending", "running", "unknown"):
            if time.time() > a["deadline_at"]:
                return self._stop_and_end(h, "timeout", ("interrupted", "timeout", "The soft wall-clock limit "
                                          "passed; the dispatch was stopped and partial files saved. To continue, "
                                          f"{resume_hint(run_id)}."))
            return {"result": obs.state}
        if obs.state == "reported_failed":
            self._publish_partial(h)
            self._finish(h, "worker_failed", ("failed", "worker_failed", f"The worker reported failure "
                         f"({obs.detail or 'no detail'}). Partial files saved; to retry, {resume_hint(run_id)}."))
            return {"result": "failed"}
        spec = JobSpec.from_json(self.store.get_run(run_id)["spec_json"])
        c = h.job["contract"]
        try:
            v = accept(self.store, self.home, run_id, a["id"], a["fence"], Path(h.stage), spec,
                       Contract.load(c["validators"], c["checks"], Path("/")), guard=h.job["guard"])
        except artifacts.StaleFence as e:
            return {"result": "refused", "why": str(e)}
        except artifacts.UnsafeArtifact as e:
            self._finish(h, "unsafe_output", ("failed", "unsafe_output", f"The output is unsafe to publish ({e})."))
            return {"result": "unsafe_output"}
        self._finish(h, v.outcome, v.run_status)
        result = {"result": v.outcome, "problems": v.problems, "sha": v.sha}
        return {**result, "delivery": v.delivery} if v.delivery else result

    def _stop_and_end(self, h: Handle, outcome: str, run_status: tuple, bump_fence: bool = False) -> dict:
        stopped = self._stop(h) == "stopped"
        if not stopped:
            try:
                self.cli.call("worker-abandon", "--dispatch", h.dispatch_id)
            except OrcaError:
                pass
        self._publish_partial(h)
        self._finish(h, outcome, run_status, phase="ended" if stopped else "uncertain", bump_fence=bump_fence)
        return {"result": outcome if stopped else "uncertain"}

    def _stop(self, h: Handle) -> CancelResult:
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
        if a["phase"] == "starting" and not h.dispatch_id:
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
            self._publish_partial(h)
            self._finish(h, "cancelled", ("cancelled", "cancelled", "Cancelled; partial files saved."))
            return "cancelled"
        self._uncertain(h, "worker-stop could not confirm the stop", reason="worker_uncertain")
        return "uncertain"

    def close_dead_reservation(self, a: dict) -> bool:
        """A `reserved` attempt whose starting command is gone never sent worker-start: end it as not
        dispatched so an explicit resume can start the same Task."""
        if a["phase"] != "reserved" or procs.alive(a["sup_pid"], a["sup_start"]):
            return False
        return self._finish(Handle.from_json(a["backend_handle"]), "spawn_lost", (
            "interrupted", "spawn_lost", f"The start command ended before any worker-start; nothing was "
            f"dispatched. To start it, {resume_hint(a['run_id'])}."), dispatched=False)

    def predecessor_for_resume(self, prev: Handle, prev_dispatch: str) -> str | None:
        """The dispatch a resume must link to with --retry-of, or None for a fresh first start of the Task.

        The Task's stage is shared by its attempts, so a complete inventory must show every earlier dispatch
        of the Task exited. Without a confirmed dispatch, the previous attempt may only be passed over when it
        provably never sent worker-start (`prev_dispatch` is known_not_dispatched); one that reached `starting`
        may have a dispatch Orca does not show yet, so it stays unresumable until that dispatch is visible."""
        if not prev.task_id:
            return None  # task-create never answered, so no worker-start was ever sent
        try:
            rows = [w for w in self.inventory(prev.job["orca"]["run"]) if w.get("taskId") == prev.task_id]
        except OrcaError as e:
            raise NotResumable(f"cannot list the Task's dispatches ({e}); try again later") from e
        running = sorted(w["dispatchId"] for w in rows if w.get("liveness") != "exited")
        if running:
            raise NotResumable(f"dispatch(es) {', '.join(running)} of this Task may still be running and share its "
                               "stage; stop them in Orca first")
        if prev.dispatch_id:
            return prev.dispatch_id
        new = {w["dispatchId"] for w in rows} - self._accounted(prev)
        if len(new) > 1:
            raise NotResumable(f"the Task has several unconfirmed dispatches ({', '.join(sorted(new))}); "
                               "settle them in Orca first")
        if new:  # the settled, unconfirmed start: retry it explicitly
            return new.pop()
        if prev_dispatch == "known_not_dispatched":
            return prev.predecessor  # nothing was sent (None: a fresh first start of the Task)
        raise NotResumable(UNSEEN_START)

    def _accounted(self, prev: Handle) -> set[str]:
        """Every dispatch an earlier attempt of the run confirmed, knew of, or linked to."""
        seen = set(prev.known_dispatches) | {d for d in (prev.dispatch_id, prev.predecessor) if d}
        for a in self.store.attempts_for(prev.run_id):
            if a["backend"] == "orca" and a["backend_handle"]:
                h = Handle.from_json(a["backend_handle"])
                seen |= set(h.known_dispatches) | {d for d in (h.dispatch_id, h.predecessor) if d}
        return seen

    def pending(self) -> list[dict]:
        with self.store.read() as c:
            rows = c.execute("SELECT * FROM attempts WHERE backend='orca' AND phase!='ended' ORDER BY reserved_at")
            return [{"run": a["run_id"], "attempt": a["id"], "phase": a["phase"],
                     "dispatch": json.loads(a["backend_handle"]).get("dispatch_id"),
                     "overdue": bool(a["deadline_at"] and time.time() > a["deadline_at"])} for a in rows]


def start_job(store: Store, home: Home, job: dict, base: Path, *, cli: OrcaCLI | None = None,
              resume_run: str | None = None, fallback_agent: str | None = None) -> dict:
    """Admit, preflight, stage and dispatch one job. `job` holds `spec`, `orca` and `contract`.

    A resume keeps the Task, so the Task's brief keeps naming the same stage: the stage directory is reused
    and re-seeded from the newest verified snapshot, and that is the directory collect accepts."""
    backend = OrcaBackend(store, home, cli)
    predecessor = task_id = stage = prev_id = None
    known: list[str] = []
    if resume_run:
        run = store.get_run(resume_run)
        if run is None:
            raise NotResumable(f"no such run {resume_run}")
        live = store.live_attempt(resume_run)
        if live and backend.close_dead_reservation(live):
            live, run = None, store.get_run(resume_run)
        if live:  # an uncertain or running attempt blocks any new start before Orca is even asked
            raise AlreadyActive(live["id"])
        if not (is_resumable(run) or (run["exec_status"], run["reason"]) == ("blocked", "validator_blocked")):
            raise NotResumable(f"run {resume_run} is {run['exec_status']}/{run['reason']}")
        prev = [a for a in store.attempts_for(resume_run) if a["backend"] == "orca"]
        if not prev:
            raise NotResumable(f"run {resume_run} has no Orca attempt")
        prev_id, ph = prev[-1]["id"], Handle.from_json(prev[-1]["backend_handle"])
        job, task_id = ph.job, ph.task_id
        predecessor = backend.predecessor_for_resume(ph, prev[-1]["dispatch"])
        known = sorted(backend._accounted(ph))  # kept even if the next start fails before listing
        stage = Path(ph.stage) if task_id else None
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
    try:
        active = backend.active_count()
    except OrcaError as e:
        raise Refused(f"cannot check the worker cap: {e}") from e
    cap = job.get("orca", {}).get("cap", home.max_workers())
    if active >= cap:
        raise Refused(f"{active} active Orca workers, at or above the cap of {cap}")
    t, pid = time.time(), os.getpid()
    with store.tx() as c:
        if resume_run:
            live = c.execute("SELECT id FROM attempts WHERE run_id=? AND phase!='ended'", (resume_run,)).fetchone()
            if live:
                raise AlreadyActive(live["id"])
            run_id = resume_run
        else:
            for row in c.execute("SELECT id FROM runs WHERE job_type=? AND input_hash=? AND spec_hash=? AND "
                                 "exec_status='completed' ORDER BY created_at DESC",
                                 (spec.job_type, spec.input_hash(), spec.spec_hash())).fetchall():
                sha = artifacts.latest(store, row["id"], ("complete",))
                if spec.reuse and sha and artifacts.verify(home, sha):
                    return {"run": row["id"], "attempt": None, "result": "reused"}
            run_id = new_id("run")
            c.execute("INSERT INTO runs(id, app, job_type, input_hash, spec_hash, spec_json, exec_status,"
                      " created_at, updated_at) VALUES(?,?,?,?,?,?,?,?,?)",
                      (run_id, spec.app, spec.job_type, spec.input_hash(), spec.spec_hash(), spec.to_json(),
                       "queued", t, t))
        fence = c.execute("SELECT current_fence FROM runs WHERE id=?", (run_id,)).fetchone()[0] + 1
        seq = c.execute("SELECT COUNT(*) FROM attempts WHERE run_id=?", (run_id,)).fetchone()[0] + 1
        attempt_id = new_id("att")
        stage = stage or home.root / "stages" / run_id / attempt_id
        h = Handle(run_id, attempt_id, task_id=task_id, predecessor=predecessor, stage=str(stage), job=job,
                   known_dispatches=known)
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
        return {"run": run_id, "attempt": attempt_id, "result": "preparation_failed"}
    try:
        if stage.exists() or stage.is_symlink():  # the previous attempt of this Task is ended and fenced
            # Keep what it left: move it aside next to the stage, under $MALACLAW_HOME, and record where.
            aside = stage.with_name(f"{stage.name}.prev-{prev_id}")
            if aside.exists() or aside.is_symlink():
                _clear(aside)
            stage.rename(aside)
            h.job["prev_stage"] = str(aside)
            with store.tx() as c:
                store.set_attempt(c, prev_id, workdir=str(aside))
        prepare_workdir(home, attempt_id, spec, seed_dir=artifacts.artifact_path(home, seed) if seed else None,
                        workdir=stage)
    except (OSError, ValueError) as e:
        backend._finish(h, "preparation_failed", ("failed", "preparation_failed", f"The stage could not be "
                        f"prepared ({e}); nothing ran."), dispatched=False)
        return {"run": run_id, "attempt": attempt_id, "result": "preparation_failed"}
    h.job["guard"] = json.loads((stage / GUARD_FILE).read_text())  # baseline kept where the worker cannot write
    with store.tx() as c:
        store.set_attempt(c, attempt_id, workdir=str(stage), backend_handle=h.to_json())
    h = backend.start(run_id, attempt_id, spec, stage)
    a = store.get_attempt(attempt_id)
    return {"run": run_id, "attempt": attempt_id, "result": a["phase"], "dispatch": h.dispatch_id}
