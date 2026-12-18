"""Environment reads extract the terminal marker and nothing else. Synthetic environments carry fake secret values;
only the marker value may reach any result, store row, receipt, quarantine record, output or exception. Nothing
here reads a real process's environment."""

import ctypes
import json
import os
import sqlite3
import sys
import time
from pathlib import Path

import pytest

from fakes import fake_orca
from fakes.fake_scan import OrcaStateScanner, lstart, proc
from malaclaw import cli, quarantine, sweep
from malaclaw.backends.orca import OrcaBackend
from malaclaw.sweep import MarkerRead
from test_orca_backend import Env

SECRET = "synthetic-secret-7f3a9c"   # not a real credential; must never appear anywhere
HANDLE = "term_000042"


def env_entries(marker: str | None = HANDLE, extra: tuple[bytes, ...] = ()) -> list[bytes]:
    rows = [b"PATH=/usr/bin:/bin", f"ORCA_AGENT_HOOK_TOKEN={SECRET}".encode(),
            f"ORCA_AGENT_LAUNCH_TOKEN={SECRET}-launch".encode(), f"API_KEY={SECRET}-api".encode(), *extra]
    if marker is not None:
        rows.insert(2, f"ORCA_TERMINAL_HANDLE={marker}".encode())
    return rows


def procargs(argv: list[bytes], env: list[bytes], exe: bytes = b"/usr/local/bin/agent") -> bytes:
    """A KERN_PROCARGS2 block: argc, the executable path, NUL padding, argv, then the environment."""
    return (len(argv).to_bytes(4, sys.byteorder) + exe + b"\0\0\0\0" + b"\0".join(argv) + b"\0"
            + b"\0".join(env) + b"\0\0\0")


def test_only_the_marker_is_extracted():
    read = sweep.marker_from_entries(env_entries())
    assert read == MarkerRead(True, HANDLE)
    assert SECRET not in repr(read) and SECRET not in str(read)


@pytest.mark.parametrize("entries,expected", [
    ([], sweep.UNREADABLE),                                                       # nothing readable
    (env_entries(marker=None), MarkerRead(True)),                                 # readable, no marker
    (env_entries(extra=(b"ORCA_TERMINAL_HANDLE=term_000043",)), sweep.UNREADABLE),  # ambiguous
    (env_entries(marker="term 1; rm -rf"), MarkerRead(True)),                     # not shaped like a handle
    (env_entries(marker=SECRET + "é"), MarkerRead(True)),                   # not ASCII
])
def test_marker_edge_cases(entries, expected):
    entries = [e if isinstance(e, bytes) else e.encode() for e in entries]
    read = sweep.marker_from_entries(entries)
    assert read == expected and SECRET not in repr(read)


def test_procargs_skips_arguments_by_count_so_an_argument_cannot_spoof_the_marker():
    raw = procargs([b"agent", b"ORCA_TERMINAL_HANDLE=term_spoofed"], env_entries())
    assert sweep.marker_from_procargs(raw) == MarkerRead(True, HANDLE)
    only_args = procargs([b"agent", b"ORCA_TERMINAL_HANDLE=term_spoofed"], [])
    assert sweep.marker_from_procargs(only_args) == sweep.UNREADABLE  # a withheld environment


@pytest.mark.parametrize("raw", [b"", b"\x01\x00", b"\xff\xff\xff\xff/x\0a\0", b"\x05\x00\x00\x00/x\0a\0",
                                 (2).to_bytes(4, sys.byteorder) + b"no-nul-anywhere" + SECRET.encode()])
def test_malformed_blocks_are_unreadable_and_never_raise(raw):
    read = sweep.marker_from_procargs(raw)
    assert read == sweep.UNREADABLE and SECRET not in repr(read)


def test_darwin_read_goes_through_kern_procargs2_and_clears_its_buffer(monkeypatch):
    block = procargs([b"agent"], env_entries())
    buffers = []

    class FakeLibc:
        def sysctl(self, mib, n, buf, size_ref, newp, newlen):
            assert list(mib) == [1, 49, 4242] and n == 3
            size = size_ref._obj
            if buf is None:
                size.value = len(block)
            else:
                ctypes.memmove(buf, block, len(block))
                size.value = len(block)
                buffers.append(buf)
            return 0

    monkeypatch.setattr(sweep.ctypes, "CDLL", lambda *a, **kw: FakeLibc())
    read = sweep.SystemScanner(platform="darwin").marker(4242)
    assert read == MarkerRead(True, HANDLE)
    assert buffers and set(bytes(buffers[0])) == {0}  # zeroed before it was dropped


