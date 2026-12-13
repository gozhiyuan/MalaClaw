"""The opt-in isolated-runtime harness refuses what it cannot prove, checked offline (no Orca call anywhere here):
process ownership, the runtime directory's ownership record, the fake agents' identity, the fake agent's path
confinement, and the CI gate."""
import importlib.util
import os
import shutil
import signal
import subprocess
import sys
import time
from pathlib import Path

import pytest

HERE = Path(__file__).parent
sys.path.insert(0, str(HERE / "isolated_orca"))
import ownership  # noqa: E402
import runtime  # noqa: E402
from ownership import Owner, OwnershipError, ProcInfo  # noqa: E402

TOKEN = "a" * 48
OTHER = "b" * 48
darwin = pytest.mark.skipif(sys.platform != "darwin", reason="reads processes with macOS ps -E and lsof")


# -- process ownership, with injected process tables ------------------------------------------------

class Table:
    """A fake process table; kill/killpg calls are recorded, never sent."""

    def __init__(self, me=1000, *procs):
        self.me, self.procs, self.sent = me, {p.pid: p for p in procs}, []
        self.procs.setdefault(me, ProcInfo(me, 1, me, "Mon Jan  1 00:00:00 2026", "pytest"))

    def owner(self, root):
        return Owner(root, TOKEN, reader=self.procs.get, lister=lambda: list(self.procs.values()),
                     kill=lambda pid, sig: self.sent.append(("kill", pid, sig)),
                     killpg=lambda pg, sig: self.sent.append(("killpg", pg, sig)), me=self.me)


START = "Tue Jan  2 00:00:00 2026"


def test_a_process_with_the_run_token_is_recorded_and_signalled(tmp_path):
    t = Table(1000, ProcInfo(2000, 1, 2000, START, f"node runtime {ownership.TOKEN_VAR}={TOKEN}"))
    own = t.owner(tmp_path)
    own.record(2000)
    own.signal(2000, signal.SIGTERM)
    assert t.sent == [("kill", 2000, signal.SIGTERM)]


def test_a_process_that_only_mentions_the_harness_path_or_another_token_is_refused(tmp_path):
    text = (f"sleep 60 {tmp_path}/data {ownership.SLEEPER_MARK}:{OTHER} {ownership.TOKEN_VAR}={OTHER} "
            f"HOME={tmp_path}/home X={ownership.TOKEN_VAR}={TOKEN}x")
    t = Table(1000, ProcInfo(2000, 1, 2000, START, text, cwd=str(tmp_path)))
    own = t.owner(tmp_path)
    with pytest.raises(OwnershipError):
        own.record(2000)
    with pytest.raises(OwnershipError):
        own.signal(2000, signal.SIGKILL)
    assert [p.pid for p in own.mentions()] == [2000] and own.owned() == []
    assert t.sent == []


def test_a_reused_pid_is_not_signalled(tmp_path):
    t = Table(1000, ProcInfo(2000, 1, 2000, START, f"x {ownership.TOKEN_VAR}={TOKEN}"))
    own = t.owner(tmp_path)
    own.record(2000)
    # the process exits and an unrelated one, even one carrying the token, gets the same pid
    t.procs[2000] = ProcInfo(2000, 1, 2000, "Wed Jan  3 00:00:00 2026", f"y {ownership.TOKEN_VAR}={TOKEN}")
    with pytest.raises(OwnershipError, match="reused"):
        own.signal(2000, signal.SIGKILL)
    with pytest.raises(OwnershipError):
        own.record(2000)
    assert t.sent == []


def test_a_sleeper_mark_counts_only_with_a_working_directory_inside_the_root(tmp_path):
    mark = f"python -c loop {ownership.SLEEPER_MARK}:{TOKEN}"
    t = Table(1000, ProcInfo(2000, 1, 2000, START, mark, cwd="/somewhere/else"),
              ProcInfo(2001, 1, 2001, START, mark, cwd=str(tmp_path / "work" / "t1")))
    own = t.owner(tmp_path)
    with pytest.raises(OwnershipError):
        own.record(2000)
    own.record(2001)
    own.signal(2001, signal.SIGTERM)
    assert t.sent == [("kill", 2001, signal.SIGTERM)]


def test_the_harness_and_its_parents_are_never_signalled(tmp_path):
    t = Table(1000, ProcInfo(900, 1, 900, START, f"zsh {ownership.TOKEN_VAR}={TOKEN}"))
    t.procs[1000] = ProcInfo(1000, 900, 900, START, f"pytest {ownership.TOKEN_VAR}={TOKEN}")
    own = t.owner(tmp_path)
    for pid in (900, 1000):
        with pytest.raises(OwnershipError, match="harness"):
            own.record(pid)
    assert t.sent == []


