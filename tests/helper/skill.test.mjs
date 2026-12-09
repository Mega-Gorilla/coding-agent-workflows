// The Skill `dev-cycle` and the helper must agree: the Skill tells the agent
// what to write for the helper, and what to do with every answer it gives.

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { parseMarkers } from "../../skills/dev-cycle/scripts/lib/markers.mjs";
import { parseRequest } from "../../skills/dev-cycle/scripts/lib/request.mjs";
import { computeStatus } from "../../skills/dev-cycle/scripts/lib/status.mjs";
import { cleanup, consistency, review, snapshot } from "./fixtures.mjs";

const read = async (path) => (await readFile(new URL(`../../${path}`, import.meta.url), "utf8")).replace(/\r\n/g, "\n");
const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);
const WORKFLOW = "11111111-1111-4111-8111-111111111111";

// The templates of a request, as an agent would fill them in.
async function templates() {
  const text = await read("skills/dev-cycle/references/request.md");
  const blocks = [...text.matchAll(/^````markdown\n([\s\S]*?)\n````$/gm)].map((match) => match[1]);
  return blocks.map((block) =>
    block
      .replace("<head_sha>", HEAD)
      .replace("<base_sha>", BASE)
      .replace("<new か ID>", "new")
      .replace("<workflow_id>", WORKFLOW)
      .replace("<responds_to>", "issue_comment:12"),
  );
}

// What the reviewer is asked to write, with the record filled in.
const answer = (template) =>
  template
    .slice(template.lastIndexOf("判定: <判定>"))
    .replaceAll("<判定>", "changes_requested")
    .replace(/<ID。[^>]*>|<workflow_id>/, WORKFLOW)
    .replace("<origin_event_id>", "none")
    .replace(/(head_sha: )<[^>]*>/, `$1${HEAD}`)
    .replace(/(base_sha: )<[^>]*>/, `$1${BASE}`)
    .replace(/(finding_statuses: )<[^>]*>/, "$1F1=open,F2=resolved");

test("the request templates have a header the helper accepts", async () => {
  const [code, consistency, ...more] = await templates();
  assert.deepEqual(more, []);
  assert.deepEqual(parseRequest(code), { kind: "code", head_sha: HEAD, base_sha: null, workflow_id: "new", responds_to: "issue_comment:12" });
  assert.deepEqual(parseRequest(consistency), { kind: "consistency", head_sha: HEAD, base_sha: BASE, workflow_id: WORKFLOW, responds_to: "issue_comment:12" });
});

test("the answers the templates ask for carry one valid record of the right type", async () => {
  const types = ["review", "consistency-review"];
  for (const [index, template] of (await templates()).entries()) {
    const markers = parseMarkers(answer(template));
    assert.equal(markers.length, 1);
    assert.equal(markers[0].type, types[index]);
    assert.deepEqual(markers[0].errors ?? [], []);
    assert.equal(markers[0].valid, true);
  }
});

test("the Skill says what to do for every next step and every review result", async () => {
  const skill = await read("skills/dev-cycle/SKILL.md");
  const status = await read("skills/dev-cycle/scripts/lib/status.mjs");
  const next = /const NEXT = \{([\s\S]*?)\};/.exec(status)[1];
  const steps = new Set([...next.matchAll(/: "([a-z_]+)"/g)].map((match) => match[1]).concat("answer"));
  const helper = await read("docs/helper.md");
  const table = /### 結果\n([\s\S]*?)\n\n`stale`/.exec(helper)[1];
  const results = [...table.matchAll(/^\| `([a-z_]+)` \|/gm)].map((match) => match[1]);
  assert.ok(steps.size >= 8 && results.length >= 9);
  for (const name of [...steps, ...results]) {
    assert.match(skill, new RegExp(`^\\| [^|]*\`${name}\``, "m"), name);
  }
});

test("the final report is guarded by a last status, and by every next step it may follow", async () => {
  const skill = await read("skills/dev-cycle/SKILL.md");
  const finish = /\n## Finish\n([\s\S]*?)\n## /.exec(skill)[1];
  const [before, report] = finish.split("Then report in Japanese:");
  assert.ok(report);
  assert.ok(before.indexOf("checks once") < before.indexOf("Run `status` again"), "the checks come before the last status");
  for (const word of ["`head_sha`", "`base_sha`", "`final_confirmation`", "`consistency`", "go back to the Loop"]) {
    assert.ok(before.includes(word), word);
  }
  const last = before.slice(before.indexOf("Run `status` again"));
  assert.ok(last.includes("`ready_if_consistency_is_skipped` still true"), "a skip is confirmed by the last status");
});

test("the Skill names only fields that status returns", async () => {
  const text = (await read("skills/dev-cycle/SKILL.md")) + (await read("skills/dev-cycle/references/request.md"));
  const result = computeStatus(snapshot([review("approved"), cleanup("clean"), consistency("changes_requested", { finding_statuses: "F1=open" })]));
  const named = new Set([...text.matchAll(/`((?:review|followup|cleanup|consistency|request|target|project_chat|pr_trust)(?:\.[a-z_]+)+)`/g)].map((match) => match[1]));
  assert.ok(named.has("consistency.findings") && named.has("review.findings"));
  for (const path of named) {
    let at = result;
    for (const key of path.split(".")) {
      // Present only while a blocked workflow may be resumed.
      if (key === "resumable_workflow_id") {
        break;
      }
      assert.ok(at !== null && typeof at === "object" && key in at, path);
      at = at[key];
    }
  }
});

test("the cleanup record for nothing to clean is one the helper accepts", async () => {
  const examples = await read("skills/pr-cleanup/references/examples.md");
  const clean = /```markdown\n([\s\S]*?status: clean\n[\s\S]*?)\n```/.exec(examples.slice(examples.indexOf("## Clean\n")))[1];
  const [marker, ...more] = parseMarkers(clean);
  assert.deepEqual(more, []);
  assert.equal(marker.type, "cleanup");
  assert.equal(marker.valid, true);
});
