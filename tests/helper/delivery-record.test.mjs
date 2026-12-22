import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { projectChat, status as readStatus } from "../../skills/dev-cycle/scripts/bridge.mjs";
import { cleanup as cleanScratch } from "../../skills/dev-cycle/scripts/lib/cleanup.mjs";
import { createStopper } from "../../skills/dev-cycle/scripts/lib/codex.mjs";
import { beginDelivery, deliveryHistory, hadAttempt, latestPath } from "../../skills/dev-cycle/scripts/lib/delivery.mjs";
import { createGh } from "../../skills/dev-cycle/scripts/lib/gh.mjs";
import { postedRequestId } from "../../skills/dev-cycle/scripts/lib/request.mjs";
import { computeStatus, parsePosts } from "../../skills/dev-cycle/scripts/lib/status.mjs";
import { checkRequest, cleanup, consistency, finalReport, followup, review, snapshot, userResult, WF2 } from "./fixtures.mjs";
import { lab, REPOSITORY, WORKFLOW } from "./review-lab.mjs";
import { history } from "./review-history.mjs";
import { linked } from "./linked-lab.mjs";

const folder = (home, id) => join(home, "logs", "records", id);
const digest = (body) => "sha256:" + createHash("sha256").update(body.replace(/\r\n?/g, "\n").trimEnd()).digest("hex");
const event = (post) => "issue_comment:" + post.id;

async function receipt(home, { request_id, delivery_record }) {
  assert.equal(delivery_record.saved, true);
  assert.match(delivery_record.attempt_id, /^[a-f0-9]{24}$/);
  const text = await readFile(join(folder(home, request_id), delivery_record.attempt_id + ".json"), "utf8");
  assert.doesNotMatch(text, /本文です|レビュー結果|coding-agent-review:v1|https?:|"(decision|body|findings)"\s*:/);
  const row = JSON.parse(text);
  assert.deepEqual([row.version, row.repository, row.pr_number], [2, REPOSITORY, 7]);
  assert.deepEqual([row.request_id, row.attempt_id], [request_id, delivery_record.attempt_id]);
  assert.ok(Number.isFinite(Date.parse(row.attempted_at)));
  return row;
}

async function beforePost(home, input) {
  const dir = folder(home, postedRequestId(JSON.parse(input).body));
  const [name] = await readdir(dir);
  return JSON.parse(await readFile(join(dir, name), "utf8"));
}

function matches(record, post) {
  assert.ok(record, `missing reference to ${event(post)}`);
  assert.deepEqual([record.id, record.author, record.created_at, record.body_hash],
    [event(post), post.user.login, post.created_at, digest(post.body)]);
}

test("a delivery is recorded before POST, read back, and left alone on duplicate and status", async () => {
  await lab(async ({ home, answers, request, run, gh, world, status }) => {
    await answers();
    const file = await request();
    let pending;
    const through = async (args, options) => {
      if (args.includes("POST")) {
        const { body } = JSON.parse(options.input);
        pending = await beforePost(home, options.input);
        assert.deepEqual([pending.stage, pending.body_hash], ["attempted", digest(body)]);
      }
      return gh(args, options);
    };
    const first = await run(file, "code", { through });
    assert.equal(first.result, "posted");
    const saved = await receipt(home, first);
    assert.deepEqual([saved.kind, saved.head_sha, saved.merge_base_sha], ["code", world.head, world.base]);
    assert.deepEqual([saved.stage, saved.posted_comment_id, saved.attempt_id], ["read_back", first.comment.id, pending.attempt_id]);
    assert.equal(saved.body_hash, digest(gh.posted[0].body));
    matches(saved.posted, gh.posted[0]);
    await status();
    assert.equal((await run(file)).result, "duplicate");
    assert.equal(gh.posted.length, 1);
    assert.deepEqual(await readdir(folder(home, first.request_id)), [saved.attempt_id + ".json"]);
    assert.deepEqual(await receipt(home, first), saved);
  });
});

const readPR = (gh, home) => readStatus(gh, { target: { number: 7 } }, { home, projectChat: () => ({ registered: false }), searchChoice: () => ({}) });

for (const withIssue of [false, true]) {
  for (const kind of ["code", "consistency"]) {
    for (const stage of ["read_back", "attempted"]) {
      test(`an older approval cannot hide a later ${kind} delivery (${stage}, linked: ${withIssue})`, async (t) => {
        const { home, comments, add, post, read } = await history(t, withIssue);
        await post("code", review("approved"));
        add(cleanup("clean"));
        await post("consistency", consistency("approved"));
        const report = add(finalReport());
        assert.deepEqual((await read()).final_reports.current, [report.id]);

        // The older helper wrote a delivery record without replacing latest.
        const path = latestPath(home, snapshot(), kind);
        const proof = await readFile(path);
        const code = kind === "code";
        const answer = code ? review("changes_requested", "F1=open", { workflow_id: WF2 })
          : consistency("changes_requested", { finding_statuses: "F1=open" });
        const later = await post(kind, answer, { stage });
        await writeFile(path, proof);
        assert.equal(comments.pop(), later.event);
        const held = await read();
        assert.deepEqual([held.consistency.valid, held.ready_if_consistency_is_skipped,
          held.final_reports.current, held.final_reports.outdated], [false, false, [], [report.id]]);

        if (stage === "attempted") {
          const pending = async () => {
            const data = snapshot(comments);
            return (await deliveryHistory(home, data, parsePosts(data))).pending;
          };
          assert.deepEqual((await pending()).map((row) => [row.kind, row.request_id]), [[kind, later.id]]);
          comments.push(later.event);
          assert.deepEqual(await pending(), []);
          assert.equal((await read()).next, "followup");
        } else {
          assert.equal(held.next, code ? "review" : "consistency");
          add("Please repeat the missing review.");
          if (code) {
            await post("code", review("approved", "none", { workflow_id: WF2 }));
            add(cleanup("clean"));
          }
          await post("consistency", consistency("approved", { workflow_id: code ? WF2 : WORKFLOW }));
          const fresh = await read();
          assert.deepEqual([fresh.next, fresh.final_reports.current], ["final_confirmation", []]);
        }
      });
    }
  }
}

