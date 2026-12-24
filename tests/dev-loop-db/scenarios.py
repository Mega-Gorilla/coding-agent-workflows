"""Shared scenarios and outcomes. No service or network credentials."""
from concurrent.futures import ThreadPoolExecutor
from itertools import count
from threading import Barrier
from time import perf_counter

from api import API, Rejected, encode
import decisions_test

VERSION = dict(head="a"*40, base="b"*40, ancestor="c"*40, conditions=1)
CLIENT = "person/pc1/codex/session1"
OTHER = "person/pc1/codex/session2"
MATCH = dict(request="q1", revision=VERSION, author="reviewer", result="approved")
POST = dict(operation="code-q1", match=MATCH)


def check(ok, message):
    if not ok:
        raise AssertionError(message)


class Run:
    def __init__(self, api, config):
        self.api, self.config = api, config
        self.results, self.trace, self.times, self.race_times = [], [], [], []
        self.outcomes = []

    def invoke(self, target, actor, generation, key, action, **data):
        self.trace.append(encode([target, actor, generation, key, action, data]))
        start = perf_counter()
        try:
            result = self.api.call(target, actor, generation, key, action, **data)
        except Rejected as e:
            result = str(e)
        self.times.append((perf_counter() - start)*1000)
        self.outcomes.append(encode(result))
        return result

    def case(self, label, route, test):
        ids = count()
        target = ("example", len(self.results)+1, route)

        def call(op, *, expect=None, key=None, **data):
            if op == "confirm" and data.get("visible"):
                data["visible"] = [dict(target=list(target[:2])) | c for c in data["visible"]]
            if op == "approve_all":
                review = call("review", refs=["part1", "part2"])["receipt_id"]
                call("read_back", review=review, result="approved")
                call("consistency")
                return call("final")
            result = self.invoke(target, CLIENT, 0 if op == "claim" else 1,
                                 key or f"event{next(ids)}", op, **data)
            error = result if isinstance(result, str) else None
            check(error == expect, f"{label} {op} expected {expect}, got {error}")
            return result

        call("claim", revision=VERSION)
        test(call, check)
        self.results.append(label)
        return target

    def shared(self):
        decisions_test.cases(self.case)
        target = self.case("04/references", "pr", refs)
        with API(self.config) as second:
            s = second.call(target, CLIENT, 1, "", "status")
            check(s["ref_lost"] and not s["reviewed"] and not s["final"], "old result revived")
        recovered = self.api.call(target, CLIENT, 1, "new", "review", refs=["new-proof"])
        key = recovered["receipt_id"]
        state = self.api.call(target, CLIENT, 1, "new-result", "read_back", review=key, result="approved")
        check(state["reviewed"] and not state["ref_lost"], "fresh review")
        self.case("05/reconcile", "pr", posting)
        self.case("07/hold", "pr", hold)
        for field in VERSION:
            def changed(call, check):
                call("approve_all")
                value = 2 if field == "conditions" else "d"*40
                state = call("sync", revision=VERSION | {field: value})
                check(not state["reviewed"] and not state["final"], field)
                call("final", expect="hold")
            self.case("08/"+field, "linked", changed)
        self.case("08/measurement", "linked", measurement)
        target = self.case("10/receipt", "pr", repeat)
        for principal, authorized, reason in [(OTHER, True, "not_owner"), (CLIENT, False, "forbidden")]:
            result = self.invoke(target, principal, 1, "invalid", "release", authorized=authorized, clean=True)
            check(result == reason, reason)
        check(self.invoke(target, CLIENT, 1, "", "status")["owner"] == CLIENT, "unexpected release")
        check(self.invoke(target, CLIENT, 1, "denied", "reserve", authorized=False, **POST)
              == "forbidden", "revoked writer")
        self.results.append("08/revoked")
        other = ("other", target[1], "pr")
        check(not isinstance(self.invoke(other, OTHER, 0, "claim", "claim", revision=VERSION), str),
              "cross-repository claim")
        check(not self.invoke(other, OTHER, 1, "", "status")["requests"], "scope bleed")
        self.results.append("10/scope")

    def contend(self, trials):
        # Both connections are open before each race. Neither API instance is shared.
        def race(target, left, right):
            gate = Barrier(2)

            def worker(command):
                with API(self.config) as db:
                    gate.wait(timeout=10)
                    start = perf_counter()
                    result = send(db, target, command)
                    return result, (perf_counter()-start)*1000

            with ThreadPoolExecutor(2) as pool:
                out = list(pool.map(worker, [left, right]))
            self.race_times.append(max(ms for _, ms in out))
            return [result for result, _ in out]

        def send(db, target, cmd):
            actor, gen, action, args = cmd
            try:
                return db.call(target, actor, gen, f"{actor}-{action}-{gen}", action, **args)
            except Rejected as e:
                return str(e)

        def claim(actor, gen):
            return actor, gen, "claim", dict(revision=VERSION)

        release = CLIENT, 1, "release", dict(clean=True)
        for index in range(trials):
            for gen in (0, 2):
                target = ("race", index*2+gen//2+1, "pr")
                if gen:
                    send(self.api, target, claim(CLIENT, 0))
                    check(send(self.api, target, release)["generation"] == gen, "release")
                result = race(target, claim(CLIENT, gen), claim(OTHER, gen))
                winners = [v for v in result if isinstance(v, dict)]
                check(len(winners) == 1 and "stale" in result, "claim")
                state = self.api.call(target, CLIENT, gen, "", "status")
                check(not winners[0].get("duplicate") and state["generation"] == gen+1
                      and state["owner"] == winners[0]["owner"], "new claim persisted")
                for old_gen in ((1, 2) if gen else (0,)):
                    check(self.invoke(target, CLIENT, old_gen, "old", "reserve", **POST) == "stale",
                          "old owner or released generation")
            for action, args in [("request", dict(request="A", items=["V1"], kind="test")),
                                 ("reserve", POST)]:
                delayed = CLIENT, 1, action, args
                for mode in ("first", "last", "parallel"):
                    target = (action + mode, index+1, "pr")
                    send(self.api, target, claim(CLIENT, 0))
                    if mode == "parallel":
                        result = race(target, delayed, release)
                    else:
                        pair = [delayed, release] if mode == "first" else [release, delayed]
                        result = [send(self.api, target, cmd) for cmd in pair]
                        check(isinstance(result[0], dict), mode)
                    check(sum(isinstance(v, dict) for v in result) == 1, action + mode)
                    state = self.api.call(target, CLIENT, 1, "", "status")
                    check(bool(state["pending"] or state["posts"]) == bool(state["owner"]), mode)
                    check(("busy" if state["owner"] else "stale") in result, "rejection")
        self.results.extend(["06/claim", "06/handoff", "07/request", "07/reserve"])


def refs(call, check):
    call("approve_all")
    stale = call("review", refs=["early"])["receipt_id"]
    newer = call("review", refs=["late"])["receipt_id"]
    call("read_back", review=newer, result="changes_requested")
    call("check_refs", visible=["early"])
    call("read_back", review=stale, result="approved", expect="stale")
    check(not call("status")["reviewed"], "old approval")
    call("approve_all")
    s = call("check_refs", visible=["part1"])
    check(s["ref_lost"] and not s["final"], "missing part")


def posting(call, check):
    call("reserve", **POST)
    call("begin", operation=POST["operation"])
    call("begin", operation=POST["operation"], expect="hold")
    call("reserve", operation="bypass", match=MATCH, expect="busy")
    call("release", clean=True, expect="busy")
    actual = dict(match=MATCH, id=101)
    wrong = dict(match=MATCH, id=42, target=["example", 999])
    for visible in (None, [], [actual, actual], [dict(match=["wrong"], id=42)], [wrong]):
        call("confirm", operation=POST["operation"], visible=visible, expect="hold")
    s = call("confirm", operation=POST["operation"], visible=[wrong, actual])
    check(s["posts"][POST["operation"]]["receipt"] == 101, "receipt")
    call("reserve", **POST, expect="duplicate")
    call("reserve", operation="bypass", match=MATCH, expect="duplicate")
    call("reserve", operation="other", match=MATCH | {"result": "changed"}, expect="conflict")
    call("reserve", operation="next", match=MATCH | {"request": "q2"})


def hold(call, check):
    call("release", clean=False, expect="busy")
    call("release", clean=True, running=True, expect="busy")
    call("request", request="A", items=["v"], kind="operation")
    call("release", clean=True, expect="busy")
    call("answer", request="A", item="v", kind="operation")
    review = call("review", refs=["r"])["receipt_id"]
    call("release", clean=True, expect="busy")
    call("read_back", review=review, result="approved")
    check(not call("release", clean=True)["owner"], "cannot release")


def measurement(call, check):
    for req in ("A", "B"):
        call("request", request=req, items=["V"], kind="test")
    test = dict(request="A", item="V")
    before = decisions_test.measured_at(call("status"))
    failed = call("measure", key="failed", result="fail", **test, **before)["receipt_id"]
    passed = call("measure", result="pass", **test, **before)["receipt_id"]
    replay = call("measure", key="failed", result="fail", **test, **before)
    check(replay["duplicate"] and replay["receipt_id"] == failed, "replay returned another receipt")
    call("answer", request="B", item="V", kind="test", source=replay["receipt_id"], expect="failed")
    call("answer", **test, kind="test", source=passed)
    current = call("sync", revision=VERSION | {"conditions": 2})
    call("measure", result="pass", **test, **before, expect="stale_source")
    call("measure", result="pass", **test, expect="stale_source")
    call("answer", request="B", item="V", kind="test", source=passed, expect="stale_source")
    check(set(call("status")["pending"]) == {"A/V", "B/V"}, "new conditions need new results")
    during = decisions_test.measured_at(current)
    current = call("change", **test, kind="test")
    call("measure", result="pass", **test, **during, expect="stale_source")
    new = call("measure", result="pass", **test,
               **decisions_test.measured_at(current))["receipt_id"]
    for req in ("A", "B"):
        call("answer", request=req, item="V", kind="test", source=new)
    check(call("approve_all")["final"], "fresh measurement unblocks review")


def repeat(call, check):
    request = dict(request="A", items=["V1"], kind="test")
    call("request", key="retry", **request)
    check(call("request", key="retry", **request)["duplicate"], "duplicate receipt")
    call("request", key="retry", **(request | {"items": ["V2"]}), expect="conflict")
    check(call("status")["pending"] == ["A/V1"], "conflicting write")
