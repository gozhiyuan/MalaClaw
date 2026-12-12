#!/usr/bin/env python3
"""Fake `mrmaliang` validator CLI. FAKE_MRMALIANG is JSON {verb: {exit, status, report, sleep, operation, child}}:
report is ok (default) | missing | malformed; child names a pidfile for a background child left running.
Unlisted verbs pass. Each call is logged to FAKE_MRMALIANG_LOG.

Producers with --out follow the publish rule: a non-empty --out is invalid (exit 2); a pass stages in a 0700
directory next to --out and renames it into place. `leave_output: true` publishes even on a non-pass, to
stand in for output a caller must not trust. render without a populated TECTONIC_CACHE_DIR is blocked (exit 3)
unless the plan sets an exit; its output records the cache path in cache.txt."""
import json
import os
import sys
import time

verb, args = sys.argv[1], sys.argv[2:]
report = args[args.index("--report") + 1]
if os.environ.get("FAKE_MRMALIANG_LOG"):
    with open(os.environ["FAKE_MRMALIANG_LOG"], "a") as log:
        log.write(json.dumps(sys.argv[1:]) + "\n")
plan = json.loads(os.environ.get("FAKE_MRMALIANG", "{}")).get(verb, {})
if plan.get("child"):  # leave a background child behind, recording its pid
    import subprocess
    child = subprocess.Popen(["sleep", "60"], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                             stderr=subprocess.DEVNULL)
    with open(plan["child"], "w") as f:
        f.write(str(child.pid))
time.sleep(plan.get("sleep", 0))
out = args[args.index("--out") + 1] if "--out" in args else None
cache = os.environ.get("TECTONIC_CACHE_DIR")
code = plan.get("exit", 0)
if out and os.path.exists(out) and (not os.path.isdir(out) or os.listdir(out)):
    code = 2
elif verb == "render" and "exit" not in plan and not (cache and os.path.isdir(cache) and os.listdir(cache)):
    code = 3
status = plan.get("status", {0: "pass", 1: "fail", 2: "invalid", 3: "blocked"}.get(code, "error"))
data = {"schema_version": "1.1", "validator": "mrmaliang", "version": "0.0.0-test",
        "operation": plan.get("operation", f"mrmaliang.{verb}"), "status": status, "tools": {},
        "inputs": [], "findings": [], "check_ids": ["fake.check"], "outputs": []}
if status != "pass":
    data["findings"] = [{"id": "fake.check", "severity": "error", "claim_ref": None, "source_ref": None,
                         "message": f"synthetic {status}"}]
if verb in ("render", "package", "prepare-sources", "doctor"):
    data["delivery"] = "complete" if status == "pass" else "partial"
if out and code != 2 and (status == "pass" or plan.get("leave_output")):
    import tempfile
    parent, name = os.path.split(out)
    staging = tempfile.mkdtemp(prefix=f".{name}.mrmaliang-staging-", dir=parent)  # mode 0700
    with open(os.path.join(staging, "result.txt"), "w") as f:
        f.write(f"{verb} output\n")
    if verb == "render":
        with open(os.path.join(staging, "cache.txt"), "w") as f:
            f.write(cache or "")
    os.rename(staging, out)
if plan.get("report", "ok") == "ok":
    with open(report, "w") as f:
        json.dump(data, f)
elif plan["report"] == "malformed":
    with open(report, "w") as f:
        f.write("{not json")
sys.exit(code)
