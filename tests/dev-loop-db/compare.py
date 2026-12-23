"""Run the same disposable comparison on SQLite and PostgreSQL. No live GitHub."""
import argparse
import hashlib
import json
import os
import platform
import sqlite3
import subprocess
import sys
import tempfile
from math import ceil
from pathlib import Path
from statistics import median
from time import perf_counter

import lab
from scenarios import API, CLIENT, POST, VERSION, Run, check, encode

OP = POST["operation"]
EXIT = 77


def receipt(target):
    return [dict(target=list(target[:2]), match=POST["match"], id=101)]


def elapsed(start):
    return round(1000 * (perf_counter() - start), 3)


def summary(times):
    return dict(n=len(times), median_ms=round(median(times), 3),
                p95_ms=round(sorted(times)[ceil(len(times)*.95)-1], 3))


def interrupt():
    # Credentials travel on the child's private stdin, never in argv or the report.
    config, target, external, point = json.load(sys.stdin)

    class Interrupted(API):
        def sql(self, statement, args=()):
            cursor = super().sql(statement, args)
            if point == "in_tx" and statement.startswith("INSERT INTO events"):
                os._exit(EXIT)
            return cursor

    with Interrupted(config) as db:
        db.call(target, CLIENT, 1, "start", "begin", operation=OP)
        if point == "sending":
            os._exit(EXIT)
        # A file outside the database stands in for a remote, accepted post.
        with open(external, "x", encoding="utf8") as f:
            f.write(encode(receipt(target)))
            f.flush()
            os.fsync(f.fileno())
        if point == "accepted":
            os._exit(EXIT)
        check(json.loads(Path(external).read_text()) == receipt(target), "read-back")
        os._exit(EXIT)


def crash_cases(run, root):
    for point in ("in_tx", "sending", "accepted", "read_back"):
        target = ("crash", len(run.results)+1, "pr")
        run.api.call(target, CLIENT, 0, "take", "claim", revision=VERSION)
        run.api.call(target, CLIENT, 1, "plan", "reserve", **POST)
        path = root / point
        child = subprocess.run([sys.executable, "-B", "-X", "utf8", __file__, "--child"],
                               input=encode([run.config, target, str(path), point]),
                               text=True, timeout=30, creationflags=subprocess.CREATE_NO_WINDOW)
        check(child.returncode == EXIT, f"child exit {point}: {child.returncode}")
        with API(run.config) as new:
            def call(key, op, **kwargs):
                return new.call(target, CLIENT, 1, key, op, **kwargs)

            state = call("", "status")
            phase = state["posts"][OP]["phase"]
            recorded = new.sql("SELECT COUNT(*) FROM events WHERE repo=? AND pr=? AND id=?",
                               (*target[:2], "start")).fetchone()[0]
            if point == "in_tx":
                check(not recorded and phase == "reserved" and not path.exists(), "partial update")
                call("start", "begin", operation=OP)
                with path.open("x", encoding="utf8") as f:
                    f.write(encode(receipt(target)))
            else:
                check(recorded == 1 and phase == "sending", "uncommitted send")
                check(call("start", "begin", operation=OP)["duplicate"], "same attempt")
                check(run.invoke(target, CLIENT, 1, "again", "begin", operation=OP) == "hold",
                      "second send")
                if not path.exists():
                    check(point == "sending" and run.invoke(target, CLIENT, 1, "read", "confirm",
                          operation=OP, visible=[]) == "hold", "unknown result")
                    check(call("", "status")["posts"][OP]["phase"] == "sending", "lost hold")
                    # Previously missing receipt becomes visible later, without a second send.
                    path.write_text(encode(receipt(target)), encoding="utf8")
            done = call("visible", "confirm", operation=OP, visible=json.loads(path.read_text()))
            check(done["posts"][OP]["receipt"] == 101, "recovered wrong receipt")
        run.results.append("05/crash/"+point)


def restore_case(run, root, bin_dir):
    target = ("restore", 1, "pr")
    run.api.call(target, CLIENT, 0, "claim", "claim", revision=VERSION)
    started = perf_counter()
    if run.api.pg:
        restored, size = lab.snapshot(bin_dir, run.config, root)
    else:
        restored = str(root / "restored.db")
        with API(restored) as copy:
            run.api.db.backup(copy.db)
        size = Path(restored).stat().st_size
    cost = elapsed(started)
    # Snapshot predates this attempt, whose receipt is not yet visible.
    run.api.call(target, CLIENT, 1, "plan", "reserve", **POST)
    run.api.call(target, CLIENT, 1, "send", "begin", operation=OP)
    with API(restored) as recovered:
        # Offline restore procedure, before admitting any clients.
        recovered.sql("INSERT INTO restore_hold VALUES('offline verification required')")
    with API(restored) as recovered:
        s = recovered.call(target, CLIENT, 1, "", "status")
        check(s["frozen"] and not s["posts"], "restored wrong point")
        check(recovered.sql("SELECT COUNT(*) FROM events").fetchone()[0] ==
              run.api.sql("SELECT COUNT(*) FROM events").fetchone()[0]-2, "backup rows")
        probe = Run(recovered, restored)
        check(probe.invoke(("missing", 2, "pr"), CLIENT, 0, "claim", "claim",
                           revision=VERSION) == "restored", "unobserved work after backup")
        for op, params in [("reserve", POST), ("confirm", dict(operation=OP, visible=[])),
                           ("release", dict(clean=True)), ("claim", dict(revision=VERSION))]:
            check(probe.invoke(target, CLIENT, 1, "late", op, **params) == "restored", "stale client")
    run.results.append("09/restore-hold")
    return dict(backup_restore_ms=cost, backup_bytes=size)