for (const kind of ["code", "consistency"]) {
  for (const stage of ["attempted", "acknowledged", "pending", "read_back"]) {
    test(`F47 changing the saved target blocks the affected PR (${kind}, ${stage})`, async (t) => {
      const { home, comments, post, add, read } = await history(t);
      if (kind === "consistency") {
        await post("code", review("approved"));
        add(cleanup("clean"));
      }
      const { id } = await post(kind, kind === "code" ? review("approved") : consistency("approved"), { stage });
      if (stage === "attempted") comments.pop(); // POST outcome unknown
      const dir = folder(home, id);
      const path = join(dir, (await readdir(dir))[0]);
      const saved = JSON.parse(await readFile(path, "utf8"));
      const control = await read();
      assert.equal(control.record_errors, undefined);
      if (stage === "attempted") {
        const data = snapshot(comments);
        assert.equal((await deliveryHistory(home, data, parsePosts(data))).pending[0].request_id, id);
      }
      const field = stage === "attempted" ? "head_sha" : kind === "code" ? "merge_base_sha" : "base_sha";
      const damaged = JSON.stringify({ ...saved, [field]: "9".repeat(40) });
      await writeFile(path, damaged);
      const state = await read();
      assert.deepEqual([state.next, state.state_reasons[0], state.final_reports.current], ["user", "record_damaged", []]);
      assert.equal(await readFile(path, "utf8"), damaged);
      const { checked_hash, ...content } = saved;
      assert.equal(checked_hash, digest(JSON.stringify(content)));
      await writeFile(path, JSON.stringify(content));
      assert.equal((await read()).record_errors[0].field, "checked_hash");
      if (stage === "pending" || stage === "acknowledged") {
        // A checksum alone doesn't prove correspondence to the actual post.
        content.workflow_id = WF2;
        await writeFile(path, JSON.stringify({ ...content, checked_hash: digest(JSON.stringify(content)) }));
        assert.equal((await read()).record_errors[0].field, "posted_comment_id");
      }
    });
  }
}

test("F43 an acknowledgement pointing at an earlier note cannot revive an approval", async (t) => {
  const { home, comments, add, post, read } = await history(t);
  await post("code", review("approved"));
  add(cleanup("clean"));
  const note = add("An ordinary comment.");
  await post("consistency", consistency("approved"));
  const report = add(finalReport((await read()).final_reports.basis));
  assert.deepEqual((await read()).final_reports.current, [report.id]);
  add("Check this again.");
  const later = await post("consistency", consistency("changes_requested", { finding_statuses: "F1=open" }), { stage: "acknowledged" });
  assert.equal((await read()).next, "followup");
  const dir = folder(home, later.id);
  const path = join(dir, (await readdir(dir))[0]);
  const saved = JSON.parse(await readFile(path, "utf8"));
  await writeFile(path, JSON.stringify({ ...saved, posted_comment_id: note.id }));
  const visible = await read();
  assert.equal(comments.pop(), later.event);
  const missing = await read();
  for (const seen of [missing, visible]) {
    assert.deepEqual([seen.state_reasons[0], seen.next, seen.consistency.valid, seen.final_reports.current],
      ["record_damaged", "user", false, []]);
  }
});

test("a receipt for the second identical approval cannot promote it when the first reviewer loses permission", async () => {
  await lab(async ({ home, world, gh, answers, request, run, approve }) => {
    let push = true;
    let first;
    const through = (args, options) => {
      if (args.at(-1).endsWith("/collaborators/reviewer/permission")) {
        return { code: 0, stdout: JSON.stringify({ user: { permissions: { push } } }) };
      }
      if (args.includes("POST")) first = world.comment(JSON.parse(options.input).body, { user: { login: "reviewer", type: "User" } });
      return gh(args, options);
    };
    await approve();
    const clean = world.comment(cleanup("clean", { before_head_sha: world.head, after_head_sha: world.head }));
    await answers("approved", {}, "consistency-review");
    const file = await request("consistency", { responds_to: event(clean) });
    const result = await run(file, "consistency", { through });
    const saved = await receipt(home, result);
    assert.deepEqual([result.result, saved.stage, saved.posted_comment_id], ["duplicate", "read_back", event(gh.posted[0])]);
    assert.equal((await readPR(through, home)).consistency.record.event, event(first));
    push = false;
    for (const dir of [home, join(home, "other-home")]) {
      const seen = await readPR(through, dir);
      // Only the original home can verify the preceding code approval.
      assert.deepEqual([seen.next, seen.consistency.valid, seen.events.at(-1).used],
        [dir === home ? "consistency" : "review", false, dir !== home]);
      if (dir !== home) assert.ok(seen.consistency.unverified_answers.includes(seen.events.at(-1).id));
    }
  });
});

test("editing the first review's head field and losing permission cannot promote a later approval", async () => {
  await lab(async ({ home, world, gh, answers, request, run }) => {
    world.poster = "outsider";
    const through = (args, options) => args.at(-1).endsWith("/collaborators/outsider/permission")
      ? { code: 0, stdout: JSON.stringify({ user: { permissions: { push: true } } }) } : gh(args, options);
    await answers("changes_requested");
    assert.equal((await run(await request(), "code", { through })).result, "posted");
    const first = gh.posted[0];
    world.comment(first.body.replace("decision: changes_requested", "decision: approved").replace("F1=open", "none"));
    world.comment(cleanup("clean", { before_head_sha: world.head, after_head_sha: world.head }));
    const read = () => readPR(gh, home);
    assert.equal((await read()).events[1].used, false);
    const original = first.body;
    world.edited.add(first.node_id);
    for (const body of [original.replace("head_sha: " + world.head, "head_sha: " + world.base), original.replace("\n-->", "\n -->")]) {
      first.body = body;
      const seen = await read();
      assert.deepEqual([seen.next, seen.events[1].used, seen.ready_if_consistency_is_skipped === true], ["review", false, false]);
      const away = await readPR(gh, join(home, "other-home"));
      assert.equal(away.next, "review");
      assert.ok(away.review.unverified_answers.includes(away.events[1].id));
    }
  });
});

