"""Orca backend against the fake `orca` CLI: start, lost-reply reconciliation, fallback, quota, fences."""

import dataclasses
import json
import os
import shutil
import signal
import sqlite3
import stat
import subprocess
import sys
import time
import uuid
from pathlib import Path

import pytest

from fakes import fake_orca
from malaclaw import artifacts, cli, jobs, procs
from malaclaw.backends import orca as orca_backend
from malaclaw.accept import Contract, accept
from malaclaw.backends.orca import OrcaBackend, OrcaCLI, Refused, start_job
from malaclaw.jobs import JobSpec, Limits, WorkspacePlan
from malaclaw.store import Store
from test_accept import GATE, engine_dir, pinned_validators

ORCA_RUN = "run_fake01"
FIXTURES = Path(__file__).parent / "fixtures" / "orca"
RECEIPT = FIXTURES / "worker-show-orca-continues.json"


class Env:
    def __init__(self, home, store, tmp_path):
        self.home, self.store, self.tmp = home, store, tmp_path
        self.state_path = Path(os.environ["FAKE_ORCA_STATE"])
        self.worktree = tmp_path / "product"
        self.worktree.mkdir()
        for args in (["init", "-q"], ["config", "user.email", "t@example.invalid"], ["config", "user.name", "t"]):
            subprocess.run(["git", *args], cwd=self.worktree, check=True)
        (self.worktree / "README").write_text("product\n")
        subprocess.run(["git", "add", "-A"], cwd=self.worktree, check=True)
        subprocess.run(["git", "commit", "-qm", "init"], cwd=self.worktree, check=True)
        (tmp_path / "input.txt").write_text("read-only input")
        self.script(worker={"files": {"bundle/s.txt": "draft"}})

    def job(self, wall=600, cap=3):
        spec = JobSpec(app="demo", job_type="gather", version="1", inputs={"topic": "fixtures"}, adapter="orca",
                       prompt="Collect the sources.", outputs=["bundle/s.txt"], limits=Limits(wall_seconds=wall),
                       workspace=WorkspacePlan(readonly={"input.txt": str(self.tmp / "input.txt")}))
        return {"spec": dataclasses.asdict(spec),
                "orca": {"run": ORCA_RUN, "worktree": f"path:{self.worktree}", "agent": "claude", "cap": cap},
                "contract": {"validators": pinned_validators(), "checks": [
                    {"name": GATE[0], "mode": "deliverable", "inputs": {"bundle": "bundle"}}]}}

    def start(self, **kw):
        return start_job(self.store, self.home, self.job(**kw), self.tmp)

    def resume(self, run, agent=None):
        return start_job(self.store, self.home, {}, self.tmp, resume_run=run, fallback_agent=agent)

    def script(self, **kw):
        fake_orca.update(self.state_path, lambda s: s["script"].update(kw))

    def state(self):
        return fake_orca.state(self.state_path)

    def calls(self, cmd=None):
        lines = Path(os.environ["FAKE_ORCA_LOG"]).read_text().splitlines()
        return [c for c in map(json.loads, lines) if cmd is None or c[1] == cmd]

    def fresh_starts(self):
        """worker-start calls that sent a request id for the first time (a replay repeats an earlier one)."""
        seen, out = set(), []
        for c in self.calls("worker-start"):
            rid = c[c.index("--retry-request") + 1] if "--retry-request" in c else None
            if rid is None or rid not in seen:
                out.append(c)
            seen.add(rid)
        return out

    def collect(self, run, dispatch=None):
        res = OrcaBackend(self.store, self.home).collect_run(run, dispatch)
        assert res.pop("containment") == "unverified"  # every result says so
        return res

    def attempt(self, run):
        return self.store.attempts_for(run)[-1]

    def handle(self, run):
        return json.loads(self.attempt(run)["backend_handle"])

    def add_dispatches(self, n, task="task_elsewhere", tag="old"):
        def go(s):
            for i in range(n):
                s["dispatches"].append({"dispatchId": f"ctx_{tag}{i}", "taskId": task, "runId": ORCA_RUN,
                                        "state": "succeeded", "liveness": "exited", "terminalState": "released",
                                        "retryOfDispatchId": None})
        fake_orca.update(self.state_path, go)


@pytest.fixture
def env(home, store, tmp_path, fake_bin, monkeypatch):
    """The fake Orca plus a mocked process table that shows each dispatch's agent while Orca reports it live.
    The watcher is not started; the start command's first poll and collect's polls are the observations, and the
    poll interval is long enough that none of them is late."""
    from fakes.fake_scan import OrcaStateScanner
    from malaclaw import sweep

    scanner = OrcaStateScanner(Path(os.environ["FAKE_ORCA_STATE"]))
    monkeypatch.setattr(sweep, "default_scanner", lambda: scanner)
    monkeypatch.setattr(sweep, "spawn_watcher", lambda home_, attempt: None)
    monkeypatch.setenv("MALACLAW_OBSERVE_INTERVAL", "3600")
    e = Env(home, store, tmp_path)
    e.scanner = scanner
    return e


