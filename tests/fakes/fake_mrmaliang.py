#!/usr/bin/env python3
"""Fake `mrmaliang` validator CLI. FAKE_MRMALIANG is JSON {verb: {exit, status, report, sleep, operation}}:
report is ok (default) | missing | malformed. Unlisted verbs pass. Each call is logged to FAKE_MRMALIANG_LOG."""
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
time.sleep(plan.get("sleep", 0))
code = plan.get("exit", 0)
status = plan.get("status", {0: "pass", 1: "fail", 2: "invalid", 3: "blocked"}.get(code, "error"))
data = {"schema_version": "1.1", "validator": "mrmaliang", "version": "0.0.0-test",
        "operation": plan.get("operation", f"mrmaliang.{verb}"), "status": status, "tools": {},
        "inputs": [], "findings": [], "check_ids": ["fake.check"], "outputs": []}
if status != "pass":
    data["findings"] = [{"id": "fake.check", "severity": "error", "claim_ref": None, "source_ref": None,
                         "message": f"synthetic {status}"}]
if verb in ("render", "package", "prepare-sources", "doctor"):
    data["delivery"] = "complete" if status == "pass" else "partial"
if plan.get("report", "ok") == "ok":
    with open(report, "w") as f:
        json.dump(data, f)
elif plan["report"] == "malformed":
    with open(report, "w") as f:
        f.write("{not json")
sys.exit(code)
