"""The observe-only sweep against mocked process snapshots and handle listings. Nothing is ever signalled."""

import os
import subprocess
from pathlib import Path

import pytest

from fakes.fake_scan import START, FakeScanner, proc
from malaclaw import sweep
from malaclaw.store import Store
from malaclaw.sweep import GAP, SURVIVOR, MarkerRead, OpenHandle, ScanError

LATER = "Thu Dec 17 09:05:00 2026"
EARLIER = "Thu Dec 17 08:00:00 2026"   # before the attempt began
BEGAN = sweep._epoch(START)
AGENT, SHELL, TTY, TERM = 4100, 4000, "ttys001", "term_000001"


def agent_procs() -> dict:
    """Orca's terminal shell (session leader on the attempt's terminal) and the agent root under it."""
    return {SHELL: proc(SHELL, 1, tty=TTY, sid=SHELL), AGENT: proc(AGENT, SHELL, tty=TTY, sid=SHELL)}


def child(pid, ppid, **kw):
    """A descendant in the agent's session and terminal unless told otherwise."""
    return proc(pid, ppid, **{"tty": TTY, "sid": SHELL, "pgid": AGENT, **kw})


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


def agent_scanner() -> FakeScanner:
    scanner = FakeScanner(agent_procs())
    scanner.markers[AGENT] = MarkerRead(True, TERM)
    scanner.markers[SHELL] = sweep.UNREADABLE  # a platform binary: the OS withholds its environment
    return scanner


@pytest.fixture
def observed(store, folder):
    """An attempt whose agent root (pid AGENT, marker TERM, on TTY) is found by a first poll at t=1000 with a 5 s
    interval."""
    att = _attempt(store)
    scanner = agent_scanner()
    clock = Clock()
    sweep.begin(store, att, "ctx_1", TERM, BEGAN, 5.0)
    assert sweep.poll(store, att, scanner, folder, clock) == []
    return att, scanner, clock


# -- strict parsing ------------------------------------------------------------------------------------------------

ME = os.getpid()
PS_OK = (f"    1     0     1     0 ??       {START} Ss\n  {ME}     1  {ME}   501 ttys002  {START} S+\n"
         "  4100  4000  4100   501 ttys001  Thu Dec 17 09:00:01 2026 R\n")


def test_ps_table_parses_strictly():
    rows = sweep.parse_ps(PS_OK, me=ME)
    assert rows[4100] == sweep.Proc(4100, 4000, "Thu Dec 17 09:00:01 2026", "R", pgid=4100, uid=501, tty="ttys001")
    assert rows[1].tty == ""  # no controlling terminal


@pytest.mark.parametrize("bad", [
    "  4100  4000  4100   501 ttys001  Thu Dec 17 09:00:01 2026\n",           # no state column
    "  4100  4000  4100   501 ttys001  Thu Dec 17 09:00:01 2026 Q\n",         # not a state
    "  4100  4000  4100   501 ttys001  yesterday-ish 09:00:01 2026 S x\n",    # no start time
    "  4100  4000  4100   501 ttys001  Thu Dec 17 09:00:01 2026 S\n"
    "  4100  4000  4100   501 ttys001  Thu Dec 17 09:00:01 2026 S\n",         # duplicate pid
    "  abcd  4000  4100   501 ttys001  Thu Dec 17 09:00:01 2026 S\n",
    "  4100  4000  4100   501 Thu Dec 17 09:00:01 2026 S\n",                  # no terminal column
    "ps: some warning on stdout\n",
])
def test_ps_table_refuses_any_line_it_cannot_parse(bad):
    with pytest.raises(ScanError):
        sweep.parse_ps(PS_OK + bad, me=os.getpid())


def test_an_unreadable_state_is_kept_and_counts_as_alive():
    rows = sweep.parse_ps(PS_OK + f"  4300  4100  4100   501 ttys001  {START}     ?\n"
                                  f"  4301  4100  4100   501 ttys001  {START}     ?E\n", me=ME)
    assert rows[4300].stat == "?" and not rows[4300].zombie and not rows[4301].zombie
    with pytest.raises(ScanError):
        sweep.parse_ps(PS_OK + f"  4302  4100  4100   501 ttys001  {START}     ?Q\n", me=ME)


