"""Detached per-attempt supervisor: `python -m malaclaw.supervise <attempt_id>`.

It owns the attempt from handshake to `phase='ended'`: spawns the worker in its own process group,
enforces the deadline and cancellation, snapshots partial output, records usage, validates, publishes.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import time
import traceback
from pathlib import Path

from . import artifacts, procs
from .home import get_home
from .jobs import (DIAGNOSTICS, GUARD_FILE, JobSpec, Validation, guard_manifest, load_validator,
                   qualification_ok)
from .store import Store

POLL = 0.25
HARD_GRACE = 60.0
LAUNCH_MARKER = "launch.json"


def launch_marker(workdir: Path) -> dict | None:
    try:
        return json.loads((workdir / LAUNCH_MARKER).read_text())
    except (FileNotFoundError, json.JSONDecodeError):
        return None

def worker_returncode(guardian_rc: int | None, marker: dict | None) -> int | None:
    """The worker's own exit status. A guardian that had to kill its whole group records it in the marker."""
    if marker and marker.get("cleanup") == "group_killed" and "worker_rc" in marker:
        return marker["worker_rc"]
    return guardian_rc


RUN_STATUS = {
    "completed": ("completed", None, None),
    "cancelled": ("cancelled", "cancelled", "The run was cancelled. Resume explicitly to continue from saved files."),
    "timeout": ("interrupted", "timeout", "The wall-clock limit was reached. Partial files were saved; resume to continue."),
    "invalid_output": ("failed", "invalid_output", "The output did not pass validation; the candidate is preserved. See diagnostics."),
    "workspace_violation": ("failed", "workspace_violation", "Files outside out/ were modified; output was preserved as rejected."),
}


def _out_has_files(out: Path) -> bool:
    return out.exists() and any(p.is_file() for p in out.rglob("*"))


