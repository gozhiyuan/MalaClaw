"""The observe-only sweep against mocked process snapshots and handle listings. Nothing is ever signalled."""

import os
import subprocess
from pathlib import Path

import pytest

from fakes.fake_scan import START, FakeScanner, proc
from malaclaw import sweep
from malaclaw.store import Store
from malaclaw.sweep import GAP, SURVIVOR, OpenHandle, ScanError

LATER = "Thu Dec 17 09:05:00 2026"
AGENT = 4100


class Clock:
    def __init__(self, t=1000.0):
        self.t = t

    def __call__(self):
        return self.t


def _attempt(store, attempt_id="att-sweep"):
    """A bare attempt row for the observation record's foreign key."""
    import time

    with store.tx() as c:
        c.execute("INSERT INTO runs(id, app, job_type, input_hash, spec_hash, spec_json, exec_status, "
                  "created_at, updated_at) VALUES(?,'a','j','i','s','{}','running',0,0)", (f"run-{attempt_id}",))
        c.execute("INSERT INTO attempts(id, run_id, seq, fence, phase, reserved_at, updated_at, backend) "
                  "VALUES(?, ?, 1, 1, 'running', ?, ?, 'orca')",
                  (attempt_id, f"run-{attempt_id}", time.time(), time.time()))
    return attempt_id


@pytest.fixture
def folder(tmp_path):
    f = tmp_path / "stages" / "run" / "attempt-1-x"
    (f / "out").mkdir(parents=True)
    (f / "out" / "a.txt").write_text("a")
    return f


@pytest.fixture
def observed(store, folder):
    """An attempt whose agent root (pid AGENT) is observed by a first poll at t=1000 with a 5 s interval."""
    att = _attempt(store)
    scanner = FakeScanner({AGENT: proc(AGENT)})
    clock = Clock()
    sweep.begin(store, att, "ctx_1", AGENT, 5.0)
    assert sweep.poll(store, att, scanner, folder, clock) == []
    return att, scanner, clock


# -- strict parsing ------------------------------------------------------------------------------------------------

PS_OK = (f"    1     0 {START} Ss\n  {os.getpid()}     1 {START} S+\n  4100     1 Thu Dec 17 09:00:01 2026 R\n")


def test_ps_table_parses_strictly():
    rows = sweep.parse_ps(PS_OK, me=os.getpid())
    assert rows[4100] == sweep.Proc(4100, 1, "Thu Dec 17 09:00:01 2026", "R")


@pytest.mark.parametrize("bad", [
    "  4100     1 Thu Dec 17 09:00:01 2026\n",               # no state column
    "  4100     1 Thu Dec 17 09:00:01 2026 Q\n",             # not a state
    "  4100     1 yesterday-ish 09:00:01 2026 S x\n",        # no start time
    "  4100     1 Thu Dec 17 09:00:01 2026 S\n  4100     1 Thu Dec 17 09:00:01 2026 S\n",  # duplicate pid
    "  abcd     1 Thu Dec 17 09:00:01 2026 S\n",
    "ps: some warning on stdout\n",
])
def test_ps_table_refuses_any_line_it_cannot_parse(bad):
    with pytest.raises(ScanError):
        sweep.parse_ps(PS_OK + bad, me=os.getpid())


def test_ps_table_without_pid_1_or_this_process_is_incomplete():
    with pytest.raises(ScanError, match="incomplete"):
        sweep.parse_ps(f"  4100     1 {START} S\n", me=os.getpid())


def test_ps_state_column_uses_the_shared_strict_parser():
    from malaclaw import accept

    assert sweep.PS_STATE is accept.PS_STATE


def test_lsof_output_parses_strictly():
    text = "p4100\nfcwd\nD0x1000012\ni77\nn/stage/attempt\nf3\naw\nD0x1000012\ni78\nn/stage/attempt/out/a.txt\n" \
           "fmem\nD0x1000012\ni79\nn/stage/attempt/lib.so\np4200\nf4\nar\n"
    rows = sweep.parse_lsof(text)
    assert rows[1] == OpenHandle(4100, "3", 0x1000012, 78, "/stage/attempt/out/a.txt", "w")
    assert rows[2].fd == "mem" and rows[3] == OpenHandle(4200, "4", None, None, "", "r")


@pytest.mark.parametrize("bad", ["p4100\nx1\n", "f3\n", "p4100\naw\n", "p4100\nf3\nDzz\n", "p41a\n", "p4100\n\nf3\n"])
def test_lsof_output_refuses_unknown_or_misplaced_fields(bad):
    with pytest.raises(ScanError):
        sweep.parse_lsof(bad)