def test_ps_table_without_pid_1_or_this_process_is_incomplete():
    with pytest.raises(ScanError, match="incomplete"):
        sweep.parse_ps(f"  4100  4000  4100   501 ttys001  {START} S\n", me=os.getpid())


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

def end_agent(scanner):
    """The agent and Orca's terminal shell exit (Orca released the terminal)."""
    for pid in (AGENT, SHELL):
        scanner.procs.pop(pid, None)


def _record(store, att):
    with store.read() as c:
        return sweep.Record.load(c, att)


def test_polls_follow_descendants_of_the_agent(store, folder, observed):
    att, scanner, clock = observed
    scanner.procs.update({4101: child(4101, AGENT), 4102: child(4102, 4101), 9000: proc(9000, 1)})
    clock.t += 5
    assert sweep.poll(store, att, scanner, folder, clock) == []
    rec = _record(store, att)
    assert set(rec.tracked) == {str(SHELL), str(AGENT), "4101", "4102"}  # the shell: on the terminal, after start
    assert rec.root["roots"] == {str(AGENT): START} and rec.root["tty"] == TTY
    assert rec.root["sids"] == [SHELL] and rec.root["pgids"] == sorted({SHELL, AGENT})


def test_a_late_poll_is_an_observation_gap(store, folder, observed):
    att, scanner, clock = observed
    clock.t += 10.5  # more than twice the interval
    gaps = sweep.poll(store, att, scanner, folder, clock)
    assert gaps and gaps[0].startswith("missed_poll")


def test_missing_provenance_and_an_unseen_root_are_gaps(store, folder):
    att = _attempt(store, "att-noprov")
    sweep.begin(store, att, "ctx_9", None, BEGAN, 5.0, "the receipts name no terminal")
    assert sweep.poll(store, att, FakeScanner(), folder, Clock())[0].startswith("missing_provenance")
    att2 = _attempt(store, "att-unseen")
    sweep.begin(store, att2, "ctx_10", "term_000010", BEGAN, 5.0)
    scanner = FakeScanner(agent_procs())
    scanner.markers[AGENT] = sweep.UNREADABLE  # the root's environment cannot be read
    assert sweep.poll(store, att2, scanner, folder, Clock()) == []  # it may simply not have started yet
    inv = sweep.inventory(store, att2, scanner, [folder], Clock(1005))
    assert inv.cls == GAP and any(g.startswith("missing_provenance: no process carried") for g in inv.reasons)


def test_a_failed_process_scan_is_a_gap(store, folder, observed):
    att, scanner, clock = observed
    scanner.fail_procs = "ps: operation not permitted"
    clock.t += 5
    assert any(g.startswith("process_scan_failed") for g in sweep.poll(store, att, scanner, folder, clock))


def test_pid_reuse_between_polls_is_a_conflicting_identity(store, folder, observed):
    att, scanner, clock = observed
    end_agent(scanner)
    scanner.procs[AGENT] = proc(AGENT, start=LATER, pgid=7777, sid=7777)  # the pid now belongs to someone else
    del scanner.markers[AGENT]
    clock.t += 5
    gaps = sweep.poll(store, att, scanner, folder, clock)
    assert any(g.startswith("conflicting_identity") for g in gaps)
    inv = sweep.inventory(store, att, scanner, [folder], clock)
    assert inv.cls == GAP and inv.evidence["survivors"] == []  # the reused pid is never taken for the agent


# -- end-of-attempt inventory --------------------------------------------------------------------------------------

def test_clean_inventory_still_reports_containment_unverified(store, folder, observed):
    att, scanner, clock = observed
    end_agent(scanner)
    clock.t += 5
    inv = sweep.inventory(store, att, scanner, [folder], clock)
    assert inv.cls is None and inv.containment == "unverified" and inv.evidence["containment"] == "unverified"


