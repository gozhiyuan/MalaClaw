"""`malaclaw` command line. Native commands reconcile stale attempts first."""

from __future__ import annotations

import argparse
import json
import sys
import time
from pathlib import Path

from . import artifacts, jobs, qualify
from .adapters import get_adapter
from .home import get_home
from .store import Store

EXIT = {"completed": 0, "running": 0, "queued": 3, "blocked": 3, "cancelled": 0, "interrupted": 4, "failed": 4}


def _fmt_usage(usage: dict) -> str:
    parts = []
    for k in ("invocations", "turns", "input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens",
              "active_seconds"):
        if k in usage:
            u = usage[k]
            parts.append(f"{k}={u['value']}{'' if u['known'] else ' (unknown)'}")
    return ", ".join(parts) or "none recorded"


def _print_status(st: dict) -> None:
    r = st["run"]
    print(f"{r['id']}  {r['job_type']}  {r['exec_status']}  artifacts={r['artifact_status']}"
          + (f"  reason={r['reason']}" if r["reason"] else ""))
    if r["next_action"]:
        print(f"  next: {r['next_action']}")
    print(f"  usage: {_fmt_usage(st['usage'])}")
    for a in st["attempts"]:
        print(f"  attempt {a['id']} #{a['seq']} {a['phase']} dispatch={a['dispatch']} outcome={a['outcome']}")
    if st["diagnostics"] and st["diagnostics"].get("problems"):
        print("  problems:")
        for p in st["diagnostics"]["problems"]:
            print(f"    - {p}")


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="malaclaw")
    sub = ap.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("run"); p.add_argument("--spec", required=True); p.add_argument("--wait", action="store_true")
    p.add_argument("--backend", choices=("native", "orca"), default="native",
                   help="orca: --spec is an Orca job file (spec, orca, contract)")
    p = sub.add_parser("status"); p.add_argument("run", nargs="?"); p.add_argument("--json", action="store_true")
    p = sub.add_parser("cancel"); p.add_argument("run")
    p = sub.add_parser("resume"); p.add_argument("run"); p.add_argument("--note"); p.add_argument("--budget")
    p.add_argument("--wait", action="store_true")
    p = sub.add_parser("artifacts"); p.add_argument("run")
    p = sub.add_parser("accept-usage"); p.add_argument("attempt"); p.add_argument("--by", required=True)
    p = sub.add_parser("settle"); p.add_argument("attempt"); p.add_argument("--by", required=True)
    p = sub.add_parser("qualify"); p.add_argument("--live", action="store_true")
    p.add_argument("--adapter", default="claude_code"); p.add_argument("--executable", default="claude")
    p.add_argument("--model")
    sub.add_parser("reconcile")
    p = sub.add_parser("budget"); bsub = p.add_subparsers(dest="bcmd", required=True)
    b = bsub.add_parser("create"); b.add_argument("--tokens", type=int); b.add_argument("--invocations", type=int)
    b.add_argument("--wall", type=int)
    config_commands = sub.add_parser("config").add_subparsers(dest="config_cmd", required=True)
    config_commands.add_parser("validate").add_argument("file", type=Path)
    planner = config_commands.add_parser("plan")
    planner.add_argument("file", type=Path)
    planner.add_argument("--trust-manifest", action="store_true", help="print shell commands from the manifest")
    orca_commands = sub.add_parser("orca").add_subparsers(dest="orca_cmd", required=True)
    p = orca_commands.add_parser("start"); p.add_argument("job", type=Path, nargs="?")
    p.add_argument("--resume", metavar="RUN"); p.add_argument("--fallback-agent")
    p = orca_commands.add_parser("collect"); p.add_argument("run"); p.add_argument("--dispatch")
    orca_commands.add_parser("cancel").add_argument("run")
    orca_commands.add_parser("pending")
    p = orca_commands.add_parser("reconcile"); p.add_argument("run")
    p.add_argument("--request-id", help="an Orca request ID from a supported source; enables replay")
    args = ap.parse_args(argv)

    if args.cmd == "config":
        from . import config

        try:
            application = config.load(args.file)
            if args.config_cmd == "plan":
                print("\n".join(config.plan(application, trust_manifest=args.trust_manifest)))
            else:
                print(f"Valid Application: {application.name}")
        except config.ConfigError as exc:
            print(f"{args.file}: {exc}", file=sys.stderr)
            return 2
        return 0

    home = get_home().ensure()
    store = Store(home)
    jobs.reconcile(store, home)

    if args.cmd == "orca" or (args.cmd == "run" and args.backend == "orca"):
        return _orca(args, store, home)
    if args.cmd == "run":
        spec = jobs.JobSpec.from_json(Path(args.spec).read_text())
        adm = jobs.submit(spec, home=home, wait=args.wait)
        run = store.get_run(adm.run_id)
        print(f"{adm.run_id} {run['exec_status']}" + (" (reused)" if adm.reused else ""))
        return EXIT.get(run["exec_status"], 4)
    if args.cmd == "status":
        if not args.run:
            runs = store.list_runs()
            if not runs:
                print("no runs")
            for r in runs:
                print(f"{r['id']}  {r['app']}/{r['job_type']}  {r['exec_status']}  {r['artifact_status']}"
                      f"  {time.strftime('%Y-%m-%d %H:%M', time.localtime(r['created_at']))}")
            return 0
        st = jobs.status(store, home, args.run)
        print(json.dumps(st, indent=1, default=str)) if args.json else _print_status(st)
        return 0
    if args.cmd == "cancel":
        live = store.live_attempt(args.run)
        if live and live["backend"] == "orca":
            from .backends.orca import OrcaBackend

            print(OrcaBackend(store, home).cancel_run(args.run))
            return 0
        print(jobs.cancel(store, home, args.run))
        return 0
    if args.cmd == "resume":
        if any(a["backend"] == "orca" for a in store.attempts_for(args.run)):
            print(f"refused: {args.run} runs on Orca; use `malaclaw orca start --resume {args.run}`", file=sys.stderr)
            return 3
        try:
            adm = jobs.resume(store, home, args.run, continuation_note=args.note, budget_id=args.budget,
                              wait=args.wait)
        except (jobs.AlreadyActive, jobs.NotResumable) as e:
            print(f"refused: {type(e).__name__}: {e}", file=sys.stderr)
            return 3
        run = store.get_run(args.run)
        print(f"{args.run} {run['exec_status']}" + (f" ({run['reason']})" if run["reason"] else ""))
        return EXIT.get(run["exec_status"], 4)
    if args.cmd == "artifacts":
        with store.read() as c:
            rows = c.execute("SELECT sha256, kind, attempt_id, created_at FROM artifacts WHERE run_id=? "
                             "ORDER BY created_at", (args.run,)).fetchall()
        for r in rows:
            ok = artifacts.verify(home, r["sha256"])
            print(f"{r['kind']:9} {r['sha256']} {'ok' if ok else 'CORRUPT'} {artifacts.artifact_path(home, r['sha256'])}")
        return 0
    if args.cmd == "accept-usage":
        jobs.accept_usage(store, args.attempt, args.by)
        print(f"{args.attempt}: unknown usage accepted by {args.by} (still recorded as unknown)")
        return 0
    if args.cmd == "settle":
        res = jobs.settle(store, home, args.attempt, args.by)
        att = store.get_attempt(args.attempt)
        if res == "settled" and att["backend"] == "orca":
            from .backends.orca import resume_hint

            with store.tx() as c:
                store.set_run(c, att["run_id"], next_action=f"The uncertain Orca attempt was settled. To continue, "
                              f"{resume_hint(att['run_id'])}; it links to the attempt's dispatch with "
                              "--retry-of, and is refused while Orca lists no dispatch of it.")
        print(f"{args.attempt}: {res}")
        return 0 if res in ("settled", "already_settled") else 3
    if args.cmd == "qualify":
        if not args.live:
            print("qualify makes live model calls; pass --live to confirm.", file=sys.stderr)
            return 2
        adapter = get_adapter(args.adapter, {"executable": args.executable, "model": args.model})
        rec = qualify.qualify_live(home, adapter)
        for name, pr in rec["probes"].items():
            print(f"{'PASS' if pr['pass'] else 'FAIL'}  {name}: {pr['evidence']}")
        print(f"status: {rec['status']}")
        return 0 if rec["status"] == "supported" else 3
    if args.cmd == "reconcile":
        touched = jobs.reconcile(store, home)
        orphans = artifacts.scan_orphans(store, home)
        print(f"reconciled {len(touched)} attempt(s); orphans={len(orphans['orphans'])}"
              f" stale_tmp={len(orphans['stale_tmp'])}")
        return 0
    if args.cmd == "budget":
        print(store.create_budget(args.tokens, args.invocations, args.wall))
        return 0
    return 2


