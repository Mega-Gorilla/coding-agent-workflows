"""Disposable Windows PostgreSQL cluster for the local comparison."""

import os
import secrets
import socket
import subprocess
from contextlib import contextmanager
from pathlib import Path
from tempfile import NamedTemporaryFile


_HOST = "127.0.0.1"
_USER = "dl_trial"
_active = {}


def _run(bin_dir, work, tool, *args, **settings):
    env = {k: v for k, v in os.environ.items() if not k.upper().startswith("PG")}
    with (work / "control.log").open("ab") as log:
        subprocess.run(
            [bin_dir / f"{tool}.exe", *args], cwd=work, env=env | settings,
            stdin=subprocess.DEVNULL, stdout=log, stderr=log,
            creationflags=subprocess.CREATE_NO_WINDOW, check=True, timeout=60,
        )


@contextmanager
def _password_file(work, line):
    # Close before the Windows child opens it. Context exit still removes it.
    with NamedTemporaryFile("w", dir=work, encoding="ascii", delete_on_close=False) as f:
        f.write(line + "\n")
        f.close()
        yield f.name


@contextmanager
def postgres(bin_dir: Path, work: Path):
    """Start in an empty caller-owned directory. Leave cleanup to the caller."""
    bin_dir, work = bin_dir.resolve(strict=True), work.resolve(strict=True)
    if any(work.iterdir()):
        raise ValueError("PostgreSQL requires an empty working directory")
    data = work / "data"
    password = secrets.token_hex(24)
    with _password_file(work, password) as pw:
        _run(bin_dir, work, "initdb", "-D", data, "-U", _USER, "-E", "UTF8",
             "--locale=C", "--auth=scram-sha-256", f"--pwfile={pw}", "--no-instructions")

    with socket.socket() as sock:
        sock.bind((_HOST, 0))
        port = sock.getsockname()[1]
    params = dict(host=_HOST, port=port, user=_USER, password=password, dbname="postgres",
                  connect_timeout=5, sslmode="disable", gssencmode="disable")
    options = f"-h {_HOST} -p {port} -c max_connections=16 -c shared_buffers=16MB"
    pid = data / "postmaster.pid"
    try:
        _run(bin_dir, work, "pg_ctl", "-D", data, "-l", work / "server.log",
             "-o", options, "-w", "-t", "30", "start")
        _active[work] = (bin_dir, params.copy())
        yield params
    finally:
        _active.pop(work, None)
        if pid.exists():
            _run(bin_dir, work, "pg_ctl", "-D", data, "-m", "fast", "-w", "-t", "30", "stop")
        if pid.exists():
            raise RuntimeError("PostgreSQL shutdown could not be confirmed")


def snapshot(bin_dir: Path, params: dict, work: Path):
    """Restore a logical backup into a new database on this live trial cluster."""
    bin_dir, work = bin_dir.resolve(strict=True), work.resolve(strict=True)
    if _active.get(work) != (bin_dir, params) or not (work / "data/postmaster.pid").is_file():
        raise ValueError("Expected the active trial cluster and its original parameters")

    target = "restored_" + secrets.token_hex(6)
    archive = work / f"{target}.dump"
    port = str(params["port"])
    with _password_file(work, f"{_HOST}:{port}:*:{_USER}:{params['password']}") as pw:
        def client(tool, *args):
            _run(bin_dir, work, tool, "-w", "-h", _HOST, "-p", port, "-U", _USER, *args,
                 PGPASSFILE=pw, PGCONNECT_TIMEOUT="5", PGSSLMODE="disable", PGGSSENCMODE="disable")

        client("pg_dump", "-Fc", "-f", archive, "postgres")
        client("createdb", "--maintenance-db=postgres", "-T", "template0", target)
        client("pg_restore", "--exit-on-error", "-d", target, archive)
    return params | {"dbname": target}, archive.stat().st_size
