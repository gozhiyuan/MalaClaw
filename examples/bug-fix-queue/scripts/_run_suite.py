#!/usr/bin/env python3
"""Run the unittest suite rooted at the current directory; print JSON results.

Shared by `inspect.py` (to record the baseline) and `apply_and_verify.py` (to
re-measure a patched copy). Both must derive "which tests pass" identically, or
the regression comparison between them would be meaningless.
"""
from __future__ import annotations

import io
import json
import pathlib
import sys
import unittest


def collect(root: pathlib.Path) -> dict:
    sys.path.insert(0, str(root))
    loader = unittest.TestLoader()
    suite = loader.discover(str(root / "tests"), top_level_dir=str(root))

    # Collect ids before running: TestSuite releases each test as it executes.
    ids: list[str] = []

    def walk(node) -> None:
        if isinstance(node, unittest.TestSuite):
            for child in node:
                walk(child)
        elif node is not None:
            ids.append(node.id())

    walk(suite)
    result = unittest.TextTestRunner(stream=io.StringIO(), verbosity=0).run(suite)

    broken = {}
    for case, traceback in list(result.failures) + list(result.errors):
        broken[case.id()] = traceback.strip().splitlines()[-1]

    return {
        "tests": [
            {"id": name, "status": "failed" if name in broken else "passed"}
            for name in sorted(ids)
        ],
        "messages": broken,
    }


if __name__ == "__main__":
    print(json.dumps(collect(pathlib.Path.cwd())))