for (const prior of ["approved", "skipped"]) {
  for (const loss of ["edited", "deleted"]) {
    test(`a delivered check (${loss}) cannot revive a report or allow a retry (prior check: ${prior})`,
      () => lostCheck(prior, loss));
  }
}

test("replaying approval before and after a lost check cannot restore the report", () => lostCheck("approved", "edited", true));

async function lostCheck(prior, loss, replay = false) {
  await lab(async ({ home, world, answers, request, run, gh, calls }) => {
    const read = () => readPR(gh, home);
    const edit = (post) => {
      post.body = "The finding needs attention.";
      world.edited.add(post.node_id);
    };
    await answers();
    assert.equal((await run(await request())).result, "posted");
    const clean = world.comment(cleanup("clean", { before_head_sha: world.head, after_head_sha: world.head }));
    if (prior === "approved") {
      await answers("approved", {}, "consistency-review");
      const check = await request("consistency", { responds_to: event(clean) });
      assert.equal((await run(check, "consistency")).result, "posted");
    }
    const report = event(world.comment(finalReport((await read()).final_reports.basis)));
    edit(world.comment("An ordinary note."));
    const control = await read();
    assert.equal(prior === "approved" ? control.consistency.valid : control.ready_if_consistency_is_skipped, true);
    assert.deepEqual(control.final_reports.current, [report]);

    if (replay) world.comment(gh.posted[1].body);
    const more = world.comment("Check this again.");
    await answers("changes_requested", { finding_statuses: "F1=open" }, "consistency-review");
    const file = await request("consistency", { responds_to: event(more) });
    const result = await run(file, "consistency");
    assert.equal(result.result, "posted");
    const saved = await receipt(home, result);
    assert.deepEqual([saved.stage, saved.posted_comment_id], ["read_back", result.comment.id]);
    assert.equal((await run(file, "consistency")).result, "duplicate");
    const before = await read();
    assert.deepEqual([before.next, before.final_reports.current], ["followup", []]);
    const starts = async () => (await calls()).filter((call) => call.args[0] === "exec").length;
    const count = [await starts(), gh.posted.length];
    if (loss === "deleted") world.comments.pop();
    else edit(gh.posted.at(-1));
    const held = async () => {
      const { next, consistency, ready_if_consistency_is_skipped, final_reports } = await read();
      assert.deepEqual([next, consistency.valid, ready_if_consistency_is_skipped, final_reports.current, final_reports.outdated],
        ["consistency", false, false, [], [report]]);
    };
    await held();
    const retry = await run(file, "consistency");
    assert.deepEqual([retry.result, await starts(), gh.posted.length], ["stale", ...count]);
    if (loss === "deleted") {
      edit(more);
      await held();
    } else if (prior === "approved") {
      world.comment(gh.posted[1].body);
      await held();
    }
    // Explaining why another check is needed must not itself clear the hold.
    const reason = world.comment("The last check was erased. Please repeat it.");
    await held();
    await answers("approved", {}, "consistency-review");
    const fresh = await request("consistency", { responds_to: event(reason) });
    if (replay) {
      const cancelled = await run(fresh, "consistency", cancelBeforePost(home, gh));
      assert.equal(cancelled.result, "cancelled");
      await held();
    }
    const approved = await run(fresh, "consistency");
    assert.equal(approved.result, "posted");
    const after = await read();
    assert.deepEqual([after.next, after.consistency.record.event, after.final_reports.outdated],
      ["final_confirmation", approved.comment.id, [report]]);
  });
}

for (const old of ["absent", "attempted", "incomplete"]) {
  test(`F50 a retired local receipt has no effect when other evidence is fixed (${old})`, async () => {
    await lab(async ({ home, answers, request, run, status, gh, calls }) => {
      await answers();
      const file = await request();
      const stopped = await run(file, "code", cancelBeforePost(home, gh));
      const saved = await receipt(home, stopped);
      assert.equal(saved.not_sent, true);
      const dir = folder(home, stopped.request_id);
      const current = join(dir, saved.attempt_id + ".json");
      const path = join(dir, "a".repeat(24) + ".json");
      const { checked_hash, not_sent, ...fields } = saved;
      const text = JSON.stringify(old === "attempted"
        ? { ...fields, version: 1, attempt_id: "a".repeat(24) } : { version: 1 });
      const before = await status();
      if (old !== "absent") await writeFile(path, text);
      const after = await status();
      assert.deepEqual([after.next, after.state_reasons, after.request], [before.next, before.state_reasons, before.request]);
      const starts = async () => (await calls()).filter((call) => call.args[0] === "exec").length;
      await writeFile(current, JSON.stringify({ ...saved, head_sha: "9".repeat(40) }));
      assert.deepEqual([(await run(file)).reason, await starts(), gh.posted.length], ["record_damaged", 1, 0]);
      await writeFile(current, JSON.stringify(saved));
      assert.deepEqual([(await run(file)).result, await starts(), gh.posted.length], ["posted", 2, 1]);
      if (old !== "absent") assert.equal(await readFile(path, "utf8"), text);
    });
  });
}

test("a retry after confirmed cancellation before POST preserves the first attempt", async () => {
  await lab(async ({ home, answers, request, run, gh }) => {
    await answers();
    const file = await request();
    const first = await run(file, "code", cancelBeforePost(home, gh));
    assert.equal(first.result, "cancelled");
    const pending = await receipt(home, first);
    assert.deepEqual([pending.stage, pending.not_sent, gh.posted.length], ["attempted", true, 0]);
    assert.ok(!pending.posted_comment_id && !pending.posted);
    const retry = await run(file);
    assert.equal(retry.result, "posted");
    assert.equal(retry.request_id, first.request_id);
    const saved = await receipt(home, retry);
    assert.notEqual(saved.attempt_id, pending.attempt_id);
    assert.equal(saved.stage, "read_back");
    assert.deepEqual(await receipt(home, first), pending);
    assert.equal(gh.posted.length, 1);
    const snapshot = { repository: saved.repository, number: saved.pr_number };
    const attempted = (body) => hadAttempt(home, snapshot, "code", saved.request_id, body);
    await writeFile(join(folder(home, saved.request_id), saved.attempt_id + ".json"), "{");
    assert.equal(await attempted(gh.posted[0].body), true);
    assert.equal(await attempted(gh.posted[0].body + "edited"), false);
    snapshot.number++;
    assert.equal(await attempted(gh.posted[0].body), false);
  });
});