def test_start_collect_complete_is_idempotent_and_leaves_worktree_clean(env):
    res = env.start()
    run, d = res["run"], res["dispatch"]
    assert res["result"] == "running" and d and res["containment"] == "unverified"
    h = env.handle(run)
    assert h["task_id"] and h["known_dispatches"] == [] and str(uuid.UUID(h["request_id"])) == h["request_id"]
    stage = Path(h["stage"])
    assert stage == env.home.root / "stages" / run / f"attempt-1-{h['request_id']}"
    assert stat.S_IMODE(stage.stat().st_mode) == 0o700
    brief = env.state()["tasks"][h["task_id"]]["brief"]
    assert f"MALACLAW-ATTEMPT: {res['attempt']}" in brief and f"MALACLAW-REQUEST: {h['request_id']}" in brief
    rec = OrcaBackend(env.store, env.home).start_record(res["attempt"])
    start = env.calls("worker-start")[0]
    assert rec["argv"] == start[1:-1] and start[start.index("--retry-request") + 1] == h["request_id"]
    assert rec["task_id"] == h["task_id"] and rec["predecessor"] is None and rec["runtime"]["sha256"]
    assert env.attempt(run)["backend"] == "orca"
    preflight = env.calls("worker-list")[0]
    assert preflight[preflight.index("--terminal-state") + 1] == "active"
    assert env.collect(run) == {"result": "running"}
    fake_orca.report(env.state_path, d, files={"bundle/s.txt": "final"})
    assert env.collect(run)["result"] == "completed"
    assert env.store.get_run(run)["exec_status"] == "completed"
    sha = artifacts.latest(env.store, run, ("complete",))
    assert (artifacts.artifact_path(env.home, sha) / "bundle" / "s.txt").read_text() == "final"
    usage = env.store.usage_for_run(run)
    assert usage["invocations"] == {"value": 1, "known": True} and usage["input_tokens"]["known"] is False
    # worker_done mail can repeat: a second collect returns the recorded verdict and does nothing.
    assert env.collect(run) == {"result": "already_collected", "outcome": "completed"}
    assert len(env.fresh_starts()) == 1
    assert subprocess.run(["git", "status", "--porcelain"], cwd=env.worktree, capture_output=True,
                          text=True).stdout == ""


def test_worker_cap_refuses_before_anything_is_created(env):
    env.script(active_extra=3)
    with pytest.raises(Refused, match="cap of 3"):
        env.start(cap=3)
    assert env.store.list_runs() == []
    assert env.calls("task-create") == [] and env.calls("worker-start") == []


def test_worker_cap_counts_every_run_even_from_a_terminal_bound_to_one(env, monkeypatch):
    # Inside an Orca terminal, worker-list without --run only lists that terminal's Run.
    monkeypatch.setenv("ORCA_TERMINAL_HANDLE", "term_coordinator")
    env.script(active_extra=3, bound_run=ORCA_RUN)
    with pytest.raises(Refused, match="cap of 3"):
        env.start(cap=3)
    assert env.calls("task-create") == [] and env.calls("worker-start") == []


def test_worker_cap_check_refuses_a_count_scoped_to_one_run(env):
    env.script(scope="bound")
    with pytest.raises(Refused, match="cannot check the worker cap: incomplete inventory"):
        env.start()
    assert env.store.list_runs() == [] and env.calls("task-create") == []


def test_lost_reply_adopts_the_single_new_dispatch_from_a_paged_inventory(env):
    env.add_dispatches(3)
    env.script(start="drop", page_size=2)
    res = env.start()
    run = res["run"]
    assert res["result"] == "uncertain"
    assert env.store.get_run(run)["reason"] == "dispatch_uncertain"
    with pytest.raises(jobs.AlreadyActive):  # no fresh start or fallback while uncertain
        env.resume(run, agent="codex")
    lists_before = len(env.calls("worker-list"))
    assert env.collect(run) == {"result": "running"}
    pages = env.calls("worker-list")[lists_before:]
    assert all("--terminal-state" not in c and c[c.index("--run") + 1] == ORCA_RUN for c in pages)
    assert [c[c.index("--cursor") + 1] for c in pages[1:]] == ["page:1"]  # 4 rows, page size 2
    created = env.state()["dispatches"][-1]
    assert env.handle(run)["dispatch_id"] == created["dispatchId"]
    assert env.handle(run)["request_id"] == created["requestId"]
    assert len(env.calls("worker-start")) == 1


@pytest.mark.parametrize("variant", ["zero", "multiple", "incomplete", "error"])
def test_unprovable_inventories_quarantine_and_are_never_adopted_later(env, variant):
    env.add_dispatches(3)
    env.script(start="drop", page_size=2)
    run = env.start()["run"]
    if variant == "zero":
        env.script(hide_from=len(env.state()["dispatches"]) - 1)
    elif variant == "multiple":
        env.add_dispatches(1, task=env.handle(run)["task_id"], tag="dup")
    elif variant == "incomplete":
        env.script(list="incomplete")
    else:
        env.script(list="error")
    res = env.collect(run)
    assert res["result"] == "quarantined" and res["class"] == "observation_gap"
    assert env.attempt(run)["phase"] == "quarantined" and env.handle(run)["dispatch_id"] is None
    with pytest.raises(jobs.AlreadyActive):
        env.resume(run)
    env.script(hide_from=1 << 30, list="ok")  # a later complete inventory does not lift it
    assert env.collect(run)["result"] == "quarantined"
    assert env.handle(run)["dispatch_id"] is None
    assert len(env.calls("worker-start")) == 1


def _failed_first_attempt(env):
    res = env.start()
    fake_orca.report(env.state_path, res["dispatch"], state_="failed", lastFailure="tests failed")
    assert env.collect(res["run"]) == {"result": "failed"}
    return res["run"], res["dispatch"]


