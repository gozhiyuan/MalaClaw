"""A scripted stand-in for the Orca CLI, for the offline tests of the isolated-runtime harness only.

`serve --port P` writes the profile's runtime file the way Orca does (id, pid, start time, transports, auth
token) and runs until SIGINT or SIGTERM, or until its parent (the keeper) is gone (with
`<data>/stub-outlive-keeper` present, until that file is deleted, at most 60 s later). `status` reports a runtime id
(the runtime file's, or `<data>/stub-status-id` when that file exists: how a test makes the CLI reach a different
runtime) and the installation id `<data>/stub-installation` (default "stub-installation-a").

Every other call is checked the way Orca's client and runtime check a pinned request: it must carry the
runtime-source stamp (ORCA_RUNTIME_SOURCE_ID / _INCARNATION), and the stamp must name the installation and runtime
that would answer now (`<data>/stub-answering-installation` overrides the installation, to simulate another
runtime taking over after the identity check). The runtime file the CLI is pointed at (the harness's pinned copy
in `<root>/pin`) must still name the live runtime's endpoints, token and id, or the call is refused. A mismatch is refused with runtime_source_mismatch and nothing is
recorded. Remote routing variables (ORCA_ENVIRONMENT, ORCA_PAIRING_CODE) are refused too. Accepted calls are
appended to `<data>/stub-calls.jsonl` and answered with a minimal reply. It never starts anything.
Usage: stub_orca_runtime.py MODE ARGS..., where MODE is "normal" or "mismatch" (status never matches).
"""
import json
import os
import signal
import sys
import time
from pathlib import Path


def main() -> int:
    mode, args = sys.argv[1], [a for a in sys.argv[2:] if a != "--json"]
    data = Path(os.environ["ORCA_USER_DATA_PATH"])
    if args[:1] == ["serve"]:
        port = args[args.index("--port") + 1]
        info = {"runtimeId": f"00000000-0000-4000-8000-{os.getpid():012d}", "pid": os.getpid(),
                "startedAt": int(time.time() * 1000), "authToken": "synthetic-not-a-token",
                "transports": [{"kind": "unix", "endpoint": str(data / f"o-{os.getpid()}.sock")},
                               {"kind": "websocket", "endpoint": f"ws://127.0.0.1:{port}"}]}
        (data / "orca-runtime.json").write_text(json.dumps(info))

        def leave(sig, _frame):
            with open(data / "stub-signals.jsonl", "a") as f:
                f.write(json.dumps({"signal": signal.Signals(sig).name, "t": time.time()}) + "\n")
            sys.exit(0)
        signal.signal(signal.SIGINT, leave)
        signal.signal(signal.SIGTERM, leave)
        print("Orca server ready", flush=True)
        parent, outlive = os.getppid(), data / "stub-outlive-keeper"
        while os.getppid() == parent:  # a stand-in never outlives its keeper ...
            time.sleep(0.2)
        until = time.time() + 60
        while outlive.exists() and time.time() < until:  # ... unless a test keeps it, as a real runtime would be
            time.sleep(0.2)
        return 0
    if args[:1] == ["status"]:
        info = json.loads((data / "orca-runtime.json").read_text())
        override = data / "stub-status-id"
        rid = ("00000000-0000-4000-8000-999999999999" if mode == "mismatch"
               else override.read_text().strip() if override.exists() else info["runtimeId"])
        print(json.dumps({"result": {"ok": True, "hostDescriptor": {"installationId": installation(data)}},
                          "_meta": {"runtimeId": rid}}))
        return 0
    client = json.loads((data / "orca-runtime.json").read_text())  # what the CLI connects and authenticates with
    if data.name == "pin":  # the harness's pinned copy; the runtime itself lives in the profile next to it
        data = data.parent / "data"
    info = json.loads((data / "orca-runtime.json").read_text())
    answering = data / "stub-answering-installation"
    now = answering.read_text().strip() if answering.exists() else installation(data)
    why = None
    if os.environ.get("ORCA_ENVIRONMENT") or os.environ.get("ORCA_PAIRING_CODE"):
        why = "remote routing requested"
    elif client.get("authToken") != info["authToken"] or client.get("transports") != info["transports"]:
        why = "unauthorized"
    elif client.get("runtimeId") != info["runtimeId"]:
        why = "runtime_source_mismatch"
    elif not os.environ.get("ORCA_RUNTIME_SOURCE_ID") or not os.environ.get("ORCA_RUNTIME_SOURCE_INCARNATION"):
        why = "unpinned request"
    elif (os.environ["ORCA_RUNTIME_SOURCE_ID"] != now
          or os.environ["ORCA_RUNTIME_SOURCE_INCARNATION"] != info["runtimeId"]):
        why = "runtime_source_mismatch"
    if why:
        with open(data / "stub-refused.jsonl", "a") as f:
            f.write(json.dumps({"args": args, "why": why}) + "\n")
        print(json.dumps({"ok": False, "error": {"code": why, "message": "Nothing was run."}}))
        return 1
    with open(data / "stub-calls.jsonl", "a") as f:
        f.write(json.dumps(args) + "\n")
    replies = {("terminal", "create"): {"terminal": {"handle": "term_000001"}},
               ("terminal", "list"): {"terminals": [{"handle": "term_000001"}]},
               ("orchestration", "run-create"): {"runId": "run_000001"},
               ("orchestration", "worker-list"): {"workers": [{"dispatchId": "ctx_000001"}]}}
    print(json.dumps({"ok": True, "result": replies.get(tuple(args[:2]), {"ok": True})}))
    return 0


def installation(data: Path) -> str:
    f = data / "stub-installation"
    return f.read_text().strip() if f.exists() else "stub-installation-a"


if __name__ == "__main__":
    sys.exit(main())
