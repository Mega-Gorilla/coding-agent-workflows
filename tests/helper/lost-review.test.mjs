import assert from "node:assert/strict";
import { cp, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { requestId, requestIdLine } from "../../skills/dev-cycle/scripts/lib/request.mjs";
import { cleanup, consistency, finalReport, review, WF2 } from "./fixtures.mjs";
import { history } from "./review-history.mjs";

const rejected = () => consistency("changes_requested", { finding_statuses: "F1=open" });

async function logResult(home, kind, id, event, copy) {
  const dir = join(home, "logs", `20260101T000000Z-${kind}-7-${id.slice(0, 8)}-aaaa`);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "result.json"), JSON.stringify({
    schema: "coding-agent-bridge/review:v1", kind, request_id: id, target: { repository: "example/project", number: 7 },
    result: copy ? "duplicate" : "posted", comment: { id: event.id }, superseded_comment: copy && { id: copy.id },
  }));
}

for (const linked of [false, true]) {
  for (const kind of ["code", "consistency"]) {
    test(`losing a 0.18.0 ${kind} answer with its posted result cannot restore a report (linked: ${linked})`, async (t) => {
      const { home, add, post, read, comments } = await history(t, linked);
      const code = kind === "code";
      await post("code", review("approved"));
      add(cleanup("clean"));
      await post("consistency", consistency("approved"));
      const report = add(finalReport());
      const { target, request, final_reports } = await read();
      assert.deepEqual(final_reports.current, [report.id]);
      // The old helper left a result.json, no attempt or review basis.
      const id = requestId({ ...target, ...request, ...request[kind], kind, review_basis: null,
        ...(code ? { base_sha: null } : { merge_base_sha: null }) });
      const answer = add((code ? review("changes_requested", "F1=open", { workflow_id: WF2 }) : rejected()) +
        "\n" + requestIdLine(id), "reviewer");
      await logResult(home, kind, id, answer);
      assert.equal((await read()).next, "followup");
      const held = async () => {
        const s = await read();
        assert.deepEqual([s.next, s.consistency.valid, s.final_reports.current, s.final_reports.outdated],
          [code ? "review" : "consistency", false, [], [report.id]]);
      };
      Object.assign(answer, { edited: true, body: "" });
      await held();
      comments.pop();
      await held();
      add("Please review again.");
      if (code) {
        const fresh = await post("code", review("approved", "none", { workflow_id: WF2 }));
        assert.notEqual(fresh.id, id);
        add(cleanup("clean"));
      }
      await post("consistency", consistency("approved", code ? { workflow_id: WF2 } : {}));
      const resumed = await read();
      assert.deepEqual([resumed.next, resumed.consistency.valid, resumed.final_reports.current], ["final_confirmation", true, []]);
    });
  }

  for (const recorded of [false, true]) {
    test(`retiring a duplicate check leaves only the first eligible (linked: ${linked}, recorded: ${recorded})`, async (t) => {
      const { home, add, post, read, comments } = await history(t, linked);
      await post("code", review("approved"));
      add(cleanup("clean"));
      const other = join(home, "other");
      if (recorded) await cp(join(home, "logs"), join(other, "logs"), { recursive: true });
      const first = await post("consistency", consistency("approved"));
      let copy;
      if (recorded) {
        comments.pop(); // Two homes started from the same request.
        const second = await post("consistency", "Checked independently.\n" + consistency("approved"), { dir: other });
        assert.equal(second.id, first.id);
        comments.splice(2, 0, first.event);
        copy = second.event;
        const records = join("logs", "records", first.id);
        await cp(join(other, records), join(home, records), { recursive: true });
        await logResult(home, "consistency", first.id, first.event, copy);
      } else copy = add(first.event.body);
      const report = add(finalReport());
      const ready = async () => {
        const s = await read();
        assert.deepEqual([s.next, s.consistency.valid, s.consistency.record.event, s.final_reports.current],
          ["final_confirmation", true, first.event.id, [report.id]]);
      };
      await ready();
      const body = copy.body;
      Object.assign(copy, { edited: true, body: body + "\n重複です。" });
      await ready();
      if (recorded) {
        copy.body = "重複です。";
        await ready();
      }
      comments.splice(3, 1);
      await ready();
      comments.splice(3, 0, { ...copy, body, edited: false });
      const held = async () => {
        const s = await read();
        assert.notEqual(s.next, "final_confirmation");
        assert.deepEqual([s.consistency.valid, s.events.find((e) => e.id === copy.id).used, s.final_reports.current],
          [false, false, []]);
      };
      Object.assign(first.event, { edited: true, body: "" });
      await held();
      comments.splice(2, 1);
      await held();
    });
  }

  test(`a revoked first answer with an edited delimiter still reserves the request (linked: ${linked})`, async (t) => {
    const { home, post, add, read, permissions } = await history(t, linked);
    const { event, footer } = await post("code", review("changes_requested", "F1=open"), { author: "reviewer" });
    add(review("approved") + footer);
    add(cleanup("clean"));
    assert.equal((await read()).next, "followup");
    permissions.reviewer = false;
    event.edited = true;
    const original = event.body;
    for (const body of [
      original.replace("<!-- coding-agent-review:", "<!--  coding-agent-review:"),
      original.replace("review:v1", "review: v1"),
      original.replace(/^<!-- coding-agent-review:.*$/m, ""),
      original.slice(original.indexOf("\nhead_sha:") + 1),
      original.replace("\n-->", "\n -->"),
    ]) {
      event.body = body;
      for (const dir of [home, join(home, "other")]) {
        const s = await read(dir);
        assert.deepEqual([s.next, s.events[0].used, s.events[1].used, s.ready_if_consistency_is_skipped === true], ["review", false, dir !== home, false]);
        if (dir === home) assert.ok(s.diagnostics.some((d) => d.event === s.events[1].id && d.problem === "repeated_request"));
        else assert.ok(s.review.unverified_answers.includes(s.events[1].id));
      }
    }
  });

  test(`deleting a check and its target cannot restore the previous report (linked: ${linked})`, async (t) => {
    const { home, add, read, post, comments } = await history(t, linked);
    await post("code", review("approved"));
    add(cleanup("clean"));
    const approved = await post("consistency", consistency("approved"));
    const report = add(finalReport());
    assert.deepEqual((await read()).final_reports.current, [report.id]);
    const target = add("Please check again.");
    await post("consistency", rejected());
    assert.equal((await read()).next, "followup");
    comments.pop();
    add("The latest check is missing. Please repeat it.");
    const held = async (dir) => {
      const s = await read(dir);
      assert.deepEqual([s.next, s.consistency.valid, s.final_reports.current, s.final_reports.outdated],
        ["consistency", false, [], [report.id]]);
    };
    await held();
    comments.splice(comments.indexOf(target), 1);
    await held();
    const old = join(home, "unindexed");
    if (!linked) {
      await cp(join(home, "logs", "records"), join(old, "logs", "records"), { recursive: true });
      await held(old);
    }
    add(approved.event.body);
    await held();
    // The code review still has local backing. Repeat only the lost check.
    await post("consistency", consistency("approved"));
    const resumed = await read();
    assert.deepEqual([resumed.next, resumed.consistency.valid, resumed.final_reports.current], ["final_confirmation", true, []]);
    if (!linked) await held(old);
  });

  test(`only the home that verified a new review and check can use their report (linked: ${linked})`, async (t) => {
    const { home, add, read, post } = await history(t, linked);
    const other = join(home, "other");
    // A different home has the same PR history but no evidence of which
    // replies and measurements the previous reviewer actually received.
    for (const [dir, away] of [[home, other], [other, home]]) {
      await post("code", review("approved"), { dir });
      add(cleanup("clean"));
      await post("consistency", consistency("approved"), { dir });
      const report = add(finalReport((await read(dir)).final_reports.basis));
      const accepted = await read(dir);
      assert.deepEqual([accepted.next, accepted.final_reports.current], ["final_confirmation", [report.id]]);
      const held = await read(away);
      assert.deepEqual([held.next, held.consistency.valid, held.final_reports.current], ["review", false, []]);
      assert.ok(held.final_reports.outdated.includes(report.id));
    }
  });
}