def test_a_recorded_descendant_still_alive_is_a_known_survivor(store, folder, observed):
    att, scanner, clock = observed
    scanner.procs[4101] = proc(4101, AGENT, sid=4101, pgid=4101)  # setsid while still attached
    clock.t += 5
    sweep.poll(store, att, scanner, folder, clock)
    for pid in (AGENT, SHELL):
        del scanner.procs[pid]
    scanner.procs[4101] = proc(4101, 1, sid=4101, pgid=4101)  # reparented after the agent exited
    clock.t += 5
    inv = sweep.inventory(store, att, scanner, [folder], clock)
    assert inv.cls == SURVIVOR and inv.evidence["survivors"] == [{"pid": 4101, "start": START, "via": "process_group"}]


def test_descendant_missed_between_polls_is_caught_only_through_an_open_handle(store, folder, observed):
    att, scanner, clock = observed
    # A child started and detached between two polls: it is never seen as a descendant.
    end_agent(scanner)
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
    end_agent(scanner)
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
    end_agent(scanner)
    scanner.procs[4400] = proc(4400)
    scanner.handle_rows = [OpenHandle(4400, "7", st.st_dev, st.st_ino, str(moved), "u")]
    clock.t += 5
    assert sweep.inventory(store, att, scanner, [folder], clock).cls == SURVIVOR


def test_unlinked_handle_is_matched_by_its_path(store, folder, observed):
    att, scanner, clock = observed
    end_agent(scanner)
    scanner.procs[4401] = proc(4401)
    scanner.handle_rows = [OpenHandle(4401, "8", 1, 999999, f"{folder}/out/tmp.db (deleted)", "w")]
    clock.t += 5
    assert sweep.inventory(store, att, scanner, [folder], clock).cls == SURVIVOR


def test_writable_mapping_into_the_folder_is_a_survivor(store, folder, observed):
    att, scanner, clock = observed
    st = (folder / "out" / "a.txt").stat()
    end_agent(scanner)
    scanner.procs[4402] = proc(4402)
    scanner.handle_rows = [OpenHandle(4402, "mem", st.st_dev, st.st_ino, "/somewhere/else", "rw-s")]
    clock.t += 5
    inv = sweep.inventory(store, att, scanner, [folder], clock)
    assert inv.cls == SURVIVOR and inv.evidence["handles"][0]["fd"] == "mem"


def test_handle_holder_missing_from_the_process_table_is_a_gap(store, folder, observed):
    att, scanner, clock = observed
    end_agent(scanner)
    scanner.handle_rows = [OpenHandle(4999, "3", None, None, f"{folder}/out/a.txt", "w")]
    clock.t += 5
    assert sweep.inventory(store, att, scanner, [folder], clock).cls == GAP


def test_cwd_inside_the_folder_counts_as_a_handle_and_is_noted(store, folder, observed):
    att, scanner, clock = observed
    end_agent(scanner)
    scanner.procs[4403] = proc(4403)
    scanner.handle_rows = [OpenHandle(4403, "cwd", None, None, str(folder), "")]
    clock.t += 5
    inv = sweep.inventory(store, att, scanner, [folder], clock)
    assert inv.cls == SURVIVOR and any(n.startswith("cwd:") for n in inv.evidence["notes"])


def test_empty_scans_after_a_missed_child_never_clear_the_gap(store, folder, observed):
    att, scanner, clock = observed
    clock.t += 60  # the watcher missed polls: a child may have come and gone unseen
    sweep.poll(store, att, scanner, folder, clock)
    end_agent(scanner)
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
    sweep.begin(store, att, "ctx_w", TERM, BEGAN, 5.0)
    scanner, clock, slept = agent_scanner(), Clock(), []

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
    assert _record(Store(home), att).tracked == {str(AGENT): START, str(SHELL): START}


