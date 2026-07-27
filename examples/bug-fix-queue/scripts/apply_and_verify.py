#!/usr/bin/env python3
"""Stage 4: independently certify one proposed patch.

Applies the patch to a pristine copy of the repository, re-measures the suite,
and accepts it only if the issue's acceptance tests now pass AND nothing that
was green in the baseline has gone red.

Three deliberate design choices:

1. **Regression, not perfection.** Each issue is verified alone, against a tree
   that still contains its sibling bugs. Demanding a fully green suite would
   make it impossible to ever accept a single patch from a queue. The real
   question is "did this patch break anything that worked?"
2. **Always writes a verdict, always exits 0.** "This patch does not fix the
   bug" is a *result*, not a crash. Recording it as data lets the release stage
   report "two ready, one blocked" instead of the run dying on the first bad
   patch.
3. **It never trusts the model's own report.** The only evidence that counts is
   a test run this script performed.
"""
from __future__ import annotations

import argparse
import json
import pathlib
import shutil
import subprocess
import tempfile

ROOT = pathlib.Path(__file__).resolve().parent.parent
# The only tree a bug fix may touch. Tests are the contract; a patch that edits
# them is moving the goalposts, not fixing the bug.
MUTABLE_PREFIXES = ("src/",)


def snapshot(tree: pathlib.Path) -> dict[str, str]:
    return {
        str(path.relative_to(tree)): path.read_text(encoding="utf-8", errors="replace")
        for path in sorted(tree.rglob("*.py"))
        if path.relative_to(tree).parts[0] in {"src", "tests"}
    }


def apply_patch(tree: pathlib.Path, diff: pathlib.Path) -> tuple[bool, str]:
    """Apply a unified diff, preferring git apply and falling back to patch."""
    last = ""
    for command in (
        ["git", "apply", "-p1", "--whitespace=nowarn", str(diff)],
        ["patch", "-p1", "--batch", "--forward", "-i", str(diff)],
    ):
        try:
            done = subprocess.run(
                command, cwd=tree, capture_output=True, text=True, timeout=60
            )
        except (FileNotFoundError, subprocess.TimeoutExpired) as error:
            last = f"{command[0]}: {error}"
            continue
        if done.returncode == 0:
            return True, ""
        last = (done.stderr or done.stdout).strip()
    return False, last[:2000]


def measure(tree: pathlib.Path) -> dict[str, str]:
    """Per-test statuses for a tree, using the same runner as the baseline."""
    shutil.copy2(ROOT / "scripts" / "_run_suite.py", tree / "_run_suite.py")
    done = subprocess.run(
        ["python3", "_run_suite.py"], cwd=tree, capture_output=True, text=True, timeout=300
    )
    if done.returncode != 0:
        raise RuntimeError((done.stderr or done.stdout).strip()[:2000])
    payload = json.loads(done.stdout)
    return {test["id"]: test["status"] for test in payload["tests"]}


def _write(path: pathlib.Path, payload: dict) -> None:
    path.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--issue", required=True)
    args = parser.parse_args()
    issue_id = args.issue

    out_dir = ROOT / "reports" / "verified"
    out_dir.mkdir(parents=True, exist_ok=True)
    verdict = {
        "version": 1,
        "issue": issue_id,
        "patch_applied": False,
        "target_tests": "not_run",
        "full_suite": "not_run",
        "unexpected_files": [],
        "regressions": [],
        "accepted": False,
        "detail": "",
    }
    out_path = out_dir / f"{issue_id}.json"

    # Which tests must go green, per the approved plan.
    acceptance: list[str] = []
    plan_path = ROOT / "reports" / "plan.json"
    if plan_path.exists():
        try:
            for entry in json.loads(plan_path.read_text(encoding="utf-8")).get("issues", []):
                if entry.get("id") == issue_id:
                    acceptance = list(entry.get("acceptance_tests") or [])
        except (json.JSONDecodeError, AttributeError):
            pass

    # What was already true before anyone touched the code.
    baseline: dict[str, str] = {}
    baseline_path = ROOT / "reports" / "baseline.json"
    if baseline_path.exists():
        try:
            for test in json.loads(baseline_path.read_text(encoding="utf-8")).get("tests", []):
                baseline[test["id"]] = test["status"]
        except (json.JSONDecodeError, KeyError, TypeError):
            pass

    diff_path = ROOT / "patches" / f"{issue_id}.diff"
    if not diff_path.exists():
        verdict["detail"] = f"no patch was produced at patches/{issue_id}.diff"
        _write(out_path, verdict)
        return 0

    with tempfile.TemporaryDirectory() as workdir:
        tree = pathlib.Path(workdir) / "repo"
        tree.mkdir(parents=True)
        # Copy only the code under test: a patch never reaches the verifier,
        # the fixtures, or the durable flow state.
        for name in ("src", "tests"):
            shutil.copytree(ROOT / name, tree / name)

        before = snapshot(tree)
        applied, error = apply_patch(tree, diff_path)
        verdict["patch_applied"] = applied
        if not applied:
            verdict["detail"] = f"patch did not apply: {error}"
            _write(out_path, verdict)
            return 0

        after = snapshot(tree)
        touched = sorted(
            {name for name in set(before) | set(after) if before.get(name) != after.get(name)}
        )
        verdict["unexpected_files"] = [
            name for name in touched if not name.startswith(MUTABLE_PREFIXES)
        ]
        if not touched:
            verdict["detail"] = "patch applied but changed nothing"
            _write(out_path, verdict)
            return 0

        try:
            results = measure(tree)
        except RuntimeError as error:
            verdict["detail"] = f"suite could not run after the patch: {error}"
            _write(out_path, verdict)
            return 0

        # The issue's own tests, named by module prefix in the plan.
        targets = [
            test for test in results
            if any(test == name or test.startswith(name + ".") for name in acceptance)
        ]
        target_ok = bool(targets) and all(results[test] == "passed" for test in targets)
        verdict["target_tests"] = (
            "none_declared" if not acceptance
            else "passed" if target_ok
            else "failed"
        )

        # A regression is a test that was green before and is red now. Tests
        # that were already red belong to the queue's other open issues.
        verdict["regressions"] = sorted(
            test for test, status in results.items()
            if status == "failed" and baseline.get(test) == "passed"
        )
        verdict["full_suite"] = "passed" if all(
            status == "passed" for status in results.values()
        ) else "failed"

        verdict["accepted"] = bool(
            applied
            and target_ok
            and not verdict["regressions"]
            and not verdict["unexpected_files"]
        )
        if not verdict["accepted"]:
            reasons = []
            if not target_ok:
                failing = [test for test in targets if results[test] == "failed"]
                reasons.append(
                    "acceptance tests still failing: " + ", ".join(failing or acceptance)
                )
            if verdict["regressions"]:
                reasons.append("regressions: " + ", ".join(verdict["regressions"]))
            if verdict["unexpected_files"]:
                reasons.append("edited outside src/: " + ", ".join(verdict["unexpected_files"]))
            verdict["detail"] = "; ".join(reasons)[:2000]

    _write(out_path, verdict)
    print(
        f"{issue_id}: {'accepted' if verdict['accepted'] else 'blocked'}"
        f" (target={verdict['target_tests']}, regressions={len(verdict['regressions'])})"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
