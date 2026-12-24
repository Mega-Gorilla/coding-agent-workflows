"""Dev Loop verification 01–03. Only use IDs returned by the public operations."""

from functools import partial
from itertools import product


def measured_at(state):
    """Capture the target before running a synthetic test, not when submitting it."""
    return dict(revision=state["revision"], version=state["version"])


def shared_measurement(route, origin, follow_up, call, check):
    other = "B" if origin == "A" else "A"
    items = ["V1", "V2"]
    basis = measured_at(call("request", request=origin, items=items, kind="test"))
    sources = {}
    for item in items:
        state = call("measure", request=origin, item=item, result="pass", **basis)
        sources[item] = state["receipt_id"]
        check(f"{origin}/{item}" in state["pending"], "実測だけでは回答にならない")
        call("answer", request=origin, item=item, kind="test", source=sources[item])

    state = call("request", request=other, items=items, kind="test")
    pending = {f"{other}/{item}" for item in items}
    original = {f"{origin}/{item}": sources[item] for item in items}
    check(set(state["pending"]) == pending, "同じ項目の新規依頼は未回答")
    for ref in ({}, {"source": "unknown"}, {"source": sources["V2"]}):
        call("answer", request=other, item="V1", kind="test", expect="missing_source", **ref)
        state = call("status")
        check(set(state["pending"]) == pending and state["answers"] == original,
              "出典の省略・不明・項目違いで回答を成立させない")

    refusal = call("decline", request=other, item="V2", kind="test")["receipt_id"]
    state = call("answer", request=other, item="V1", kind="test", source=sources["V1"])
    check(state["answers"] == {**original, f"{other}/V1": sources["V1"]}
          and f"{other}/V1" not in state["pending"], "明示回答のある項目だけに実測を再利用")
    check(state["declines"] == {f"{other}/V2": refusal}, "別項目の辞退と出典を維持")
    state = call("answer", request=other, item="V2", kind="test", source=sources["V2"])
    expected = {f"{req}/{item}": sources[item] for req in ("A", "B") for item in items}
    check(state["answers"] == expected and not state["pending"] and not state["declines"],
          "各依頼の回答と項目ごとの実測元を区別")

    approvals = ("reviewed", "consistent", "final")
    state = call("approve_all")
    check(all(state[key] for key in approvals) and state["issue_version"] == 0,
          "条件変更前は審査・整合性確認・最終資料が有効")
    target = dict(request="B", item="V1", kind="test")
    replay = follow_up == "replay"
    if replay:
        call("answer", **target, source=sources["V1"])
    else:
        if follow_up == "reconsider":
            held = call("decline", **target)
            check(held["declines"] == {"B/V1": held["receipt_id"]} and held["issue_version"] == 0,
                  "条件変更を辞退中は本人待ちで版を維持")
        call("change", **target)
    state = call("status")
    check(not state["declines"] and state["answers"] == expected, "再回答後も実測元を保持")
    check(all(state[key] == replay for key in approvals), "条件変更時だけ審査と資料を失効")
    check(state["issue_version"] == int(route == "issue" and not replay),
          "関連 Issue の条件変更時だけその版を更新")
    if not replay:
        call("answer", **target, source=sources["V1"], expect="stale_source")
        check(call("status")["pending"] == ["B/V1"], "変更前の実測では再開しない")
        new = call("measure", request="B", item="V1", result="pass", **measured_at(state))["receipt_id"]
        updated = call("answer", **target, source=new)
        check(not updated["pending"] and not updated["reviewed"], "新実測で再審査へ")


def refusal_source(corrected, legacy, call, check):
    call("request", request="A", items=["F2"], kind="test")
    if corrected:
        call("request", request="B", items=["F2"], kind="test", corrects="A")
    call("request", request="C", items=["F2"], kind="operation")
    call("request", request="D", items=["F2"], kind="test")
    current = "B" if corrected else "A"
    target = dict(request=current, item="F2", kind="test")
    refusal = call("decline", **target)["receipt_id"]

    def check_hold():
        state = call("status")
        check(state["declines"] == {f"{current}/F2": refusal} and "D/F2" in state["pending"],
              "辞退の受付 ID と別依頼の未回答を維持")

    check_hold()
    if legacy:
        call("legacy", request="A", item="F2", expect="legacy_format")
        check_hold()
    call("answer", request="C", item="F2", kind="operation")
    check_hold()
    source = call("measure", request=current, item="F2", result="pass",
                  **measured_at(call("status")))["receipt_id"]
    check_hold()
    call("answer", **target, source=source)
    state = call("status")
    check(not state["declines"] and state["pending"] == ["D/F2"]
          and state["answers"][f"{current}/F2"] == source, "本人の同種再回答で該当の辞退だけ解除")


def cases(run):
    routes = ("pr", "linked", "issue")
    for route, origin, action in product(routes, ("A", "B"), ("change", "reconsider", "replay")):
        run(f"01-02/{route}/{origin}/{action}", route, partial(shared_measurement, route, origin, action))
    for route, corrected, legacy in product(routes, (False, True), (False, True)):
        label = ("corrected" if corrected else "direct") + ("/legacy" if legacy else "/control")
        run(f"03/{route}/{label}", route, partial(refusal_source, corrected, legacy))
