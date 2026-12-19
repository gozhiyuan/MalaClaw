"""The opt-in isolated-runtime harness refuses what it cannot prove, checked offline. No real Orca runs here:
the keeper and identity tests use a scripted stand-in for the Orca CLI (tests/fakes/stub_orca_runtime.py).

Covered: signals go only to the harness's own children through Popen handles (a source check plus mocked
signals); leftover processes are reported, never signalled, and a failed process scan keeps the directory; the
runtime identity is bound at launch and re-checked at every entry point (up, the wrapper, verify, down); the
directory's ownership record; the fake agents' identity; the fake agent's descriptor-relative writes, heartbeat
and leases; and the CI gate."""
import importlib.util
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import threading
import time
from pathlib import Path

import pytest

HERE = Path(__file__).parent
sys.path.insert(0, str(HERE / "isolated_orca"))
import ownership  # noqa: E402
import runtime  # noqa: E402
from ownership import Observer, ProcInfo, ScanError  # noqa: E402

TOKEN = "a" * 48
START = "Tue Jan  2 00:00:00 2026"
STUB = HERE / "fakes" / "stub_orca_runtime.py"


# -- no signal ever goes to an inspected PID ----------------------------------------------------------

SIGNAL_CALL = re.compile(r"os\.kill\(|killpg|pthread_kill|\.send_signal\(|\.terminate\(\)|\.kill\(\)|"
                         r"\bkill\s+-|\bpkill\b|\bkillall\b")
HARNESS_SOURCES = [*(HERE / "isolated_orca").glob("*.py"), HERE / "fakes" / "fake_orca_agent.py"]


def test_only_popen_handles_are_ever_signalled():
    """Every signal call in the harness is a method of a Popen handle the caller created itself: the keeper's
    serve child, and the MalaClaw process the CLI-crash proof started."""
    found = {}
    for path in HARNESS_SOURCES:
        for n, line in enumerate(path.read_text().splitlines(), 1):
            if SIGNAL_CALL.search(line) and not line.lstrip().startswith("#"):
                found[f"{path.name}:{n}"] = line.strip()
    allowed = {"p.kill()  # SIGKILL, by handle", "p.send_signal(signal.SIGINT)", "p.terminate()", "p.kill()",
               "p.send_signal(signal.SIGKILL)  # our own unreaped child (MalaClaw), between the start request "
               "and its reply"}
    assert set(found.values()) <= allowed, found
    where = {k.split(":")[0] for k in found}
    assert where <= {"runtime.py", "test_isolated_orca_recovery.py"}, found
    keeper_src = Path(runtime.__file__).read_text()
    body = keeper_src[keeper_src.index("def keeper_main"):keeper_src.index("def _artifacts")]
    assert sum(1 for k in found if k.startswith("runtime.py")) == sum(
        1 for ln in body.splitlines() if SIGNAL_CALL.search(ln))  # all of runtime.py's are in the keeper


class Forbidden:
    """os.kill, os.killpg and Popen signalling, patched to fail loudly if anything calls them."""

    def __init__(self, monkeypatch):
        self.calls = []
        for mod, name in ((os, "kill"), (os, "killpg")):
            monkeypatch.setattr(mod, name, self._fail(name))
        for name in ("send_signal", "terminate", "kill"):
            monkeypatch.setattr(subprocess.Popen, name, self._fail(f"Popen.{name}"))

    def _fail(self, name):
        def f(*a, **k):
            self.calls.append((name, a))
            raise AssertionError(f"{name} called with {a}")
        return f


# -- the observer: report only, and a failed scan is an error ---------------------------------------

def _proc(pid, text, ppid=1):
    return ProcInfo(pid, ppid, pid, START, text)


def _observer(root, procs, cwds=None, me=1000):
    rows = [_proc(me, "pytest", ppid=900), _proc(900, "zsh"), *procs]
    return Observer(root, TOKEN, lister=lambda: rows, cwds=lambda: cwds or {}, me=me)


def test_leftovers_are_found_by_token_path_or_working_directory(tmp_path):
    obs = _observer(tmp_path, [_proc(2000, f"node runtime {ownership.TOKEN_VAR}={TOKEN}"),
                               _proc(2001, f"sleep 60 {tmp_path}/data"),
                               _proc(2002, "/bin/sh -c loop"),
                               _proc(2003, "unrelated")],
                    cwds={2002: str(tmp_path / "work"), 2003: "/elsewhere", 900: str(tmp_path)})
    assert [p.pid for p in obs.leftovers()] == [2000, 2001, 2002]  # the observer and its parents excluded
    assert "pid 2001: sleep 60" in ownership.describe(obs.leftovers())


def _completed(rc=0, out="", err=""):
    return subprocess.CompletedProcess([], rc, out, err)


def _ps_line(pid, text="x"):
    return f"{pid} 1 {pid} {START} {text}"


@pytest.mark.parametrize("result, why", [
    (_completed(1, "", "ps: permission denied"), "failed"),
    (_completed(0, _ps_line(os.getpid()) + "\n" + _ps_line(1), "warning"), "failed"),
    (_completed(0, _ps_line(os.getpid()) + "\n" + _ps_line(1) + "\ngarbage line"), "unparsable"),
    (_completed(0, _ps_line(1)), "incomplete"),
    (_completed(0, ""), "incomplete"),
])
def test_a_failed_or_incomplete_process_scan_raises(result, why):
    with pytest.raises(ScanError, match=why):
        ownership.list_procs(run=lambda argv: result)


def test_a_failed_working_directory_scan_raises():
    with pytest.raises(ScanError):
        ownership.list_cwds(run=lambda argv: _completed(1, "", "lsof: no access"))


def test_a_missing_process_reads_as_none_but_a_failed_query_raises():
    assert ownership.read_proc(4242, run=lambda argv: _completed(1, "", "")) is None
    with pytest.raises(ScanError):
        ownership.read_proc(4242, run=lambda argv: _completed(1, "", "ps: illegal option"))


# -- teardown fails closed and never signals --------------------------------------------------------

@pytest.fixture
def no_ci(monkeypatch):
    monkeypatch.delenv("CI", raising=False)


def _new_root(parent: Path, name="malaclaw-iso.test") -> Path:
    root = Path(os.path.realpath(parent)) / name
    root.mkdir(mode=0o700)
    return root


def _snapshot(root: Path) -> list[str]:
    return sorted(str(p.relative_to(root)) for p in root.rglob("*"))


@pytest.fixture
def scaffolded(tmp_path, no_ci):
    root = _new_root(tmp_path)
    runtime.scaffold(root)
    return root


class FixedObserver:
    def __init__(self, result):
        self.result = result

    def leftovers(self):
        if isinstance(self.result, Exception):
            raise self.result
        return self.result


def test_teardown_reports_leftovers_with_pid_and_command_and_keeps_the_directory(scaffolded, monkeypatch):
    forbidden = Forbidden(monkeypatch)
    lease = scaffolded / runtime.LEASES / "agent-1.lease"
    lease.write_text("1")
    before = set(_snapshot(scaffolded)) - {str(lease.relative_to(scaffolded))}
    left = [_proc(2000, "/bin/sh -c sleep-loop malaclaw-fake-sleeper:x")]
    with pytest.raises(runtime.IsolationError, match=r"none signalled: pid 2000: /bin/sh -c sleep-loop"):
        runtime.down(scaffolded, obs=FixedObserver(left), settle=0.2)
    assert set(_snapshot(scaffolded)) == before and not lease.exists()  # leases deleted, nothing else touched
    assert forbidden.calls == []