def test_watcher_is_started_isolated_from_the_callers_directory(home, monkeypatch):
    from fakes.originals import REAL_SPAWN_WATCHER

    seen = {}
    monkeypatch.setattr(subprocess, "Popen", lambda argv, **kw: seen.update(argv=argv, **kw))
    monkeypatch.setenv("PYTHONPATH", "/somewhere/writable")
    REAL_SPAWN_WATCHER(home, "att-x")
    assert seen["argv"][1:4] == ["-P", "-m", "malaclaw.sweep"] and seen["cwd"] == str(home.root)
    assert "PYTHONPATH" not in seen["env"] and seen["env"]["MALACLAW_HOME"] == str(home.root)
    assert seen["start_new_session"] is True


# -- attempt ownership: marker (root only), parent chain, terminal, process group and session -----------------------

def _inv(store, att, scanner, folder, clock):
    clock.t += 5
    return sweep.inventory(store, att, scanner, [folder], clock)


def test_a_background_or_nohup_descendant_never_polled_is_owned_by_its_session_and_terminal(store, folder,
                                                                                           observed):
    """Started and reparented between two polls, it is still in the agent's session and on its terminal."""
    att, scanner, clock = observed
    end_agent(scanner)
    scanner.procs[4500] = child(4500, 1)
    scanner.markers[4500] = sweep.UNREADABLE  # /bin/sh: its environment is withheld, which is not a gap
    inv = _inv(store, att, scanner, folder, clock)
    assert inv.cls == SURVIVOR and [x["pid"] for x in inv.evidence["survivors"]] == [4500]


def test_a_later_process_on_the_attempts_terminal_is_owned(store, folder, observed):
    att, scanner, clock = observed
    end_agent(scanner)
    scanner.procs[4600] = proc(4600, 1, tty=TTY, sid=4600, pgid=4600, start=LATER)
    inv = _inv(store, att, scanner, folder, clock)
    assert inv.cls == SURVIVOR and [x["pid"] for x in inv.evidence["survivors"]] == [4600]
    assert sweep.owned(scanner.processes(), {"tty": TTY, "began_at": BEGAN}, {}, os.getpid()) == {4600: "terminal"}


def test_a_double_fork_keeps_the_process_group_and_is_owned(store, folder, observed):
    att, scanner, clock = observed
    end_agent(scanner)
    scanner.procs[4650] = proc(4650, 1, tty="", sid=9999, pgid=AGENT)  # tty and session lost, group kept
    inv = _inv(store, att, scanner, folder, clock)
    assert inv.cls == SURVIVOR and inv.evidence["survivors"][0]["via"] == "process_group"


def test_a_setsid_child_seen_attached_records_its_new_session_for_later_descendants(store, folder, observed):
    att, scanner, clock = observed
    scanner.procs[4700] = proc(4700, AGENT, tty="", sid=4700, pgid=4700)  # setsid, still a child at this poll
    clock.t += 5
    sweep.poll(store, att, scanner, folder, clock)
    assert 4700 in _record(store, att).root["sids"]
    end_agent(scanner)
    del scanner.procs[4700]
    scanner.procs[4701] = proc(4701, 1, tty="", sid=4700, pgid=4701)  # its child, daemonised, never polled
    inv = _inv(store, att, scanner, folder, clock)
    assert inv.cls == SURVIVOR and [x["pid"] for x in inv.evidence["survivors"]] == [4701]


def test_a_setsid_between_polls_with_nothing_open_escapes(store, folder, observed):
    """The documented limit: a new session started between two polls, holding nothing in the folder."""
    att, scanner, clock = observed
    end_agent(scanner)
    scanner.procs[4800] = proc(4800, 1, tty="", sid=4800, pgid=4800)
    scanner.markers[4800] = sweep.UNREADABLE
    assert _inv(store, att, scanner, folder, clock).cls is None


def test_a_marker_bearing_survivor_is_owned_even_when_detached(store, folder, observed):
    att, scanner, clock = observed
    end_agent(scanner)
    scanner.procs[4950] = proc(4950, 1, tty="", sid=4950, pgid=4950)
    scanner.markers[4950] = MarkerRead(True, TERM)  # e.g. a node or python helper that kept the environment
    inv = _inv(store, att, scanner, folder, clock)
    assert inv.cls == SURVIVOR and inv.evidence["survivors"][0]["via"] == "marker"