def test_fallback_gets_a_new_task_and_folder_and_records_its_predecessor(env):
    run, first = _failed_first_attempt(env)
    first_h = env.handle(run)
    env.script(worker={"files": {}}, request_ids=True)
    res = env.resume(run, agent="codex")
    assert res["result"] == "running" and res["dispatch"] != first
    h = env.handle(run)
    assert h["predecessor"] == first and h["task_id"] != first_h["task_id"]
    stage = Path(h["stage"])
    assert stage != Path(first_h["stage"]) and stage.name == f"attempt-2-{h['request_id']}"
    start = env.calls("worker-start")[-1]
    assert "--retry-of" not in start and start[start.index("--agent") + 1] == "codex"
    assert OrcaBackend(env.store, env.home).start_record(res["attempt"])["predecessor"] == first
    # The new attempt is seeded from the newest verified snapshot; the earlier folder is left as it was.
    assert (stage / "out" / "bundle" / "s.txt").read_text() == "draft"
    assert (Path(first_h["stage"]) / "out" / "bundle" / "s.txt").read_text() == "draft"


@pytest.mark.parametrize("field,value", [("retryOfDispatchId", "ctx_somebody_else"), ("requestId", "req-other"),
                                         ("taskId", "task_elsewhere")])
def test_a_dispatch_that_does_not_correlate_with_the_attempt_is_not_adopted(env, field, value):
    env.script(start="drop")
    run = env.start()["run"]
    fake_orca.update(env.state_path, lambda s: s["dispatches"][-1].update({field: value}))
    res = env.collect(run)
    assert res["result"] == "quarantined", res
    assert env.handle(run)["dispatch_id"] is None and len(env.fresh_starts()) == 1


def test_replay_inside_a_configured_window_returns_the_same_dispatch(env, monkeypatch):
    monkeypatch.setenv("MALACLAW_ORCA_REPLAY_WINDOW", "600")
    env.script(start="drop", hide_from=0)  # the inventory alone could not prove it
    run = env.start()["run"]
    created = env.state()["dispatches"][-1]["dispatchId"]
    assert cli.main(["orca", "reconcile", run]) == 0
    assert env.handle(run)["dispatch_id"] == created
    starts = env.calls("worker-start")
    assert len(starts) == 2 and starts[1] == starts[0]  # the stored arguments, request id included
    assert len(env.fresh_starts()) == 1 and len(env.state()["dispatches"]) == 1


def test_default_window_is_zero_so_recovery_never_replays(env):
    assert env.home.replay_window() == 0
    env.script(start="drop")
    run = env.start()["run"]
    assert cli.main(["orca", "reconcile", run]) == 0
    assert env.attempt(run)["phase"] == "running"
    assert len(env.calls("worker-start")) == 1  # adopted from the inventory, nothing replayed


@pytest.mark.parametrize("why", ["expired", "runtime", "profile", "argv"])
def test_replay_outside_its_window_or_scope_is_not_sent(env, monkeypatch, why):
    monkeypatch.setenv("MALACLAW_ORCA_REPLAY_WINDOW", "600")
    env.script(start="drop", hide_from=0)
    res = env.start()
    with env.store.tx() as c:
        if why == "expired":
            c.execute("UPDATE start_records SET first_send_at=? WHERE attempt_id=?", (time.time() - 601,
                                                                                      res["attempt"]))
        elif why in ("runtime", "profile"):
            rec = json.loads(c.execute("SELECT runtime_json FROM start_records").fetchone()[0])
            rec["sha256" if why == "runtime" else "profile"] = "something else"
            c.execute("UPDATE start_records SET runtime_json=?", (json.dumps(rec),))
        else:
            c.execute("UPDATE start_records SET argv_sha256=?", ("0" * 64,))
    assert env.collect(res["run"])["result"] == "quarantined"  # reconciled by dispatch: zero visible
    assert len(env.calls("worker-start")) == 1


def test_expired_request_record_falls_back_to_reconcile_and_never_starts_again(env, monkeypatch):
    monkeypatch.setenv("MALACLAW_ORCA_REPLAY_WINDOW", "600")
    env.script(start="drop")
    run = env.start()["run"]
    env.script(expire_requests=True)  # Orca no longer knows the request
    assert env.collect(run) == {"result": "running"}
    assert len(env.state()["dispatches"]) == 1 and len(env.fresh_starts()) == 1
    assert env.handle(run)["dispatch_id"] == env.state()["dispatches"][0]["dispatchId"]


