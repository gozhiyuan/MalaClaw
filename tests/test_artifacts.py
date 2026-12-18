import os
import time

import pytest

from malaclaw import artifacts
from malaclaw.artifacts import StaleFence, UnsafeArtifact
from helpers import make_attempt, make_run


def _src(tmp_path, name="src", content="hello"):
    d = tmp_path / name
    (d / "sub").mkdir(parents=True)
    (d / "a.txt").write_text(content)
    (d / "sub" / "b.txt").write_text("b")
    return d


def test_publish_is_content_addressed_and_idempotent(store, home, tmp_path):
    run = make_run(store)
    att = make_attempt(store, run)
    s1 = artifacts.publish(store, home, run, att, _src(tmp_path, "x"), "partial", fence=1)
    s2 = artifacts.publish(store, home, run, att, _src(tmp_path, "y"), "partial", fence=1)
    assert s1 == s2
    assert [p.name for p in home.artifacts.iterdir()] == [s1]
    assert (home.artifacts / s1 / "sub" / "b.txt").read_text() == "b"
    assert artifacts.verify(home, s1)
    assert store.get_run(run)["artifact_status"] == "partial"


def test_complete_sets_artifact_status(store, home, tmp_path):
    run = make_run(store)
    att = make_attempt(store, run)
    artifacts.publish(store, home, run, att, _src(tmp_path), "complete", fence=1)
    assert store.get_run(run)["artifact_status"] == "complete"
    artifacts.publish(store, home, run, att, _src(tmp_path, "z", "other"), "partial", fence=1)
    assert store.get_run(run)["artifact_status"] == "complete"


def test_stale_fence_rejected(store, home, tmp_path):
    run = make_run(store, fence=2)
    att = make_attempt(store, run, fence=1)
    with pytest.raises(StaleFence):
        artifacts.publish(store, home, run, att, _src(tmp_path), "complete", fence=1)
    # The fence is checked before the rename into the store, in the same transaction: nothing is left behind.
    assert artifacts.scan_orphans(store, home) == {"orphans": [], "stale_tmp": []}
    assert artifacts.latest(store, run, ("complete",)) is None


def test_publish_ended_attempt_rejected(store, home, tmp_path):
    run = make_run(store)
    att = make_attempt(store, run, phase="ended")
    with pytest.raises(StaleFence):
        artifacts.publish(store, home, run, att, _src(tmp_path), "complete", fence=1)


def test_verify_detects_corruption(store, home, tmp_path):
    run = make_run(store)
    att = make_attempt(store, run)
    sha = artifacts.publish(store, home, run, att, _src(tmp_path), "complete", fence=1)
    p = home.artifacts / sha / "a.txt"
    os.chmod(p, 0o644)
    p.write_text("tampered")
    assert not artifacts.verify(home, sha)


def test_symlink_refused(store, home, tmp_path):
    run = make_run(store)
    att = make_attempt(store, run)
    src = _src(tmp_path)
    (src / "key").symlink_to("/etc/hosts")
    with pytest.raises(UnsafeArtifact):
        artifacts.publish(store, home, run, att, src, "complete", fence=1)
    assert list(home.artifacts.iterdir()) == []


def test_stale_tmp_reported(store, home):
    old = home.tmp / "dead"
    old.mkdir()
    t = time.time() - 7200
    os.utime(old, (t, t))
    assert old in artifacts.scan_orphans(store, home)["stale_tmp"]


def test_input_publish_without_attempt(store, home, tmp_path):
    run = make_run(store)
    sha = artifacts.publish(store, home, run, None, _src(tmp_path), "input")
    assert artifacts.latest(store, run, ("input",)) == sha
