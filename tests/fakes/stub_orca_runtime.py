"""A scripted stand-in for the Orca CLI, for the offline tests of the isolated-runtime harness only.

`serve --port P` writes the profile's runtime file the way Orca does (id, pid, start time, transports, auth
token) and runs until SIGINT or SIGTERM. `status` reports a runtime id: the runtime file's, or the contents of
`<data>/stub-status-id` when that file exists (how a test makes the CLI reach a different runtime). Every other
call is appended to `<data>/stub-calls.jsonl` and answered with a minimal reply. It never starts anything.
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
        while True:
            time.sleep(0.2)
    if args[:1] == ["status"]:
        info = json.loads((data / "orca-runtime.json").read_text())
        override = data / "stub-status-id"
        rid = ("00000000-0000-4000-8000-999999999999" if mode == "mismatch"
               else override.read_text().strip() if override.exists() else info["runtimeId"])
        print(json.dumps({"result": {"ok": True}, "_meta": {"runtimeId": rid}}))
        return 0
    with open(data / "stub-calls.jsonl", "a") as f:
        f.write(json.dumps(args) + "\n")
    replies = {("terminal", "create"): {"terminal": {"handle": "term_000001"}},
               ("terminal", "list"): {"terminals": [{"handle": "term_000001"}]},
               ("orchestration", "run-create"): {"runId": "run_000001"},
               ("orchestration", "worker-list"): {"workers": [{"dispatchId": "ctx_000001"}]}}
    print(json.dumps({"result": replies.get(tuple(args[:2]), {"ok": True})}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
