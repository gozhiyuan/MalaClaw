"""T03: the saved snapshot is authoritative on resume."""
import os
import sys

import pytest

from malaclaw import artifacts, jobs
from malaclaw.jobs import JobSpec, WorkspacePlan
from helpers import make_attempt, make_run


def _seed(tmp_path):
    orig = tmp_path / "orig"
    (orig / "assets" / "fig").mkdir(parents=True)
    (orig / "manuscript.md").write_text("original")
    (orig / "assets" / "fig" / "data.csv").write_text("a,1")
    (orig / "removed.md").write_text("old file")
    return orig


def _partial(tmp_path):
    part = tmp_path / "partial"
    (part / "assets" / "fig").mkdir(parents=True)
    (part / "manuscript.md").write_text("newer revision")
    (part / "assets" / "fig" / "data.csv").write_text("a,2")
    for dp, _d, fs in os.walk(part):
        for f in fs:
            os.chmod(os.path.join(dp, f), 0o444)
    return part


def spec_with_seed(orig):
    return JobSpec(app="t", job_type="rev", version="1", inputs={}, adapter="script",
                   adapter_options={"argv": ["true"]}, prompt="", outputs=[],
                   workspace=WorkspacePlan(seed_out={"manuscript.md": str(orig / "manuscript.md"),
                                                     "assets": str(orig / "assets"),
                                                     "removed.md": str(orig / "removed.md")}))


def test_snapshot_wins_over_original_seed(home, tmp_path):
    wd = jobs.prepare_workdir(home, "att-r", spec_with_seed(_seed(tmp_path)), seed_dir=_partial(tmp_path))
    out = wd / "out"
    assert (out / "manuscript.md").read_text() == "newer revision"
    assert (out / "assets" / "fig" / "data.csv").read_text() == "a,2"
    assert not (out / "removed.md").exists()
    assert os.access(out / "manuscript.md", os.W_OK) and os.access(out / "assets" / "fig" / "data.csv", os.W_OK)


def test_first_attempt_uses_seed(home, tmp_path):
    wd = jobs.prepare_workdir(home, "att-s", spec_with_seed(_seed(tmp_path)))
    assert (wd / "out" / "manuscript.md").read_text() == "original"
    assert (wd / "out" / "removed.md").exists()


def test_resume_refuses_corrupt_snapshot(store, home, tmp_path):
    run = make_run(store, "rc")
    with store.tx() as c:
        store.set_run(c, run, spec_json=spec_with_seed(_seed(tmp_path)).to_json(), exec_status="interrupted")
    make_attempt(store, run, "ac", phase="running")
    sha = artifacts.publish(store, home, run, "ac", _partial(tmp_path), "partial", fence=1)
    with store.tx() as c:
        store.set_attempt(c, "ac", phase="ended")
    p = home.artifacts / sha / "manuscript.md"
    os.chmod(p, 0o644)
    p.write_text("tampered")
    with pytest.raises(jobs.NotResumable, match="snapshot"):
        jobs.resume(store, home, run)
    assert store.live_attempt(run) is None
    assert store.get_run(run)["exec_status"] == "interrupted"


def test_preparation_error_is_terminal_non_dispatch(store, home, tmp_path):
    s = spec_with_seed(_seed(tmp_path))
    s.workspace.readonly = {"sources": str(tmp_path / "does-not-exist")}
    adm = jobs.submit(s, home=home)
    a = store.get_attempt(adm.attempt_id)
    assert (a["phase"], a["dispatch"], a["outcome"]) == ("ended", "known_not_dispatched", "preparation_failed")
    r = store.get_run(adm.run_id)
    assert (r["exec_status"], r["reason"]) == ("failed", "preparation_failed")
    assert "does-not-exist" in r["next_action"]