def test_a_group_is_signalled_only_when_every_member_carries_the_evidence(tmp_path):
    leader = ProcInfo(2000, 1000, 2000, START, "bash orca serve")  # env hidden by the OS: proven by launch
    member = ProcInfo(2001, 2000, 2000, START, f"node {ownership.TOKEN_VAR}={TOKEN}")
    stranger = ProcInfo(2002, 1, 2000, START, f"sleep 60 {tmp_path}")
    t = Table(1000, leader, member, stranger)
    own = t.owner(tmp_path)
    own.record_launched(2000)
    with pytest.raises(OwnershipError, match="2002"):
        own.signal_group(2000, signal.SIGINT)
    assert t.sent == []
    del t.procs[2002]
    own.signal_group(2000, signal.SIGINT)
    assert t.sent == [("killpg", 2000, signal.SIGINT)]


def test_a_group_leader_must_be_our_own_child_and_unchanged(tmp_path):
    t = Table(1000, ProcInfo(2000, 1, 2000, START, "bash orca serve"))
    own = t.owner(tmp_path)
    with pytest.raises(OwnershipError, match="child"):
        own.record_launched(2000)
    t.procs[2000] = ProcInfo(2000, 1000, 2000, START, "bash orca serve")
    own.record_launched(2000)
    t.procs[2000] = ProcInfo(2000, 1, 2000, "Wed Jan  3 00:00:00 2026", "bash orca serve")
    with pytest.raises(OwnershipError, match="reused"):
        own.signal_group(2000, signal.SIGINT)
    assert t.sent == []


def test_an_unrecorded_process_is_not_signalled_even_with_the_token(tmp_path):
    t = Table(1000, ProcInfo(2000, 1, 2000, START, f"x {ownership.TOKEN_VAR}={TOKEN}"))
    with pytest.raises(OwnershipError, match="never recorded"):
        t.owner(tmp_path).signal(2000, signal.SIGKILL)
    assert t.sent == []


# -- process ownership against the real process table (macOS) --------------------------------------

def _spawn(argv, cwd, env_extra):
    env = {**os.environ, **env_extra}
    p = subprocess.Popen(argv, cwd=cwd, env=env, start_new_session=True)
    deadline = time.time() + 10
    while ownership.read_proc(p.pid) is None and time.time() < deadline:
        time.sleep(0.05)
    return p


@darwin
def test_a_real_unrelated_process_naming_the_harness_path_is_left_alone(tmp_path):
    root = Path(os.path.realpath(tmp_path))
    p = _spawn([sys.executable, "-c", "import time; time.sleep(60)", str(root / "data"),
                f"{ownership.SLEEPER_MARK}:{OTHER}"], root, {ownership.TOKEN_VAR: OTHER, "HARNESS": str(root)})
    try:
        own = Owner(root, TOKEN)
        with pytest.raises(OwnershipError):
            own.record(p.pid)
        with pytest.raises(OwnershipError):
            own.signal(p.pid, signal.SIGKILL)
        assert p.pid in [q.pid for q in own.mentions()]
        assert p.pid not in [q.pid for q in own.owned()]
        assert p.poll() is None
    finally:
        p.kill()
        p.wait()


@darwin
def test_a_real_sleeper_of_this_run_is_proven_and_stopped(tmp_path):
    root = Path(os.path.realpath(tmp_path))
    p = _spawn([sys.executable, "-c", "import time; time.sleep(60)", f"{ownership.SLEEPER_MARK}:{TOKEN}"],
               root, {})
    try:
        own = Owner(root, TOKEN)
        assert p.pid in [q.pid for q in own.owned()]
        own.record(p.pid)
        own.signal(p.pid, signal.SIGTERM)
        assert p.wait(timeout=10) == -signal.SIGTERM
    finally:
        if p.poll() is None:
            p.kill()
            p.wait()


# -- the runtime directory's ownership record --------------------------------------------------------

@pytest.fixture
def no_ci(monkeypatch):
    monkeypatch.delenv("CI", raising=False)


def _new_root(parent: Path, name="malaclaw-iso.test") -> Path:
    root = Path(os.path.realpath(parent)) / name
    root.mkdir(mode=0o700)
    return root


def _snapshot(root: Path) -> list[str]:
    return sorted(str(p.relative_to(root)) for p in root.rglob("*"))