test("a 502 after acceptance cannot cause a second check, even if the answer loses its ID", async () => {
  await lab(async ({ home, answers, request, run, world, gh, calls, approve }) => {
    await approve();
    const clean = world.comment(cleanup("clean", { before_head_sha: world.head, after_head_sha: world.head }));
    const report = event(world.comment(finalReport((await readPR(gh, home)).final_reports.basis)));
    assert.deepEqual((await readPR(gh, home)).final_reports.current, [report]);
    await answers("approved", {}, "consistency-review");
    const file = await request("consistency", { responds_to: event(clean) });
    const through = async (args, options) => {
      const result = await gh(args, options);
      return args.includes("POST") ? { code: 1, stdout: "", stderr: "gh: Bad Gateway (HTTP 502)" } : result;
    };
    const first = await run(file, "consistency", { through });
    assert.deepEqual([first.result, first.reason], ["failed", "post_failed"]);
    const pending = await receipt(home, first);
    assert.deepEqual([pending.stage, pending.not_sent], ["attempted", undefined]);
    const accepted = gh.posted[0];
    const found = await run(file, "consistency");
    assert.deepEqual([found.result, found.comment.id], ["duplicate", event(accepted)]);
    accepted.body = "Edited";
    world.edited.add(accepted.node_id);
    const held = async () => {
      const retry = await run(file, "consistency");
      assert.deepEqual([retry.result, retry.reason, retry.request_id], ["failed", "post_not_verified", first.request_id]);
      assert.deepEqual([(await calls()).filter((call) => call.args[0] === "exec").length, gh.posted.length], [1, 1]);
      assert.deepEqual(await readdir(folder(home, first.request_id)), [pending.attempt_id + ".json"]);
    };
    await held();
    world.comments.pop();
    await held();
    const latest = latestPath(home, snapshot(), "consistency");
    await rename(latest, latest + ".unavailable");
    const later = world.comment("Please repeat the check.");
    const state = await readPR(gh, home);
    assert.deepEqual([state.next, state.ready_if_consistency_is_skipped, state.final_reports.current, state.final_reports.outdated],
      ["user", false, [], [report]]);
    assert.equal(state.pending_deliveries[0].attempt_id, pending.attempt_id);
    const fresh = await request("consistency", { responds_to: event(later) });
    const retry = await run(fresh, "consistency");
    assert.notEqual(first.request_id, retry.request_id);
    assert.deepEqual([retry.result, retry.reason, gh.posted.length], ["failed", "post_not_verified", 1]);
  });
});

