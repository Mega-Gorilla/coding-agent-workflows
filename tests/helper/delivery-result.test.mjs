import assert from "node:assert/strict";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { runProcess } from "../../skills/dev-cycle/scripts/lib/codex.mjs";
import { latestPath } from "../../skills/dev-cycle/scripts/lib/delivery.mjs";
import { prepareInput } from "../../skills/dev-cycle/scripts/lib/input.mjs";
import { clean, linked, stale } from "./linked-lab.mjs";
import { lab } from "./review-lab.mjs";
import { WF2 } from "./fixtures.mjs";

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

for (const kind of ["code", "consistency"]) {
  test(`a saved ${kind} result alone reserves the original request after editing or deletion`, async () => {
    await lab(async ({ home, approve, world, answers, request, run, status, calls, gh }) => {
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

test("a linked request stays reserved by its run result or its old receipt alone", async () => {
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
    await writeFile(result, JSON.stringify({ schema, target, kind, request_id, result: "posted", comment }));
    await held();
    await rename(result, join(home, "saved-result"));
    await mkdir(dir, { recursive: true });
    await writeFile(path, JSON.stringify({ ...receipt, version: 99, pr_number: 8 }));
    assert.equal((await read()).pending_deliveries, undefined);
    for (const damaged of ["{", JSON.stringify({ ...receipt, version: 99 }), JSON.stringify({ ...receipt, posted_comment_id: null })]) {
      await writeFile(path, damaged);
      if (damaged !== "{") assert.equal((await read()).pending_deliveries[0].evidence, "unreadable");
      const retry = await run(file);
      assert.deepEqual([retry.result, retry.reason, await starts(), gh.posted.length],
        ["failed", "post_not_verified", 1, 1]);
    }
    const { checked_hash, posted, pending, ...acknowledged } = receipt;
    await writeFile(path, JSON.stringify({ ...acknowledged, stage: "acknowledged", version: 1 }));
    await held();
    world.comment("Please review again.");
    const fresh = await run(await request());
    assert.notEqual(fresh.request_id, first.request_id);
    assert.deepEqual([fresh.result, await starts(), gh.posted.length], ["posted", 2, 2]);
  });
});
