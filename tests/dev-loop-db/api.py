"""In-process comparison API. Only synthetic callers, permissions and GitHub facts."""

import json
import sqlite3
from contextlib import contextmanager


def encode(obj):
    return json.dumps(obj, ensure_ascii=False, sort_keys=True, allow_nan=False)


class Rejected(Exception):
    """The transaction must have no effect."""


def require(ok, reason):
    if not ok:
        raise Rejected(reason)


def fresh(route):
    return dict(route=route, generation=0, owner=None, requests={}, observations={},
                answers={}, declines={}, pending=[], issue_version=0, version=0, measure_from={},
                reviewed=False, consistent=False, final=False, reviews={}, posts={},
                current_review=None, refs=[], ref_lost=False)


def invalidate(s):
    s.update(reviewed=False, consistent=False, final=False)
    s["version"] += 1


def require_current_measurement(s, name, source):
    version = source.get("version")
    require(source.get("revision") == s["revision"] and type(version) is int
            and s["measure_from"].get(name, 0) <= version <= s["version"], "stale_source")


def decision(s, op, key, data):
    req = data.get("request")
    records = s["requests"]
    if op == "legacy":
        raise Rejected("legacy_format")
    if op == "request":
        items, kind = data["items"], data["kind"]
        require(req not in records and req.isalnum() and kind in ("test", "operation")
                and items and len(set(items)) == len(items)
                and all(i.isalnum() for i in items), "bad_request")
        if "corrects" in data:
            old = data["corrects"]
            require(records.get(old) == dict(kind=kind, items=items), "bad_correction")
            records[old]["superseded"] = req
            for i in items:
                prev = f"{old}/{i}"
                if prev in s["declines"]:
                    s["declines"][f"{req}/{i}"] = s["declines"].pop(prev)
                if prev in s["measure_from"]:
                    s["measure_from"][f"{req}/{i}"] = s["measure_from"][prev]
                if prev in s["pending"]:
                    s["pending"].remove(prev)
        records[req] = dict(kind=kind, items=items)
        s["pending"].extend(f"{req}/{i}" for i in items)
        invalidate(s)
        return

    row = records.get(req)
    item = data["item"]
    require(row and "superseded" not in row and item in row["items"], "bad_target")
    name = f"{req}/{item}"
    if op == "measure":
        require(row["kind"] == "test" and data["result"] in ("pass", "fail"), "bad_result")
        require_current_measurement(s, name, data)
        s["observations"][key] = dict(item=item, revision=data["revision"],
                                      result=data["result"], version=data["version"])
        return

    require(data["kind"] == row["kind"], "wrong_kind")
    if op == "answer":
        source = data.get("source")
        if row["kind"] == "test":
            result = s["observations"].get(source)
            require(result and result["item"] == item, "missing_source")
            require_current_measurement(s, name, result)
            require(result["result"] == "pass", "failed")
        else:
            source = key
        if name not in s["pending"] and s["answers"].get(name) == source:
            return
        s["answers"][name] = source
        s["declines"].pop(name, None)
        if name in s["pending"]:
            s["pending"].remove(name)
    else:
        if op == "decline":
            s["declines"][name] = key
        elif op == "change":
            s["declines"].pop(name, None)
            s["measure_from"][name] = s["version"] + 1
            if s["route"] == "issue":
                s["issue_version"] += 1
        if name not in s["pending"]:
            s["pending"].append(name)
    invalidate(s)