def _orca(args, store, home) -> int:
    from .backends import orca

    backend = orca.OrcaBackend(store, home)
    cmd = "start" if args.cmd == "run" else args.orca_cmd
    if cmd == "start":
        path = args.spec if args.cmd == "run" else args.job
        resume = None if args.cmd == "run" else args.resume
        if bool(path) == bool(resume):
            print("orca start takes a job file or --resume RUN", file=sys.stderr)
            return 2
        try:
            job = json.loads(Path(path).read_text()) if path else {}
            res = orca.start_job(store, home, job, Path(path).parent if path else Path.cwd(), resume_run=resume,
                                 fallback_agent=None if args.cmd == "run" else args.fallback_agent)
        except (orca.Refused, jobs.AlreadyActive, jobs.NotResumable) as e:
            print(f"refused: {type(e).__name__}: {e}", file=sys.stderr)
            return 3
        except (KeyError, ValueError) as e:  # includes config.ConfigError and malformed job files
            print(f"invalid job: {type(e).__name__}: {e}", file=sys.stderr)
            return 2
        print(json.dumps(res))
        return {"running": 0, "reused": 0, "uncertain": 4}.get(res["result"], 4)
    if cmd == "collect":
        res = backend.collect_run(args.run, dispatch=args.dispatch)
        print(json.dumps(res))
        return 3 if res["result"] == "refused" else 0
    if cmd == "cancel":
        print(backend.cancel_run(args.run))
        return 0
    if cmd == "reconcile":
        live = store.live_attempt(args.run)
        res = backend.reconcile(live["id"], request_id=args.request_id) if live else "nothing_to_reconcile"
        print(res)
        return 0 if res in ("adopted", "running", "nothing_to_reconcile") else 4
    for row in backend.pending():
        print(f"{row['run']}  {row['attempt']}  {row['phase']}  dispatch={row['dispatch']}"
              + ("  overdue" if row["overdue"] else ""))
    return 0


if __name__ == "__main__":
    sys.exit(main())
