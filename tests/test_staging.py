"""Bounded, descriptor-relative staged copies of an attempt's out/."""

import os
import stat
from pathlib import Path, PurePosixPath

import pytest

from malaclaw import staging
from malaclaw.artifacts import UnsafeArtifact

REL = PurePosixPath("attempt-1-x") / "out"


@pytest.fixture
def run_root(tmp_path):
    root = tmp_path / "stages" / "run"
    out = root / "attempt-1-x" / "out"
    (out / "bundle").mkdir(parents=True)
    (out / "bundle" / "s.txt").write_text("final")
    return root


def stage(run_root, tmp_path, declared=("bundle",), **limits):
    return staging.stage_out(run_root, REL, tmp_path / "private" / "out", list(declared) if declared else None,
                             staging.Limits(**limits) if limits else None)


def test_copy_is_private_and_hashed(run_root, tmp_path):
    files = stage(run_root, tmp_path)
    assert list(files) == ["bundle/s.txt"]
    copy = tmp_path / "private" / "out"
    assert (copy / "bundle" / "s.txt").read_text() == "final"
    assert stat.S_IMODE(copy.stat().st_mode) == 0o700
    assert stat.S_IMODE((copy / "bundle" / "s.txt").stat().st_mode) == 0o600


def test_missing_out_is_an_empty_output(tmp_path):
    root = tmp_path / "stages" / "run"
    (root / "attempt-1-x").mkdir(parents=True)
    assert staging.stage_out(root, REL, tmp_path / "p" / "out", None) == {}


def test_symlink_inside_out_is_refused(run_root, tmp_path):
    os.symlink("/etc/hosts", run_root / REL / "bundle" / "link")
    with pytest.raises(UnsafeArtifact, match="symlink"):
        stage(run_root, tmp_path)


def test_symlinked_out_or_attempt_folder_is_refused(run_root, tmp_path):
    elsewhere = tmp_path / "elsewhere"
    elsewhere.mkdir()
    (run_root / "attempt-1-x").rename(run_root / "real")
    os.symlink(run_root / "real", run_root / "attempt-1-x")
    with pytest.raises(UnsafeArtifact, match="real directory"):
        stage(run_root, tmp_path)


def test_hard_link_is_refused(run_root, tmp_path):
    os.link(run_root / REL / "bundle" / "s.txt", tmp_path / "outside-link")
    with pytest.raises(UnsafeArtifact, match="hard link"):
        stage(run_root, tmp_path)


def test_special_file_is_refused(run_root, tmp_path):
    os.mkfifo(run_root / REL / "bundle" / "pipe")
    with pytest.raises(UnsafeArtifact, match="not a regular file"):
        stage(run_root, tmp_path)


def test_undeclared_file_is_refused(run_root, tmp_path):
    (run_root / REL / "notes.txt").write_text("not an output")
    with pytest.raises(UnsafeArtifact, match="undeclared file: notes.txt"):
        stage(run_root, tmp_path)


def test_reads_are_bounded(run_root, tmp_path):
    with pytest.raises(UnsafeArtifact, match="larger than 3 bytes"):
        stage(run_root, tmp_path, max_file=3)
    with pytest.raises(UnsafeArtifact, match="more than 1 entries"):
        stage(run_root, tmp_path / "again", max_entries=1)


def test_writer_racing_the_copy_is_detected(run_root, tmp_path, monkeypatch):
    target = run_root / REL / "bundle" / "s.txt"
    real_read, raced = os.read, []

    def racing_read(fd, n):
        data = real_read(fd, n)
        if data and not raced:
            raced.append(True)
            with open(target, "a") as f:  # a survivor appends while the copy is being taken
                f.write("more")
        return data

    monkeypatch.setattr(staging.os, "read", racing_read)
    with pytest.raises(UnsafeArtifact, match="changed while being copied"):
        stage(run_root, tmp_path)


def test_a_write_after_the_copy_does_not_reach_the_copy(run_root, tmp_path):
    stage(run_root, tmp_path)
    (run_root / REL / "bundle" / "s.txt").write_text("tampered after staging")
    assert (tmp_path / "private" / "out" / "bundle" / "s.txt").read_text() == "final"


def test_component_paths_cannot_escape():
    with pytest.raises(UnsafeArtifact):
        staging.open_under(Path("/"), PurePosixPath("..") / "etc")