def test_darwin_read_failures_are_unreadable_without_detail(monkeypatch):
    class Failing:
        def sysctl(self, *a):
            raise RuntimeError(f"boom {SECRET}")

    monkeypatch.setattr(sweep.ctypes, "CDLL", lambda *a, **kw: Failing())
    assert sweep.SystemScanner(platform="darwin").marker(1) == sweep.UNREADABLE


def test_linux_read_is_bounded_and_fails_closed(tmp_path, monkeypatch):
    root = tmp_path / "proc"
    (root / "7").mkdir(parents=True)
    (root / "7" / "environ").write_bytes(b"\0".join(env_entries()) + b"\0")
    scanner = sweep.SystemScanner(platform="linux", proc_root=root)
    assert scanner.marker(7) == MarkerRead(True, HANDLE)
    assert scanner.marker(8) == sweep.UNREADABLE  # gone or not ours
    monkeypatch.setattr(sweep, "MAX_ENV_BYTES", 16)
    assert scanner.marker(7) == sweep.UNREADABLE  # larger than the bound


class SecretEnvScanner(OrcaStateScanner):
    """The fake process table, with each agent's marker read from a synthetic environment full of secrets through
    the real parser, plus a detached helper whose environment also carries them."""

    def marker(self, pid):
        agents = self.agents()
        if pid in agents:
            raw = procargs([b"claude", b"--flag"], env_entries(agents[pid]["terminal"]))
            return sweep.marker_from_procargs(raw)
        if pid == 7300:
            return sweep.marker_from_entries(env_entries(self.helper_marker))
        return super().marker(pid)


@pytest.fixture
def env(home, store, tmp_path, fake_bin, monkeypatch):
    scanner = SecretEnvScanner(Path(os.environ["FAKE_ORCA_STATE"]))
    scanner.helper_marker = None
    monkeypatch.setattr(sweep, "default_scanner", lambda: scanner)
    monkeypatch.setattr(sweep, "spawn_watcher", lambda home_, attempt: None)
    monkeypatch.setenv("MALACLAW_OBSERVE_INTERVAL", "3600")
    e = Env(home, store, tmp_path)
    e.scanner = scanner
    return e


def everything(env, capsys, results) -> str:
    """Every place a value could surface: results, every store row, files under the home, CLI output."""
    for args in (["status"], ["quarantine", "list"], ["orca", "pending"]):
        cli.main(args)
    for q in [r["attempt_id"] for r in quarantine.active(env.store)]:
        cli.main(["quarantine", "show", q])
    out = capsys.readouterr()
    raw = sqlite3.connect(env.home.root / "malaclaw.db")
    dump = "\n".join(raw.iterdump())
    raw.close()
    assert "INSERT INTO \"observations\"" in dump  # the dump really covers the observation rows
    files = "".join(p.read_bytes().decode("utf-8", "replace") for p in env.home.root.rglob("*")
                    if p.is_file() and not p.name.startswith("malaclaw.db"))
    return json.dumps(results, default=str) + out.out + out.err + dump + files


def test_a_completed_attempt_leaves_only_the_marker_value_anywhere(env, capsys):
    res = env.start()
    assert env.collect(res["run"]) == {"result": "running"}
    fake_orca.report(env.state_path, res["dispatch"], files={"bundle/s.txt": "final"})
    done = env.collect(res["run"])
    assert done["result"] == "completed", done
    seen = everything(env, capsys, [res, done])
    assert SECRET not in seen
    assert "ORCA_AGENT_HOOK_TOKEN" not in seen and "API_KEY" not in seen
    with env.store.read() as c:
        root = json.loads(c.execute("SELECT root_json FROM observations").fetchone()[0])
    assert root["terminal"] == env.state()["dispatches"][-1]["terminal"] and root["roots"]


def test_a_quarantined_attempt_leaves_only_the_marker_value_anywhere(env, capsys):
    res = env.start()
    env.scanner.helper_marker = env.state()["dispatches"][-1]["terminal"]
    env.scanner.procs[7300] = proc(7300, 1, start=lstart(time.time() + 1), tty="")
    fake_orca.report(env.state_path, res["dispatch"], files={"bundle/s.txt": "final"})
    got = env.collect(res["run"])
    assert got["result"] == "quarantined" and got["class"] == "known_survivor", got
    seen = everything(env, capsys, [res, got])
    assert SECRET not in seen and "ORCA_AGENT_LAUNCH_TOKEN" not in seen


def test_a_scan_that_fails_mid_read_reports_no_environment_text(env, monkeypatch):
    res = env.start()

    def explode(pid):
        raise sweep.ScanError("ps failed")  # the only text a failure carries is the scanner's own

    monkeypatch.setattr(env.scanner, "processes", lambda: explode(0))
    fake_orca.report(env.state_path, res["dispatch"], files={"bundle/s.txt": "final"})
    got = env.collect(res["run"])
    assert got["result"] == "quarantined" and SECRET not in json.dumps(got)