def test_a_failed_process_scan_never_deletes(scaffolded, monkeypatch):
    forbidden = Forbidden(monkeypatch)
    before = _snapshot(scaffolded)
    with pytest.raises(runtime.IsolationError, match="could not be read completely"):
        runtime.down(scaffolded, obs=FixedObserver(ScanError("ps failed (exit 1)")), settle=0.2)
    assert _snapshot(scaffolded) == before
    assert forbidden.calls == []


def test_teardown_deletes_only_when_nothing_is_left(scaffolded, monkeypatch):
    forbidden = Forbidden(monkeypatch)
    out = runtime.down(scaffolded, obs=FixedObserver([]), settle=0.2)
    assert out["remaining_processes"] == [] and not scaffolded.exists()
    assert forbidden.calls == []


# -- the keeper and the runtime identity, with a stand-in Orca CLI ------------------------------------

def _stub_cli(tmp_path: Path, mode: str = "normal") -> Path:
    cli = tmp_path / f"orca-stub-{mode}"
    cli.write_text(f"#!/bin/sh\nexec '{sys.executable}' '{STUB}' {mode} \"$@\"\n")
    cli.chmod(0o755)
    return cli


@pytest.fixture
def stub_runtime(tmp_path, no_ci, monkeypatch):
    monkeypatch.setattr(runtime, "ORCA_CLI", str(_stub_cli(tmp_path)))
    root = _new_root(tmp_path)
    runtime.scaffold(root)
    runtime.start_serve(root, timeout=30)
    runtime._save_meta(root, run="run_000001", coordinator="term_000001", worktree=str(root / "repo"))
    yield root
    if root.exists() and runtime.serve_running(root):
        runtime.stop_serve(root, timeout=30)


def _calls(root: Path) -> list[list[str]]:
    p = root / "data" / "stub-calls.jsonl"
    return [json.loads(ln) for ln in p.read_text().splitlines()] if p.exists() else []


def _reach_another_runtime(root: Path) -> None:
    (root / "data" / "stub-status-id").write_text("00000000-0000-4000-8000-888888888888")


def test_the_keeper_binds_the_runtime_and_stops_it_through_its_handle(stub_runtime):
    root = stub_runtime
    b = runtime.check_identity(root)
    assert b["identity"]["pid"] == b["serve_pid"] == runtime.keeper(root)["serve"]
    assert {t["kind"] for t in b["identity"]["transports"]} == {"unix", "websocket"}
    assert "authToken" not in b["identity"] and b["identity"]["authToken_sha256"]
    done = runtime.stop_serve(root, timeout=30)
    assert done["asked"] == "stop" and [s[0] for s in done["signals"]] == ["SIGINT"]
    sigs = (root / "data" / "stub-signals.jsonl").read_text()
    assert '"SIGINT"' in sigs and not runtime.serve_running(root)


def test_a_crash_is_a_sigkill_through_the_keepers_handle(stub_runtime):
    done = runtime.crash_serve(stub_runtime)
    assert done["asked"] == "crash" and done["returncode"] == -signal.SIGKILL
    assert not runtime.serve_running(stub_runtime)
    with pytest.raises(runtime.IsolationError, match="not running|is gone"):
        runtime.orca(stub_runtime, "orchestration", "worker-list")


def test_up_refuses_a_mismatched_runtime_before_any_change(tmp_path, no_ci, monkeypatch):
    monkeypatch.setattr(runtime, "ORCA_CLI", str(_stub_cli(tmp_path, "mismatch")))
    tmp = tmp_path / "tmp"
    tmp.mkdir()
    monkeypatch.setattr("tempfile.tempdir", str(tmp))
    monkeypatch.setattr(runtime, "SYSTEM_PATH", ())
    with pytest.raises(runtime.IsolationError, match="reaches runtime"):
        runtime.up()
    (root,) = tmp.glob("malaclaw-iso.*")
    assert _calls(root) == []  # no repo add, no terminal create, nothing
    assert not runtime.serve_running(root)


def test_the_wrapper_refuses_a_mismatched_runtime(stub_runtime):
    _reach_another_runtime(stub_runtime)
    p = subprocess.run([str(stub_runtime / "mcbin" / "orca"), "orchestration", "worker-start",
                        *_launch(stub_runtime)], capture_output=True, text=True, env={**os.environ, "CI": ""})
    assert p.returncode == 70 and "identity mismatch" in p.stderr
    assert _calls(stub_runtime) == []


def test_the_wrapper_refuses_under_ci_and_after_profile_substitution(stub_runtime):
    wrapper = str(stub_runtime / "mcbin" / "orca")
    p = subprocess.run([wrapper, "orchestration", "worker-list"], capture_output=True, text=True,
                       env={**os.environ, "CI": "true"})
    assert p.returncode == 70 and "CI is set" in p.stderr
    data = stub_runtime / "data"
    data.rename(stub_runtime / "data.real")
    data.symlink_to(stub_runtime / "data.real")
    try:
        p = subprocess.run([wrapper, "orchestration", "worker-list"], capture_output=True, text=True,
                           env={k: v for k, v in os.environ.items() if k != "CI"})
        assert p.returncode == 70 and "not a real directory" in p.stderr
    finally:
        data.unlink()
        (stub_runtime / "data.real").rename(data)
    assert _calls(stub_runtime) == []


def test_the_wrapper_passes_calls_through_to_the_bound_runtime(stub_runtime):
    p = subprocess.run([str(stub_runtime / "mcbin" / "orca"), "orchestration", "worker-list", "--json"],
                       capture_output=True, text=True, env={k: v for k, v in os.environ.items() if k != "CI"})
    assert p.returncode == 0, p.stderr
    assert _calls(stub_runtime) == [["orchestration", "worker-list"]]


def test_verify_refuses_a_mismatched_runtime_before_any_change(stub_runtime, monkeypatch):
    monkeypatch.setattr(runtime, "SYSTEM_PATH", ())
    _reach_another_runtime(stub_runtime)
    with pytest.raises(runtime.IsolationError, match="identity mismatch"):
        runtime.verify(stub_runtime, launch=False)
    with pytest.raises(runtime.IsolationError, match="identity mismatch"):
        runtime.orca(stub_runtime, "repo", "add", "--path", "x")
    assert _calls(stub_runtime) == []


def test_a_rewritten_runtime_file_is_a_mismatch(stub_runtime):
    f = stub_runtime / "data" / "orca-runtime.json"
    info = json.loads(f.read_text())
    f.write_text(json.dumps({**info, "transports": [{"kind": "websocket", "endpoint": "ws://127.0.0.1:1"}]}))
    with pytest.raises(runtime.IsolationError, match=r"\['transports'\] changed"):
        runtime.check_identity(stub_runtime)
    assert _calls(stub_runtime) == []


def test_down_refuses_a_mismatched_runtime_before_any_change(stub_runtime, monkeypatch):
    forbidden = Forbidden(monkeypatch)
    _reach_another_runtime(stub_runtime)
    before = _snapshot(stub_runtime)
    with pytest.raises(runtime.IsolationError, match="identity mismatch"):
        runtime.down(stub_runtime, obs=FixedObserver([]), settle=0.2)
    assert _calls(stub_runtime) == [] and _snapshot(stub_runtime) == before
    assert forbidden.calls == []


def test_down_stops_workers_and_terminals_through_orca_then_the_keeper(stub_runtime, monkeypatch):
    seen = {}
    real_rmtree = shutil.rmtree

    def rmtree(path, *a, **k):
        seen["calls"], seen["serve_running"] = _calls(Path(path)), runtime.serve_running(path)
        return real_rmtree(path, *a, **k)
    monkeypatch.setattr(runtime.shutil, "rmtree", rmtree)
    out = runtime.down(stub_runtime, obs=FixedObserver([]), settle=0.2)
    assert seen["calls"] == [["orchestration", "worker-list", "--run", "run_000001", "--terminal-state", "active"],
                             ["orchestration", "worker-stop", "--dispatch", "ctx_000001"],
                             ["terminal", "list"], ["terminal", "close", "--terminal", "term_000001"]]
    assert seen["serve_running"] is False and out["serve"]["asked"] == "stop" and not stub_runtime.exists()


