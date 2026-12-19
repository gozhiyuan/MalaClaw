"""Drive `malaclaw orca ...` as a separate process against the isolated runtime and read back what happened.

MalaClaw runs with a clean environment whose `orca` is the runtime's wrapper (runtime.py), so it reaches only
the isolated runtime. The in-process test guard that refuses a real `orca` stays in force for every other test.
"""
from __future__ import annotations

import dataclasses
import json
import re
import sqlite3
import subprocess
import sys
import time
from pathlib import Path

import runtime

TESTS = Path(__file__).resolve().parent.parent
REPO = TESTS.parent
CONTRACT_DIR = TESTS / "fixtures" / "mrmaliang"
MC = "import sys; from malaclaw.cli import main; sys.exit(main())"


def pinned_validators() -> dict:
    text = (REPO / "examples" / "research-paper.yaml").read_text()
    return {"directory": str(CONTRACT_DIR),
            "revision": re.search(r"revision: ([0-9a-f]{40})", text).group(1),
            "sha256": dict(re.findall(r"^\s{4}(\S+): ([0-9a-f]{64})$", text, re.M))}


MAX_PAGES = 1000


def inventory_page(rc: int, data, run: str, seen: set) -> tuple[list[dict], str | None]:
    """(workers, next cursor) from one `worker-list --run RUN` page, checked as MalaClaw's own inventory checks
    it: the call succeeded, the page says it covered the explicit Run scope for RUN, every row is an object with
    a nonempty dispatch and Task id, and the cursor is absent or a new nonempty string. Anything else fails the
    test, so a failed, partial or wrongly scoped listing can never read as zero dispatches."""
    res = data.get("result") if isinstance(data, dict) else None
    if rc != 0 or not isinstance(res, dict):
        raise AssertionError(f"worker-list failed (exit {rc})")
    scope = res.get("scope") if isinstance(res.get("scope"), dict) else {}
    if scope.get("source") != "flag" or scope.get("run") != run:
        raise AssertionError(f"worker-list covered scope {scope.get('source')!r} and Run {scope.get('run')!r}, "
                             f"not the explicit Run {run!r}")
    workers = res.get("workers")
    if not isinstance(workers, list) or not all(
            isinstance(w, dict) and all(isinstance(w.get(f), str) and w.get(f) for f in ("dispatchId", "taskId"))
            for w in workers):
        raise AssertionError("worker-list returned a page without a usable workers list")
    cursor = res.get("nextCursor")
    if cursor is None and isinstance(res.get("page"), dict):
        cursor = res["page"].get("nextCursor")
    if cursor is not None and (not isinstance(cursor, str) or not cursor):
        raise AssertionError(f"worker-list returned an unusable cursor: {cursor!r}")
    if cursor is not None and (cursor in seen or len(seen) >= MAX_PAGES):
        raise AssertionError("worker-list paging did not end")
    if cursor is not None:
        seen.add(cursor)
    return workers, cursor


def wait_poll(read, after: int, timeout: float, every: float = 0.005) -> dict | None:
    """The first observation row whose poll count is above `after`: the very row that satisfied the wait, so a
    poll that lands between two reads can never replace it."""
    deadline = time.time() + timeout
    while True:
        row = read()
        if row is not None and row["polls"] > after:
            return row
        if time.time() > deadline:
            return None
        time.sleep(every)


def bracket(before: dict, after: dict, start: float, end: float) -> str:
    """Where an event that ran from `start` to `end` fell relative to the watcher's polls. `before` is poll N
    (read after it committed) and `after` the first row read with a higher count. "between": `after` is poll
    N+1 itself, N began before the event and N+1 after it. "inconclusive": poll N+1 was overwritten by a later
    one before it could be read, so its start time is unknown. "inside": a poll began during the event."""
    if after["polls"] != before["polls"] + 1:
        return "inconclusive"
    if before["last_poll_at"] < start and after["last_poll_at"] > end:
        return "between"
    return "inside"