test("quotations, code examples and an ID alone do not reserve a review", async (t) => {
  const { home, add, post, read } = await history(t);
  const note = add("", "outsider");
  note.edited = true;
  const { footer } = await post("code", review("approved"));
  add(cleanup("clean"));
  const example = review("changes_requested", "F1=open").replace("<!-- coding-agent-review:", "<!--  coding-agent-review:");
  for (const text of ["", "See this", "~~~\n" + example + "\n~~~", example.replace(/^/gm, "> "), example.replace(/^/gm, "    ")]) {
    note.body = text + footer;
    const s = await read();
    assert.deepEqual([s.next, s.events[1].used, s.ready_if_consistency_is_skipped], ["consistency", true, true]);
    // In another home the parsed approval must still be the first one,
    // even if that home lacks the evidence to rely on it.
    assert.equal((await read(join(home, "other"))).events[1].used, true);
  }
});

test("a new code workflow cannot replace an erased consistency check", async (t) => {
  const { add, read, post } = await history(t);
  await post("code", review("approved"));
  add(cleanup("clean"));
  assert.equal((await read()).ready_if_consistency_is_skipped, true);
  const { event } = await post("consistency", rejected());
  Object.assign(event, { edited: true, body: "Edited" });
  assert.equal((await read()).ready_if_consistency_is_skipped, false);
  await post("code", review("approved", "none", { workflow_id: WF2 }));
  add(cleanup("clean"));
  const s = await read();
  assert.deepEqual([s.next, s.ready_if_consistency_is_skipped], ["consistency", false]);
  await post("consistency", consistency("approved", { workflow_id: WF2 }));
  assert.equal((await read()).next, "final_confirmation");
});