def test_bind_refuses_a_runtime_outside_the_keepers_child(tmp_path, no_ci, monkeypatch):
    monkeypatch.setattr(runtime, "ORCA_CLI", str(_stub_cli(tmp_path)))
    root = _new_root(tmp_path)
    runtime.scaffold(root)
    real_bind = runtime.bind

    def bind_with_foreign_pid(r):
        f = Path(r) / "data" / "orca-runtime.json"
        f.write_text(json.dumps({**json.loads(f.read_text()), "pid": 1}))
        return real_bind(r)
    monkeypatch.setattr(runtime, "bind", bind_with_foreign_pid)
    with pytest.raises(runtime.IsolationError, match="not the serve process"):
        runtime.start_serve(root, timeout=30)
    assert not runtime.serve_running(root)


def test_a_keeper_row_that_is_missing_at_first_is_waited_for(tmp_path, no_ci, monkeypatch):
    # Right after the keeper starts, ps may not list it yet; while it is alive that is retried, not a failure.
    monkeypatch.setattr(runtime, "ORCA_CLI", str(_stub_cli(tmp_path)))
    root = _new_root(tmp_path)
    runtime.scaffold(root)
    real, missed = runtime._proc_id, []

    def late_row(pid):
        keeper = runtime.KEEPERS.get(str(root))
        if keeper is not None and pid == keeper.pid and len(missed) < 3:
            missed.append(pid)
            return None
        return real(pid)
    monkeypatch.setattr(runtime, "_proc_id", late_row)
    try:
        assert runtime.start_serve(root, timeout=30) == runtime.keeper(root)["serve"]
        assert len(missed) == 3
    finally:
        if runtime.serve_running(root):
            runtime.stop_serve(root, timeout=30)


def test_the_direct_launcher_runs_the_installed_runtime_itself(scaffolded):
    with pytest.raises(runtime.IsolationError, match="no installed runtime"):
        runtime.launch_command(scaffolded, "direct", 1234)
    art = scaffolded / "data" / "orcad-artifacts" / "plat"
    (art / "runtimes" / "node-0" / "bin").mkdir(parents=True)
    (art / "runtimes" / "node-0" / "bin" / "node").write_text("")
    (art / "9.9.9").mkdir()
    (art / "9.9.9" / "orcad-server.js").write_text("")
    argv, env = runtime.launch_command(scaffolded, "direct", 1234)
    assert argv[:2] == [str(art / "runtimes" / "node-0" / "bin" / "node"), str(art / "9.9.9" / "orcad-server.js")]
    assert argv[2:6] == ["--bind", "127.0.0.1", "--port", "1234"] and env["ORCA_VERSION"] == "9.9.9"
    assert env["ORCA_USER_DATA"] == str(scaffolded / "data") and env[ownership.TOKEN_VAR]


# -- the runtime directory's ownership record --------------------------------------------------------

def test_a_scaffolded_root_passes_its_own_checks(scaffolded):
    rec = runtime.record(scaffolded)
    assert rec["cli"] == runtime.ORCA_CLI
    assert set(runtime.check_agents(scaffolded, system_path=())) == set(runtime.AGENTS)


def test_a_look_alike_root_without_a_record_is_refused_and_left_intact(tmp_path, no_ci):
    root = _new_root(tmp_path)
    for d in runtime.LAYOUT:
        (root / d).mkdir()
    (root / "data" / "keep.txt").write_text("not the harness's")
    before = _snapshot(root)
    for call in (runtime.record, runtime.down, runtime.observer, runtime.clean_env, runtime.meta,
                 runtime.start_serve, runtime.check_identity):
        with pytest.raises(runtime.IsolationError, match="no ownership record"):
            call(root)
    assert _snapshot(root) == before


def test_a_copied_record_does_not_make_another_directory_a_runtime(tmp_path, no_ci):
    real = _new_root(tmp_path, "malaclaw-iso.real")
    runtime.scaffold(real)
    fake = _new_root(tmp_path, "malaclaw-iso.copy")
    for d in runtime.LAYOUT:
        (fake / d).mkdir()
    shutil.copyfile(real / runtime.OWNER_FILE, fake / runtime.OWNER_FILE)
    before = _snapshot(fake)
    with pytest.raises(runtime.IsolationError, match="does not match"):
        runtime.down(fake)
    assert _snapshot(fake) == before


def test_a_symlinked_root_or_profile_directory_is_refused(scaffolded, tmp_path):
    link = Path(os.path.realpath(tmp_path)) / "malaclaw-iso.link"
    link.symlink_to(scaffolded)
    with pytest.raises(runtime.IsolationError, match="symlink"):
        runtime.down(link)
    elsewhere = tmp_path / "elsewhere"
    elsewhere.mkdir()
    shutil.rmtree(scaffolded / "data")
    (scaffolded / "data").symlink_to(elsewhere)
    with pytest.raises(runtime.IsolationError, match="not a real directory"):
        runtime.down(scaffolded)
    assert elsewhere.is_dir() and (scaffolded / runtime.OWNER_FILE).is_file()


def test_a_root_shared_with_other_users_or_misnamed_is_refused(scaffolded, tmp_path):
    scaffolded.chmod(0o755)
    with pytest.raises(runtime.IsolationError, match="private"):
        runtime.record(scaffolded)
    other = _new_root(tmp_path, "some-dir")
    with pytest.raises(runtime.IsolationError):
        runtime.scaffold(other)
    with pytest.raises(runtime.IsolationError, match="not an isolated runtime"):
        runtime.record(other)


def test_scaffold_claims_only_a_new_empty_directory(tmp_path, no_ci):
    root = _new_root(tmp_path)
    (root / "something").write_text("x")
    with pytest.raises(runtime.IsolationError, match="new, empty"):
        runtime.scaffold(root)


# -- the fake agents' identity -------------------------------------------------------------------------

def test_a_substituted_agent_script_is_refused(scaffolded):
    agent = scaffolded / "bin" / "claude"
    agent.write_text("#!/bin/sh\nexit 0\n")  # a harmless stand-in, not the fake
    agent.chmod(0o755)
    with pytest.raises(runtime.IsolationError, match="does not match"):
        runtime.check_agents(scaffolded, system_path=())


def test_an_agent_that_is_a_symlink_is_refused_even_to_the_fake_itself(scaffolded):
    agent = scaffolded / "bin" / "codex"
    agent.unlink()
    agent.symlink_to(runtime.FAKE_AGENT)
    with pytest.raises(runtime.IsolationError, match="not a regular file"):
        runtime.check_agents(scaffolded, system_path=())


def test_an_agent_that_is_not_executable_is_refused(scaffolded):
    (scaffolded / "bin" / "claude").chmod(0o644)
    with pytest.raises(runtime.IsolationError, match="not executable"):
        runtime.check_agents(scaffolded, system_path=())


def test_a_real_agent_reachable_on_the_runtime_path_is_refused(scaffolded, tmp_path):
    sysbin = tmp_path / "sysbin"
    sysbin.mkdir()
    (sysbin / "claude").write_text("#!/bin/sh\n")
    with pytest.raises(runtime.IsolationError, match="reachable"):
        runtime.check_agents(scaffolded, system_path=(str(sysbin),))