for (const withIssue of [false, true]) {
  test(`returning to a head with an uncertain POST after reviewing another head (linked: ${withIssue})`, async () => {
    await lab(async (context) => {
      const { home, origin, world, answers, run, gh, calls } = context;
      const pr = withIssue ? await linked(context) : null;
      const through = pr?.through ?? gh;
      const read = () => readPR(through, home);
      const request = async () => pr ? pr.request() : context.request("code", { responds_to: (await read()).request.responds_to });
      const counts = async () => [(await calls()).filter((call) => call.args[0] === "exec").length, gh.posted.length];

      world.head = origin.previous;
      await answers();
      const file = await request();
      const first = await run(file, "code", { through: async (args, options) => {
        const result = await through(args, options);
        return args.includes("POST") ? { code: 1, stdout: "", stderr: "gh: Bad Gateway (HTTP 502)" } : result;
      } });
      assert.equal(first.reason, "post_failed");
      const hidden = world.comments.pop();
      assert.equal((await read()).pending_deliveries[0].request_id, first.request_id);

      world.head = origin.head;
      assert.equal((await read()).pending_deliveries, undefined);
      await answers("approved", { workflow_id: WF2 });
      assert.equal((await run(await request(), "code", { through })).result, "posted");
      assert.deepEqual(await counts(), [2, 2]);

      world.head = origin.previous;
      world.comment("Please review the restored head.");
      const state = await read();
      assert.deepEqual([state.next, state.pending_deliveries?.[0].request_id], ["user", first.request_id]);
      const retry = await run(await request(), "code", { through });
      assert.notEqual(retry.request_id, first.request_id);
      assert.deepEqual([retry.result, retry.reason, ...await counts()], ["failed", "post_not_verified", 2, 2]);

      // Seeing the original post confirms this delivery. A new review may start.
      world.comments.unshift(hidden);
      assert.equal((await read()).pending_deliveries, undefined);
      await answers("approved", { workflow_id: "44444444-4444-4444-8444-444444444444" });
      assert.equal((await run(await request(), "code", { through })).result, "posted");
      assert.deepEqual(await counts(), [3, 3]);
    });
  });

  test(`a new request cannot bypass an uncertain POST, including a damaged record (linked: ${withIssue})`, async () => {
    await lab(async (context) => {
      const { home, answers, run, world, gh, calls } = context;
      const pr = withIssue ? await linked(context) : null;
      const through = pr?.through ?? gh;
      const read = () => readPR(through, home);
      const request = async () => pr ? pr.request() : context.request("code", { responds_to: (await read()).request.responds_to });
      await answers();
      const file = await request();
      const first = await run(file, "code", { through: async (args, options) => {
        const result = await through(args, options);
        return args.includes("POST") ? { code: 1, stdout: "", stderr: "gh: Bad Gateway (HTTP 502)" } : result;
      } });
      assert.equal(first.reason, "post_failed");
      const { request_id, attempt_id } = await receipt(home, first);
      const otherPR = snapshot([], { number: 8, pr: { head_sha: world.head } });
      const path = join(folder(home, request_id), attempt_id + ".json");
      const original = await readFile(path, "utf8");
      assert.equal((await read()).pending_deliveries, undefined);
      const accepted = gh.posted[0];
      const body = accepted.body;
      accepted.body = "Edited";
      world.edited.add(accepted.node_id);
      world.comment("Another request");
      const next = await request();
      const blocked = async (input, reason = "post_not_verified") => {
        const retry = await run(input, "code", { through });
        assert.deepEqual([retry.result, retry.reason], ["failed", reason]);
        assert.deepEqual([(await calls()).filter((call) => call.args[0] === "exec").length, gh.posted.length], [1, 1]);
        return retry.request_id;
      };
      for (const evidence of ["attempted", "unreadable"]) {
        if (evidence === "unreadable") await writeFile(path, "{");
        const seen = await read();
        assert.equal(seen.next, "user");
        assert.ok(seen.state_reasons.includes("post_not_verified"));
        assert.deepEqual(seen.pending_deliveries, [{ kind: "code", request_id, attempt_id, reason: "post_not_verified", evidence }]);
        assert.deepEqual((await deliveryHistory(home, otherPR, [])).pending, []);
        const reason = evidence === "unreadable" ? "record_damaged" : "post_not_verified";
        assert.notEqual(await blocked(next, reason), request_id);
        assert.equal(await blocked(file, reason), request_id);
      }
      const latest = latestPath(home, snapshot(), "code");
      await rename(latest, latest + ".unavailable");
      assert.equal(await blocked(file, "record_damaged"), request_id);
      // F30: neither the attempt, the latest pointer nor the post survived.
      // The result alone still identifies an uncertain send.
      await rename(path, join(home, "damaged-attempt"));
      world.comments.splice(world.comments.indexOf(accepted), 1);
      const log = join(first.log, "result.json");
      const damaged = async (changes, field) => {
        const broken = JSON.stringify({ ...first, ...changes });
        await writeFile(log, broken);
        const seen = await read();
        assert.equal(seen.next, "user");
        assert.ok(seen.state_reasons.includes("record_damaged"));
        if (field) assert.equal(seen.record_errors[0].field, field);
        assert.equal(seen.record_errors[0].request_id, request_id);
        assert.deepEqual((await deliveryHistory(home, otherPR, [])).errors, []);
        assert.equal(await blocked(file, "record_damaged"), request_id);
        assert.notEqual(await blocked(next, "record_damaged"), request_id);
        assert.equal(await readFile(log, "utf8"), broken);
      };
      const failures = ["post_failed", "post_not_verified"];
      for (const reason of failures) {
        await writeFile(log, JSON.stringify({ ...first, reason }));
        assert.equal((await read()).pending_deliveries?.[0].attempt_id, attempt_id);
        assert.equal(await blocked(file), request_id);
        assert.notEqual(await blocked(next), request_id);
        await damaged({ reason, delivery_record: { saved: true } }, "attempt_id");
        await damaged({ result: "cancelled", reason }, "reason");
        for (const stage of ["before_review", "after_review"]) await damaged({ reason, stage });
      }
      await damaged({ result: undefined }, "result");
      await damaged({ reason: undefined }, "reason");
      // F45: the folder and request identify our result, not another repository's.
      const { target } = first;
      await writeFile(log, JSON.stringify({ ...first, target: { ...target, repository: "example/other", number: 8 } }));
      const other = await read();
      assert.equal(other.record_errors ?? other.pending_deliveries, undefined);
      for (const number of [8, undefined]) await damaged({ target: { ...target, number } });
      // F39: keep the same kind and attempt. Only the claimed cancellation conflicts.
      await writeFile(path, JSON.stringify({ ...JSON.parse(original), not_sent: true }));
      for (const reason of failures) await damaged({ reason });
      await writeFile(log, JSON.stringify(first));
      await writeFile(path, JSON.stringify({ ...JSON.parse(original), kind: "consistency", not_sent: true }));
      const conflict = await read();
      assert.ok(conflict.state_reasons.includes("record_damaged"));
      assert.ok(conflict.pending_deliveries.some((item) => item.kind === "code"));
      world.comments.unshift(accepted);
      await writeFile(path, original);
      const held = await read();
      assert.deepEqual([held.next, held.pending_deliveries?.[0]?.request_id], ["user", request_id]);
      assert.notEqual(await blocked(next), request_id);
      assert.deepEqual((await deliveryHistory(home, otherPR, [])).pending, []);
      assert.deepEqual((await deliveryHistory(home, snapshot([], { pr: { head_sha: world.base } }), [])).pending, []);
      accepted.body = body;
      world.edited.delete(accepted.node_id);
      assert.equal((await read()).pending_deliveries, undefined);
      await answers("approved", { workflow_id: WF2 });
      assert.equal((await run(await request(), "code", { through })).result, "posted");
      assert.equal(gh.posted.length, 2);
    });
  });
}

test("cancelling a new check before POST cannot settle an earlier unknown outcome", async (t) => {
  const { home, comments, add, post, read } = await history(t);
  await post("code", review("approved"));
  add(cleanup("clean"));
  await post("consistency", consistency("approved"), { stage: "attempted" });
  comments.pop();
  assert.equal((await read()).ready_if_consistency_is_skipped, false);
  add("Please check again.");
  const data = snapshot(comments), status = computeStatus(data);
  const request = { kind: "consistency", ...status.request.consistency, responds_to: status.request.responds_to,
    head_sha: data.pr.head_sha, base_sha: data.base_sha };
  const next = await beginDelivery(home, { snapshot: data, status, request, id: "a".repeat(32), body: "Answer", now: () => new Date() });
  await next.notSent();
  assert.ok(next.info.saved);
  assert.equal((await read()).ready_if_consistency_is_skipped, false);
});

