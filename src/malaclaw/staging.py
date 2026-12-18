"""Bounded, descriptor-relative copy of an attempt's out/ into a MalaClaw-owned staging folder.

Validation runs on this copy and the publish reads only from it, never from the live worker folder. Every path is
opened relative to a directory descriptor with O_NOFOLLOW, starting from the run's folder, so a symlink anywhere
under it is refused rather than followed. Symlinks, hard links (a link count above 1), special files, files not
declared by the job and files that change while being read are errors. Reads are bounded per file, in total and
in the number of entries.

The staging folder is mode 0700 under $MALACLAW_HOME. It shares the worker's user, so it is logically sealed
against normal workflows only: a process running as the same user can still tamper with it.
"""

from __future__ import annotations

import hashlib
import os
import stat
from dataclasses import dataclass
from pathlib import Path, PurePosixPath

from .artifacts import UnsafeArtifact

MAX_FILE_BYTES = 1 << 30
MAX_TOTAL_BYTES = 4 << 30
MAX_ENTRIES = 100_000
CHUNK = 1 << 20
_DIR_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | getattr(os, "O_CLOEXEC", 0)
_FILE_FLAGS = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | getattr(os, "O_CLOEXEC", 0)


@dataclass
class Limits:
    max_file: int = MAX_FILE_BYTES
    max_total: int = MAX_TOTAL_BYTES
    max_entries: int = MAX_ENTRIES


def _open_dir(parent: int, name: str) -> int:
    try:
        return os.open(name, _DIR_FLAGS, dir_fd=parent)
    except OSError as e:
        raise UnsafeArtifact(f"cannot open {name!r} as a real directory: {e}") from e


def open_under(root: Path, rel: PurePosixPath) -> int:
    """A descriptor for root/rel, opening each component relative to its parent with O_NOFOLLOW."""
    try:
        fd = os.open(root, _DIR_FLAGS)
    except OSError as e:
        raise UnsafeArtifact(f"cannot open {root} as a real directory: {e}") from e
    try:
        for part in rel.parts:
            if part in ("", ".", ".."):
                raise UnsafeArtifact(f"refusing path component {part!r}")
            nxt = _open_dir(fd, part)
            os.close(fd)
            fd = nxt
        return fd
    except BaseException:
        os.close(fd)
        raise


def _declared(rel: str, declared: list[str] | None) -> bool:
    return declared is None or any(rel == d or rel.startswith(d.rstrip("/") + "/") for d in declared)


class _Budget:
    def __init__(self, limits: Limits):
        self.limits, self.total, self.entries = limits, 0, 0

    def entry(self) -> None:
        self.entries += 1
        if self.entries > self.limits.max_entries:
            raise UnsafeArtifact(f"more than {self.limits.max_entries} entries")


