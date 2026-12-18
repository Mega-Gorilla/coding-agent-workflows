import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, rename } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { noteVerified } from "../../skills/dev-cycle/scripts/lib/basis.mjs";
import { readPullRequest } from "../../skills/dev-cycle/scripts/lib/read.mjs";
import { followup } from "./fixtures.mjs";
import { clean, linked, stale } from "./linked-lab.mjs";
import { lab, REPOSITORY, WORKFLOW } from "./review-lab.mjs";

const hash = (fields) => createHash("sha256").update(JSON.stringify(fields)).digest("hex");

for (const kind of ["code", "consistency"]) {
  for (const blocked of ["latest", "verified"]) {
    test(`a failed ${blocked} write for a ${kind} approval leaves only the earlier resolution in effect`, async () => {
      await lab(async (context) => {
        const { home, world } = context;
        const { read, request, run, starts, through } = await linked(context);
        if (kind === "consistency") {
          await context.answers();
          assert.equal((await run(await request())).result, "posted");
          clean(world);
        }
        const type = kind === "code" ? "review" : "consistency-review";
        const raise = async (id, finding_statuses) => {
          await context.answers("changes_requested", { finding_statuses }, type);
          const sent = await run(await request(kind), kind);
          assert.equal(sent.result, "posted");
          world.comment(followup("not_applied", `${id}=not_applied`, { workflow_id: WORKFLOW, reviewed_head_sha: world.head, result_head_sha: world.head }));
          return sent.comment.id;
        };
        await raise("F1", "F1=open");
        const second = await raise("F2", "F1=resolved,F2=open");
        await context.answers("approved", { finding_statuses: "F2=resolved" }, type);
        const file = await request(kind);
        const latest = join(home, "logs", "latest", hash([REPOSITORY, 7, kind]));
        const receipts = join(home, "logs", "verified");
        const pending = join(home, "pending");
        let receipt;
        let confirmed;
        const lost = await run(file, kind, {
          through: async (args, options) => {
            const result = await through(args, options);
            if (args.includes("POST")) {
              // The attempt has been recorded. Block just one destination
              // with a directory, keeping the earlier receipts readable.
              const { snapshot, status, conditions } = await readPullRequest(through, { owner: "example", repo: "project", number: 7 }, { home });
              const event = snapshot.events.at(-1);
              const identity = [event.id, event.author, event.created_at, event.body.replace(/\r\n?/g, "\n").trimEnd()];
              // Ask the writer for the receipt name in isolation, without the per-Issue edit records.
              const probe = join(home, "probe");
              await mkdir(join(probe, "logs", "latest"), { recursive: true });
              const sample = { snapshot, status, conditions: { ...conditions, edits: [] } };
              assert.ok(await noteVerified(probe, sample, event, kind, conditions.basis));
              const names = await readdir(join(probe, "logs", "verified"));
              assert.equal(names.length, 1);
              receipt = join(receipts, names[0]);
              confirmed = hash(identity);
              if (blocked === "latest") await rename(latest, pending);
              await mkdir(blocked === "latest" ? latest : receipt);
            }
            return result;
          },
        });
        assert.deepEqual([lost.result, lost.reason, lost.comment.id], ["failed", "post_not_verified", `issue_comment:${context.gh.posted.at(-1).id}`]);
        await rename(blocked === "latest" ? latest : receipt, join(home, "obstruction"));
        if (blocked === "latest") await rename(pending, latest);
        else assert.equal(await readFile(latest, "utf8"), confirmed);

        const seen = await read();
        const side = kind === "code" ? seen.review : seen.consistency;
        assert.deepEqual(seen.request[kind].carried, [{ id: "F2", event: second, workflow_id: WORKFLOW }]);
        assert.deepEqual([side.changes_requested_in_a_row, side.findings[0].status], [2, "open"]);
        assert.ok(side.unverified_answers.includes(lost.comment.id));
        assert.equal(seen.next, kind === "code" ? "review" : "consistency");
        assert.equal(seen.ready_if_consistency_is_skipped, false);
        const before = [await starts(), context.gh.posted.length];
        stale(await run(file, kind), "before_review");
        assert.deepEqual([await starts(), context.gh.posted.length], before);
        await assert.rejects(readFile(receipt), { code: "ENOENT" });
        assert.ok((await readdir(receipts)).every((name) => /^[a-f0-9]{64}$/.test(name)));
      });
    });
  }
}