test("a missing POST id never counts as an acknowledgement and a retry checks GitHub", async () => {
  await lab(async ({ home, answers, request, run, gh }) => {
    await answers();
    const file = await request();
    const through = async (args, options) => {
      const reply = await gh(args, options);
      return args.includes("POST") ? { ...reply, stdout: "{}" } : reply;
    };
    const result = await run(file, "code", { through });
    assert.equal(result.reason, "post_not_verified");
    assert.equal((await receipt(home, result)).stage, "attempted");
    assert.equal((await run(file)).result, "duplicate");
    assert.equal(gh.posted.length, 1);
  });
});

test("unrelated legacy and damaged records survive a review, status and scratch cleanup", async () => {
  await lab(async ({ home, answers, request, run, status }) => {
    const old = join(home, "logs", "verified");
    await mkdir(old, { recursive: true });
    const previous = join(old, "a".repeat(64));
    await writeFile(previous, "original");
    await answers();
    const result = await run(await request());
    const saved = await receipt(home, result);
    const damaged = join(folder(home, result.request_id), "e".repeat(24) + ".json");
    await writeFile(damaged, "{");
    await status();
    await cleanScratch({ tmpRoot: home });
    assert.deepEqual(await receipt(home, result), saved);
    assert.equal(await readFile(damaged, "utf8"), "{");
    assert.equal(await readFile(previous, "utf8"), "original");
  });
});

test("F46 the helper's own bot delivery prevents replay, without conferring approval", async () => {
  await lab(async ({ home, world, answers, request, run, status, calls, gh }) => {
    await answers();
    const file = await request();
    world.onPost = () => { gh.posted.at(-1).user = { login: "helper[bot]", type: "Bot" }; };
    const first = await run(file);
    world.onPost = null;
    assert.equal(first.reason, "post_not_verified");
    matches((await receipt(home, first)).posted, gh.posted[0]);
    const held = async () => {
      assert.equal((await status()).review.latest, null);
      const retry = await run(file);
      assert.deepEqual([retry.reason, (await calls()).filter((call) => call.args[0] === "exec").length, gh.posted.length],
        ["review_basis_changed", 1, 1]);
    };
    await held();
    await rename(folder(home, first.request_id), join(home, "original-receipt"));
    // A matched run result still establishes delivery without the attempt file.
    await held();
    await rename(latestPath(home, first.target, "code"), join(home, "original-latest"));
    await held();
  });
});

test("F48 the POST response alone is an acknowledgement, not a read back", async () => {
  await lab(async ({ home, answers, request, run, gh, world, status, calls }) => {
    await answers();
    const through = (...args) => gh.posted.length ? { code: 1, stdout: "", stderr: "gh: Server Error (HTTP 502)" } : gh(...args);
    const result = await run(await request(), "code", { through });
    assert.equal(result.reason, "post_not_verified");
    const saved = await receipt(home, result);
    assert.deepEqual([saved.stage, saved.posted_comment_id], ["acknowledged", event(gh.posted[0])]);
    assert.ok(!saved.posted);
    world.comments.pop();
    const next = await request("code", { responds_to: event(world.comment("Try again.")) });
    assert.equal((await status()).record_errors, undefined);
    for (const reason of ["post_failed", "post_not_verified"]) {
      await writeFile(join(result.log, "result.json"), JSON.stringify({ ...result, reason, comment: undefined }));
      const retry = await run(next);
      assert.notEqual(retry.request_id, result.request_id);
      assert.deepEqual([retry.reason, (await calls()).filter((call) => call.args[0] === "exec").length, gh.posted.length],
        ["record_damaged", 1, 1]);
    }
  });
});

for (const edited of [true, false]) {
  test(`a different body at the same ID leaves only the acknowledgement (edited: ${edited})`, () => lab(async ({ home, answers, request, run, world, gh }) => {
    await answers();
    world.onPost = () => {
      world.comments.at(-1).body = "changed";
      if (edited) world.edited.add(world.comments.at(-1).node_id);
    };
    const result = await run(await request());
    assert.equal(result.reason, edited ? "post_not_verified" : "record_damaged");
    const saved = await receipt(home, result);
    assert.deepEqual([saved.stage, saved.posted_comment_id, gh.posted.length], ["acknowledged", event(gh.posted[0]), 1]);
    assert.ok(!saved.posted);
  }));
}

test("F40 a comment read back after a push reserves the request even when only the stale result remains", async () => {
  await lab(async ({ home, answers, request, run, world, gh, origin, status, calls }) => {
    await answers();
    const moved = await origin.commit("feature", "late.js", "export const late = true;\n");
    world.onPost = () => (world.head = moved);
    const file = await request();
    const result = await run(file);
    assert.deepEqual([result.result, result.reason], ["stale", "head_changed"]);
    const saved = await receipt(home, result);
    assert.deepEqual([saved.stage, saved.head_sha], ["read_back", origin.head]);
    matches(saved.posted, gh.posted[0]);
    assert.equal((await status()).next, "review");
    world.head = origin.head;
    world.onPost = null;
    world.comments.pop();
    await rename(folder(home, result.request_id), join(home, "receipts"));
    await rename(latestPath(home, result.target, "code"), join(home, "latest"));
    const log = join(result.log, "result.json");
    const original = JSON.parse(await readFile(log, "utf8"));
    for (const field of [null, "stage", "comment"]) {
      if (field) await writeFile(log, JSON.stringify({ ...original, [field]: undefined }));
      assert.equal((await status()).state_reasons.includes("record_damaged"), Boolean(field));
      const retry = await run(file);
      assert.deepEqual([retry.result, retry.reason], field ? ["failed", "record_damaged"] : ["stale", "review_basis_changed"]);
      assert.deepEqual([(await calls()).filter((call) => call.args[0] === "exec").length, gh.posted.length], [1, 1]);
    }
  });
});