def test_an_unrelated_sentinel_is_never_counted(store, folder, observed):
    att, scanner, clock = observed
    scanner.procs[4900] = proc(4900, 1, tty="ttys009", sid=4900, pgid=4900, start=LATER)
    scanner.markers[4900] = MarkerRead(True, "term_999999")  # another terminal's marker
    scanner.procs[4901] = proc(4901, 1, tty="", sid=4901, pgid=4901, start=LATER)  # no marker at all
    clock.t += 5
    assert sweep.poll(store, att, scanner, folder, clock) == []
    end_agent(scanner)
    assert _inv(store, att, scanner, folder, clock).cls is None
    assert {"4900", "4901"}.isdisjoint(_record(store, att).tracked)


def test_a_process_that_predates_the_attempt_on_its_terminal_is_a_collision(store, folder):
    att = _attempt(store, "att-old-tty")
    sweep.begin(store, att, "ctx_c", TERM, BEGAN, 5.0)
    scanner = agent_scanner()
    scanner.procs[4400] = proc(4400, 1, tty=TTY, sid=4400, pgid=4400, start=EARLIER)  # a reused terminal
    gaps = sweep.poll(store, att, scanner, folder, Clock())
    assert any(g.startswith("collision: pid 4400") and "terminal" in g for g in gaps), gaps


def test_two_open_attempts_on_one_terminal_collide(store, folder, observed):
    att, scanner, _clock = observed
    att2 = _attempt(store, "att-second")
    sweep.begin(store, att2, "ctx_2", "term_000002", BEGAN, 5.0)
    scanner.markers[AGENT] = MarkerRead(True, "term_000002")  # the same terminal answers for the second one
    gaps = sweep.poll(store, att2, scanner, folder, Clock())
    assert any(g.startswith(f"collision: attempt {att}") for g in gaps), gaps


def test_a_terminal_handle_is_never_reused_by_another_attempt(store, folder, observed):
    att2 = _attempt(store, "att-reuse")
    sweep.begin(store, att2, "ctx_3", TERM, BEGAN, 5.0)
    with store.read() as c:
        assert sweep.Record.load(c, att2).gaps[0].startswith("terminal_reused")


def test_a_root_without_a_controlling_terminal_is_a_gap(store, folder):
    att = _attempt(store, "att-notty")
    sweep.begin(store, att, "ctx_n", TERM, BEGAN, 5.0)
    scanner = FakeScanner({AGENT: proc(AGENT, 1, tty="")})
    scanner.markers[AGENT] = MarkerRead(True, TERM)
    assert sweep.poll(store, att, scanner, folder, Clock())[0].startswith("root_terminal_unknown")


def test_only_this_users_processes_started_after_the_attempt_are_asked_for_a_marker(store, folder):
    att = _attempt(store, "att-cost")
    sweep.begin(store, att, "ctx_k", TERM, BEGAN, 5.0)
    scanner = agent_scanner()
    scanner.procs[5000] = proc(5000, 1, start=EARLIER)
    scanner.procs[5001] = proc(5001, 1, start=LATER, uid=os.getuid() + 1)
    asked = []
    real = scanner.marker
    scanner.marker = lambda pid: asked.append(pid) or real(pid)
    sweep.poll(store, att, scanner, folder, Clock())
    assert 5000 not in asked and 5001 not in asked and AGENT in asked


def test_the_default_poll_interval_is_one_second(home, monkeypatch):
    monkeypatch.delenv("MALACLAW_OBSERVE_INTERVAL", raising=False)
    assert home.observe_interval() == 1.0 and sweep.DEFAULT_INTERVAL == 1.0