def _copy_file(src_dir: int, name: str, before: os.stat_result, dst: Path, rel: str, budget: _Budget) -> str:
    try:
        fd = os.open(name, _FILE_FLAGS, dir_fd=src_dir)
    except OSError as e:
        raise UnsafeArtifact(f"cannot open {rel}: {e}") from e
    try:
        st = os.fstat(fd)
        if (st.st_dev, st.st_ino) != (before.st_dev, before.st_ino) or not stat.S_ISREG(st.st_mode):
            raise UnsafeArtifact(f"{rel} was replaced while being read")
        if st.st_nlink > 1:
            raise UnsafeArtifact(f"hard link not allowed: {rel}")
        h, n = hashlib.sha256(), 0
        out = os.open(dst, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_CLOEXEC", 0), 0o600)
        try:
            while True:
                chunk = os.read(fd, CHUNK)
                if not chunk:
                    break
                n += len(chunk)
                if n > st.st_size:  # grew while being read: stop at once rather than chase a writer
                    raise UnsafeArtifact(f"{rel} changed while being copied")
                budget.total += len(chunk)
                if n > budget.limits.max_file:
                    raise UnsafeArtifact(f"{rel} is larger than {budget.limits.max_file} bytes")
                if budget.total > budget.limits.max_total:
                    raise UnsafeArtifact(f"out/ is larger than {budget.limits.max_total} bytes")
                h.update(chunk)
                _write_all(out, chunk, rel)
        finally:
            os.close(out)
        after = os.fstat(fd)
        if n != st.st_size or (after.st_size, after.st_mtime_ns) != (st.st_size, st.st_mtime_ns):
            raise UnsafeArtifact(f"{rel} changed while being copied")
        return h.hexdigest()
    finally:
        os.close(fd)


def _write_all(fd: int, data: bytes, rel: str) -> None:
    """Write every byte: a short write continues from where it stopped, and a write that makes no progress is an
    error."""
    view = memoryview(data)
    while view:
        n = os.write(fd, view)
        if n <= 0:
            raise UnsafeArtifact(f"could not write the staged copy of {rel}")
        view = view[n:]


def verify(dest: Path, manifest: dict[str, str]) -> None:
    """The staged copy holds exactly the files of `manifest` (relative path -> SHA-256 of the source bytes as
    read), with the same content. Anything else, including a short or failed write, is an UnsafeArtifact."""
    found: dict[str, str] = {}
    for dirpath, dirs, files in os.walk(dest):
        for name in dirs + files:
            path = Path(dirpath) / name
            st = os.lstat(path)
            rel = path.relative_to(dest).as_posix()
            if stat.S_ISDIR(st.st_mode):
                continue
            if not stat.S_ISREG(st.st_mode):
                raise UnsafeArtifact(f"the staged copy has an unexpected entry: {rel}")
            h = hashlib.sha256()
            with open(path, "rb") as f:
                for chunk in iter(lambda: f.read(CHUNK), b""):
                    h.update(chunk)
            found[rel] = h.hexdigest()
    if found != manifest:
        bad = sorted(set(found) ^ set(manifest) | {k for k in found if manifest.get(k) != found[k]})
        raise UnsafeArtifact(f"the staged copy does not match what was read: {', '.join(bad[:5])}")


def _walk(src: int, dst: Path, prefix: str, declared, budget: _Budget, out: dict[str, str]) -> None:
    for name in sorted(os.listdir(src)):
        budget.entry()
        rel = f"{prefix}{name}"
        try:
            st = os.stat(name, dir_fd=src, follow_symlinks=False)
        except OSError as e:
            raise UnsafeArtifact(f"cannot read {rel}: {e}") from e
        if stat.S_ISLNK(st.st_mode):
            raise UnsafeArtifact(f"symlink not allowed: {rel}")
        if stat.S_ISDIR(st.st_mode):
            fd = _open_dir(src, name)
            try:
                got = os.fstat(fd)
                if (got.st_dev, got.st_ino) != (st.st_dev, st.st_ino):
                    raise UnsafeArtifact(f"{rel} was replaced while being read")
                (dst / name).mkdir(mode=0o700)
                _walk(fd, dst / name, rel + "/", declared, budget, out)
            finally:
                os.close(fd)
        elif stat.S_ISREG(st.st_mode):
            if st.st_nlink > 1:
                raise UnsafeArtifact(f"hard link not allowed: {rel}")
            if not _declared(rel, declared):
                raise UnsafeArtifact(f"undeclared file: {rel}")
            out[rel] = _copy_file(src, name, st, dst / name, rel, budget)
        else:
            raise UnsafeArtifact(f"not a regular file: {rel}")


def stage_out(run_root: Path, rel: PurePosixPath, dest: Path, declared: list[str] | None,
              limits: Limits | None = None) -> dict[str, str]:
    """Copy run_root/rel into `dest` (which must not exist) and return {relative path: sha256} of the copy.
    A missing source directory is an empty output."""
    dest.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    dest.mkdir(mode=0o700)
    budget, out = _Budget(limits or Limits()), {}
    try:
        fd = open_under(run_root, rel)
    except UnsafeArtifact:
        if not os.path.lexists(run_root / rel):
            return out
        raise
    try:
        _walk(fd, dest, "", declared, budget, out)
    finally:
        os.close(fd)
    return dict(sorted(out.items()))
