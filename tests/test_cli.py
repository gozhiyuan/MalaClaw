import json
import sys
from pathlib import Path

from malaclaw.cli import main
from test_supervise import spec


def test_status_empty(home, capsys):
    assert main(["status"]) == 0
    assert "no runs" in capsys.readouterr().out


def test_run_script_spec_wait(home, tmp_path, capsys):
    p = tmp_path / "spec.json"
    p.write_text(spec().to_json())
    assert main(["run", "--spec", str(p), "--wait"]) == 0
    out = capsys.readouterr().out
    run_id = out.split()[0]
    assert main(["status", run_id, "--json"]) == 0
    st = json.loads(capsys.readouterr().out)
    assert st["run"]["exec_status"] == "completed"
    assert main(["artifacts", run_id]) == 0
    assert "complete" in capsys.readouterr().out


def test_failed_run_exit_code(home, tmp_path, monkeypatch):
    monkeypatch.setenv("FAKE_CONTENT", "bad")
    p = tmp_path / "spec.json"
    p.write_text(spec().to_json())
    assert main(["run", "--spec", str(p), "--wait"]) == 4


def test_qualify_requires_live_flag(home, capsys):
    assert main(["qualify"]) == 2
    assert "--live" in capsys.readouterr().err


def test_budget_create_prints_id(home, capsys):
    assert main(["budget", "create", "--invocations", "2"]) == 0
    assert capsys.readouterr().out.strip().startswith("budget-")


def test_accept_usage(home, store, capsys):
    from helpers import make_attempt, make_run

    run = make_run(store, "r9")
    make_attempt(store, run, "a9", phase="ended")
    assert main(["accept-usage", "a9", "--by", "me"]) == 0
    assert store.get_attempt("a9")["usage_disposition"] == "accepted_unknown"


def test_settle_command(home, store, capsys):
    from helpers import make_attempt, make_run

    run = make_run(store, "r10")
    make_attempt(store, run, "a10", phase="uncertain", dispatch="dispatched", worker_pid=99999999,
                 worker_pgid=99999999, worker_start="x")
    assert main(["settle", "a10", "--by", "me"]) == 0
    assert "settled" in capsys.readouterr().out
    assert store.get_attempt("a10")["phase"] == "ended"