def lock_probe(api, config):
    """Use the same 150 ms lock budget on two pre-existing PRs."""
    from psycopg.errors import LockNotAvailable
    targets = [("lock", n, "pr") for n in (1, 2)]
    for target in targets:
        api.call(target, CLIENT, 0, "take", "claim", revision=VERSION)
    results = {}
    with API(config) as other:
        other.sql("SET lock_timeout = '150ms'" if api.pg else "PRAGMA busy_timeout=150")
        with api.transaction():
            api.sql("UPDATE jobs SET body=body WHERE repo='lock' AND pr=1")
            for target, name in zip(targets, ("same", "other")):
                start = perf_counter()
                try:
                    other.call(target, CLIENT, 1, "give", "release", clean=True)
                    result = "released"
                except (LockNotAvailable, sqlite3.OperationalError) as e:
                    if isinstance(e, sqlite3.OperationalError) and e.sqlite_errorcode != sqlite3.SQLITE_BUSY:
                        raise
                    result = "locked"
                results[name] = {"result": result, "ms": elapsed(start)}
        check(results["same"]["result"] == "locked", "same PR not locked")
        for target, name in zip(targets, ("same", "other")):
            if results[name]["result"] == "locked":
                resumed = other.call(target, CLIENT, 1, "give", "release", clean=True)
                check(resumed["owner"] is None and not resumed.get("duplicate"), "retry failed")
    return results


def compare(config, root, trials, bin_dir):
    with API(config) as api:
        if api.pg:
            version = api.sql("SHOW server_version").fetchone()[0]
        else:
            version = sqlite3.sqlite_version
            check(api.sql("PRAGMA journal_mode=WAL").fetchone()[0] == "wal", "WAL")
        start = perf_counter()
        api.create()
        create_ms = elapsed(start)
        run = Run(api, config)
        run.shared()
        run.contend(trials)
        locks = lock_probe(api, config)
        crash_cases(run, root)
        restore = restore_case(run, root, bin_dir)
        print(f"{version}: {len(run.results)} groups passed", file=sys.stderr, flush=True)
        return dict(version=version, groups=run.results, schema_ms=create_ms,
                    inputs_sha256=hashlib.sha256(encode(run.trace).encode()).hexdigest(),
                    outputs_sha256=hashlib.sha256(encode(run.outcomes).encode()).hexdigest(),
                    locks=locks,
                    requests=summary(run.times), concurrent_pairs=summary(run.race_times), **restore)


def main():
    arg = argparse.ArgumentParser()
    arg.add_argument("--pg-bin", required=True, type=Path)
    arg.add_argument("--output", required=True, type=Path)
    arg.add_argument("--trials", type=int, default=10)
    args = arg.parse_args()
    if args.trials <= 0 or args.output.exists():
        arg.error("provide a positive trial count and a new output path")
    for key in list(os.environ):
        if key.upper().startswith("PG"):
            del os.environ[key]
    with tempfile.TemporaryDirectory(prefix="dev-loop-db-") as folder:
        root = Path(folder)
        pg = root / "postgres"
        pg.mkdir()
        sqlite = compare(str(root/"local.db"), root, args.trials, None)
        start = perf_counter()
        with lab.postgres(args.pg_bin, pg) as params:
            startup_ms = elapsed(start)
            postgres = compare(params, pg, args.trials, args.pg_bin)
        print("Trial PostgreSQL stopped", file=sys.stderr)
        for part in ("groups", "inputs_sha256", "outputs_sha256"):
            check(sqlite[part] == postgres[part], "inconsistent "+part)
        report = dict(platform=platform.system(), python=platform.python_version(),
                      trials=args.trials, sqlite=sqlite, postgres=postgres, postgres_init_ms=startup_ms)
        with args.output.open("x", encoding="utf8") as dest:
            json.dump(report, dest, indent=2)
        print(f"Compared {len(sqlite['groups'])} groups, results in {args.output}")


if __name__ == "__main__":
    if sys.argv[1:] == ["--child"]:
        interrupt()
    else:
        main()