def test_the_runtime_environment_is_built_from_scratch(scaffolded, monkeypatch):
    monkeypatch.setenv("ANTHROPIC_API_KEY", "synthetic-not-a-key")
    env = runtime.clean_env(scaffolded)
    assert not [k for k in env if k.startswith(runtime.CREDENTIAL_PREFIXES)]
    assert env["PATH"].split(":")[0] == str(scaffolded / "bin")
    assert env["ORCA_USER_DATA_PATH"] == str(scaffolded / "data")
    assert env["FAKE_ORCA_AGENT_LEASES"] == str(scaffolded / runtime.LEASES)


# -- the CI gate -----------------------------------------------------------------------------------------

def test_the_harness_refuses_under_ci_before_anything_else(tmp_path, monkeypatch):
    assert runtime.gate({"CI": "true"}) and runtime.gate({}) is None
    monkeypatch.setenv("CI", "true")
    root = _new_root(tmp_path)
    for call in (runtime.scaffold, runtime.record, runtime.down, runtime.verify, runtime.start_serve,
                 runtime.check_identity, runtime.keeper_main):
        with pytest.raises(runtime.IsolationError, match="CI"):
            call(root)
    assert runtime.wrapper_main(str(root), ["status"]) == 70
    assert list(root.iterdir()) == []


def _collect_isolated(env_extra):
    env = {k: v for k, v in os.environ.items() if k not in ("CI", "MALACLAW_ISOLATED_ORCA")}
    env.update(env_extra)
    return subprocess.run([sys.executable, "-m", "pytest", "-q", "-p", "no:cacheprovider",
                           str(HERE / "isolated_orca")], capture_output=True, text=True, env=env, timeout=120)


def test_asking_for_the_isolated_proofs_under_ci_is_an_error(tmp_path):
    r = _collect_isolated({"CI": "true", "MALACLAW_ISOLATED_ORCA": str(tmp_path / "malaclaw-iso.none")})
    assert r.returncode == 4, r.stdout + r.stderr
    assert "CI is set" in r.stdout + r.stderr


def test_the_isolated_proofs_are_skipped_under_ci_and_by_default():
    for extra in ({"CI": "true"}, {}):
        r = _collect_isolated(extra)
        assert r.returncode == 0, r.stdout + r.stderr
        assert "skipped" in r.stdout and "passed" not in r.stdout


# -- the fake agent: descriptor-relative writes, heartbeat, leases ----------------------------------------

