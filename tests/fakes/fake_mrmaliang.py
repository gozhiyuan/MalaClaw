#!/usr/bin/env python3
"""Fake `mrmaliang` validator CLI. FAKE_MRMALIANG is JSON {verb: {exit, status, report, sleep, operation, child}}:
report is ok (default) | missing | malformed; child names a pidfile for a background child left running.
Unlisted verbs pass. Each call is logged to FAKE_MRMALIANG_LOG.

Producers with --out follow the publish rule: a non-empty --out is invalid (exit 2); a pass stages in a 0700
directory next to --out and renames it into place. `leave_output: true` publishes even on a non-pass, to
stand in for output a caller must not trust. The report lists every written file in `outputs` with an `out_dir`
digest; `extra_file`, `drop_file`, `tamper` and `bad_digest` make the folder disagree with it. render selects
xelatex, then tectonic, on PATH: none gives an HTML-only pass with delivery partial, and tectonic without a
populated TECTONIC_CACHE_DIR is blocked (exit 3), unless the plan sets an exit. `delivery` overrides it
(null leaves it out). Reports are written with mode 0600, as the contract requires."""
import hashlib
import json
import os
import shutil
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
engine = next((n for n in ("xelatex", "tectonic") if shutil.which(n)), None) if verb == "render" else None
if code != 2 and verb == "render" and "exit" not in plan and engine == "tectonic" \
        and not (cache and os.path.isdir(cache) and os.listdir(cache)):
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
    if verb == "render" and status == "pass" and engine is None:
        data["delivery"] = "partial"  # HTML only
        data["findings"] = [{"id": "fake.check", "severity": "warning", "claim_ref": None, "source_ref": None,
                             "message": "No PDF engine found; wrote HTML only."}]
    data["delivery"] = plan.get("delivery", data["delivery"])
    if data["delivery"] is None:  # "delivery": null leaves the field out
        del data["delivery"]
if out and code != 2 and (status == "pass" or plan.get("leave_output")):
    import tempfile
    parent, name = os.path.split(out)
    staging = tempfile.mkdtemp(prefix=f".{name}.mrmaliang-staging-", dir=parent)  # mode 0700
    files = {"result.txt": f"{verb} output\n"}
    if verb == "render":
        files = {"manuscript.html": "<p>draft</p>\n", "cache.txt": cache or ""}
        if engine:
            files["manuscript.pdf"] = f"%PDF {engine}\n"
    for rel, text in files.items():
        with open(os.path.join(staging, rel), "w") as f:
            f.write(text)
    listed = {rel: hashlib.sha256(text.encode()).hexdigest() for rel, text in files.items()}
    if plan.get("drop_file"):
        os.remove(os.path.join(staging, plan["drop_file"]))
    if plan.get("extra_file"):
        with open(os.path.join(staging, plan["extra_file"]), "w") as f:
            f.write("unlisted\n")
    if plan.get("tamper"):
        with open(os.path.join(staging, plan["tamper"]), "a") as f:
            f.write("!")
    os.rename(staging, out)
    if status == "pass":
        data["outputs"] = [{"name": "out_dir", "path": rel, "sha256": sha} for rel, sha in sorted(listed.items())]
        agg = hashlib.sha256()
        for rel in sorted(listed, key=str.encode):
            agg.update(len(rel.encode()).to_bytes(8, "big") + rel.encode() + bytes.fromhex(listed[rel]))
        if plan.get("bad_digest"):
            agg.update(b"x")
        data["directory_digests"] = [{"name": "out_dir", "path": ".", "sha256": agg.hexdigest()}]

def write_report(text: str) -> None:
    fd = os.open(report, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    os.fchmod(fd, 0o600)  # regardless of the umask
    with os.fdopen(fd, "w") as f:
        f.write(text)


if plan.get("report", "ok") == "ok":
    write_report(json.dumps(data))
elif plan["report"] == "malformed":
    write_report("{not json")
sys.exit(code)