def test_linux_maps_record_file_backed_mappings_with_their_permissions():
    rows = sweep.parse_maps(9, "7f00-7f10 rw-s 00000000 08:01 1234 /stage/attempt/out/db\n"
                               "7f10-7f20 r--p 00000000 00:00 0\n")
    assert rows == [OpenHandle(9, "mem", os.makedev(8, 1), 1234, "/stage/attempt/out/db", "rw-s")]
    with pytest.raises(ScanError):
        sweep.parse_maps(9, "garbage\n")


# -- scanners: every unknown is an error ---------------------------------------------------------------------------

def _result(rc=0, out=b"", err=b""):
    return subprocess.CompletedProcess([], rc, out, err)


@pytest.mark.parametrize("result,match", [
    (_result(1, PS_OK.encode()), "exit 1"),
    (_result(0, PS_OK.encode(), b"ps: permission denied for some processes"), "permission denied"),
    (_result(0, b"x" * (sweep.MAX_OUTPUT + 1)), "truncated"),
    (_result(0, b"\xff\xfe"), "undecodable"),
])
def test_process_scan_fails_closed(result, match):
    with pytest.raises(ScanError, match=match):
        sweep.SystemScanner(run=lambda argv: result, platform="darwin").processes()


def test_scanner_timeouts_and_missing_tools_are_errors(monkeypatch):
    def timeout(*a, **kw):
        raise subprocess.TimeoutExpired("lsof", 60)

    monkeypatch.setattr(subprocess, "run", timeout)
    with pytest.raises(ScanError, match="timed out"):
        sweep.SystemScanner(platform="darwin").handles()

    def missing(*a, **kw):
        raise FileNotFoundError("lsof")

    monkeypatch.setattr(subprocess, "run", missing)
    with pytest.raises(ScanError, match="could not run"):
        sweep.SystemScanner(platform="darwin").processes()


def test_lsof_warnings_make_the_handle_scan_partial():
    res = _result(0, b"p1\nfcwd\nn/\n", b"lsof: WARNING: can't stat() nfs file system /mnt")
    with pytest.raises(ScanError, match="WARNING"):
        sweep.SystemScanner(run=lambda argv: res, platform="darwin").handles()


def test_lsof_is_run_without_directory_pruning():
    seen = []
    sweep.SystemScanner(run=lambda argv: seen.append(argv) or _result(0, b""), platform="darwin").handles()
    assert seen == [sweep.LSOF_ARGV] and "+D" not in seen[0] and "-w" not in seen[0]


@pytest.mark.parametrize("platform", ["win32", "freebsd14", "cygwin"])
def test_unsupported_platforms_are_unknown(platform):
    s = sweep.SystemScanner(run=lambda argv: pytest.fail("must not run"), platform=platform)
    with pytest.raises(ScanError, match="unsupported platform"):
        s.processes()
    with pytest.raises(ScanError, match="unsupported platform"):
        s.handles()


@pytest.mark.skipif(os.geteuid() == 0, reason="root reads any directory")
def test_linux_handle_scan_permission_denial_is_unknown(tmp_path):
    proc_root = tmp_path / "proc"
    (proc_root / "123" / "fd").mkdir(parents=True)
    (proc_root / "123" / "fd").chmod(0)
    try:
        with pytest.raises(ScanError, match="permission denied"):
            sweep.proc_handles(proc_root)
    finally:
        (proc_root / "123" / "fd").chmod(0o700)


def test_linux_handle_scan_follows_descriptors_cwd_and_maps(tmp_path, folder):
    proc_root = tmp_path / "proc"
    base = proc_root / "321"
    (base / "fd").mkdir(parents=True)
    target = folder / "out" / "a.txt"
    os.symlink(target, base / "fd" / "3")
    os.symlink(folder, base / "cwd")
    os.symlink("/", base / "root")
    st = target.stat()
    maj, mnr = os.major(st.st_dev), os.minor(st.st_dev)
    (base / "maps").write_text(f"7f00-7f10 rw-s 00000000 {maj:02x}:{mnr:02x} {st.st_ino} {target}\n")
    (proc_root / "999").mkdir()  # exited while scanned: no fd folder
    rows = sweep.proc_handles(proc_root)
    assert {(r.fd, r.ino) for r in rows if r.pid == 321} >= {("3", st.st_ino), ("cwd", folder.stat().st_ino),
                                                            ("mem", st.st_ino)}


# -- observation ---------------------------------------------------------------------------------------------------

def _record(store, att):
    with store.read() as c:
        return sweep.Record.load(c, att)


def test_polls_follow_descendants_of_the_agent(store, folder, observed):
    att, scanner, clock = observed
    scanner.procs.update({4101: proc(4101, AGENT), 4102: proc(4102, 4101), 9000: proc(9000, 1)})
    clock.t += 5
    assert sweep.poll(store, att, scanner, folder, clock) == []
    assert _record(store, att).tracked == {str(AGENT): START, "4101": START, "4102": START}