@pytest.fixture
def fake(tmp_path, monkeypatch):
    root = Path(os.path.realpath(tmp_path)) / "work"
    (root / ".leases").mkdir(parents=True)
    monkeypatch.setenv("FAKE_ORCA_AGENT_ROOT", str(root))
    monkeypatch.setenv("FAKE_ORCA_AGENT_LEASES", str(root / ".leases"))
    monkeypatch.delenv("FAKE_ORCA_AGENT_LOG", raising=False)
    spec = importlib.util.spec_from_file_location("fake_orca_agent_under_test", HERE / "fakes" / "fake_orca_agent.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    outside = Path(os.path.realpath(tmp_path)) / "outside"
    outside.mkdir()
    return mod, root, outside


def test_the_fake_agent_writes_only_inside_its_root(fake):
    mod, root, outside = fake
    stage = root / "stage" / "out"
    mod.write_inside(str(root / "counter"), "1")
    mod.write_inside("a/b.txt", "x", base=stage)
    assert (stage / "a" / "b.txt").read_text() == "x" and mod.read_inside(str(root / "counter")) == "1"
    for bad in ("/etc/passwd", str(outside / "x"), str(root / ".." / "outside" / "x"), "relative"):
        with pytest.raises(mod.Escape):
            mod.write_inside(bad, "x")
    for bad in ("/abs.txt", "../x", "a/../../x", ""):
        with pytest.raises(mod.Escape):
            mod.write_inside(bad, "x", base=stage)
    assert list(outside.iterdir()) == []


def test_a_symlinked_middle_directory_is_refused(fake):
    mod, root, outside = fake
    (root / "a").mkdir()
    (root / "a" / "mid").symlink_to(outside)
    with pytest.raises(mod.Escape, match="not a real directory"):
        mod.write_inside(str(root / "a" / "mid" / "deeper" / "f.txt"), "x")
    with pytest.raises(mod.Escape):
        mod.write_inside("mid/f.txt", "x", base=root / "a")
    with pytest.raises(mod.Escape):
        mod.read_inside(str(root / "a" / "mid" / "f.txt"))
    assert list(outside.iterdir()) == []


def test_a_symlinked_or_hard_linked_target_is_refused_and_left_unchanged(fake):
    mod, root, outside = fake
    victim = outside / "victim.txt"
    victim.write_text("original")
    (root / "sym.txt").symlink_to(victim)
    with pytest.raises(mod.Escape):
        mod.write_inside(str(root / "sym.txt"), "overwritten")
    inside_victim = root / "own.txt"
    inside_victim.write_text("original")
    os.link(inside_victim, root / "hard.txt")
    with pytest.raises(mod.Escape, match="single link"):
        mod.write_inside(str(root / "hard.txt"), "overwritten")
    assert victim.read_text() == "original" and inside_victim.read_text() == "original"


def test_a_fifo_target_is_refused_without_blocking(fake):
    mod, root, _outside = fake
    os.mkfifo(root / "pipe")
    result = {}

    def attempt():
        try:
            mod.write_inside(str(root / "pipe"), "x")
            result["outcome"] = "written"
        except mod.Escape:
            result["outcome"] = "refused"
    t = threading.Thread(target=attempt, daemon=True)
    t.start()
    t.join(5)
    assert result.get("outcome") == "refused"


def test_the_heartbeat_keeps_its_descriptor_when_the_target_is_replaced(fake):
    mod, root, outside = fake
    beat, elsewhere = root / "heartbeat", outside / "redirected"
    stop = mod.start_heartbeat(str(beat), interval=0.05)
    try:
        time.sleep(0.3)
        beat.rename(root / "heartbeat.moved")
        beat.symlink_to(elsewhere)  # the path now points outside
        size = (root / "heartbeat.moved").stat().st_size
        time.sleep(0.3)
        assert (root / "heartbeat.moved").stat().st_size > size  # still writing through the first descriptor
        assert not elsewhere.exists()
    finally:
        stop.set()


def test_the_heartbeat_refuses_a_target_that_is_a_symlink(fake):
    mod, root, outside = fake
    (root / "hb").symlink_to(outside / "hb")
    with pytest.raises(mod.Escape):
        mod.start_heartbeat(str(root / "hb"))
    assert list(outside.iterdir()) == []


def test_a_lease_ends_its_holder_when_deleted_or_timed_out(fake):
    mod, root, _outside = fake
    ended = []
    lease = mod.make_lease(str(root / ".leases"), "t.lease")
    mod.hold_lease(lease, ttl=60, on_end=ended.append, interval=0.05, watch_parent=False, exit_process=False)
    time.sleep(0.2)
    assert ended == []
    os.unlink(lease)
    deadline = time.time() + 2
    while not ended and time.time() < deadline:
        time.sleep(0.05)
    assert ended == ["lease deleted"]
    lease2 = mod.make_lease(str(root / ".leases"), "t2.lease")
    mod.hold_lease(lease2, ttl=0.2, on_end=ended.append, interval=0.05, watch_parent=False, exit_process=False)
    time.sleep(0.6)
    assert ended[-1] == "timeout"


def test_a_sleeper_leaves_once_its_lease_is_deleted(fake, monkeypatch):
    mod, root, _outside = fake
    monkeypatch.setenv(ownership.TOKEN_VAR, TOKEN)
    pid = mod.spawn("child", False, str(root / ".leases"))
    (lease,) = (root / ".leases").glob("child-*.lease")
    time.sleep(1.5)
    assert os.waitpid(pid, os.WNOHANG) == (0, 0)  # still running while the lease exists
    lease.unlink()
    deadline = time.time() + 5
    while time.time() < deadline:
        done, _status = os.waitpid(pid, os.WNOHANG)
        if done:
            break
        time.sleep(0.1)
    assert done == pid


def test_a_locked_directory_is_created_inside_the_stage_with_no_permissions(fake):
    mod, root, outside = fake
    stage = root / "stage" / "out"
    mod.lock_dir_inside("a/locked", stage)
    locked = stage / "a" / "locked"
    try:
        assert locked.is_dir() and (locked.stat().st_mode & 0o777) == 0
        if os.getuid() != 0:
            with pytest.raises(PermissionError):
                os.listdir(locked)
        with pytest.raises(FileExistsError):  # never an existing directory, file or symlink
            mod.lock_dir_inside("a/locked", stage)
        for bad in ("../x", "/abs", ""):
            with pytest.raises(mod.Escape):
                mod.lock_dir_inside(bad, stage)
        assert list(outside.iterdir()) == []
    finally:
        locked.chmod(0o700)


def test_a_published_file_is_replaced_whole_and_never_partial(fake):
    mod, root, outside = fake
    target = root / "p" / "pids.json"
    mod.replace_inside(str(target), '{"agent": 1}')
    before = target.stat().st_ino
    mod.replace_inside(str(target), '{"agent": 1, "detached": 2}')
    assert target.read_text() == '{"agent": 1, "detached": 2}' and target.stat().st_ino != before  # a new file
    assert [p.name for p in target.parent.iterdir()] == ["pids.json"]  # no temporary file left behind
    (root / "p" / "link").symlink_to(outside / "x")
    mod.replace_inside(str(root / "p" / "link"), "y")  # replaces the link itself, never writes through it
    assert not (outside / "x").exists() and not (root / "p" / "link").is_symlink()
    with pytest.raises(mod.Escape):
        mod.replace_inside(str(outside / "z"), "x")


def test_short_writes_are_continued_until_the_whole_buffer_is_written(fake, tmp_path):
    mod, _root, _outside = fake
    target = tmp_path / "out.bin"
    fd = os.open(target, os.O_WRONLY | os.O_CREAT, 0o644)
    try:
        mod.write_all(fd, b'{"agent": 1, "detached": 2}', write=lambda f, b: os.write(f, bytes(b[:3])))
    finally:
        os.close(fd)
    assert target.read_bytes() == b'{"agent": 1, "detached": 2}'
    with pytest.raises(OSError):  # a write that makes no progress is an error, not a silent truncation
        mod.write_all(0, b"x", write=lambda f, b: 0)


def test_an_incomplete_write_leaves_the_old_record_in_place(fake, monkeypatch):
    mod, root, _outside = fake
    target = root / "p" / "pids.json"
    mod.replace_inside(str(target), '{"agent": 1}')
    real = mod.write_all

    def partial(fd, data, write=os.write):  # part of the record reaches the file, then the write fails
        os.write(fd, data[: len(data) // 2])
        raise OSError("disk full")
    monkeypatch.setattr(mod, "write_all", partial)
    with pytest.raises(OSError):
        mod.replace_inside(str(target), '{"agent": 1, "detached": 2}')
    assert target.read_text() == '{"agent": 1}'  # never replaced by a truncated record
    assert [p.name for p in target.parent.iterdir()] == ["pids.json"]  # the temporary file is removed
    monkeypatch.setattr(mod, "write_all", real)
    mod.replace_inside(str(target), '{"agent": 1, "detached": 2}')
    assert json.loads(target.read_text()) == {"agent": 1, "detached": 2}


def _ps(pid: int) -> list[str] | None:
    out = subprocess.run(["ps", "-o", "ppid=,pgid=,tty=", "-p", str(pid)], capture_output=True, text=True).stdout
    return out.split() or None


def test_a_daemonised_sleeper_is_detached_and_leaves_with_its_lease(fake, monkeypatch):
    mod, root, _outside = fake
    monkeypatch.setenv(ownership.TOKEN_VAR, TOKEN)
    pid = mod.daemonise(str(root / ".leases"))
    (lease,) = (root / ".leases").glob("detached-*.lease")
    try:
        time.sleep(0.5)
        row = _ps(pid)
        assert row is not None, "the sleeper is not running"
        ppid, pgid, tty = row
        assert ppid == "1" and tty in ("??", "?")  # its parent is gone and it has no controlling terminal
        sid = os.getsid(pid)
        assert sid != os.getsid(0) and sid != pid and int(pgid) != os.getpgid(0)  # a new session, not its leader
    finally:
        lease.unlink(missing_ok=True)  # no signal: it leaves once its lease is gone, whatever failed above
    deadline = time.time() + 5
    while time.time() < deadline and _ps(pid) is not None:
        time.sleep(0.1)
    assert _ps(pid) is None


def test_the_fake_agent_writes_nothing_without_a_root(fake, monkeypatch):
    mod, root, _outside = fake
    monkeypatch.delenv("FAKE_ORCA_AGENT_ROOT")
    with pytest.raises(mod.Escape):
        mod.write_inside(str(root / "counter"), "x")


def test_the_agent_also_leaves_when_the_tests_own_lease_is_deleted(fake, monkeypatch):
    mod, root, _outside = fake
    ended = []
    monkeypatch.setattr(mod, "LEAVE", ended.append)
    monkeypatch.setattr(mod, "LEASE_EXITS", False)
    test_leases = root / "t1" / "leases"
    assert mod._follow({"lease_dir": str(test_leases)}, None, None) is True
    (lease,) = test_leases.glob("agent-*.lease")
    lease.unlink()
    deadline = time.time() + 3
    while not ended and time.time() < deadline:
        time.sleep(0.05)
    assert ended == ["lease deleted"]


# -- every mutating call is pinned to the bound runtime, and only allowed argument forms get through ----

def _launch(root: Path) -> list[str]:
    """A complete worker-start selector set, as the adapter sends it."""
    return ["--task", "t", "--worktree", f"path:{root}/repo", "--agent", "claude", "--run", "run_000001"]


def _refused(root: Path) -> list[dict]:
    p = root / "data" / "stub-refused.jsonl"
    return [json.loads(ln) for ln in p.read_text().splitlines()] if p.exists() else []


def _take_over_after_the_check(monkeypatch, root: Path) -> None:
    """Pass the real identity check, then let another runtime answer before the call is made."""
    real_check = runtime.check_identity

    def check_then_switch(r):
        out = real_check(r)
        (root / "data" / "stub-answering-installation").write_text("stub-installation-other")
        return out
    monkeypatch.setattr(runtime, "check_identity", check_then_switch)


def test_a_runtime_that_takes_over_after_the_identity_check_refuses_the_call(stub_runtime, monkeypatch, capsys):
    root = stub_runtime
    _take_over_after_the_check(monkeypatch, root)
    rc, data, _err = runtime.orca(root, "orchestration", "worker-stop", "--dispatch", "ctx_000001")
    assert rc != 0 and data["error"]["code"] == "runtime_source_mismatch"
    (root / "data" / "stub-answering-installation").unlink()
    rc = runtime.wrapper_main(str(root), ["orchestration", "worker-start", *_launch(root), "--json"])
    assert rc != 0 and "runtime_source_mismatch" in capsys.readouterr().out
    assert [r["why"] for r in _refused(root)] == ["runtime_source_mismatch"] * 2
    assert _calls(root) == []


def test_every_call_carries_the_bound_source_and_drops_remote_routing(stub_runtime, monkeypatch):
    root = stub_runtime
    src = runtime.meta(root)["binding"]["source"]
    assert src["sourceId"] == "stub-installation-a" and src["incarnation"]
    env = runtime.pin(root, {"ORCA_ENVIRONMENT": "remote", "ORCA_PAIRING_CODE": "x", "ORCA_USER_DATA_PATH": "/x",
                             "ORCA_RUNTIME_SOURCE_ID": "other", "PATH": "/bin"})
    assert env == {"PATH": "/bin", "ORCA_USER_DATA_PATH": str(root / "pin"), "ORCA_RUNTIME_SOURCE_ID": src["sourceId"],
                   "ORCA_RUNTIME_SOURCE_INCARNATION": src["incarnation"],
                   "ORCA_RUNTIME_SOURCE_PROFILE_PATH": str(root / "pin")}
    p = subprocess.run([str(root / "mcbin" / "orca"), "orchestration", "worker-list", "--json"],
                       capture_output=True, text=True, env={**os.environ, "ORCA_ENVIRONMENT": "remote",
                                                            "ORCA_PAIRING_CODE": "synthetic"})
    assert p.returncode == 0, p.stderr
    assert _calls(root) == [["orchestration", "worker-list"]] and _refused(root) == []


@pytest.mark.parametrize("args", [
    ["orchestration", "worker-list", "--environment", "remote"],
    ["orchestration", "worker-start", "--task", "t", "--worktree", "path:/somewhere/else"],
    ["orchestration", "worker-start", "--task=t"],
    ["orchestration", "worker-start", "--task", "t", "--task", "u"],
    ["orchestration", "worker-start", "--task"],
    ["orchestration", "worker-stop", "ctx_000001"],
    ["orchestration", "send", "--type", "dispatch", "--body", "b"],
    ["orchestration", "run-create"],
    ["terminal", "close", "--terminal", "term_000001"],
    ["status"],
])
def test_the_wrapper_refuses_argument_forms_outside_the_harness_and_adapter(stub_runtime, args):
    p = subprocess.run([str(stub_runtime / "mcbin" / "orca"), *args, "--json"], capture_output=True, text=True)
    assert p.returncode == 70 and "refusing" in p.stderr
    assert _calls(stub_runtime) == [] and _refused(stub_runtime) == []


def test_the_wrapper_accepts_the_adapters_local_inventory_and_its_own_worktree(stub_runtime):
    wrapper = str(stub_runtime / "mcbin" / "orca")
    for args in (["orchestration", "worker-list", "--environment", "local", "--json"],
                 ["orchestration", "worker-start", *_launch(stub_runtime), "--json"]):
        p = subprocess.run([wrapper, *args], capture_output=True, text=True)
        assert p.returncode == 0, p.stderr
    assert [c[1] for c in _calls(stub_runtime)] == ["worker-list", "worker-start"]


# -- the bound keeper is re-checked before every call -------------------------------------------------

def test_a_dead_keeper_stops_every_call_and_teardown_before_any_change(stub_runtime, monkeypatch):
    root = stub_runtime
    outlive = root / "data" / "stub-outlive-keeper"
    outlive.write_text("1")  # serve stays up without its keeper, as a real runtime would
    kp = runtime.KEEPERS[str(root)]
    kp.kill()  # our own child, through its handle
    kp.wait(10)
    with pytest.raises(runtime.IsolationError, match="keeper .* is gone"):
        runtime.check_identity(root)
    p = subprocess.run([str(root / "mcbin" / "orca"), "orchestration", "worker-list", "--json"],
                       capture_output=True, text=True)
    assert p.returncode == 70 and "is gone" in p.stderr
    before = _snapshot(root)
    forbidden = Forbidden(monkeypatch)
    with pytest.raises(runtime.IsolationError, match="is gone"):
        runtime.down(root, obs=FixedObserver([]), settle=0.2)
    t0 = time.time()
    with pytest.raises(runtime.IsolationError, match="is gone"):
        runtime.stop_serve(root, timeout=30)
    assert time.time() - t0 < 5  # no wait on a stop file nobody reads
    assert _calls(root) == [] and _snapshot(root) == before and forbidden.calls == []
    assert runtime.serve_running(root)
    outlive.unlink()  # the stand-in leaves by itself; nothing is signalled
    assert wait_for(lambda: not runtime.serve_running(root), 10)


def wait_for(cond, timeout: float) -> bool:
    end = time.time() + timeout
    while time.time() < end:
        if cond():
            return True
        time.sleep(0.1)
    return cond()


# -- a partial working-directory scan is a failed scan ----------------------------------------------

def test_a_partial_working_directory_scan_that_includes_the_caller_raises_and_keeps_the_directory(scaffolded,
                                                                                                    monkeypatch):
    partial = _completed(1, f"p{os.getpid()}\nfcwd\nn/\np1\nfcwd\nn/\n", "lsof: WARNING: can't stat() some file")
    with pytest.raises(ScanError):
        ownership.list_cwds(run=lambda argv: partial)
    obs = Observer(scaffolded, TOKEN, lister=lambda: [_proc(os.getpid(), "pytest")],
                   cwds=lambda: ownership.list_cwds(run=lambda argv: partial))
    forbidden = Forbidden(monkeypatch)
    before = _snapshot(scaffolded)
    with pytest.raises(runtime.IsolationError, match="could not be read completely"):
        runtime.down(scaffolded, obs=obs, settle=0.2)
    assert _snapshot(scaffolded) == before and forbidden.calls == []


# -- the fake agent reaches Orca only through the guarded wrapper, and always exits -------------------

def _fake_module(name: str):
    spec = importlib.util.spec_from_file_location(name, HERE / "fakes" / "fake_orca_agent.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def _worker_done(mod) -> int:
    return mod.orca("send", "--from", "term_000002", "--type", "worker_done", "--subject", "s", "--body", "b",
                    "--task-id", "task_1", "--dispatch-id", "ctx_000001", "--outcome", "succeeded")


def test_the_fake_sends_worker_done_only_through_the_wrapper_and_a_mismatched_runtime_refuses_it(
        stub_runtime, monkeypatch, tmp_path):
    root = stub_runtime
    bin_dir = tmp_path / "inherited"
    bin_dir.mkdir()
    (bin_dir / "orca").symlink_to(_stub_cli(tmp_path, "inherited"))
    monkeypatch.setenv("PATH", f"{bin_dir}{os.pathsep}{os.environ['PATH']}")
    monkeypatch.delenv("FAKE_ORCA_AGENT_ORCA", raising=False)
    mod = _fake_module("fake_orca_agent_wrapper")
    assert _worker_done(mod) == 70  # no wrapper named: an `orca` on PATH is never used
    monkeypatch.setenv("FAKE_ORCA_AGENT_ORCA", str(root / "mcbin" / "orca"))
    _reach_another_runtime(root)
    assert _worker_done(mod) == 70
    assert _calls(root) == [] and _refused(root) == []
    (root / "data" / "stub-status-id").unlink()
    assert _worker_done(mod) == 0
    assert _calls(root) == [["orchestration", "send", "--from", "term_000002", "--type", "worker_done",
                             "--subject", "s", "--body", "b", "--task-id", "task_1", "--dispatch-id",
                             "ctx_000001", "--outcome", "succeeded"]]


def test_an_unreadable_lease_counts_as_revoked(fake, monkeypatch):
    mod, root, _outside = fake
    ended = []

    def broken(path):
        raise PermissionError("synthetic")
    monkeypatch.setattr(mod, "lease_alive", broken)
    t0 = time.time()
    mod.hold_lease(str(root / ".leases" / "x.lease"), ttl=60, on_end=ended.append, interval=0.05,
                   watch_parent=False, exit_process=False)
    assert wait_for(lambda: ended, 2) and ended == ["lease deleted"] and time.time() - t0 < 2


def test_the_fake_exits_even_when_its_shutdown_fails(tmp_path):
    script = tmp_path / "shutdown_fails.py"
    script.write_text(f"""
import importlib.util, os, time
spec = importlib.util.spec_from_file_location("f", {str(HERE / "fakes" / "fake_orca_agent.py")!r})
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
def lease_alive(path):
    raise OSError("synthetic: lease unreadable")
mod.lease_alive = lease_alive
def on_end(reason):
    raise RuntimeError("synthetic: shutdown failed")
mod.hold_lease("/nonexistent/x.lease", ttl=60, on_end=on_end, interval=0.05, watch_parent=False)
time.sleep(30)
""")
    env = {**os.environ, "FAKE_ORCA_AGENT_LOG": str(tmp_path / "missing-dir" / "log.jsonl")}
    t0 = time.time()
    p = subprocess.run([sys.executable, str(script)], env=env, capture_output=True, text=True, timeout=20)
    assert p.returncode == 0 and time.time() - t0 < 10


def test_calls_go_to_the_verified_runtime_file_and_a_restarted_runtime_refuses_them(stub_runtime, monkeypatch):
    root = stub_runtime
    env = runtime.pin(root, runtime.clean_env(root))
    assert env["ORCA_USER_DATA_PATH"] == str(root / runtime.PIN_DIR)
    assert (root / "pin" / "orca-runtime.json").read_bytes() == (root / "data" / "orca-runtime.json").read_bytes()
    assert oct((root / "pin" / "orca-runtime.json").stat().st_mode & 0o777) == "0o600"
    # Between the identity check and the call, the profile's runtime is replaced by a new one (new id, token).
    real_check = runtime.check_identity
    live = root / "data" / "orca-runtime.json"

    def check_then_restart(r):
        out = real_check(r)
        info = json.loads(live.read_text())
        live.write_text(json.dumps({**info, "runtimeId": "00000000-0000-4000-8000-777777777777",
                                    "authToken": "synthetic-new-token"}))
        return out
    monkeypatch.setattr(runtime, "check_identity", check_then_restart)
    rc, data, _err = runtime.orca(root, "orchestration", "worker-stop", "--dispatch", "ctx_000001")
    assert rc != 0 and data["error"]["code"] == "unauthorized"
    assert _calls(root) == []


def test_a_changed_pinned_runtime_file_refuses_every_call(stub_runtime):
    root = stub_runtime
    f = root / "pin" / "orca-runtime.json"
    f.write_text(f.read_text().replace("127.0.0.1", "127.0.0.2"))
    with pytest.raises(runtime.IsolationError, match="pinned runtime file changed"):
        runtime.orca(root, "orchestration", "worker-list")
    f.unlink()
    f.symlink_to(root / "data" / "orca-runtime.json")
    with pytest.raises(runtime.IsolationError, match="cannot be read"):
        runtime.orca(root, "orchestration", "worker-list")
    assert _calls(root) == []


# -- paths with spaces, the pin reader's bounds, and complete launches --------------------------------

def test_a_keeper_under_a_directory_with_spaces_starts_binds_and_is_torn_down(tmp_path, no_ci, monkeypatch):
    monkeypatch.setattr(runtime, "ORCA_CLI", str(_stub_cli(tmp_path)))
    parent = tmp_path / "with a space"
    parent.mkdir()
    root = _new_root(parent)
    runtime.scaffold(root)
    runtime.start_serve(root, timeout=30)
    try:
        b = runtime.check_identity(root)
        assert b["keeper_argv"][-2:] == ["keep", str(root)] and " " in str(root)
        rc, _data, err = runtime.orca(root, "orchestration", "worker-list", "--environment", "local")
        assert rc == 0, err
    finally:
        if root.exists() and runtime.serve_running(root):
            out = runtime.down(root, obs=FixedObserver([]), settle=0.2)
            assert out["serve"]["asked"] == "stop" and out["remaining_processes"] == []
    assert not root.exists()


def test_a_keeper_whose_arguments_differ_from_the_bound_ones_is_refused(stub_runtime):
    b = runtime.meta(stub_runtime)["binding"]
    other = [*b["keeper_argv"][:-1], b["keeper_argv"][-1] + "x"]
    runtime._save_meta(stub_runtime, binding={**b, "keeper_argv": other})
    with pytest.raises(runtime.IsolationError, match="no longer the bound keeper"):
        runtime.check_identity(stub_runtime)
    runtime._save_meta(stub_runtime, binding=b)


def test_a_fifo_in_place_of_the_pinned_file_is_refused_without_blocking(stub_runtime):
    f = stub_runtime / "pin" / "orca-runtime.json"
    f.unlink()
    os.mkfifo(f)
    result = {}

    def attempt():
        try:
            runtime.pin(stub_runtime, {})
        except runtime.IsolationError as e:
            result["error"] = str(e)
    t = threading.Thread(target=attempt, daemon=True)
    t.start()
    t.join(5)
    assert "not a regular file" in result.get("error", "")


def test_a_substituted_pin_directory_is_refused(stub_runtime, tmp_path):
    pin_dir = stub_runtime / "pin"
    elsewhere = tmp_path / "elsewhere"
    pin_dir.rename(elsewhere)
    pin_dir.symlink_to(elsewhere)  # same bytes, reached through a link
    with pytest.raises(runtime.IsolationError, match="cannot be read"):
        runtime.pin(stub_runtime, {})
    assert _calls(stub_runtime) == []


def test_an_oversized_pinned_file_is_refused_before_hashing(stub_runtime, monkeypatch):
    f = stub_runtime / "pin" / "orca-runtime.json"
    with open(f, "ab") as fh:
        fh.truncate(runtime.PIN_MAX_BYTES + 1)
    hashed = []
    real_sha = runtime.hashlib.sha256
    monkeypatch.setattr(runtime.hashlib, "sha256", lambda *a: hashed.append(a) or real_sha(*a))
    with pytest.raises(runtime.IsolationError, match="larger than"):
        runtime.pin(stub_runtime, {})
    assert hashed == []


@pytest.mark.parametrize("drop", ["--task", "--worktree", "--agent", "--run"])
def test_a_launch_without_every_selector_is_refused_before_dispatch(stub_runtime, drop):
    full = {"--task": "t", "--worktree": f"path:{stub_runtime}/repo", "--agent": "claude", "--run": "run_000001"}
    args = [x for k, v in full.items() if k != drop for x in (k, v)]
    p = subprocess.run([str(stub_runtime / "mcbin" / "orca"), "orchestration", "worker-start", *args, "--json"],
                       capture_output=True, text=True)
    assert p.returncode == 70 and f"missing {drop}" in p.stderr
    assert _calls(stub_runtime) == [] and _refused(stub_runtime) == []


def test_the_keeper_is_matched_by_its_arguments_even_when_the_interpreter_path_changes(tmp_path, no_ci):
    (tmp_path / "a b").mkdir()
    root = _new_root(tmp_path / "a b")
    runtime.scaffold(root)
    argv = ["/venv/bin/python", f"{runtime.HERE}/runtime.py", "keep", str(root)]
    tail = f"{runtime.HERE}/runtime.py keep {root}"
    assert runtime._is_keeper_command(root, f"/framework/Python.app/Contents/MacOS/Python {tail}", argv)
    assert not runtime._is_keeper_command(root, f"/venv/bin/python {tail}/other", argv)
    assert not runtime._is_keeper_command(root, f"/venv/bin/python {runtime.HERE}/runtime.py keep {root}x", argv)


def test_the_keeper_launch_waits_out_a_process_name_shown_during_exec(tmp_path, no_ci, monkeypatch):
    monkeypatch.setattr(runtime, "ORCA_CLI", str(_stub_cli(tmp_path)))
    root = _new_root(tmp_path)
    runtime.scaffold(root)
    real, seen = runtime._proc_id, []

    def first_name_only(pid):
        out = real(pid)
        if out and not seen:
            seen.append(pid)
            return out[0], out[1], "(python3)"  # how ps shows a process whose arguments are not readable yet
        return out
    monkeypatch.setattr(runtime, "_proc_id", first_name_only)
    runtime.start_serve(root, timeout=30)
    try:
        assert seen and runtime.check_identity(root)["keeper_pid"] == seen[0]
    finally:
        runtime.stop_serve(root, timeout=30)


def test_verify_refuses_a_runtime_of_another_orca_version(monkeypatch, tmp_path):
    """The proofs are pinned to the Orca version they last passed on; another version is refused before the
    runtime process is read or any agent is launched."""
    assert runtime.PINNED_ORCA_VERSION == "1.4.308"
    monkeypatch.setattr(runtime, "_root", lambda root: tmp_path)
    monkeypatch.setattr(runtime, "check_agents", lambda root: {})
    monkeypatch.setattr(runtime, "check_identity", lambda root: {"identity": {"pid": "1"}})
    monkeypatch.setattr(runtime, "read_proc", lambda pid: pytest.fail("must refuse before reading the runtime"))
    (tmp_path / "runtime.json").write_text(json.dumps({"orca_version": "1.4.306"}))
    with pytest.raises(runtime.IsolationError, match="pinned to 1.4.308"):
        runtime.verify(tmp_path)


# -- the proofs' own helpers: dispatch inventory pages and poll timing ---------------------------------

import proofs  # noqa: E402

RUN = "run_0000000000aa"


def _page(workers=(), cursor=None, run=RUN, source="flag", **extra):
    res = {"scope": {"source": source, "run": run}, "workers": list(workers), **extra}
    if cursor is not None:
        res["nextCursor"] = cursor
    return {"ok": True, "result": res}


def test_a_complete_run_page_is_accepted():
    row = {"dispatchId": "ctx_1", "taskId": "task_1"}
    seen = set()
    assert proofs.inventory_page(0, _page([row], cursor="c1"), RUN, seen) == ([row], "c1")
    paged = {"ok": True, "result": {"scope": {"source": "flag", "run": RUN}, "workers": [],
                                    "page": {"nextCursor": "c2"}}}
    assert proofs.inventory_page(0, paged, RUN, seen) == ([], "c2")
    assert proofs.inventory_page(0, _page(), RUN, seen) == ([], None)


@pytest.mark.parametrize("rc, data", [
    (0, _page(run="run_0000000000bb")),                   # an empty page for another Run
    (0, _page(source="all")),                             # not the explicit Run scope
    (0, {"ok": True, "result": {"workers": []}}),         # no scope reported
    (0, _page(cursor=False)),                             # a false cursor is not the end of the list
    (0, _page(cursor="")),
    (0, _page(cursor=0)),
    (0, _page([{"dispatchId": "ctx_1"}])),                # a row without a Task id
    (0, {"ok": True, "result": {"scope": {"source": "flag", "run": RUN}}}),  # no workers list
    (1, _page()),                                          # the call failed
])
def test_a_wrongly_scoped_or_malformed_page_never_reads_as_zero_dispatches(rc, data):
    with pytest.raises(AssertionError):
        proofs.inventory_page(rc, data, RUN, set())


def test_a_repeated_cursor_fails():
    seen = set()
    proofs.inventory_page(0, _page(cursor="c1"), RUN, seen)
    with pytest.raises(AssertionError):
        proofs.inventory_page(0, _page(cursor="c1"), RUN, seen)


def _reads(rows):
    it = iter(rows)
    last = [None]

    def read():
        last[0] = next(it, last[0])
        return last[0]
    return read


def test_the_poll_that_satisfied_the_wait_is_the_one_judged_even_if_the_watcher_advances():
    """The event ran from 10.5 to 10.6, between poll 7 (began 10.0) and poll 8 (began 11.0). Poll 9 lands right
    after the read that saw poll 8: reading the row again would see poll 9 and misjudge a valid bracket."""
    p7, p8, p9 = ({"polls": n, "last_poll_at": t} for n, t in ((7, 10.0), (8, 11.0), (9, 12.0)))
    read = _reads([p7, p7, p8, p9, p9])
    got = proofs.wait_poll(read, 7, timeout=1, every=0)
    assert got == p8 and read() == p9  # the watcher moved on; the kept row did not
    assert proofs.bracket(p7, got, 10.5, 10.6) == "between"


def test_a_next_poll_overwritten_before_any_read_is_inconclusive_and_one_inside_the_event_is_not_between():
    p7, p8, p9 = ({"polls": n, "last_poll_at": t} for n, t in ((7, 10.0), (8, 11.0), (9, 12.0)))
    assert proofs.bracket(p7, p9, 10.5, 10.6) == "inconclusive"  # poll 8's start time was never read
    assert proofs.bracket(p7, p8, 10.5, 11.5) == "inside"        # poll 8 began while the event ran
    assert proofs.bracket(p7, p8, 9.5, 9.6) == "inside"          # the event began before poll 7
    assert proofs.wait_poll(_reads([p7]), 7, timeout=0.05, every=0.01) is None


def test_a_fresh_trial_runs_under_its_own_home_after_one_that_quarantined(fake_bin, tmp_path, monkeypatch):
    """With the fake Orca CLI and a mocked process table: the first trial cannot be judged and its attempt is
    quarantined (a survivor was seen). That quarantine holds its home's only slot, so the next trial runs under a
    new home and is admitted, and the first trial's evidence is kept."""
    from fakes import fake_orca
    from fakes.fake_scan import OrcaStateScanner, lstart, proc
    from malaclaw import sweep
    from malaclaw.backends import orca as orca_backend
    from malaclaw.home import Home
    from malaclaw.store import Store
    from test_orca_backend import Env

    scanner = OrcaStateScanner(Path(os.environ["FAKE_ORCA_STATE"]))
    monkeypatch.setattr(sweep, "default_scanner", lambda: scanner)
    monkeypatch.setattr(sweep, "spawn_watcher", lambda home_, attempt: None)
    monkeypatch.setenv("MALACLAW_OBSERVE_INTERVAL", "3600")
    envs = []

    def new(k):
        root = tmp_path / f"trial{k}"
        root.mkdir()
        home = Home(root / "mc home")
        home.ensure()
        envs.append(Env(home, Store(home), root))
        return envs[-1]

    def trial(env, k):
        res = env.start()
        agent = next(d for d in env.state()["dispatches"] if d["dispatchId"] == res["dispatch"])["agentPid"]
        if k == 0:  # a child the poll records, left running after the agent exits: a survivor
            started = lstart(time.time() + 1)
            scanner.procs[7001] = proc(7001, agent, start=started)
            assert env.collect(res["run"]) == {"result": "running"}
            scanner.procs[7001] = proc(7001, 1, start=started)
        fake_orca.report(env.state_path, res["dispatch"], files={"bundle/s.txt": "final"})
        return {"bracket": "inconclusive" if k == 0 else "between", "collect": env.collect(res["run"])}

    trials = proofs.fresh_trials(new, trial, 3)
    assert [t["bracket"] for t in trials] == ["inconclusive", "between"]
    assert trials[0]["collect"]["result"] == "quarantined"  # the first trial's evidence is kept
    assert trials[1]["collect"]["result"] == "completed"
    assert len({e.home.root for e in envs}) == 2
    with pytest.raises(orca_backend.Refused, match="live or quarantined"):  # the first home's slot is held
        envs[0].start()
