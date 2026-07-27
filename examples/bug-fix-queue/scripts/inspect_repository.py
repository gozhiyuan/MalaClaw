#!/usr/bin/env python3
"""Stage 1: record objective evidence about the repository's current state.

Not named inspect.py: this directory goes on sys.path, and that would shadow
the standard library's `inspect` module for every import below it.

This runs before any model sees the code, and it is the only stage allowed to
decide what "currently failing" means. Later stages reason *from* these
artifacts; nothing downstream can quietly redefine the baseline to make its own
work look successful.
"""
from __future__ import annotations

import json
import pathlib
import sys

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
from _run_suite import collect  # noqa: E402

ROOT = pathlib.Path(__file__).resolve().parent.parent
REPORTS = ROOT / "reports"


def repository_map() -> list[dict]:
    """Every source and test file, with its size — the map a planner needs."""
    files = []
    for path in sorted(ROOT.rglob("*.py")):
        relative = path.relative_to(ROOT)
        if relative.parts[0] not in {"src", "tests"}:
            continue
        files.append(
            {
                "path": str(relative),
                "lines": len(path.read_text(encoding="utf-8").splitlines()),
            }
        )
    return files


def _write(path: pathlib.Path, payload: dict) -> None:
    path.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")


def main() -> int:
    REPORTS.mkdir(parents=True, exist_ok=True)
    outcome = collect(ROOT)
    failed = [test for test in outcome["tests"] if test["status"] == "failed"]

    _write(
        REPORTS / "baseline.json",
        {
            "version": 1,
            "total": len(outcome["tests"]),
            "passed": len(outcome["tests"]) - len(failed),
            "failed": len(failed),
            "tests": outcome["tests"],
        },
    )
    _write(
        REPORTS / "failures.json",
        {
            "version": 1,
            "failures": [
                {"test": test["id"], "message": outcome["messages"].get(test["id"], "")}
                for test in failed
            ],
        },
    )
    _write(REPORTS / "repository-map.json", {"version": 1, "files": repository_map()})

    print(f"baseline: {len(failed)} failing of {len(outcome['tests'])} tests")
    for test in failed:
        print(f"  ✗ {test['id']}")
    # A red baseline is the expected input to this workflow, not an error.
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
