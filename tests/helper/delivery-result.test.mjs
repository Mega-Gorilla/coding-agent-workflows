import assert from "node:assert/strict";
import { cp, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { test } from "node:test";
import { runProcess } from "../../skills/dev-cycle/scripts/lib/codex.mjs";
import { latestPath } from "../../skills/dev-cycle/scripts/lib/delivery.mjs";
import { prepareInput } from "../../skills/dev-cycle/scripts/lib/input.mjs";
import { clean, linked, stale } from "./linked-lab.mjs";
import { lab } from "./review-lab.mjs";
import { finalReport, WF2 } from "./fixtures.mjs";

test("F47 a posted result must still name the reviewed range and consistency base", async (t) => {
  await lab(async ({ answers, request, run, world, origin, gh, status, calls }) => {
    await answers();
    const code = await run(await request());
    assert.equal(code.result, "posted");
    clean(world);
    await answers("approved", {}, "consistency-review");
    const check = async () => request("consistency", { responds_to: (await status()).request.responds_to });
    const consistency = await run(await check(), "consistency");
    assert.equal(consistency.result, "posted");
    const report = world.comment(finalReport((await status()).final_reports.basis));
    assert.deepEqual((await status()).final_reports.current, [`issue_comment:${report.id}`]);
    world.comment("Please check again.");
    const file = await check();
    const counts = async () => [(await calls()).filter((call) => call.args[0] === "exec").length, gh.posted.length];
    for (const [result, field, changes] of [
      [code, "diff", [{ from: origin.previous }, { head: origin.previous }, { merge_base: origin.previous },
        { from: origin.previous, merge_base: origin.previous }]],
      [consistency, "target", [{ base_sha: undefined }]],
    ]) {
      const path = join(result.log, "result.json");
      const saved = JSON.parse(await readFile(path));
      for (const change of changes) await t.test(field + "." + Object.keys(change).join("+"), async () => {
        await writeFile(path, JSON.stringify({ ...saved, [field]: { ...saved[field], ...change } }));
        const state = await status();
        assert.deepEqual([state.state_reasons[0], state.final_reports.current], ["record_damaged", []]);
        const retry = await run(file, "consistency");
        assert.deepEqual([retry.reason, ...await counts()], ["record_damaged", 2, 2]);
      });
      await writeFile(path, JSON.stringify(saved));
    }
    assert.deepEqual([(await run(file, "consistency")).result, ...await counts()], ["posted", 3, 3]);
  });
});

test("F33 an intact delivery with a matching result and latest pointer permits a fresh review only", async () => {
  await lab(async ({ home, world, answers, request, run, status, gh, calls }) => {
    await answers();
    const file = await request();
    const first = await run(file);
    assert.equal(first.result, "posted");
    await rename(join(home, "logs", "records", first.request_id), join(home, "receipts"));
    const latest = latestPath(home, first.target, "code");
    const saved = await readFile(latest);
    await writeFile(latest, first.request_id + "/" + "a".repeat(24));
    assert.equal((await status()).pending_deliveries?.[0].reason, "post_not_verified");
    await writeFile(latest, saved);
    assert.equal((await status()).next, "review");
    assert.equal((await run(file)).result, "duplicate");
    world.comment("Please check again.");
    await answers("approved", { workflow_id: WF2 });
    const fresh = await run(await request("code", { responds_to: (await status()).request.responds_to }));
    assert.notEqual(fresh.request_id, first.request_id);
    assert.deepEqual([fresh.result, (await calls()).filter((call) => call.args[0] === "exec").length, gh.posted.length],
      ["posted", 2, 2]);
  });
});

for (const outcome of ["posted", "stale", "failed"]) {
  test(`F33 revoked push access allows only a new review of an identified delivery (${outcome})`, () => lab(async (context) => {
    const { home, world, origin, answers, request, run, status, gh, calls } = context;
    world.poster = "outsider";
    if (outcome === "stale") world.onPost = () => (world.head = origin.previous);
    const through = (args, options) => {
      if (outcome === "failed" && gh.posted.length) return { code: 1, stdout: "", stderr: "gh: Server Error (HTTP 502)" };
      return args.at(-1).endsWith("/collaborators/outsider/permission")
        ? { code: 0, stdout: JSON.stringify({ user: { permissions: { push: true } } }) } : gh(args, options);
    };
    await answers();
    const file = await request();
    const first = await run(file, "code", { through });
    assert.equal(first.result, outcome, JSON.stringify(first));
    if (outcome === "stale") assert.equal(first.stage, "after_post");
    if (outcome === "failed") assert.equal(first.reason, "post_not_verified");
    await rename(join(home, "logs", "records", first.request_id, first.delivery_record.attempt_id + ".json"), join(home, "receipt"));
    world.onPost = null;
    world.head = origin.head;
    world.poster = "maintainer";

    const state = await status();
    assert.deepEqual([state.next, state.events[0].id, state.events[0].used, state.events[0].reasons],
      ["review", first.comment.id, false, ["no_push_permission"]]);
    stale(await run(file), "before_review");
    const reason = world.comment("The reviewer lost push access. Please review this version independently.");
    const { responds_to } = (await status()).request;
    assert.equal(responds_to, `issue_comment:${reason.id}`);
    const freshFile = await request("code", { responds_to });
    await answers("approved", { workflow_id: WF2 });
    const original = gh.posted[0];
    // F47: a matching request, kind and head cannot explain a different verdict.
    if (outcome !== "failed") {
      const body = original.body;
      for (const changed of [
        body.replace("decision: approved", "decision: changes_requested").replace("finding_statuses: none", "finding_statuses: F1=open"),
        body.replace(first.workflow_id, WF2),
        body.replace("finding_statuses: none", "finding_statuses: F1=resolved"),
      ]) {
        assert.notEqual(changed, body);
        original.body = changed;
        const retry = await run(freshFile);
        assert.deepEqual([retry.reason, (await calls()).filter((call) => call.args[0] === "exec").length, gh.posted.length],
          ["record_damaged", 1, 1]);
      }
      original.body = body;
    }
    world.edited.add(original.node_id);
    assert.equal((await status()).pending_deliveries?.[0].reason, "post_not_verified");
    const held = await run(freshFile);
    assert.deepEqual([held.result, held.reason, held.stage], ["failed", "post_not_verified", "before_review"]);

    world.edited.delete(original.node_id);
    const fresh = await run(freshFile);
    assert.notEqual(fresh.request_id, first.request_id);
    assert.deepEqual([fresh.result, (await calls()).filter((call) => call.args[0] === "exec").length, gh.posted.length],
      ["posted", 2, 2]);
    assert.equal((await status()).review.latest?.event, fresh.comment.id);
  }));
}

for (const kind of ["code", "consistency"]) {
  async function prepareRepeat(context, hasIssue) {
    const { world, answers, calls, gh } = context;
    const { read: status, request, run } = hasIssue ? await linked(context) : {
      read: context.status, run: context.run,
      request: async (kind) => context.request(kind, { responds_to: (await context.status()).request.responds_to }),
    };
    await answers();
    const code = await run(await request());
    assert.equal(code.result, "posted");
    clean(world);
    await answers("approved", {}, "consistency-review");
    const consistency = await run(await request("consistency"), "consistency");
    assert.equal(consistency.result, "posted");
    const report = world.comment(finalReport((await status()).final_reports.basis));
    assert.deepEqual((await status()).final_reports.current, [`issue_comment:${report.id}`]);
    const counts = async () => [(await calls()).filter((call) => call.args[0] === "exec").length, gh.posted.length];
    world.comment("Check this again.");
    const file = await request(kind);
    const type = kind === "code" ? "review" : "consistency-review";
    const fields = kind === "code" ? { workflow_id: WF2 } : {};
    await answers("changes_requested", { ...fields, finding_statuses: "F1=open" }, type);
    return { status, request, run, counts, file, type, fields, posted: kind === "code" ? code : consistency };
  }

  for (const hasIssue of [false, true]) test(`F59 a malformed latest pointer stops ${kind} before overwrite (linked: ${hasIssue})`, () =>
    lab(async (context) => {
      const { status, run, counts, file, posted } = await prepareRepeat(context, hasIssue);
      const path = latestPath(context.home, posted.target, kind);
      const saved = await readFile(path, "utf8");
      const current = (await status()).final_reports.current;
      assert.equal(current.length, 1);

      // No pointer, and a valid pointer to a lost attempt, are distinct from damaged contents.
      await rename(path, path + ".original");
      assert.equal((await status()).record_errors, undefined);
      await writeFile(path, "a".repeat(32) + "/" + "b".repeat(24));
      const missing = await status();
      assert.equal(missing.record_errors, undefined);
      assert.equal(missing.pending_deliveries[0].reason, "post_not_verified");

      for (const broken of [saved.slice(0, -1), "", posted.request_id + "/short"]) {
        await writeFile(path, broken);
        const state = await status();
        const retry = await run(file, kind);
        const preserved = await readFile(path, "utf8") === broken;
        assert.deepEqual([state.state_reasons[0], state.next, state.final_reports.current, retry.reason, ...await counts(), preserved],
          ["record_damaged", "user", [], "record_damaged", 2, 2, true]);
        assert.equal(state.record_errors[0].file, "latest/" + basename(path));
      }
      await writeFile(path, saved);
      assert.deepEqual((await status()).final_reports.current, current);
    }));

  for (const hasIssue of [false, true]) test(`F55/F56 ${kind} result field types (linked: ${hasIssue})`, (t) =>
    lab(async (context) => {
      const { status, run, counts, file, posted } = await prepareRepeat(context, hasIssue);
      const path = join(posted.log, "result.json");
      const saved = JSON.parse(await readFile(path));
      const current = (await status()).final_reports.current;
      assert.equal(current.length, 1);
      const observed = { delivery_record: undefined, result: "stale", stage: "after_review", reason: "head_changed" };
      const badId = { comment: { ...saved.comment, id: [saved.comment.id] } };
      const check = (name, change, field) => t.test(name, async () => {
        await writeFile(path, JSON.stringify({ ...saved, ...change }));
        const state = await status();
        assert.deepEqual([state.record_errors?.[0].field, state.final_reports.current], [field, field ? [] : current]);
        if (field) {
          const retry = await run(file, kind);
          assert.deepEqual([state.state_reasons[0], retry.reason, ...await counts()], ["record_damaged", "record_damaged", 2, 2]);
        }
      });
      for (const value of [null, false, "", [], 1, true, "bad"]) {
        await check("delivery_record " + JSON.stringify(value), { delivery_record: value }, "delivery_record");
      }
      await check("posted without a receipt pointer", { delivery_record: undefined });
      await check("observed string ID", observed);
      await check("observed array ID", { ...observed, ...badId }, "comment.id");
      await check("posted array ID", badId, "comment.id");
      await check("intact posted result", {});
    }));

  for (const hasIssue of [false, true]) test(`F27 a ${kind} answer found before launch in the same home stays reserved after deletion (linked: ${hasIssue})`, () =>
    lab(async (context) => {
      const { world, answers } = context;
      const { status, request, run, counts, file, type, fields } = await prepareRepeat(context, hasIssue);
      const first = await run(file, kind);
      assert.deepEqual([first.result, first.decision, ...await counts()], ["posted", "changes_requested", 3, 3]);
      await answers("approved", fields, type);
      const seen = await run(file, kind);
      assert.deepEqual([seen.result, seen.request_id, seen.comment?.id, ...await counts()],
        ["duplicate", first.request_id, first.comment.id, 3, 3]);
      assert.equal(`issue_comment:${world.comments.pop().id}`, first.comment.id);
      assert.deepEqual((await status()).final_reports.current, []);
      const retry = await run(file, kind);
      stale(retry, "before_review");
      assert.deepEqual([retry.request_id, ...await counts()], [first.request_id, 3, 3]);
      world.comment("Repeat the missing review.");
      const fresh = await run(await request(kind), kind);
      assert.notEqual(fresh.request_id, first.request_id);
      assert.deepEqual([fresh.result, ...await counts()], ["posted", 4, 4]);
    }));

  const unknown = kind === "code" ? "merge_base_unknown" : "base_unknown";
  const cases = [[false, null], [true, "review_basis_changed"], [true, "head_changed"], [false, unknown]];
  for (const [hasIssue, reason] of cases) test(`F27 a ${kind} answer found before POST stays reserved after deletion (${reason ?? "duplicate"}, linked: ${hasIssue})`, () =>
    lab(async (context) => {
      const { home, world, origin, answers } = context;
      const { status, request, run, counts, file, type, fields } = await prepareRepeat(context, hasIssue);
      // Two homes share the initial approvals. The second only sees the
      // first home's completed answer when it checks again before posting.
      const other = join(home, "..", "other-home");
      await cp(home, other, { recursive: true });
      const first = await run(file, kind, { home: other });
      assert.equal(first.result, "posted", JSON.stringify(first));
      const post = world.comments.pop();
      await answers("approved", fields, type);
      const found = await run(file, kind, {
        run: async (command, args, options) => {
          const output = await runProcess(command, args, options);
          if (args.includes("exec")) {
            world.comments.push(post);
            if (reason === "head_changed") world.head = origin.previous;
            if (reason === unknown) world.base = null;
          }
          return output;
        },
      });
      Object.assign(world, { head: origin.head, base: origin.base });
      if (reason) assert.deepEqual([found.result, found.reason, found.stage], ["stale", reason, "after_review"]);
      else assert.equal(found.result, "duplicate");
      assert.deepEqual(await counts(), [4, 3]);
      const path = join(found.log, "result.json");
      const saved = JSON.parse(await readFile(path));
      assert.deepEqual([saved.comment?.id, saved.decision], [first.comment.id, first.decision]);
      assert.deepEqual([saved.delivery_record, saved.superseded_comment], [undefined, undefined]);
      const replace = (change) => writeFile(path, JSON.stringify({ ...saved, ...change }));
      for (const change of [{ decision: "approved", findings: [] }, { comment: {} }, { comment: undefined }]) {
        await replace(change);
        assert.ok((await status()).state_reasons.includes("record_damaged"));
      }
      await replace();
      const visible = await status();
      if (hasIssue) assert.ok((kind === "code" ? visible.review : visible.consistency).unverified_answers.includes(first.comment.id));
      else assert.equal(visible.next, "followup");
      assert.equal(world.comments.pop(), post);
      if (reason) {
        // F53: a missing comment with the first answer's verdict is damaged.
        // A normal pre-POST stop carries no answer at all.
        await replace({ comment: undefined });
        const damaged = await status();
        const retry = await run(file, kind);
        assert.deepEqual([damaged.state_reasons[0], damaged.final_reports.current, retry.reason, ...await counts()],
          ["record_damaged", [], "record_damaged", 4, 3]);
        await replace({ comment: undefined, workflow_id: undefined, decision: undefined, findings: undefined });
        assert.equal((await status()).record_errors, undefined);
        await replace();
      }
      const held = async () => {
        const state = await status();
        const retry = await run(file, kind);
        assert.deepEqual([state.next, state.consistency.valid, state.final_reports.current, retry.result, ...await counts()],
          [kind === "code" ? "review" : "consistency", false, [], "stale", 4, 3]);
        stale(retry, "before_review");
      };
      const posted = join(home, "logs", basename(first.log));
      await rename(first.log, posted);
      await held(); // Both results
      await rename(posted, first.log);
      await held(); // Only the pre-POST observation
      world.comment("Repeat the missing review.");
      const fresh = await run(await request(kind), kind);
      assert.notEqual(fresh.request_id, first.request_id);
      assert.deepEqual([fresh.result, ...await counts()], ["posted", 5, 4]);
    }));

  test(`a saved ${kind} result alone reserves the original request after editing or deletion`, async () => {
    await lab(async ({ home, approve, world, answers, request, run, status, calls, gh }) => {
      const ordinary = world.comment("Please review this change.");
      if (kind === "consistency") {
        await approve();
        clean(world);
      }
      const current = async () => request(kind, { responds_to: (await status()).request.responds_to });
      const counts = async () => [(await calls()).filter((call) => call.args[0] === "exec").length, gh.posted.length];
      await answers("approved", {}, kind === "code" ? "review" : "consistency-review");
      const file = await current();
      const first = await run(file, kind);
      assert.equal(first.result, "posted", JSON.stringify(first));
      const result = join(first.log, "result.json");
      const saved = await readFile(result);
      await rename(first.log, join(home, "original-run"));
      await rename(join(home, "logs", "records", first.request_id), join(home, "original-receipts"));
      await rename(latestPath(home, first.target, kind), join(home, "original-latest"));
      await mkdir(first.log);
      await writeFile(result, saved);
      assert.equal((await run(file, kind)).result, "duplicate");

      const held = async () => {
        const state = await status();
        assert.equal(state.next, kind === "code" ? "review" : "consistency");
        const retry = await run(file, kind);
        assert.deepEqual([retry.result, retry.reason, retry.stage, ...await counts()],
          ["stale", "review_basis_changed", "before_review", 1, 1]);
      };
      const posted = world.comments.pop();
      await held();
      // F45: even the result alone has a PR number in its directory.
      const row = JSON.parse(saved);
      for (const number of [8, undefined]) {
        await writeFile(result, JSON.stringify({ ...row, target: { ...row.target, number } }));
        const retry = await run(file, kind);
        assert.deepEqual([retry.reason, ...await counts()], ["record_damaged", 1, 1]);
      }
      // F43: an unrelated, unedited comment cannot identify this delivery.
      row.comment.id = `issue_comment:${ordinary.id}`;
      await writeFile(result, JSON.stringify(row));
      assert.ok((await status()).state_reasons.includes("record_damaged"));
      const retry = await run(file, kind);
      assert.deepEqual([retry.result, retry.reason, ...await counts()], ["failed", "record_damaged", 1, 1]);
      await writeFile(result, saved);
      posted.body = "Edited";
      world.edited.add(posted.node_id);
      world.comments.push(posted);
      await held();
      world.comments.pop();

      // The saved result can also become available between reads.
      if (kind === "code") {
        await rename(result, join(home, "saved-result"));
        const early = await run(file, kind, {
          prepare: async (options) => {
            const input = await prepareInput(options);
            await writeFile(result, saved);
            return input;
          },
        });
        assert.deepEqual([early.result, early.stage, ...await counts()], ["stale", "before_review", 1, 1]);
        await rename(result, join(home, "restored-result"));
        const late = await run(file, kind, {
          run: async (command, args, options) => {
            const output = await runProcess(command, args, options);
            if (args.includes("exec")) await writeFile(result, saved);
            return output;
          },
        });
        assert.deepEqual([late.result, late.stage, ...await counts()], ["stale", "after_review", 2, 1]);
      }

      world.comment("Please repeat the missing review.");
      const fresh = await run(await current(), kind);
      assert.notEqual(fresh.request_id, first.request_id);
      assert.deepEqual([fresh.result, gh.posted.length], ["posted", 2]);
    });
  });
}

test("a linked request stays reserved by its run result or its current receipt alone", async () => {
  await lab(async (context) => {
    const { home, world, answers, gh } = context;
    const { request, read, run, starts } = await linked(context);
    await answers();
    const file = await request();
    const first = await run(file);
    assert.equal(first.result, "posted");
    const result = join(first.log, "result.json");
    const saved = await readFile(result);
    const dir = join(home, "logs", "records", first.request_id);
    const path = join(dir, first.delivery_record.attempt_id + ".json");
    const receipt = JSON.parse(await readFile(path, "utf8"));
    await rename(join(home, "logs"), join(home, "original"));
    await mkdir(first.log, { recursive: true });
    await writeFile(result, saved);
    const held = async () => {
      assert.equal((await read()).next, "review");
      stale(await run(file), "before_review");
      assert.deepEqual([await starts(), gh.posted.length], [1, 1]);
    };
    await held();
    const post = world.comments.at(-1);
    post.body = "";
    world.edited.add(post.node_id);
    await held();
    world.comments.pop();
    await held();

    // The earlier result format carried the comment ID without a receipt.
    const { schema, target, kind, request_id, comment } = first;
    const legacy = { schema, target, kind, request_id, result: "posted", comment };
    await writeFile(result, JSON.stringify(legacy));
    await held();
    // F42: a posted result required an ID even before receipts existed.
    await writeFile(result, JSON.stringify({ ...legacy, comment: { ...comment, id: undefined } }));
    assert.ok((await read()).state_reasons.includes("record_damaged"));
    const retry = await run(file);
    assert.deepEqual([retry.result, retry.reason, await starts(), gh.posted.length], ["failed", "record_damaged", 1, 1]);
    await rename(result, join(home, "saved-result"));
    await mkdir(dir, { recursive: true });
    await writeFile(path, JSON.stringify({ ...receipt, version: 99, pr_number: 8 }));
    assert.equal((await read()).pending_deliveries, undefined);
    for (const damaged of ["{", JSON.stringify({ ...receipt, version: 99 }), JSON.stringify({ ...receipt, posted_comment_id: null })]) {
      await writeFile(path, damaged);
      // Only the request itself can identify a syntax error after all three
      // other pointers to this PR have been removed.
      if (damaged !== "{") assert.equal((await read()).record_errors[0].request_id, first.request_id);
      const retry = await run(file);
      assert.deepEqual([retry.result, retry.reason, await starts(), gh.posted.length],
        ["failed", damaged === "{" ? "post_not_verified" : "record_damaged", 1, 1]);
    }
    await writeFile(path, JSON.stringify(receipt));
    await held();
    world.comment("Please review again.");
    const fresh = await run(await request());
    assert.notEqual(fresh.request_id, first.request_id);
    assert.deepEqual([fresh.result, await starts(), gh.posted.length], ["posted", 2, 2]);
  });
});
