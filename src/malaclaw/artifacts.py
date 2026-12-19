"""Content-addressed, immutable artifact snapshots with fenced publication.

Order: copy to tmp -> hash -> atomic rename into artifacts/<sha> -> fenced DB commit.
A directory without a DB row is an orphan, never accepted work.
"""

from __future__ import annotations

import hashlib
import json
import os
import shutil
import stat
import time
import uuid
from pathlib import Path

from .home import Home
from .store import Store

MANIFEST = "manifest.json"
STALE_TMP_SECONDS = 3600


class StaleFence(Exception):
    """The publishing attempt is no longer the run's current, live attempt."""


class ObservationChanged(StaleFence):
    """The attempt's observation recorded something new (a gap) after the inventory that cleared it."""


class UnsafeArtifact(Exception):
    """The source directory contains something other than regular files and directories."""


def _file_sha(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def manifest_for(root: Path) -> dict[str, str]:
    out: dict[str, str] = {}
    for dirpath, dirnames, filenames in os.walk(root, followlinks=False):
        for name in dirnames + filenames:
            p = Path(dirpath) / name
            mode = os.lstat(p).st_mode
            if stat.S_ISLNK(mode):
                raise UnsafeArtifact(f"symlink not allowed: {p.relative_to(root)}")
            if not (stat.S_ISDIR(mode) or stat.S_ISREG(mode)):
                raise UnsafeArtifact(f"not a regular file: {p.relative_to(root)}")
        for name in filenames:
            p = Path(dirpath) / name
            rel = p.relative_to(root).as_posix()
            if rel == MANIFEST:
                continue
            out[rel] = _file_sha(p)
    return dict(sorted(out.items()))


def manifest_sha(manifest: dict[str, str]) -> str:
    return hashlib.sha256(json.dumps(manifest, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def artifact_path(home: Home, sha: str) -> Path:
    return home.artifacts / sha


def stage(home: Home, src_dir: Path) -> tuple[str, Path]:
    manifest = manifest_for(src_dir)  # validates before copying anything
    tmp = home.tmp / f"stage-{uuid.uuid4().hex}"
    shutil.copytree(src_dir, tmp, symlinks=True, ignore=shutil.ignore_patterns(MANIFEST))
    if manifest_for(tmp) != manifest:
        shutil.rmtree(tmp, ignore_errors=True)
        raise UnsafeArtifact("source changed while being copied")
    (tmp / MANIFEST).write_text(json.dumps(manifest, indent=1, sort_keys=True))
    return manifest_sha(manifest), tmp


def _make_readonly(root: Path) -> None:
    for dirpath, _dirs, files in os.walk(root):
        for f in files:
            os.chmod(Path(dirpath) / f, 0o444)


def publish(store: Store, home: Home, run_id: str, attempt_id: str | None, src_dir: Path, kind: str,
            fence: int | None = None, check=None, finalize=None, precommit=None) -> str:
    """Stage, then rename into the store and record the row in one transaction, only while the attempt is the
    run's current, live attempt and is not quarantined. See publish_set for the hooks."""
    return publish_set(store, home, run_id, attempt_id, [(src_dir, kind)], fence=fence, check=check,
                       finalize=finalize, precommit=precommit)[0]


def publish_set(store: Store, home: Home, run_id: str, attempt_id: str | None, items: list[tuple[Path, str]],
                fence: int | None = None, check=None, finalize=None, precommit=None) -> list[str]:
    """Publish several folders as one unit: every row, and the attempt's final disposition, commit in one
    transaction or none of them do. `precommit()` runs after staging and just before that transaction (for work
    that cannot hold the write lock, such as a fresh scan) and refuses by raising StaleFence. `check(conn)` runs
    first in the transaction and `finalize(conn)` last, after every row is written; either may refuse the same
    way. A refused publish records nothing (a folder already renamed into the store stays unreferenced until
    scan_orphans)."""
    staged: list[tuple[str, Path, str]] = []
    try:
        for src_dir, kind in items:
            sha, tmp = stage(home, src_dir)
            staged.append((sha, tmp, kind))
            _make_readonly(tmp)
        if precommit is not None:
            precommit()
        with store.tx() as c:
            if attempt_id is not None:
                a = c.execute("SELECT fence, phase FROM attempts WHERE id=?", (attempt_id,)).fetchone()
                r = c.execute("SELECT current_fence FROM runs WHERE id=?", (run_id,)).fetchone()
                q = c.execute("SELECT 1 FROM quarantines WHERE attempt_id=? AND cleared_at IS NULL",
                              (attempt_id,)).fetchone()
                if a is None or r is None or a["phase"] in ("ended", "quarantined") or q is not None \
                        or a["fence"] != r["current_fence"] or (fence is not None and fence != a["fence"]):
                    raise StaleFence(f"attempt {attempt_id} may not publish to run {run_id}")
                if check is not None:
                    check(c)
            elif any(kind != "input" for _sha, _tmp, kind in staged):
                raise StaleFence("only input artifacts may be published without an attempt")
            for sha, tmp, kind in staged:
                target = artifact_path(home, sha)
                try:
                    os.rename(tmp, target)
                except OSError:
                    if not target.exists():
                        raise
                now = time.time()
                c.execute("INSERT OR IGNORE INTO artifacts VALUES(?,?,?,?,?)", (sha, run_id, attempt_id, kind, now))
                if attempt_id is not None:  # every attempt's publication is recorded, even of identical bytes
                    c.execute("INSERT OR IGNORE INTO artifact_provenance VALUES(?,?,?,?,?)",
                              (sha, run_id, kind, attempt_id, now))
                if kind == "complete":
                    store.set_run(c, run_id, artifact_status="complete")
                elif kind == "partial":
                    c.execute("UPDATE runs SET artifact_status='partial' WHERE id=? AND artifact_status='none'",
                              (run_id,))
            if finalize is not None:
                finalize(c)
    finally:
        for _sha, tmp, _kind in staged:
            if tmp.exists():
                _clear_tmp(tmp)  # refused, or identical content already stored
    return [sha for sha, _tmp, _kind in staged]


def _clear_tmp(tmp: Path) -> None:
    for dirpath, _dirs, _files in os.walk(tmp):
        os.chmod(dirpath, 0o700)
    shutil.rmtree(tmp, ignore_errors=True)


def verify(home: Home, sha: str) -> bool:
    root = artifact_path(home, sha)
    try:
        recorded = json.loads((root / MANIFEST).read_text())
        return manifest_sha(recorded) == sha and manifest_for(root) == recorded
    except (OSError, ValueError, UnsafeArtifact):
        return False


# Eligibility for reuse or as a seed. An `artifacts` row is one stored blob per (sha256, run, kind); every attempt
# that published it has its own `artifact_provenance` row. A publication by an attempt that was ever quarantined
# (settled or not) never counts; the blob is eligible when it is an input, or when some publication of it does count
# (the row's first publisher, for rows recorded before provenance existed, or any provenance row).
CLEAN = "NOT IN (SELECT attempt_id FROM quarantines)"
ELIGIBLE = (f"(attempt_id IS NULL OR attempt_id {CLEAN} OR EXISTS (SELECT 1 FROM artifact_provenance p WHERE "
            "p.sha256=artifacts.sha256 AND p.run_id=artifacts.run_id AND p.kind=artifacts.kind AND "
            f"p.attempt_id {CLEAN}))")


def latest(store: Store, run_id: str, kinds: tuple[str, ...]) -> str | None:
    """The blob of one of `kinds` most recently published for the run by a publication that counts (see
    ELIGIBLE)."""
    marks = ",".join("?" * len(kinds))
    q = ("SELECT sha256 FROM (SELECT sha256, kind, attempt_id, created_at FROM artifacts WHERE run_id=? UNION ALL "
         "SELECT sha256, kind, attempt_id, created_at FROM artifact_provenance WHERE run_id=?) "
         f"WHERE kind IN ({marks}) AND (attempt_id IS NULL OR attempt_id {CLEAN}) ORDER BY created_at DESC LIMIT 1")
    with store.read() as c:
        r = c.execute(q, (run_id, run_id, *kinds)).fetchone()
    return r["sha256"] if r else None


def listing(c, run_id: str) -> list[dict]:
    """Every stored blob of the run with the attempts that published it and whether it is eligible."""
    rows = [dict(r) for r in c.execute(
        f"SELECT sha256, kind, attempt_id, created_at, {ELIGIBLE} AS eligible FROM artifacts WHERE run_id=? "
        "ORDER BY created_at", (run_id,))]
    for r in rows:
        r["eligible"] = bool(r["eligible"])
        r["from_quarantined"] = not r["eligible"]
        by = [p["attempt_id"] for p in c.execute(
            "SELECT attempt_id FROM artifact_provenance WHERE sha256=? AND run_id=? AND kind=? ORDER BY created_at",
            (r["sha256"], run_id, r["kind"]))]
        r["published_by"] = ([r["attempt_id"]] if r["attempt_id"] and r["attempt_id"] not in by else []) + by
    return rows


def scan_orphans(store: Store, home: Home) -> dict:
    with store.read() as c:
        known = {r["sha256"] for r in c.execute("SELECT DISTINCT sha256 FROM artifacts")}
    orphans = sorted(p.name for p in home.artifacts.iterdir() if p.is_dir() and p.name not in known)
    cutoff = time.time() - STALE_TMP_SECONDS
    stale = sorted(p for p in home.tmp.iterdir() if p.stat().st_mtime < cutoff)
    return {"orphans": orphans, "stale_tmp": stale}