test("a later copy or an approval without a request cannot replace an erased review", async (t) => {
  const { add, read, post } = await history(t);
  const { event, footer } = await post("code", review("changes_requested", "F1=open"));
  Object.assign(event, { edited: true, body: "Edited" });
  const copy = add(review("approved") + footer);
  const repeated = await read();
  assert.deepEqual([repeated.next, repeated.events[1].used], ["review", false]);
  copy.body = review("approved");
  const outside = await read();
  assert.deepEqual([outside.next, outside.review.unverified_answers], ["review", [copy.id]]);
});

for (const stage of ["acknowledged", "attempted"]) {
  test(`a verified replacement needs proof and an identifiable earlier post (${stage})`, async (t) => {
    const { home, add, read, post } = await history(t);
    const first = await post("code", review("changes_requested", "F1=open"), { stage });
    Object.assign(first.event, { edited: true, body: "Edited" });
    add("The previous review is missing. Please review again.");
    const dir = join(home, "other");
    const fresh = await post("code", review("approved", "none", { workflow_id: WF2 }), { dir });
    assert.notEqual(first.id, fresh.id);
    add(cleanup("clean"));
    await post("consistency", consistency("approved", { workflow_id: WF2 }), { dir });
    assert.equal((await read(dir)).next, "final_confirmation");
    const s = await read();
    assert.deepEqual([s.next, s.review.unverified_answers], ["review", [fresh.event.id]]);
    // Restoring the receipts alone cannot settle an unknown POST outcome.
    await cp(join(dir, "logs", "records"), join(home, "logs", "records"), { recursive: true });
    const restored = await read();
    assert.deepEqual([restored.next, restored.review.unverified_answers], stage === "acknowledged"
      ? ["final_confirmation", []] : ["review", [fresh.event.id]]);
  });
}