def test_cli_killed_between_start_request_and_reply_recovers_by_dispatch(env, tmp_path):
    job = tmp_path / "job.json"
    job.write_text(json.dumps(env.job()))
    env.script(start="hang")
    p = subprocess.Popen([sys.executable, "-m", "malaclaw.cli", "orca", "start", str(job)], start_new_session=True,
                         stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    deadline = time.time() + 30
    while not env.state()["dispatches"] and time.time() < deadline:
        time.sleep(0.05)
    assert env.state()["dispatches"], "the fake never received the start"
    os.killpg(p.pid, signal.SIGKILL)  # the test's own child, not a worker
    p.wait()
    run = env.store.list_runs()[0]["id"]
    assert env.attempt(run)["phase"] == "dispatching" and env.handle(run)["dispatch_id"] is None
    with env.store.read() as c:
        assert c.execute("SELECT owner FROM recovery_claims").fetchone()["owner"].startswith("start:")  # left by the dead
    assert cli.main(["orca", "collect", run]) == 0
    assert env.handle(run)["dispatch_id"] == env.state()["dispatches"][0]["dispatchId"]
    assert env.attempt(run)["phase"] == "running"
    assert len(env.calls("worker-start")) == 1


def test_usage_limit_failure_blocks_and_fences(env):
    res = env.start()
    run = res["run"]
    fake_orca.report(env.state_path, res["dispatch"], state_="failed",
                     lastFailure="Claude usage limit reached; resets at 17:00")
    assert env.collect(run) == {"result": "provider_quota"}
    r, a = env.store.get_run(run), env.attempt(run)
    assert (r["exec_status"], r["reason"]) == ("blocked", "provider_quota")
    assert r["current_fence"] == a["fence"] + 1 and a["phase"] == "ended"
    assert artifacts.latest(env.store, run, ("partial",)) is not None
    assert env.calls("worker-stop") and len(env.fresh_starts()) == 1


def test_orca_continues_is_neutralised_from_a_recorded_receipt(env):
    """Unproven against Orca: `orcaContinues=true` is replayed from a recorded receipt shape, because Orca
    cannot be made to emit it offline. A live observation must confirm it before this counts as evidence."""
    res = env.start()
    run, d = res["run"], res["dispatch"]
    env.script(show={d: str(RECEIPT)})
    assert env.collect(run) == {"result": "provider_quota"}
    stopped_at = env.store.get_run(run)
    assert env.calls("worker-stop")[-1][env.calls("worker-stop")[-1].index("--dispatch") + 1] == d
    # Orca resumes the same dispatch after the reset; its writes and worker_done are refused.
    env.script(show={})
    fake_orca.report(env.state_path, d, files={"bundle/s.txt": "written after the limit reset"})
    assert env.collect(run) == {"result": "already_collected", "outcome": "provider_quota"}
    a = env.attempt(run)
    with pytest.raises(artifacts.StaleFence):
        accept(env.store, env.home, run, a["id"], a["fence"], Path(a["workdir"]), JobSpec.from_json(
            env.store.get_run(run)["spec_json"]), Contract.load(pinned_validators(), [], Path("/")))
    assert env.store.get_run(run)["exec_status"] == "blocked" == stopped_at["exec_status"]
    assert artifacts.latest(env.store, run, ("complete",)) is None
    assert env.store.usage_for_run(run)["invocations"]["value"] == 1
    live = [w for w in env.state()["dispatches"] if w["terminalState"] == "active"]
    assert live == [] and len(env.fresh_starts()) == 1


def test_usage_limit_seen_only_on_the_terminal_blocks_from_recorded_receipts(env):
    # Recorded from Orca: the agent exited on a provider limit; Orca says only "The worker's agent exited",
    # and the limit message is on the worker's terminal.
    res = env.start()
    run, d = res["run"], res["dispatch"]
    env.script(show={d: str(FIXTURES / "worker-show-exited-on-usage-limit.json")},
               read={d: str(FIXTURES / "worker-read-usage-limit-tail.json")})
    assert env.collect(run) == {"result": "provider_quota"}
    r = env.store.get_run(run)
    assert (r["exec_status"], r["reason"]) == ("blocked", "provider_quota")
    assert artifacts.latest(env.store, run, ("partial",)) is not None


def test_failed_worker_without_a_limit_message_stays_failed(env):
    res = env.start()
    env.script(tail={res["dispatch"]: ["Working...", "We fixed the 429 quota handling", "Error: tests failed"]})
    fake_orca.report(env.state_path, res["dispatch"], state_="failed", lastFailure="The worker's agent exited")
    assert env.collect(res["run"]) == {"result": "failed"}
    assert env.store.get_run(res["run"])["reason"] == "worker_failed"


LIMIT_LINE = "Claude usage limit reached. Your limit will reset at 3pm (UTC)."


def _failed_with_tail(env, tail):
    res = env.start()
    env.script(tail={res["dispatch"]: tail})
    fake_orca.report(env.state_path, res["dispatch"], state_="failed", lastFailure="The worker's agent exited")
    return env.collect(res["run"])


def test_limit_message_quoted_by_the_worker_is_an_ordinary_failure(env):
    assert _failed_with_tail(env, ["Reproduced the bug report:", f'"{LIMIT_LINE}"', "Tests failed."]) \
        == {"result": "failed"}


def test_negated_limit_message_is_an_ordinary_failure(env):
    assert _failed_with_tail(env, [f"Not a provider problem: {LIMIT_LINE}", "Exiting."]) == {"result": "failed"}


def test_limit_message_in_assertion_output_is_an_ordinary_failure(env):
    assert _failed_with_tail(env, [f"E       AssertionError: {LIMIT_LINE}", "1 failed in 0.1s"]) \
        == {"result": "failed"}


def test_complete_limit_line_with_terminal_escapes_blocks(env):
    assert _failed_with_tail(env, ["Working...", f"\x1b[31m{LIMIT_LINE}\x1b[0m  ", "$ "]) \
        == {"result": "provider_quota"}


def test_limit_message_scrolled_out_of_the_last_lines_does_not_count(env):
    res = env.start()
    tail = [LIMIT_LINE] + [f"line {i}" for i in range(orca_backend.TAIL_LINES)]
    env.script(tail={res["dispatch"]: tail})
    fake_orca.report(env.state_path, res["dispatch"], state_="failed", lastFailure="The worker's agent exited")
    assert env.collect(res["run"]) == {"result": "failed"}


def test_limit_text_on_the_terminal_of_a_lost_worker_does_not_end_the_attempt(env):
    res = env.start()
    d = res["dispatch"]
    env.script(tail={d: [LIMIT_LINE]})
    fake_orca.update(env.state_path, lambda s: next(x for x in s["dispatches"] if x["dispatchId"] == d).update(
        liveness="unverifiable"))
    got = env.collect(res["run"])
    assert got["result"] == "quarantined" and got["class"] == "observation_gap"
    assert env.calls("worker-read") == [] and env.calls("worker-stop") == []


def test_abandoned_dispatch_whose_process_lives_is_quarantined_not_failed(env):
    # Recorded from Orca: worker-abandon retains the process, and worker-show keeps reporting it live.
    res = env.start()
    run, d = res["run"], res["dispatch"]
    env.script(show={d: str(FIXTURES / "worker-show-abandoned-live.json")})
    assert env.collect(run)["result"] == "quarantined"
    a, r = env.attempt(run), env.store.get_run(run)
    assert a["phase"] == "quarantined" and r["reason"] == "quarantined"
    assert artifacts.latest(env.store, run, ("complete",)) is None
    with pytest.raises(jobs.AlreadyActive):
        env.resume(run, agent="codex")


def test_recorded_start_errors_are_all_known_pre_dispatch_codes():
    receipts = sorted(FIXTURES.glob("worker-start-error-*.json"))
    assert receipts
    for p in receipts:
        err = json.loads(p.read_text())["error"]
        assert err["code"] in orca_backend.PRE_DISPATCH_CODES, p.name


def test_stop_unknown_quarantines_the_attempt(env, capsys):
    run = env.start()["run"]
    env.script(stop="unknown")
    assert cli.main(["cancel", run]) == 0  # the generic cancel routes Orca attempts to the backend
    assert capsys.readouterr().out.strip() == "quarantined (containment: unverified)"
    assert env.attempt(run)["phase"] == "quarantined"
    assert env.store.get_run(run)["reason"] == "quarantined"
    with pytest.raises(jobs.AlreadyActive):
        env.resume(run)


def test_usage_limit_with_unknown_stop_is_quarantined_without_abandoning(env):
    res = env.start()
    env.script(show={res["dispatch"]: str(RECEIPT)}, stop="unknown")
    assert env.collect(res["run"])["result"] == "quarantined"
    assert env.calls("worker-abandon") == []
    a = env.attempt(res["run"])
    assert a["phase"] == "quarantined"
    assert artifacts.latest(env.store, res["run"], ("partial",)) is None  # a quarantined folder is not read


def test_late_worker_done_from_a_replaced_dispatch_is_refused(env, capsys):
    run, first = _failed_first_attempt(env)
    env.script(worker={"files": {}})
    second = env.resume(run, agent="codex")["dispatch"]
    fake_orca.report(env.state_path, first, files={"bundle/s.txt": "late"})
    before = env.store.get_run(run)
    assert cli.main(["orca", "collect", run, "--dispatch", first]) == 3
    assert "stale fence" in capsys.readouterr().out
    assert env.store.get_run(run) == before and artifacts.latest(env.store, run, ("complete",)) is None
    assert env.handle(run)["dispatch_id"] == second


def test_soft_deadline_stops_the_dispatch_when_collect_runs(env):
    run = env.start()["run"]
    with env.store.tx() as c:
        c.execute("UPDATE attempts SET deadline_at=? WHERE run_id=?", (time.time() - 1, run))
    assert env.collect(run) == {"result": "timeout"}
    r = env.store.get_run(run)
    assert (r["exec_status"], r["reason"]) == ("interrupted", "timeout")
    assert env.calls("worker-stop") and artifacts.latest(env.store, run, ("partial",))


def test_cancel_pending_and_native_reconcile_ignore(env, capsys):
    run = env.start()["run"]
    assert jobs.reconcile(env.store, env.home) == []  # native reconcile leaves Orca attempts alone
    assert cli.main(["orca", "pending"]) == 0
    assert run in capsys.readouterr().out
    assert cli.main(["resume", run]) == 3
    assert cli.main(["orca", "cancel", run]) == 0
    assert capsys.readouterr().out.strip().endswith("cancelled (containment: unverified)")
    assert env.store.get_run(run)["exec_status"] == "cancelled"
    assert artifacts.latest(env.store, run, ("partial",)) is not None


def test_cli_start_through_run_backend_flag(env, tmp_path, capsys):
    job = tmp_path / "job.json"
    job.write_text(json.dumps(env.job()))
    assert cli.main(["run", "--backend", "orca", "--spec", str(job)]) == 0
    assert json.loads(capsys.readouterr().out)["result"] == "running"


def test_real_orca_is_refused_while_forbidden(tmp_path, monkeypatch):
    bin_dir = tmp_path / "real"
    bin_dir.mkdir()
    (bin_dir / "orca").write_text("#!/bin/sh\necho '{\"ok\": true, \"result\": {}}'\n")
    (bin_dir / "orca").chmod(0o755)
    monkeypatch.setenv("PATH", str(bin_dir) + os.pathsep + os.environ["PATH"])
    with pytest.raises(RuntimeError, match="refusing to use a real orca"):
        OrcaCLI().call("worker-list")


def test_store_migration_adds_backend_columns_once(tmp_path, monkeypatch):
    root = tmp_path / "v21 home"
    root.mkdir()
    db = sqlite3.connect(root / "malaclaw.db")
    from malaclaw.store import SCHEMA
    db.executescript(SCHEMA.replace(",\n  backend TEXT, backend_handle TEXT", ""))
    t = time.time()
    db.execute("INSERT INTO runs(id, app, job_type, input_hash, spec_hash, spec_json, exec_status, created_at,"
               " updated_at) VALUES('run-old','t','j','i','s','{}','completed',?,?)", (t, t))
    db.execute("INSERT INTO attempts(id, run_id, seq, fence, phase, reserved_at, updated_at)"
               " VALUES('att-old','run-old',1,1,'ended',?,?)", (t, t))
    db.commit()
    db.close()
    monkeypatch.setenv("MALACLAW_HOME", str(root))
    from malaclaw.home import get_home
    store = Store(get_home())
    a = store.get_attempt("att-old")
    assert a["backend"] is None and a["backend_handle"] is None  # NULL means native
    assert len(list(root.glob("malaclaw.db.bak-*"))) == 1
    Store(get_home())
    assert len(list(root.glob("malaclaw.db.bak-*"))) == 1


def test_collect_checks_the_stored_guard_baseline_not_the_stage_copy(env):
    res = env.start()
    stage = Path(env.handle(res["run"])["stage"])
    (stage / "input.txt").chmod(0o644)
    (stage / "input.txt").write_text("tampered by the worker")
    spec = JobSpec.from_json(env.store.get_run(res["run"])["spec_json"])
    (stage / "guard.json").write_text(json.dumps(jobs.guard_manifest(stage, spec)))
    fake_orca.report(env.state_path, res["dispatch"])
    assert env.collect(res["run"])["result"] == "workspace_violation"
    assert artifacts.latest(env.store, res["run"], ("complete",)) is None


def test_special_file_in_out_ends_the_attempt_as_unsafe(env):
    res = env.start()
    stage = Path(env.handle(res["run"])["stage"])
    os.mkfifo(stage / "out" / "pipe")
    fake_orca.report(env.state_path, res["dispatch"])
    assert env.collect(res["run"]) == {"result": "unsafe_output"}
    assert env.attempt(res["run"])["phase"] == "ended"
    assert env.store.get_run(res["run"])["reason"] == "unsafe_output"


def test_symlinked_out_root_ends_the_attempt_as_unsafe(env, tmp_path):
    res = env.start()
    stage = Path(env.handle(res["run"])["stage"])
    elsewhere = tmp_path / "elsewhere"
    (elsewhere / "bundle").mkdir(parents=True)
    (elsewhere / "bundle" / "s.txt").write_text("not from the worker's stage")
    shutil.rmtree(stage / "out")
    (stage / "out").symlink_to(elsewhere)
    fake_orca.report(env.state_path, res["dispatch"])
    assert env.collect(res["run"]) == {"result": "unsafe_output"}
    assert artifacts.latest(env.store, res["run"], ("complete", "rejected")) is None


def test_fallback_publishes_exactly_what_the_fallback_worker_wrote(env):
    run, _ = _failed_first_attempt(env)
    first_stage = env.handle(run)["stage"]
    env.script(worker={"files": {"bundle/s.txt": "fallback work"}})
    res = env.resume(run, agent="codex")
    assert env.handle(run)["stage"] != first_stage  # a fresh folder, named in the new Task's brief
    (Path(first_stage) / "out" / "bundle" / "s.txt").chmod(0o644)
    (Path(first_stage) / "out" / "bundle" / "s.txt").write_text("a survivor writing the old folder")
    fake_orca.report(env.state_path, res["dispatch"])
    assert env.collect(run)["result"] == "completed"
    sha = artifacts.latest(env.store, run, ("complete",))
    assert (artifacts.artifact_path(env.home, sha) / "bundle" / "s.txt").read_text() == "fallback work"


def test_quota_words_in_a_successful_report_do_not_block(env):
    res = env.start()
    fake_orca.report(env.state_path, res["dispatch"], report="Fixed the 429 quota handling",
                     lastFailure="an earlier attempt hit a rate limit")
    assert env.collect(res["run"])["result"] == "completed"
    assert env.calls("worker-stop") == []


def test_refused_start_can_be_resumed_as_a_fresh_start(env):
    env.script(start="refuse")
    res = env.start()
    run = res["run"]
    r = env.store.get_run(run)
    assert (r["exec_status"], r["reason"]) == ("failed", "spawn_refused")
    assert f"malaclaw orca start --resume {run}" in r["next_action"]
    env.script(start="ok")
    again = env.resume(run)
    assert again["result"] == "running" and env.handle(run)["predecessor"] is None
    assert "--retry-of" not in env.calls("worker-start")[-1] and len(env.calls("task-create")) == 2


@pytest.mark.parametrize("code", sorted(orca_backend.PRE_DISPATCH_CODES))
def test_each_pre_dispatch_error_is_a_refusal_not_an_uncertain_start(env, code):
    env.script(start="refuse", refuse_code=code)
    res = env.start()
    assert env.store.get_run(res["run"])["reason"] == "spawn_refused"
    assert env.attempt(res["run"])["dispatch"] == "known_not_dispatched"
    assert env.state()["dispatches"] == [] and len(env.calls("worker-start")) == 1


def test_unknown_start_error_is_reconciled_rather_than_refused(env):
    env.script(start="refuse", refuse_code="worker_cap_reached")  # not a code Orca returns
    res = env.start()
    assert res["result"] == "uncertain"
    assert env.store.get_run(res["run"])["reason"] == "dispatch_uncertain"


def test_start_error_after_dispatch_goes_to_reconciliation(env):
    env.script(start="error_after_dispatch")
    res = env.start()
    assert res["result"] == "uncertain"
    assert env.collect(res["run"]) == {"result": "running"}
    assert env.handle(res["run"])["dispatch_id"] == env.state()["dispatches"][-1]["dispatchId"]
    assert len(env.calls("worker-start")) == 1


def test_generic_settle_refuses_orca_attempts(env, capsys):
    env.script(start="drop", hide_from=0)
    run = env.start()["run"]
    assert env.collect(run)["result"] == "quarantined"
    assert cli.main(["settle", env.attempt(run)["id"], "--by", "operator"]) == 3
    assert "malaclaw quarantine settle" in capsys.readouterr().err
    assert env.attempt(run)["phase"] == "quarantined"


def test_reservation_left_by_a_crash_after_task_create_is_picked_up(env):
    def crash_after_task_create(self, run_id, attempt_id, spec, stage):
        h = self.handle(attempt_id)
        brief = stage.parent / f"{stage.name}.task.md"
        brief.write_text(orca_backend.render_brief(spec, stage, attempt_id, h.request_id))
        h.task_id = self.cli.call("task-create", "--spec-file", str(brief), "--task-title", spec.job_type,
                                  "--run", ORCA_RUN)["taskId"]
        self._save(h, sup_start="no longer running")  # the starting command is gone
        return h

    with pytest.MonkeyPatch.context() as patch:  # scoped: the fixture's PATH and guards stay in place
        patch.setattr(OrcaBackend, "start", crash_after_task_create)
        run = env.start()["run"]
    assert env.attempt(run)["phase"] == "reserved"
    assert env.collect(run) == {"result": "spawn_lost", "next": f"`malaclaw orca start --resume {run}`"}
    assert env.attempt(run)["dispatch"] == "known_not_dispatched"
    assert env.resume(run)["result"] == "running"
    assert len(env.calls("worker-start")) == 1


@pytest.mark.parametrize("key", ["job_type", "run", "worktree", "agent", "model"])
def test_option_like_values_are_refused_before_orca_is_called(env, key):
    job = env.job()
    if key == "job_type":
        job["spec"]["job_type"] = "--help"
    else:
        job["orca"][key] = "--retry-request=x"
    with pytest.raises(Refused, match="must not start with '-'|does not start with '-'"):
        start_job(env.store, env.home, job, env.tmp)
    assert not Path(os.environ["FAKE_ORCA_LOG"]).exists()


def test_cancel_of_a_start_without_a_reply(env):
    env.script(start="drop")
    run = env.start()["run"]
    me = os.getpid()
    with env.store.tx() as c:
        c.execute("UPDATE attempts SET phase='dispatching', sup_pid=?, sup_start=? WHERE run_id=?",
                  (me, procs.start_time(me), run))
    assert OrcaBackend(env.store, env.home).cancel_run(run).startswith("start_in_flight")
    assert env.attempt(run)["phase"] == "dispatching"
    with env.store.tx() as c:
        c.execute("UPDATE attempts SET sup_start='gone' WHERE run_id=?", (run,))
    assert OrcaBackend(env.store, env.home).cancel_run(run) == "uncertain"
    assert env.attempt(run)["phase"] == "uncertain"


def test_collect_with_a_dispatch_before_reconciliation_says_reconcile(env):
    env.script(start="drop")
    run = env.start()["run"]
    res = env.collect(run, dispatch="ctx_anything")
    assert res["result"] == "refused" and "malaclaw orca reconcile" in res["why"]


def test_collect_waits_for_the_dispatch_to_exit_before_its_inventory(env):
    res = env.start()
    run, d = res["run"], res["dispatch"]
    fake_orca.report(env.state_path, d, files={"bundle/s.txt": "final"})
    fake_orca.update(env.state_path, lambda s: s["dispatches"][-1].update(liveness="live"))  # after worker_done
    assert env.collect(run) == {"result": "awaiting_exit", "state": "reported_ok"}
    assert env.attempt(run)["phase"] == "running"
    with pytest.raises(jobs.AlreadyActive):
        env.resume(run, agent="codex")
    fake_orca.update(env.state_path, lambda s: s["dispatches"][-1].update(liveness="exited"))
    assert env.collect(run)["result"] == "completed"


def test_real_orca_guard_holds_after_patches_are_undone(tmp_path, monkeypatch):
    impostor_dir = tmp_path / "impostor bin"
    impostor_dir.mkdir()
    ran = tmp_path / "impostor-ran"
    impostor = impostor_dir / "orca"
    impostor.write_text(f"#!/bin/sh\ntouch '{ran}'\necho '{{\"ok\":true,\"result\":{{}}}}'\n")  # no fake marker
    impostor.chmod(0o755)
    monkeypatch.undo()  # drops every autouse patch; the guards set at configure time remain
    assert os.environ["MALACLAW_FORBID_REAL_ORCA"] == "1" and os.environ["MALACLAW_FORBID_REAL_CLAUDE"] == "1"
    with pytest.MonkeyPatch.context() as patch:
        for name in ("MALACLAW_FORBID_REAL_ORCA", "MALACLAW_ORCA"):
            patch.delenv(name, raising=False)
        patch.setenv("PATH", str(impostor_dir) + os.pathsep + os.environ["PATH"])
        for cli_ in (OrcaCLI(), OrcaCLI(str(impostor))):
            with pytest.raises(RuntimeError, match="refusing to use a real orca executable"):
                cli_.call("worker-list", "--run", ORCA_RUN)
    assert not ran.exists()  # the unmarked executable was read, never run


def test_resume_never_reuses_or_moves_the_previous_folder(env):
    run, _ = _failed_first_attempt(env)
    first = env.attempt(run)
    stage = Path(env.handle(run)["stage"])
    (stage / "out" / "notes.txt").write_text("left by the first worker")
    env.script(worker={"files": {"bundle/s.txt": "fallback work"}})
    env.resume(run, agent="codex")
    new = Path(env.handle(run)["stage"])
    assert (stage / "out" / "notes.txt").read_text() == "left by the first worker"
    assert not (new / "out" / "notes.txt").exists()  # the new attempt starts from the seed only
    assert env.store.get_attempt(first["id"])["workdir"] == str(stage)
    assert new.parent == stage.parent and stat.S_IMODE(new.stat().st_mode) == 0o700


def test_clearing_a_tree_never_changes_the_mode_of_a_hard_linked_file(tmp_path):
    outside = tmp_path / "outside.txt"
    outside.write_text("not part of the stage")
    outside.chmod(0o600)
    tree = tmp_path / "tree"
    (tree / "inputs").mkdir(parents=True)
    os.link(outside, tree / "inputs" / "linked.txt")
    (tree / "inputs" / "input.txt").write_text("read-only input")
    (tree / "inputs" / "input.txt").chmod(0o444)
    (tree / "inputs").chmod(0o555)
    orca_backend._clear(tree)
    assert not tree.exists()
    assert outside.read_text() == "not part of the stage"
    assert outside.stat().st_mode & 0o777 == 0o600 and outside.stat().st_nlink == 1


def test_unknown_check_key_is_an_invalid_job_before_orca_is_called(env, capsys):
    job = env.job()
    job["contract"]["checks"][0]["gate"] = True  # not a check key
    path = env.tmp / "job.json"
    path.write_text(json.dumps(job))
    assert cli.main(["orca", "start", str(path)]) == 2
    err = capsys.readouterr().err
    assert err.startswith("invalid job: ConfigError:") and "exactly the keys" in err
    assert not Path(os.environ["FAKE_ORCA_LOG"]).exists()  # orca was never called


def test_resume_after_a_start_that_failed_to_list_records_the_last_dispatch(env):
    run, first = _failed_first_attempt(env)
    second = env.resume(run, agent="codex")["dispatch"]
    fake_orca.report(env.state_path, second, state_="failed", lastFailure="tests failed again")
    assert env.collect(run) == {"result": "failed"}

    real_inventory = OrcaBackend.inventory

    def inventory(self, run_):
        if getattr(self, "fail_listing", False):
            raise orca_backend.OrcaError("worker-list: temporarily unavailable")
        return real_inventory(self, run_)

    real_start = OrcaBackend.start

    def start_with_a_failing_list(self, *a, **kw):
        self.fail_listing = True
        return real_start(self, *a, **kw)

    with pytest.MonkeyPatch.context() as patch:  # scoped: the fixture's PATH and guards stay in place
        patch.setattr(OrcaBackend, "start", start_with_a_failing_list)
        patch.setattr(OrcaBackend, "inventory", inventory)
        assert env.resume(run, agent="claude")["result"] == "ended"
    assert env.attempt(run)["outcome"] == "spawn_refused"
    assert len(env.calls("worker-start")) == 2

    res = env.resume(run, agent="claude")
    assert res["result"] == "running"
    assert env.handle(run)["predecessor"] == second
    assert "--retry-of" not in env.calls("worker-start")[-1]


def test_clearing_a_tree_removes_directories_that_cannot_be_listed(tmp_path):
    tree = tmp_path / "stage"
    locked = tree / "out" / "locked"
    (locked / "inner").mkdir(parents=True)
    (locked / "inner" / "a.txt").write_text("x")
    (locked / "inner").chmod(0o555)
    (locked / "b.txt").write_text("y")
    locked.chmod(0o000)
    (tree / "out").chmod(0o555)
    try:
        orca_backend._clear(tree)
    finally:  # let pytest clean up whatever is left if the assertion below fails
        for p in (tree / "out", locked, locked / "inner"):
            if p.exists():
                p.chmod(0o700)
    assert not tree.exists()


def test_collect_publishes_and_cleans_up_0700_producer_output(env):
    job = env.job()
    job["contract"]["checks"].insert(0, {"name": "mrmaliang.prepare-sources", "mode": "producer",
                                         "inputs": {"sources": "bundle"}})
    res = start_job(env.store, env.home, job, env.tmp)
    run, stage = res["run"], Path(env.handle(res["run"])["stage"])
    fake_orca.report(env.state_path, res["dispatch"], files={"bundle/s.txt": "final"})
    (stage / "out" / "bundle").chmod(0o700)
    assert env.collect(run)["result"] == "completed"
    validation = artifacts.latest(env.store, run, ("validation",))
    folder = artifacts.artifact_path(env.home, validation) / "outputs" / "mrmaliang.prepare-sources"
    assert folder.stat().st_mode & 0o777 == 0o700 and (folder / "result.txt").exists()
    assert artifacts.verify(env.home, validation)
    assert not any(p.name.startswith("accept-") for p in env.home.tmp.iterdir())


def test_collect_records_a_partial_render_on_the_attempt(env, monkeypatch, fake_bin, tmp_path):
    engines = engine_dir(tmp_path / "no-engines")
    monkeypatch.setenv("PATH", f"{fake_bin}{os.pathsep}{engines}")
    job = env.job()
    job["contract"]["checks"].insert(0, {"name": "mrmaliang.render", "mode": "producer",
                                         "inputs": {"manuscript": "bundle/s.txt", "assets": "bundle"}})
    res = start_job(env.store, env.home, job, env.tmp)
    run = res["run"]
    fake_orca.report(env.state_path, res["dispatch"], files={"bundle/s.txt": "final"})
    got = env.collect(run)
    assert got["result"] == "partial_delivery" and got["delivery"] == {"mrmaliang.render": "partial"}
    assert env.attempt(run)["outcome"] == "partial_delivery"
    r = env.store.get_run(run)
    assert (r["exec_status"], r["reason"], r["artifact_status"]) == ("failed", "partial_delivery", "partial")
    assert artifacts.latest(env.store, run, ("complete",)) is None