test("a delivery that cannot be recorded is never sent", async () => {
  await lab(async ({ home, answers, request, run, gh }) => {
    await answers();
    await mkdir(join(home, "logs"), { recursive: true });
    await writeFile(join(home, "logs", "records"), "already a file");
    const result = await run(await request());
    assert.deepEqual([result.result, result.reason], ["failed", "record_not_written"]);
    assert.equal(gh.posted.length, 0);
  });
});

test("a damaged receipt during POST survives; the known comment ID is returned without retry", async () => {
  await lab(async ({ home, answers, request, run, gh, status, calls }) => {
    await answers();
    const file = await request();
    let path;
    const result = await run(file, "code", { through: async (args, options) => {
      const response = await gh(args, options);
      if (args.includes("POST")) {
        const [id] = await readdir(join(home, "logs", "records"));
        const dir = folder(home, id);
        path = join(dir, (await readdir(dir))[0]);
        await writeFile(path, "{");
      }
      return response;
    } });
    assert.deepEqual([result.result, result.reason, result.comment.id], ["failed", "record_damaged", event(gh.posted[0])]);
    const seen = await status();
    assert.equal(seen.next, "user");
    assert.equal(seen.record_errors[0].field, "JSON");
    assert.equal((await run(file)).reason, "record_damaged");
    assert.deepEqual([await readFile(path, "utf8"), (await calls()).filter((call) => call.args[0] === "exec").length, gh.posted.length], ["{", 1, 1]);
  });
});

test("losing the record directory after POST does not undo delivery or permit a second post", async () => {
  await lab(async ({ home, answers, request, run, gh }) => {
    await answers();
    const file = await request();
    const through = async (args, options) => {
      const response = await gh(args, options);
      if (args.includes("POST")) {
        const records = join(home, "logs", "records");
        await rename(records, join(home, "original-records"));
        await writeFile(records, "unavailable");
      }
      return response;
    };
    const result = await run(file, "code", { through });
    assert.deepEqual([result.result, result.reason, result.comment.id, result.delivery_record.saved],
      ["failed", "post_not_verified", event(gh.posted[0]), false]);
    assert.equal((await run(file)).result, "duplicate");
    assert.equal(gh.posted.length, 1);
  });
});

test("read-back can save the complete record after only the intermediate write failed", async () => {
  await lab(async ({ home, answers, request, run, gh }) => {
    const records = join(home, "logs", "records");
    const away = join(home, "temporarily-away");
    let restore = false;
    const through = async (args, options) => {
      if (restore) {
        await rename(away, records);
        restore = false;
      }
      const response = await gh(args, options);
      if (args.includes("POST")) {
        await rename(records, away);
        restore = true;
      }
      return response;
    };
    await answers();
    const result = await run(await request(), "code", { through });
    const saved = await receipt(home, result);
    assert.deepEqual([result.result, saved.stage, gh.posted.length], ["posted", "read_back", 1]);
    matches(saved.posted, gh.posted[0]);
  });
});

test("a later comment does not replace the follow-up or the separate sources of two checks", async () => {
  await lab(async ({ home, world, answers, request, run, status, gh }) => {
    const head_sha = world.head;
    world.comment(review("changes_requested", "F1=open", { head_sha }, { mergeBase: world.base }));
    const reply = world.comment(followup("applied", "F1=applied", { reviewed_head_sha: head_sha, result_head_sha: head_sha }));
    const ask = world.comment(checkRequest("V1=not_checked,V2=not_checked", { head_sha }));
    const result = (checks) => world.comment(userResult("verification", { head_sha, verified_sha: head_sha, checks }));
    const first = result("V1=passed,V2=not_checked");
    const last = result("V1=not_checked,V2=passed");
    const later = world.comment("A later comment");
    await answers("approved", { finding_statuses: "F1=resolved" });
    const { responds_to, review_basis } = (await status()).request;
    const through = async (args, options) => {
      if (args.includes("POST")) {
        const { references_used: refs } = await beforePost(home, options.input);
        const byRole = (role) => refs.find((ref) => ref.role === role);
        matches(byRole("responds_to"), later);
        matches(byRole("followup"), reply);
        matches(byRole("user_request"), ask);
        matches(byRole("user_result"), last);
        const checks = refs.filter((ref) => ref.role === "verification");
        assert.deepEqual(checks.map((ref) => [ref.request_event, ref.check]), [[event(ask), "V1"], [event(ask), "V2"]]);
        matches(checks[0], first);
        matches(checks[1], last);
      }
      return gh(args, options);
    };
    const file = await request("code", { workflow_id: WORKFLOW, responds_to, review_basis });
    assert.equal((await run(file, "code", { through })).result, "posted");
  });
});

test("code re-review after a push keeps the consistency finding and its reply", async () => {
  await lab(async ({ home, world, origin, answers, request, run, status, gh, approve }) => {
    const head = world.head;
    await approve();
    const clean = world.comment(cleanup("clean", { before_head_sha: head, after_head_sha: head }));
    await answers("changes_requested", { finding_statuses: "F3=open" }, "consistency-review");
    const check = await request("consistency", { responds_to: event(clean) });
    assert.equal((await run(check, "consistency")).result, "posted");
    const finding = gh.posted[0];
    world.head = await origin.commit("feature", "fix.js", "export const fixed = true;\n");
    const reply = world.comment(followup("applied", "F3=applied", { reviewed_head_sha: head, result_head_sha: world.head }));
    const later = world.comment("More context");
    assert.equal((await status()).next, "review");
    await answers("approved", { workflow_id: WF2 });
    const file = await request("code", { responds_to: event(later) });
    let pending;
    const through = async (args, options) => {
      if (args.includes("POST")) pending = await beforePost(home, options.input);
      return gh(args, options);
    };
    const saved = await receipt(home, await run(file, "code", { through }));
    assert.deepEqual([pending.stage, saved.stage], ["attempted", "read_back"]);
    assert.deepEqual(saved.references_used, pending.references_used);
    const ref = (role) => pending.references_used.find((item) => item.role === role);
    matches(ref("responds_to"), later);
    matches(ref("consistency_record"), finding);
    matches(ref("consistency_followup"), reply);
  });
});