def test_a_late_poll_is_an_observation_gap(store, folder, observed):
    att, scanner, clock = observed
    clock.t += 10.5  # more than twice the interval
    gaps = sweep.poll(store, att, scanner, folder, clock)
    assert gaps and gaps[0].startswith("missed_poll")


def test_missing_provenance_and_an_unseen_root_are_gaps(store, folder):
    att = _attempt(store, "att-noprov")
    sweep.begin(store, att, "ctx_9", None, 5.0)
    assert sweep.poll(store, att, FakeScanner(), folder, Clock())[0].startswith("missing_provenance")
    att2 = _attempt(store, "att-unseen")
    sweep.begin(store, att2, "ctx_10", 4999, 5.0)
    assert sweep.poll(store, att2, FakeScanner(), folder, Clock())[0].startswith("root_not_observed")


def test_a_failed_process_scan_is_a_gap(store, folder, observed):
    att, scanner, clock = observed
    scanner.fail_procs = "ps: operation not permitted"
    clock.t += 5
    assert any(g.startswith("process_scan_failed") for g in sweep.poll(store, att, scanner, folder, clock))


def test_pid_reuse_between_polls_is_a_conflicting_identity(store, folder, observed):
    att, scanner, clock = observed
    scanner.procs[AGENT] = proc(AGENT, start=LATER)  # the agent exited and its pid now belongs to someone else
    clock.t += 5
    gaps = sweep.poll(store, att, scanner, folder, clock)
    assert any(g.startswith("conflicting_identity") for g in gaps)
    inv = sweep.inventory(store, att, scanner, [folder], clock)
    assert inv.cls == GAP and inv.evidence["survivors"] == []  # the reused pid is never taken for the agent


# -- end-of-attempt inventory --------------------------------------------------------------------------------------

def test_clean_inventory_still_reports_containment_unverified(store, folder, observed):
    att, scanner, clock = observed
    del scanner.procs[AGENT]
    clock.t += 5
    inv = sweep.inventory(store, att, scanner, [folder], clock)
    assert inv.cls is None and inv.containment == "unverified" and inv.evidence["containment"] == "unverified"


def test_a_recorded_descendant_still_alive_is_a_known_survivor(store, folder, observed):
    att, scanner, clock = observed
    scanner.procs[4101] = proc(4101, AGENT)
    clock.t += 5
    sweep.poll(store, att, scanner, folder, clock)
    del scanner.procs[AGENT]
    scanner.procs[4101] = proc(4101, 1)  # reparented after the agent exited (nohup, setsid, background)
    clock.t += 5
    inv = sweep.inventory(store, att, scanner, [folder], clock)
    assert inv.cls == SURVIVOR and inv.evidence["survivors"] == [{"pid": 4101, "start": START}]


def test_descendant_missed_between_polls_is_caught_only_through_an_open_handle(store, folder, observed):
    att, scanner, clock = observed
    # A child started and detached between two polls: it is never seen as a descendant.
    del scanner.procs[AGENT]
    scanner.procs[4300] = proc(4300, 1)
    clock.t += 5
    assert sweep.inventory(store, att, scanner, [folder], clock).cls is None  # the observational limit
    st = (folder / "out" / "a.txt").stat()
    scanner.handle_rows = [OpenHandle(4300, "5", st.st_dev, st.st_ino, str(folder / "out" / "a.txt"), "w")]
    clock.t += 5
    inv = sweep.inventory(store, att, scanner, [folder], clock)
    assert inv.cls == SURVIVOR and {"pid": 4300, "start": START, "via": "handle"} in inv.evidence["survivors"]


def test_partial_handle_scan_is_a_gap_not_a_clean_result(store, folder, observed):
    att, scanner, clock = observed
    del scanner.procs[AGENT]
    scanner.fail_handles = "lsof: WARNING: can't stat() fuse file system"
    clock.t += 5
    inv = sweep.inventory(store, att, scanner, [folder], clock)
    assert inv.cls == GAP and any(g.startswith("inventory_incomplete") for g in inv.reasons)


def test_renamed_handle_is_matched_by_device_and_inode(store, folder, observed, tmp_path):
    att, scanner, clock = observed
    f = folder / "out" / "held.txt"
    f.write_text("x")
    clock.t += 5
    sweep.poll(store, att, scanner, folder, clock)  # the poll records the file's inode
    moved = tmp_path / "elsewhere.txt"
    os.rename(f, moved)  # renamed out of the folder; the holder keeps the same inode
    st = moved.stat()
    del scanner.procs[AGENT]
    scanner.procs[4400] = proc(4400)
    scanner.handle_rows = [OpenHandle(4400, "7", st.st_dev, st.st_ino, str(moved), "u")]
    clock.t += 5
    assert sweep.inventory(store, att, scanner, [folder], clock).cls == SURVIVOR