def test_session_ids_come_from_getsid_and_an_exited_process_is_dropped(monkeypatch):
    text = PS_OK + f"  4200  4100  4100   501 ttys001  {START} S\n"
    scanner = sweep.SystemScanner(run=lambda argv: _result(0, text.encode()), platform="darwin")

    def getsid(pid):
        if pid == 4200:
            raise ProcessLookupError(pid)
        return {4100: 4000}.get(pid, pid)

    monkeypatch.setattr(scanner, "getsid", getsid)
    rows = scanner.processes()
    assert rows[4100].sid == 4000 and 4200 not in rows

    def denied(pid):
        raise PermissionError(pid)

    monkeypatch.setattr(scanner, "getsid", denied)
    with pytest.raises(ScanError, match="session"):
        scanner.processes()


def test_a_watcher_of_an_attempt_nobody_collects_stops_after_a_bound(store, folder):
    att = _attempt(store, "att-forgotten")
    with store.tx() as c:
        c.execute("UPDATE attempts SET workdir=?, deadline_at=? WHERE id=?", (str(folder), 1000.0, att))
    sweep.begin(store, att, "ctx_f", TERM, BEGAN, 5.0)
    clock = Clock(1000.0 + sweep.WATCH_AFTER_DEADLINE + 1)
    sweep.watch(store, att, agent_scanner(), sleep=lambda s: pytest.fail("must not keep polling"), now=clock)


# -- observed from before the send ---------------------------------------------------------------------------------

def prepared(store, began=BEGAN, interval=5.0, phase="dispatching"):
    att = _attempt(store)
    with store.tx() as c:
        c.execute("UPDATE attempts SET phase=? WHERE id=?", (phase, att))
        sweep.prepare(c, att, began, interval)
    return att


def test_a_descendant_that_detached_before_the_reply_is_linked_from_the_buffer(store, folder):
    """Before worker-start answers, the agent starts a child that calls setsid at once and is reparented to init by
    the time the handle is known. The buffer saw its parent, so it is linked, and its new session is recorded."""
    att = prepared(store)
    scanner = agent_scanner()
    scanner.procs[4200] = proc(4200, AGENT, tty="", sid=4200, pgid=4200)  # setsid before any handle is known
    assert sweep.poll(store, att, scanner, folder, Clock(BEGAN + 1)) == []
    with store.read() as c:
        raw = c.execute("SELECT root_json FROM observations WHERE attempt_id=?", (att,)).fetchone()[0]
    assert TERM not in raw  # only digests of markers are buffered
    scanner.procs[4200] = proc(4200, 1, tty="", sid=4200, pgid=4200)  # reparented
    del scanner.procs[AGENT]  # and the agent has exited by the time the reply arrives
    assert sweep.attach(store, att, "ctx_1", TERM, BEGAN, 5.0) is True
    scanner.procs[4300] = proc(4300, 1, tty="", sid=4200, pgid=4300)  # a later process in that session
    gaps = sweep.poll(store, att, scanner, folder, Clock(BEGAN + 2))
    with store.read() as c:
        rec = sweep.Record.load(c, att)
    assert gaps == [] and rec.root["roots"] == {str(AGENT): START} and rec.root["tty"] == TTY
    assert "4200" in rec.tracked and 4200 in rec.root["sids"] and "pending" not in rec.root
    owned = sweep.owned(scanner.processes(), rec.root, rec.tracked, ME)
    assert {4200, 4300} <= set(owned)  # 4300 only through the session the buffer recorded


def test_an_unrelated_process_in_the_buffer_is_never_linked(store, folder):
    att = prepared(store)
    scanner = agent_scanner()
    scanner.procs[4500] = proc(4500, 1, tty="", sid=4500, pgid=4500)  # someone else's, started meanwhile
    scanner.markers[4500] = MarkerRead(True, "term_other")
    sweep.poll(store, att, scanner, folder, Clock(BEGAN + 1))
    sweep.attach(store, att, "ctx_1", TERM, BEGAN, 5.0)
    with store.read() as c:
        rec = sweep.Record.load(c, att)
    assert "4500" not in rec.tracked and 4500 not in rec.root["sids"]


@pytest.mark.parametrize("delay, late", [(1.0, False), (10.0, False), (10.1, True), (120.0, True)])
def test_the_first_poll_is_measured_from_the_send(store, folder, delay, late):
    att = prepared(store)
    gaps = sweep.poll(store, att, agent_scanner(), folder, Clock(BEGAN + delay))
    assert any(g.startswith("late_first_observation") for g in gaps) is late, gaps


