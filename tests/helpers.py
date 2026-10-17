import time


def make_run(store, run_id="run-1", fence=1):
    with store.tx() as c:
        c.execute(
            "INSERT INTO runs(id, app, job_type, input_hash, spec_hash, spec_json, exec_status, current_fence,"
            " created_at, updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)",
            (run_id, "t", "j", "i", "s", "{}", "running", fence, time.time(), time.time()),
        )
    return run_id


def make_attempt(store, run_id, attempt_id="att-1", fence=1, phase="running", seq=1, **extra):
    cols = {"id": attempt_id, "run_id": run_id, "seq": seq, "fence": fence, "phase": phase,
            "reserved_at": time.time(), "updated_at": time.time(), **extra}
    with store.tx() as c:
        c.execute(f"INSERT INTO attempts({','.join(cols)}) VALUES({','.join('?' * len(cols))})",
                  tuple(cols.values()))
    return attempt_id