def update(s, target, actor, generation, key, op, data):
    require(generation == s["generation"], "stale")
    if op == "claim":
        require(not s["owner"], "busy")
        s["generation"] += 1
        require(data["revision"] == s["revision"], "stale")
        s["owner"] = actor
        return
    require(actor == s["owner"], "not_owner")
    open_post = any(p["phase"] != "confirmed" for p in s["posts"].values())
    if op == "release":
        reviewing = s["current_review"] and "result" not in s["reviews"][s["current_review"]]
        require(data.get("clean") is True and not reviewing and not s["pending"] and not open_post
                and not data.get("running", False), "busy")
        s["owner"] = None
        s["generation"] += 1
    elif op in ("request", "measure", "answer", "decline", "change", "legacy"):
        decision(s, op, key, data)
    elif op == "sync":
        if data["revision"] != s["revision"]:
            s["revision"] = data["revision"]
            invalidate(s)
            # A sync replaces the shared target. An item-level change affects only that item.
            for req, row in s["requests"].items():
                if row["kind"] == "test" and "superseded" not in row:
                    for item in row["items"]:
                        name = f"{req}/{item}"
                        s["measure_from"][name] = s["version"]
                        if name not in s["pending"]:
                            s["pending"].append(name)
    elif op == "reserve":
        require(not open_post and not s["pending"], "busy")
        match = data["match"]
        require(match["revision"] == s["revision"], "stale")
        for operation, post in s["posts"].items():
            if operation == data["operation"] or post["match"]["request"] == match["request"]:
                require(post["match"] == match, "conflict")
                raise Rejected("duplicate")
        s["posts"][data["operation"]] = dict(phase="reserved", match=match,
                                             version=s["version"], receipt=None)
    elif op in ("begin", "confirm"):
        post = s["posts"].get(data["operation"])
        require(post, "unknown_operation")
        if op == "begin":
            require(post["phase"] == "reserved" and post["version"] == s["version"]
                    and not s["pending"], "hold")
            post["phase"] = "sending"
        else:
            require(post["phase"] == "sending", "hold")
            candidates = [c for c in (data["visible"] or [])
                          if c["target"] == list(target[:2]) and c["match"] == post["match"]]
            require(len(candidates) == 1, "hold")
            post.update(phase="confirmed", receipt=candidates[0]["id"])
    elif op == "review":
        require(not s["pending"] and not open_post, "busy")
        s["current_review"] = key
        s["reviews"][key] = dict(version=s["version"], refs=data["refs"])
        s.update(reviewed=False, consistent=False, final=False)
    elif op == "read_back":
        review = s["reviews"].get(data["review"])
        require(review and s["current_review"] == data["review"]
                and review["version"] == s["version"] and "result" not in review, "stale")
        review["result"] = data["result"]
        s["reviewed"] = data["result"] == "approved"
        s["refs"] = review["refs"]
        s["ref_lost"] = False
    elif op == "check_refs":
        if not set(s["refs"]).issubset(data["visible"]):
            s["ref_lost"] = True
            invalidate(s)
    elif op in ("consistency", "final"):
        require(s["reviewed"] and not s["pending"] and not open_post, "hold")
        if op == "final":
            require(s["consistent"], "hold")
            s["final"] = True
        else:
            s["consistent"] = True
    else:
        raise Rejected("unsupported")


class API:
    """One independent connection. No DB-specific transitions or caller-supplied SQL."""

    def __init__(self, config):
        self.pg = isinstance(config, dict)
        if self.pg:
            import psycopg
            self.db = psycopg.connect(**config, autocommit=True)
        else:
            self.db = sqlite3.connect(config, isolation_level=None, timeout=10)
            self.sql("PRAGMA foreign_keys=ON")

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.db.close()

    def sql(self, stmt, args=()):
        return self.db.execute(stmt.replace("?", "%s") if self.pg else stmt, args)

    def create(self):
        self.sql("CREATE TABLE restore_hold(reason TEXT NOT NULL)")
        self.sql("""CREATE TABLE jobs(repo TEXT, pr INTEGER, body TEXT NOT NULL,
                  PRIMARY KEY(repo,pr))""")
        self.sql("""CREATE TABLE events(repo TEXT, pr INTEGER, id TEXT, payload TEXT NOT NULL,
                  PRIMARY KEY(repo,pr,id), FOREIGN KEY(repo,pr) REFERENCES jobs(repo,pr))""")

    @contextmanager
    def transaction(self):
        self.sql("BEGIN" if self.pg else "BEGIN IMMEDIATE")
        try:
            yield
            self.sql("COMMIT")
        except BaseException:
            self.sql("ROLLBACK")
            raise

    def call(self, target, actor, generation, key, op, *, authorized=True, **data):
        # target, actor and permission come from the synthetic test boundary.
        repo, pr, route = target
        require(authorized, "forbidden")
        select = "SELECT body FROM jobs WHERE repo=? AND pr=?"
        if op == "status":
            row = self.sql(select, (repo, pr)).fetchone()
            require(row, "unknown")
            s = json.loads(row[0])
            require(s["route"] == route, "bad_target")
            return s | {"frozen": bool(self.sql("SELECT reason FROM restore_hold").fetchone())}
        payload = encode([actor, generation, op, data])
        with self.transaction():
            require(not self.sql("SELECT reason FROM restore_hold").fetchone(), "restored")
            if op == "claim":
                s = fresh(route)
                s["revision"] = data["revision"]
                self.sql("INSERT INTO jobs(repo,pr,body) VALUES(?,?,?) ON CONFLICT DO NOTHING",
                         (repo, pr, encode(s)))
            row = self.sql(select + (" FOR UPDATE" if self.pg else ""), (repo, pr)).fetchone()
            require(row, "unknown")
            s = json.loads(row[0])
            require(s["route"] == route, "bad_target")
            old = self.sql("SELECT payload FROM events WHERE repo=? AND pr=? AND id=?",
                           (repo, pr, key)).fetchone()
            if old:
                require(old[0] == payload, "conflict")
                return s | {"receipt_id": key, "duplicate": True}
            update(s, target, actor, generation, key, op, data)
            self.sql("INSERT INTO events VALUES(?,?,?,?)", (repo, pr, key, payload))
            self.sql("UPDATE jobs SET body=? WHERE repo=? AND pr=?", (encode(s), repo, pr))
            return s | {"receipt_id": key}