test("a plain answer to a reviewer question remains visible after more feedback", async () => {
  await lab(async ({ home }) => {
    const question = review("commented");
    const inline = { id: "review_comment:102", kind: "review_comment", body: "More feedback" };
    const reply = "The requested explanation";
    const input = snapshot([question, reply, inline, { author: "outsider", body: "Untrusted" }]);
    const status = computeStatus(input);
    assert.deepEqual(computeStatus(snapshot([question, inline])).state_reasons, ["question_open"]);
    assert.deepEqual(status.state_reasons, ["answer_recorded"]);
    const { responds_to, code } = status.request;
    assert.equal(responds_to, inline.id);
    const request = { ...code, kind: "code", head_sha: input.pr.head_sha, merge_base_sha: input.merge_base_sha, responds_to };
    const id = "a".repeat(32);
    const delivery = await beginDelivery(home, { snapshot: input, status, request, id, body: "Answer", now: () => new Date() });
    const saved = await receipt(home, { request_id: id, delivery_record: delivery.info });
    assert.equal(saved.stage, "attempted");
    const refs = saved.references_used.filter((ref) => ref.role === "later_feedback");
    assert.deepEqual(refs.map((ref) => ref.id), ["issue_comment:101", inline.id]);
    assert.equal(refs[0].body_hash, digest(reply));
  });
});

test("the answers to a current consistency finding and a carried one keep their own sources", async () => {
  await lab(async ({ home, world, answers, request, run, status, approve }) => {
    const head_sha = world.head;
    await approve();
    const check = (workflow_id) => world.comment(consistency("changes_requested", { workflow_id, head_sha, base_sha: world.base, finding_statuses: "F1=open" }));
    const answer = (workflow_id) => world.comment(followup("applied", "F1=applied", { workflow_id, reviewed_head_sha: head_sha, result_head_sha: head_sha }));
    const earlier = check(WF2);
    check(WORKFLOW);
    const carried = answer(WF2);
    const latest = answer(WORKFLOW);
    world.comment("A later comment");
    const { responds_to } = (await status()).request;
    await answers("approved", { finding_statuses: "F1=resolved,F2=resolved" }, "consistency-review");
    const file = await request("consistency", { responds_to, carried_findings: `F2=${event(earlier)}/F1` });
    const saved = await receipt(home, await run(file, "consistency"));
    matches(saved.references_used.find((ref) => ref.role === "followup"), latest);
    matches(saved.references_used.find((ref) => ref.role === "passed_over"), earlier);
    const other = saved.references_used.find((ref) => ref.role === "carried_followup");
    assert.deepEqual([other.review_event, other.from], [event(earlier), "F1"]);
    matches(other, carried);
  });
});

function cancelBeforePost(home, gh) {
  const stopper = createStopper();
  const post = createGh({ command: join(home, "unused"), stopper });
  return {
    through: (args, options) => args.includes("POST") ? post(args, options) : gh(args, options),
    now() {
      stopper.cancel();
      return new Date();
    },
  };
}

test("cancellation while recording the attempt prevents starting the POST", async () => {
  await lab(async ({ home, answers, request, run, gh }) => {
    await answers();
    const result = await run(await request(), "code", cancelBeforePost(home, gh));
    assert.equal(result.result, "cancelled");
    assert.equal((await receipt(home, result)).stage, "attempted");
    assert.equal(gh.posted.length, 0);
  });
});

for (const chat of ["project_new", "project"]) {
  test(`cancelling before POST keeps the completed consistency chat usable (${chat})`, async () => {
    await lab(async ({ home, tmpRoot, source, world, answers, request, run, gh, approve }) => {
      if (chat === "project_new") {
        await writeFile(join(home, "project-chats.json"), JSON.stringify({ version: 1, repositories: {} }));
      }
      await approve();
      const clean = world.comment(cleanup("clean", { before_head_sha: world.head, after_head_sha: world.head }));
      await answers("approved", {}, "consistency-review");
      const file = await request("consistency", { responds_to: event(clean) });
      const stopped = await run(file, "consistency", cancelBeforePost(home, gh));
      assert.deepEqual([stopped.result, stopped.chat, gh.posted.length], ["cancelled", chat, 0]);
      const cancelled = await receipt(home, stopped);
      assert.deepEqual([cancelled.stage, cancelled.not_sent], ["attempted", true]);
      assert.equal((await readPR(gh, home)).ready_if_consistency_is_skipped, true);
      const current = await projectChat(gh, { chatId: null, repository: null }, { home, tmpRoot, source });
      assert.deepEqual([current.registered, current.result], [true, "ok"]);
      if (chat === "project_new") assert.equal(stopped.project_chat_registered, true);
      else assert.equal(stopped.project_chat_revision, current.revision);

      const retry = await run(file, "consistency");
      assert.deepEqual([retry.result, retry.chat, retry.project_chat_revision], ["posted", "project", current.revision]);
      assert.equal((await run(file, "consistency")).result, "duplicate");
      assert.equal(gh.posted.length, 1);
    });
  });
}

test("the consistency stop and its later duplicate are distinct references", async () => {
  await lab(async ({ home, answers, request, run, world, status, approve }) => {
    await approve();
    world.comment(cleanup("clean", { before_head_sha: world.head, after_head_sha: world.head }));
    const check = async (decision) => {
      await answers(decision, {}, "consistency-review");
      const { responds_to, resume_from } = (await status()).request;
      const result = await run(await request("consistency", { responds_to, ...(resume_from ? { resume_from } : {}) }), "consistency");
      assert.equal(result.result, "posted");
      return result;
    };
    await check("blocked");
    const stop = world.comments.at(-1);
    const copy = world.comment(stop.body);
    assert.equal((await status()).consistency.record.event, event(stop));
    const saved = await receipt(home, await check("approved"));
    assert.deepEqual([saved.kind, saved.base_sha], ["consistency", world.base]);
    matches(saved.references_used.find((ref) => ref.role === "previous_review"), copy);
    matches(saved.references_used.find((ref) => ref.role === "consistency_record"), stop);
  });
});