def test_a_handle_never_attached_is_missing_provenance_at_the_inventory(store, folder):
    att = prepared(store, phase="running")
    inv = sweep.inventory(store, att, agent_scanner(), [folder], Clock(BEGAN + 1))
    assert inv.cls == GAP and any("never attached" in r for r in inv.reasons), inv.reasons


@pytest.mark.parametrize("phase", ["ended", "quarantined", "reserved"])
def test_a_poll_records_nothing_once_the_attempt_is_not_observed(store, folder, phase):
    att = prepared(store, phase=phase)
    with store.read() as c:
        before = sweep.version(c, att)
    failing = FakeScanner({})
    failing.processes = lambda: (_ for _ in ()).throw(ScanError("ps: operation not permitted"))
    assert sweep.poll(store, att, failing, folder, Clock(BEGAN + 500)) == []
    with store.read() as c:
        assert sweep.version(c, att) == before


def test_a_full_buffer_is_a_gap_a_later_scan_cannot_answer(store, folder, monkeypatch):
    from malaclaw import quarantine

    monkeypatch.setattr(sweep, "MAX_PENDING", 2)
    att = prepared(store)
    scanner = agent_scanner()
    for pid in (4601, 4602, 4603):
        scanner.procs[pid] = proc(pid, 1, tty="", sid=pid, pgid=pid)
    gaps = sweep.poll(store, att, scanner, folder, Clock(BEGAN + 1))
    full = [g for g in gaps if g.startswith("buffer_overflow")]
    assert full and not full[0].startswith(quarantine.RESCAN_RESOLVES)


@pytest.mark.parametrize("readable_from", ["before_attach", "after_attach"])
def test_a_root_marker_read_late_still_links_a_child_the_buffer_saw(store, folder, readable_from):
    """The agent's environment cannot be read at first (it is still starting). Its child calls setsid and is
    reparented to init. The buffer keeps the child's parent until the root's marker is read, before or after the
    handle is attached, and then links the child."""
    att = prepared(store)
    scanner = agent_scanner()
    scanner.markers[AGENT] = sweep.UNREADABLE
    scanner.procs[4200] = proc(4200, AGENT, tty="", sid=4200, pgid=4200)
    assert sweep.poll(store, att, scanner, folder, Clock(BEGAN + 1)) == []
    scanner.procs[4200] = proc(4200, 1, tty="", sid=4200, pgid=4200)  # reparented, its parent unknown now
    if readable_from == "before_attach":
        scanner.markers[AGENT] = MarkerRead(True, TERM)
        sweep.poll(store, att, scanner, folder, Clock(BEGAN + 2))
    sweep.attach(store, att, "ctx_1", TERM, BEGAN, 5.0)
    with store.read() as c:
        rec = sweep.Record.load(c, att)
    if readable_from == "after_attach":
        assert not rec.root["roots"] and "pending" in rec.root  # kept: no root yet
        scanner.markers[AGENT] = MarkerRead(True, TERM)
    gaps = sweep.poll(store, att, scanner, folder, Clock(BEGAN + 3))
    with store.read() as c:
        rec = sweep.Record.load(c, att)
    assert gaps == [] and rec.root["roots"] == {str(AGENT): START}
    assert "4200" in rec.tracked and 4200 in rec.root["sids"] and "pending" not in rec.root


def test_closing_an_unattached_observation_drops_the_buffer(store, folder):
    att = prepared(store)
    scanner = agent_scanner()
    scanner.procs[4500] = proc(4500, 1, tty="", sid=4500, pgid=4500)
    sweep.poll(store, att, scanner, folder, Clock(BEGAN + 1))
    with store.tx() as c:
        assert "pending" in sweep.Record.load(c, att).root
        sweep.close_in(c, att)
        root = sweep.Record.load(c, att).root
    assert "pending" not in root and "4500" not in str(root)