def fresh_trials(new, trial, limit: int) -> list[dict]:
    """Run `trial(new(k), k)` for k = 0, 1, ... until a trial can be judged (its "bracket" is not "inconclusive"),
    at most `limit` times, and return every trial's result, the first included. `new(k)` gives each trial its
    own context: for the proofs, a sub-proof with its own MalaClaw home and lease directory. A trial that could
    not be judged may still have quarantined its attempt, and a quarantined attempt holds its home's only
    live-attempt slot, so a later trial in the same home would be refused at admission."""
    results: list[dict] = []
    for k in range(limit):
        results.append(trial(new(k), k))
        if results[-1].get("bracket") != "inconclusive":
            break
    return results


class Proof:
    def __init__(self, root: Path, tmp: Path, record):
        self.root, self.tmp, self.record = root, tmp, record
        self.meta = runtime.meta(root)
        self.mc_home = tmp / "mc-home"
        self.bin = tmp / "bin"
        self.bin.mkdir()
        w = self.bin / "mrmaliang"
        w.write_text(f"#!/bin/sh\nexec '{sys.executable}' '{TESTS / 'fakes' / 'fake_mrmaliang.py'}' \"$@\"\n")
        w.chmod(0o755)
        self.pidfiles: list[Path] = []
        self.dispatches: list[str] = []
        self.lease_dir = tmp / "leases"  # this test's sleepers hold their leases here and leave once deleted
        self.starts: dict[int, str] = {}
        self.tracked: dict[str, int] = {}  # every process a scenario reported, checked again at cleanup
        self.subproofs: list["Proof"] = []  # proofs under their own MalaClaw homes, cleaned up with this one

    def fresh(self, name: str) -> "Proof":
        """A sub-proof in `tmp/name`, with its own MalaClaw home and lease directory, cleaned up with this one."""
        d = self.tmp / name
        d.mkdir()
        sub = Proof(self.root, d, self.record)
        self.subproofs.append(sub)
        return sub

    # -- MalaClaw ----------------------------------------------------------------------------------
    def env(self) -> dict:
        return {"PATH": f"{self.bin}:/usr/bin:/bin:/usr/sbin:/sbin", "HOME": str(self.tmp),
                "LANG": "en_US.UTF-8", "MALACLAW_HOME": str(self.mc_home),
                "MALACLAW_ORCA": str(self.root / "mcbin" / "orca"), "MALACLAW_MAX_WORKERS": "16",
                # malaclaw runs as the Run's coordinator would: inside the coordinator's terminal
                "ORCA_TERMINAL_HANDLE": self.meta["coordinator"],
                # the run token: malaclaw and every `orca` wrapper it starts are provably this run's, so one left
                # behind (a test kills malaclaw mid-start) is reported by name if it outlives teardown
                runtime.TOKEN_VAR: runtime.record(self.root)["token"]}

    def mc(self, *args: str, timeout: float = 240) -> tuple[int, str, str]:
        p = subprocess.run([sys.executable, "-c", MC, *args], env=self.env(), capture_output=True, text=True,
                           timeout=timeout, cwd=self.tmp, stdin=subprocess.DEVNULL)
        return p.returncode, p.stdout.strip(), p.stderr.strip()

    def mc_popen(self, *args: str) -> subprocess.Popen:
        return subprocess.Popen([sys.executable, "-c", MC, *args], env=self.env(), cwd=self.tmp,
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)

    def job(self, scenario: dict, *, wall: int = 600, name: str = "proof",
            outputs: tuple[str, ...] = ("bundle",)) -> Path:
        """A job file for one scenario. Only declared outputs are ever staged; `bundle` declares every file the
        scenarios write under it, so partial files are kept too."""
        from malaclaw.jobs import JobSpec, Limits, WorkspacePlan

        scenario = {"lease_dir": str(self.lease_dir), **scenario}
        prompt = f"Offline proof job {name}.\n\nFAKE-AGENT: {json.dumps(scenario)}\n"
        spec = JobSpec(app="proofs", job_type=name, version="1", inputs={"n": str(time.time_ns())},
                       adapter="orca", prompt=prompt, outputs=list(outputs), limits=Limits(wall_seconds=wall),
                       workspace=WorkspacePlan(readonly={}))
        job = {"spec": dataclasses.asdict(spec),
               "orca": {"run": self.meta["run"], "worktree": f"path:{self.meta['worktree']}", "agent": "claude",
                        "cap": 16},
               "contract": {"validators": pinned_validators(), "checks": [
                   {"name": "mrmaliang.validate-bundle", "mode": "deliverable", "inputs": {"bundle": "bundle"}}]}}
        path = self.tmp / f"{name}-{time.time_ns()}.json"
        path.write_text(json.dumps(job))
        return path

    def start(self, job: Path) -> dict:
        rc, out, err = self.mc("orca", "start", str(job))
        res = json.loads(out.splitlines()[-1]) if out else {"rc": rc, "err": err}
        if res.get("dispatch"):
            self.dispatches.append(res["dispatch"])
        return res

    def resume(self, run: str, agent: str | None = None) -> tuple[int, dict | str]:
        rc, out, err = self.mc("orca", "start", "--resume", run, *(["--fallback-agent", agent] if agent else []))
        try:
            res = json.loads(out.splitlines()[-1])
            if res.get("dispatch"):
                self.dispatches.append(res["dispatch"])
            return rc, res
        except (ValueError, IndexError):
            return rc, err

    def collect(self, run: str, dispatch: str | None = None) -> dict:
        _rc, out, err = self.mc("orca", "collect", run, *(["--dispatch", dispatch] if dispatch else []))
        return json.loads(out.splitlines()[-1]) if out else {"err": err}

    def collect_until(self, run: str, timeout: float = 360, every: float = 3) -> dict:
        """Collect until the attempt is decided. After worker_done Orca keeps the agent until it releases the
        terminal (its auto-release), and MalaClaw takes the inventory only once the agent has exited."""
        deadline = time.time() + timeout
        while True:
            res = self.collect(run)
            if res.get("result") not in ("running", "pending", "unknown", "awaiting_exit") \
                    or time.time() > deadline:
                return res
            time.sleep(every)

    def cancel(self, run: str) -> str:
        return self.mc("orca", "cancel", run)[1].removesuffix(" (containment: unverified)")

    def reconcile(self, run: str) -> str:
        return self.mc("orca", "reconcile", run)[1].removesuffix(" (containment: unverified)")

    # -- MalaClaw state (read only) ----------------------------------------------------------------
    def _db(self):
        c = sqlite3.connect(self.mc_home / "malaclaw.db")
        c.row_factory = sqlite3.Row
        return c

    def run_row(self, run: str) -> dict:
        with self._db() as c:
            return dict(c.execute("SELECT * FROM runs WHERE id=?", (run,)).fetchone())

    def attempts(self, run: str) -> list[dict]:
        with self._db() as c:
            return [dict(r) for r in c.execute("SELECT * FROM attempts WHERE run_id=? ORDER BY seq", (run,))]

    def attempt(self, run: str) -> dict:
        return self.attempts(run)[-1]

    def handle(self, run: str) -> dict:
        return json.loads(self.attempt(run)["backend_handle"])

    def quarantine_row(self, run: str) -> dict | None:
        with self._db() as c:
            r = c.execute("SELECT q.* FROM quarantines q JOIN attempts a ON a.id=q.attempt_id WHERE a.run_id=? "
                          "ORDER BY q.created_at DESC LIMIT 1", (run,)).fetchone()
        return dict(r) if r else None

    def observation(self, run: str) -> dict | None:
        with self._db() as c:
            r = c.execute("SELECT o.* FROM observations o JOIN attempts a ON a.id=o.attempt_id WHERE a.run_id=? "
                          "ORDER BY a.seq DESC LIMIT 1", (run,)).fetchone()
        return dict(r) if r else None

    def artifacts(self, run: str) -> list[dict]:
        with self._db() as c:
            rows = [dict(r) for r in c.execute("SELECT * FROM artifacts WHERE run_id=? ORDER BY created_at", (run,))]
        for r in rows:
            d = self.mc_home / "artifacts" / r["sha256"]
            r["files"] = sorted(str(p.relative_to(d)) for p in d.rglob("*") if p.is_file())
        return rows

    def usage(self, run: str) -> list[dict]:
        with self._db() as c:
            return [dict(r) for r in c.execute("SELECT u.* FROM usage u JOIN attempts a ON a.id=u.attempt_id "
                                               "WHERE a.run_id=?", (run,))]

    # -- Orca (read, and stops for cleanup) --------------------------------------------------------
    def show(self, dispatch: str, full: bool = False) -> dict:
        _rc, data, _err = runtime.orca(self.root, "orchestration", "worker-show", "--dispatch", dispatch,
                                       *(["--full"] if full else []))
        return data

    def task_dispatches(self, task: str) -> list[dict]:
        """The Task's dispatches, from a complete `worker-list --run` inventory (see `inventory_page`)."""
        rows, cursor, seen = [], None, set()
        while True:
            rc, data, _err = runtime.orca(self.root, "orchestration", "worker-list", "--run", self.meta["run"],
                                          *(["--cursor", cursor] if cursor else []))
            workers, cursor = inventory_page(rc, data, self.meta["run"], seen)
            rows += [w for w in workers if w["taskId"] == task]
            if cursor is None:
                return rows

    def orca_calls(self, since: float = 0) -> list[dict]:
        p = self.root / "logs" / "mc-orca-calls.jsonl"
        if not p.exists():
            return []
        return [c for c in map(json.loads, p.read_text().splitlines()) if c["t0"] >= since]

    def agent_log(self, since: float = 0) -> list[dict]:
        p = self.root / "logs" / "agent.jsonl"
        if not p.exists():
            return []
        return [e for e in map(json.loads, p.read_text().splitlines()) if e["t"] >= since]

    def faults(self, **kw) -> None:
        p = self.root / "faults.json"
        if kw:
            p.write_text(json.dumps(kw))
        else:
            p.unlink(missing_ok=True)

    def pidfile(self, name: str) -> Path:
        p = self.tmp / f"{name}.pids.json"
        self.pidfiles.append(p)
        return p

    def survivors(self, pids: dict) -> dict:
        """Which recorded processes still run: observation only. A PID counts only while its start time is the
        one first seen for it, so a reused PID is never reported as a survivor."""
        from ownership import read_proc

        out = {}
        for k, v in pids.items():
            info = read_proc(v) if v > 0 else None
            if info is None:
                continue
            first = self.starts.setdefault(v, info.start)
            if first == info.start and runtime.alive(v):
                out[k] = v
        return out

    def pids(self, pidfile: Path) -> dict:
        pids = json.loads(pidfile.read_text()) if pidfile.exists() else {}
        self.survivors(pids)  # note each start time as early as possible
        self.tracked.update({f"{pidfile.name}:{k}": v for k, v in pids.items() if v > 0})
        return pids

    def cleanup(self) -> None:
        """No signals: Orca stops this test's dispatches and its sleepers leave once their leases are deleted.
        A reported process that is still alive afterwards fails the test; it is named, never killed."""
        for sub in self.subproofs:
            sub.cleanup()
        self.faults()
        for d in self.dispatches:
            show = (self.show(d).get("result") or {})
            if show.get("liveness") not in (None, "exited") or show.get("terminalState") == "active":
                runtime.orca(self.root, "orchestration", "worker-stop", "--dispatch", d)
        if self.lease_dir.is_dir():
            runtime._delete_leases(self.root, self.lease_dir)
        deadline = time.time() + 15
        left = self.survivors(self.tracked)
        while left and time.time() < deadline:
            time.sleep(0.5)
            left = self.survivors(self.tracked)
        if left:
            self.record(f"survivors-{self.tmp.name}", left)
            raise AssertionError(f"processes outlived their leases (reported, not signalled): {left}")