def test_unlinked_handle_is_matched_by_its_path(store, folder, observed):
    att, scanner, clock = observed
    del scanner.procs[AGENT]
    scanner.procs[4401] = proc(4401)
    scanner.handle_rows = [OpenHandle(4401, "8", 1, 999999, f"{folder}/out/tmp.db (deleted)", "w")]
    clock.t += 5
    assert sweep.inventory(store, att, scanner, [folder], clock).cls == SURVIVOR


def test_writable_mapping_into_the_folder_is_a_survivor(store, folder, observed):
    att, scanner, clock = observed
    st = (folder / "out" / "a.txt").stat()
    del scanner.procs[AGENT]
    scanner.procs[4402] = proc(4402)
    scanner.handle_rows = [OpenHandle(4402, "mem", st.st_dev, st.st_ino, "/somewhere/else", "rw-s")]
    clock.t += 5
    inv = sweep.inventory(store, att, scanner, [folder], clock)
    assert inv.cls == SURVIVOR and inv.evidence["handles"][0]["fd"] == "mem"


def test_handle_holder_missing_from_the_process_table_is_a_gap(store, folder, observed):
    att, scanner, clock = observed
    del scanner.procs[AGENT]
    scanner.handle_rows = [OpenHandle(4999, "3", None, None, f"{folder}/out/a.txt", "w")]
    clock.t += 5
    assert sweep.inventory(store, att, scanner, [folder], clock).cls == GAP


def test_cwd_inside_the_folder_counts_as_a_handle_and_is_noted(store, folder, observed):
    att, scanner, clock = observed
    del scanner.procs[AGENT]
    scanner.procs[4403] = proc(4403)
    scanner.handle_rows = [OpenHandle(4403, "cwd", None, None, str(folder), "")]
    clock.t += 5
    inv = sweep.inventory(store, att, scanner, [folder], clock)
    assert inv.cls == SURVIVOR and any(n.startswith("cwd:") for n in inv.evidence["notes"])


def test_empty_scans_after_a_missed_child_never_clear_the_gap(store, folder, observed):
    att, scanner, clock = observed
    clock.t += 60  # the watcher missed polls: a child may have come and gone unseen
    sweep.poll(store, att, scanner, folder, clock)
    del scanner.procs[AGENT]
    for _ in range(3):
        clock.t += 5
        inv = sweep.inventory(store, att, scanner, [folder], clock)
        assert inv.cls == GAP and any(g.startswith("missed_poll") for g in inv.reasons)


def test_folder_listing_is_bounded(store, folder, observed, monkeypatch):
    att, scanner, clock = observed
    monkeypatch.setattr(sweep, "MAX_TREE_ENTRIES", 1)
    clock.t += 5
    assert any(g.startswith("folder_scan_failed") for g in sweep.poll(store, att, scanner, folder, clock))


def test_watcher_polls_until_the_attempt_leaves_running(store, folder):
    att = _attempt(store, "att-watch")
    with store.tx() as c:
        c.execute("UPDATE attempts SET workdir=? WHERE id=?", (str(folder), att))
    sweep.begin(store, att, "ctx_w", AGENT, 5.0)
    scanner, clock, slept = FakeScanner({AGENT: proc(AGENT)}), Clock(), []

    def sleep(seconds):
        slept.append(seconds)
        clock.t += seconds
        if len(slept) == 3:
            with store.tx() as c:
                c.execute("UPDATE attempts SET phase='ended' WHERE id=?", (att,))

    sweep.watch(store, att, scanner, sleep=sleep, now=clock)
    assert slept == [5.0, 5.0, 5.0] and _record(store, att).polls == 3 and _record(store, att).gaps == []


def test_observations_survive_a_restart(home, folder, observed):
    att, _scanner, _clock = observed
    assert _record(Store(home), att).tracked == {str(AGENT): START}


def test_watcher_is_started_isolated_from_the_callers_directory(home, monkeypatch):
    from fakes.originals import REAL_SPAWN_WATCHER

    seen = {}
    monkeypatch.setattr(subprocess, "Popen", lambda argv, **kw: seen.update(argv=argv, **kw))
    monkeypatch.setenv("PYTHONPATH", "/somewhere/writable")
    REAL_SPAWN_WATCHER(home, "att-x")
    assert seen["argv"][1:4] == ["-P", "-m", "malaclaw.sweep"] and seen["cwd"] == str(home.root)
    assert "PYTHONPATH" not in seen["env"] and seen["env"]["MALACLAW_HOME"] == str(home.root)
    assert seen["start_new_session"] is True