class Supervisor:
    def __init__(self, attempt_id: str):
        self.home = get_home().ensure()
        self.store = Store(self.home)
        self.attempt_id = attempt_id
        self.att = self.store.get_attempt(attempt_id)
        self.run = self.store.get_run(self.att["run_id"])
        self.spec = JobSpec.from_json(self.run["spec_json"])
        self.workdir = Path(self.att["workdir"])
        self.out = self.workdir / "out"
        self.events = self.workdir / "events.jsonl"
        self.stderr_path = self.workdir / "stderr.log"
        self.started = None
        self.proc: subprocess.Popen | None = None

    # -- state helpers ----------------------------------------------------
    def handshake(self) -> bool:
        with self.store.tx() as c:
            a = c.execute("SELECT phase, fence FROM attempts WHERE id=?", (self.attempt_id,)).fetchone()
            r = c.execute("SELECT current_fence FROM runs WHERE id=?", (self.run["id"],)).fetchone()
            if a["phase"] != "reserved" or a["fence"] != r["current_fence"]:
                return False
            self.store.set_attempt(c, self.attempt_id, phase="starting", sup_pid=os.getpid(),
                                   sup_start=procs.start_time(os.getpid()))
        return True

    def end(self, outcome: str, run_status: tuple[str, str | None, str | None], dispatch: str | None = None,
            usage_rows=(), session_id: str | None = None) -> None:
        status, reason, next_action = run_status
        with self.store.tx() as c:
            a = c.execute("SELECT phase, fence FROM attempts WHERE id=?", (self.attempt_id,)).fetchone()
            r = c.execute("SELECT current_fence FROM runs WHERE id=?", (self.run["id"],)).fetchone()
            if a["phase"] in ("ended", "uncertain"):
                return  # someone else already settled this attempt; never resurrect it
            for kind, value, known in usage_rows:
                self.store.add_usage(c, self.attempt_id, kind, value, known)
            fields = dict(phase="ended", outcome=outcome, reason=reason, ended_at=time.time())
            if dispatch:
                fields["dispatch"] = dispatch
            if session_id:
                fields["session_id"] = session_id
            self.store.set_attempt(c, self.attempt_id, **fields)
            if a["fence"] == r["current_fence"]:
                self.store.set_run(c, self.run["id"], exec_status=status, reason=reason, next_action=next_action)

    def publish(self, kind: str) -> str | None:
        if not _out_has_files(self.out):
            return None
        return artifacts.publish(self.store, self.home, self.run["id"], self.attempt_id, self.out, kind,
                                 fence=self.att["fence"])

    def diagnostics(self, **data) -> None:
        (self.workdir / DIAGNOSTICS).write_text(json.dumps(data, indent=1))

    # -- main -------------------------------------------------------------
    def main(self) -> int:
        if not self.handshake():
            return 0
        adapter = self.spec.make_adapter()
        ok, why = qualification_ok(self.home, adapter)
        if ok and adapter.config_sha() != self.att["adapter_config_sha"]:
            ok, why = False, "adapter configuration changed since admission"
        if not ok:
            self.end("adapter_unqualified", ("blocked", "adapter_unqualified",
                                             f"Run `malaclaw qualify --live` ({why})."),
                     dispatch="known_not_dispatched")
            return 0
        cmd = adapter.build_command(self.workdir, self.spec.prompt, self.spec.model)
        # Launch through the guardian: it cannot start the model until we have registered it and said go.
        r, w = os.pipe()
        gcmd = [sys.executable, "-m", "malaclaw.guardian", str(r), str(self.att["deadline_at"] + HARD_GRACE),
                str(self.workdir / LAUNCH_MARKER), str(os.getpid()), "--", *cmd]
        try:
            with open(self.events, "wb") as ev, open(self.stderr_path, "wb") as er:
                proc = subprocess.Popen(gcmd, cwd=self.workdir, stdout=ev, stderr=er, stdin=subprocess.DEVNULL,
                                        process_group=0, pass_fds=(r,))
        except OSError as e:
            os.close(r)
            os.close(w)
            self.end("spawn_refused", ("failed", "spawn_refused", f"The worker could not be started ({e})."),
                     dispatch="known_not_dispatched")
            return 0
        os.close(r)
        self.proc = proc
        self.started = time.time()
        wstart = procs.start_time(proc.pid)
        with self.store.tx() as c:
            a = c.execute("SELECT phase, fence, cancel_requested FROM attempts WHERE id=?",
                          (self.attempt_id,)).fetchone()
            cur = c.execute("SELECT current_fence FROM runs WHERE id=?", (self.run["id"],)).fetchone()
            go = a["phase"] == "starting" and a["fence"] == cur["current_fence"] and not a["cancel_requested"]
            if go:
                self.store.set_attempt(c, self.attempt_id, worker_pid=proc.pid, worker_pgid=proc.pid,
                                       worker_start=wstart, dispatch="launching", phase="running",
                                       started_at=self.started)
        if not go:
            os.close(w)  # guardian sees EOF and exits without running anything
            proc.wait()
            self.end("cancelled", RUN_STATUS["cancelled"], dispatch="known_not_dispatched")
            return 0
        os.write(w, b"G")
        os.close(w)
        with self.store.tx() as c:
            self.store.set_attempt(c, self.attempt_id, dispatch="dispatched")
        stop = self.watch(proc, wstart)
        self.finalize(proc, adapter, stop)
        return 0

    def watch(self, proc: subprocess.Popen, wstart: str | None) -> str | None:
        limits = self.spec.limits
        last_snapshot = time.time()
        seen, seen_at, published = None, 0.0, None
        while proc.poll() is None:
            a = self.store.get_attempt(self.attempt_id)
            stop = "cancelled" if a["cancel_requested"] else ("timeout" if time.time() > a["deadline_at"] else None)
            if stop:
                procs.terminate_group(proc.pid, proc.pid, wstart, grace=10.0)
                proc.wait()
                return stop
            now = time.time()
            try:
                m = artifacts.manifest_for(self.out) if self.out.exists() else {}
            except artifacts.UnsafeArtifact:
                m = None
            if m != seen:
                seen, seen_at = m, now
            if m and m != published and now - last_snapshot >= limits.snapshot_interval \
                    and now - seen_at >= limits.stable_seconds:
                try:
                    self.publish("partial")
                    published = m
                except (artifacts.UnsafeArtifact, OSError):
                    pass
                except artifacts.StaleFence:
                    procs.terminate_group(proc.pid, proc.pid, wstart, grace=10.0)
                    proc.wait()
                    return "fenced"
                last_snapshot = now
            time.sleep(POLL)
        return None

    def finalize(self, proc: subprocess.Popen, adapter, stop: str | None) -> None:
        report = adapter.parse_events(self.events)
        rows = report.as_usage_rows() + [("active_seconds", int(time.time() - self.started), True)]
        stderr = self.stderr_path.read_text(errors="replace")[-20000:] if self.stderr_path.exists() else ""
        sid = report.session_id

        def safe_publish(kind):
            try:
                return self.publish(kind)
            except (artifacts.UnsafeArtifact, artifacts.StaleFence) as e:
                self.diagnostics(problems=[f"could not publish {kind}: {e}"])
                return None

        if stop == "fenced":
            self.end("fenced", ("interrupted", "fenced", "A newer attempt owns this run."), usage_rows=rows,
                     session_id=sid)
            return
        marker = launch_marker(self.workdir)
        if marker is None or marker.get("status") == "exec_failed":
            why = (marker or {}).get("error", "the worker never started")
            self.diagnostics(problems=[f"worker could not be started: {why}"])
            self.end("spawn_refused", ("failed", "spawn_refused", f"The worker could not be started ({why})."),
                     dispatch="known_not_dispatched", usage_rows=[("invocations", 0, True)])
            return
        if stop:
            safe_publish("partial")
            self.end(stop, RUN_STATUS[stop], usage_rows=rows, session_id=sid)
            return
        rc = worker_returncode(proc.returncode, marker)
        if rc != 0 or report.is_error:
            status, reason = adapter.classify_failure(report, stderr, rc)
            safe_publish("partial")
            self.diagnostics(problems=[f"worker exited {rc}", report.error_text or stderr[-2000:]])
            nxt = {"provider_quota": "Provider quota or rate limit reached. Partial files saved; resume later.",
                   "provider_auth": "Provider authentication failed. Fix login, then resume. No fallback was used.",
                   }.get(reason, "The worker failed. See diagnostics; resume explicitly to retry.")
            self.end(reason, (status, reason, nxt), usage_rows=rows, session_id=sid)
            return
        before = json.loads((self.workdir / GUARD_FILE).read_text())
        if guard_manifest(self.workdir, self.spec) != before:
            safe_publish("rejected")
            self.diagnostics(problems=["files outside out/ changed"])
            self.end("workspace_violation", RUN_STATUS["workspace_violation"], usage_rows=rows, session_id=sid)
            return
        v = self.validate()
        self.diagnostics(problems=v.problems, partial=v.partial)
        if not v.ok:
            safe_publish("rejected")
            self.end("invalid_output", RUN_STATUS["invalid_output"], usage_rows=rows, session_id=sid)
            return
        if safe_publish("complete") is None:
            self.end("invalid_output", RUN_STATUS["invalid_output"], usage_rows=rows, session_id=sid)
            return
        self.end("completed", RUN_STATUS["completed"], usage_rows=rows, session_id=sid)

    def crash(self) -> None:
        """Last-resort cleanup: never leave a live attempt or an unsupervised worker behind."""
        a = self.store.get_attempt(self.attempt_id)
        if a is None or a["phase"] in ("ended", "uncertain"):
            return
        pid = a["worker_pid"] or (self.proc.pid if self.proc is not None else None)
        start = a["worker_start"] or (procs.start_time(pid) if pid else None)
        stopped = procs.stop_worker(pid, pid, start) if pid else True
        nxt = "The supervisor crashed; see supervisor.log."
        if not stopped:
            with self.store.tx() as c:
                self.store.set_attempt(c, self.attempt_id, phase="uncertain", reason="worker_uncertain")
                self.store.set_run(c, self.run["id"], exec_status="interrupted", reason="worker_uncertain",
                                   next_action=f"A worker may still be running. Check it, then `malaclaw settle "
                                               f"{self.attempt_id} --by NAME`.")
            return
        if launch_marker(self.workdir) is None:
            self.end("supervisor_error", ("failed", "supervisor_error", nxt), dispatch="known_not_dispatched",
                     usage_rows=[("invocations", 0, True)])
        else:
            # The worker ran (or may have run): its usage is unknown until someone accepts it.
            rows = [("invocations", 1, True), ("input_tokens", 0, False), ("output_tokens", 0, False)]
            self.end("supervisor_error", ("failed", "supervisor_error", nxt + " Usage is unknown."),
                     dispatch="dispatched", usage_rows=rows)

    def validate(self) -> Validation:
        missing = [o for o in self.spec.outputs if not (self.out / o).exists()]
        if missing:
            return Validation(ok=False, problems=[f"missing output: {m}" for m in missing])
        if not self.spec.validator:
            return Validation(ok=True)
        try:
            return load_validator(self.spec.validator)(self.out)
        except Exception as e:  # a crashing validator is an invalid output, not a lost run
            return Validation(ok=False, problems=[f"validator error: {e!r}"])


def main(argv: list[str] | None = None) -> int:
    argv = sys.argv[1:] if argv is None else argv
    sup = Supervisor(argv[0])
    try:
        return sup.main()
    except Exception:
        traceback.print_exc()
        sup.crash()
        return 1


if __name__ == "__main__":
    sys.exit(main())
