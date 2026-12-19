"""MalaClaw sends no signal to any worker-side process on the Orca path: the only way it stops a worker is Orca's
worker-stop. This fails if a signal call appears in the Orca backend or in the observe-only modules."""

import ast
from pathlib import Path

import pytest

SRC = Path(__file__).resolve().parents[1] / "src" / "malaclaw"
GUARDED = [SRC / "backends" / "orca.py", SRC / "sweep.py", SRC / "quarantine.py", SRC / "staging.py"]
# Calls that deliver a signal, or helpers that do.
SIGNAL_ATTRS = {"kill", "killpg", "pthread_kill", "send_signal", "terminate", "sigqueue", "pidfd_send_signal",
                "signal_group", "terminate_group", "stop_worker", "_kill_rest"}
SIGNAL_TOOLS = {"kill", "pkill", "killall", "skill", "timeout"}


def _problems(tree: ast.AST) -> list[str]:
    out = []
    for node in ast.walk(tree):
        if isinstance(node, (ast.Import, ast.ImportFrom)):
            names = [a.name for a in node.names] + ([node.module] if isinstance(node, ast.ImportFrom) else [])
            if "signal" in names or any(n in SIGNAL_ATTRS for n in names):
                out.append(f"line {node.lineno}: imports {names}")
        if isinstance(node, ast.Call):
            f = node.func
            name = f.attr if isinstance(f, ast.Attribute) else f.id if isinstance(f, ast.Name) else None
            if name in SIGNAL_ATTRS:
                out.append(f"line {node.lineno}: calls {name}")
            for arg in node.args:  # an argv such as ["kill", ...] or ["pkill", ...]
                if isinstance(arg, (ast.List, ast.Tuple)) and arg.elts and isinstance(arg.elts[0], ast.Constant) \
                        and arg.elts[0].value in SIGNAL_TOOLS:
                    out.append(f"line {node.lineno}: runs {arg.elts[0].value}")
    return out


@pytest.mark.parametrize("path", GUARDED, ids=lambda p: p.name)
def test_no_signal_call_in_the_orca_path(path):
    assert _problems(ast.parse(path.read_text())) == []


@pytest.mark.parametrize("snippet", [
    "import os\nos.kill(pid, 9)", "import os\nos.killpg(pgid, 15)", "import signal", "from os import kill",
    "proc.send_signal(2)", "proc.terminate()", "procs.stop_worker(a, b, c)", "subprocess.run(['pkill', '-f', x])",
])
def test_the_check_catches_signal_calls(snippet):
    assert _problems(ast.parse(snippet))