def test_a_scaffolded_root_passes_its_own_checks(tmp_path, no_ci):
    root = _new_root(tmp_path)
    rec = runtime.scaffold(root)
    assert runtime.record(root) == rec
    assert set(runtime.check_agents(root, system_path=())) == set(runtime.AGENTS)


def test_a_look_alike_root_without_a_record_is_refused_and_left_intact(tmp_path, no_ci):
    root = _new_root(tmp_path)
    for d in runtime.LAYOUT:
        (root / d).mkdir()
    (root / "data" / "keep.txt").write_text("not the harness's")
    before = _snapshot(root)
    for call in (runtime.record, runtime.down, runtime.owner, runtime.clean_env, runtime.meta):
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


def test_a_symlinked_root_or_profile_directory_is_refused(tmp_path, no_ci):
    root = _new_root(tmp_path)
    runtime.scaffold(root)
    link = Path(os.path.realpath(tmp_path)) / "malaclaw-iso.link"
    link.symlink_to(root)
    with pytest.raises(runtime.IsolationError, match="symlink"):
        runtime.down(link)
    elsewhere = tmp_path / "elsewhere"
    elsewhere.mkdir()
    shutil.rmtree(root / "data")
    (root / "data").symlink_to(elsewhere)
    with pytest.raises(runtime.IsolationError, match="not a real directory"):
        runtime.down(root)
    assert elsewhere.is_dir() and (root / runtime.OWNER_FILE).is_file()


def test_a_root_shared_with_other_users_or_misnamed_is_refused(tmp_path, no_ci):
    root = _new_root(tmp_path)
    runtime.scaffold(root)
    root.chmod(0o755)
    with pytest.raises(runtime.IsolationError, match="private"):
        runtime.record(root)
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

@pytest.fixture
def scaffolded(tmp_path, no_ci):
    root = _new_root(tmp_path)
    runtime.scaffold(root)
    return root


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


# -- the CI gate -----------------------------------------------------------------------------------------

def test_the_harness_refuses_under_ci_before_anything_else(tmp_path, monkeypatch):
    assert runtime.gate({"CI": "true"}) and runtime.gate({}) is None
    monkeypatch.setenv("CI", "true")
    root = _new_root(tmp_path)
    for call in (runtime.scaffold, runtime.record, runtime.down, runtime.verify):
        with pytest.raises(runtime.IsolationError, match="CI"):
            call(root)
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


# -- the fake agent's path confinement ------------------------------------------------------------------

@pytest.fixture
def fake(tmp_path, monkeypatch):
    root = Path(os.path.realpath(tmp_path)) / "work"
    root.mkdir()
    monkeypatch.setenv("FAKE_ORCA_AGENT_ROOT", str(root))
    spec = importlib.util.spec_from_file_location("fake_orca_agent_under_test", HERE / "fakes" / "fake_orca_agent.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod, root


def test_the_fake_agent_writes_only_inside_its_root(fake, tmp_path):
    mod, root = fake
    stage = root / "stage" / "out"
    assert mod.confine(str(root / "counter")) == root / "counter"
    assert mod.confine("a/b.txt", base=stage) == stage / "a" / "b.txt"
    for bad in ("/etc/passwd", str(tmp_path / "outside"), str(root / ".." / "x")):
        with pytest.raises(mod.Escape):
            mod.confine(bad)
    for bad in ("/abs.txt", "../x", "a/../../x", ""):
        with pytest.raises(mod.Escape):
            mod.confine(bad, base=stage)


def test_the_fake_agent_refuses_symlinks_on_the_way(fake, tmp_path):
    mod, root = fake
    outside = tmp_path / "outside"
    outside.mkdir()
    (root / "link").symlink_to(outside)
    with pytest.raises(mod.Escape):
        mod.confine(str(root / "link" / "f.txt"))
    with pytest.raises(mod.Escape):
        mod.write_inside(root / "link" / "f.txt", "x")
    (root / "file-link").symlink_to(outside / "target")
    with pytest.raises(mod.Escape):
        mod.confine(str(root / "file-link"))
    with pytest.raises(OSError):
        mod.write_inside(root / "file-link", "x")  # O_NOFOLLOW
    assert list(outside.iterdir()) == []
    mod.write_inside(root / "d" / "ok.txt", "fine")
    assert (root / "d" / "ok.txt").read_text() == "fine"


def test_the_fake_agent_writes_nothing_without_a_root(fake, monkeypatch):
    mod, root = fake
    monkeypatch.delenv("FAKE_ORCA_AGENT_ROOT")
    with pytest.raises(mod.Escape):
        mod.confine(str(root / "counter"))
