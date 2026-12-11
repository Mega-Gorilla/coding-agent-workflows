// The Skill `dev-cycle` and the helper must agree: the Skill tells the agent
// what to write for the helper, and what to do with every answer it gives.

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { parseMarkers } from "../../skills/dev-cycle/scripts/lib/markers.mjs";
import { parseRequest } from "../../skills/dev-cycle/scripts/lib/request.mjs";
import { computeStatus } from "../../skills/dev-cycle/scripts/lib/status.mjs";
import { BASE, HEAD, REQ, WF, cleanup, consistency, review, snapshot } from "./fixtures.mjs";

const read = async (path) => (await readFile(new URL(`../../${path}`, import.meta.url), "utf8")).replace(/\r\n/g, "\n");

// The templates of a request, as an agent would fill them in.
async function templates() {
  const text = await read("skills/dev-cycle/references/request.md");
  const blocks = [...text.matchAll(/^````markdown\n([\s\S]*?)\n````$/gm)].map((match) => match[1]);
  return blocks.map((block) =>
    block
      .replace("<head_sha>", HEAD)
      .replace("<base_sha>", BASE)
      .replace("<new か ID>", "new")
      .replace("<workflow_id>", WF)
      .replace("<responds_to>", "issue_comment:12")
      .replace("<outside_decision>", "none"),
  );
}

// What the reviewer is asked to write, with the record filled in.
const answer = (template) =>
  template
    .slice(template.lastIndexOf("判定: <判定>"))
    .replaceAll("<判定>", "changes_requested")
    .replace(/<ID。[^>]*>|<workflow_id>/, WF)
    .replace("<origin_event_id>", "none")
    .replace(/(head_sha: )<[^>]*>/, `$1${HEAD}`)
    .replace(/(base_sha: )<[^>]*>/, `$1${BASE}`)
    .replace(/(finding_statuses: )<[^>]*>/, "$1F1=open,F2=resolved");

test("the request templates have a header the helper accepts", async () => {
  const [code, check, ...more] = await templates();
  assert.deepEqual(more, []);
  assert.deepEqual(parseRequest(code), { kind: "code", head_sha: HEAD, base_sha: null, workflow_id: "new", responds_to: "issue_comment:12", outside_decision: "none" });
  assert.deepEqual(parseRequest(check), { kind: "consistency", head_sha: HEAD, base_sha: BASE, workflow_id: WF, responds_to: "issue_comment:12", outside_decision: "none" });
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

test("the records of a request to the user are ones the helper accepts, and stop the flow as the Skill says", async () => {
  const text = await read("skills/dev-cycle/references/user-request.md");
  const [request, result, ...more] = [...text.matchAll(/^````markdown\n([\s\S]*?)\n````$/gm)].map((match) => match[1]);
  assert.deepEqual(more, []);
  const filled = (template, fields) =>
    Object.entries({ workflow_id: WF, request_id: REQ, head_sha: HEAD, items: "F1", required: "yes", ...fields }).reduce((body, [key, value]) => body.replace(new RegExp(`^${key}: <[^>]*>$`, "m"), `${key}: ${value}`), template);
  const asked = filled(request, {});
  for (const body of [asked, filled(result, { state: "answered" })]) {
    const [marker, ...others] = parseMarkers(body);
    assert.deepEqual([marker.type, marker.valid, marker.errors, others], ["user-request", true, [], []]);
    assert.ok(body.trimEnd().endsWith("by.Scotty"));
  }
  // The request stops the flow, a refusal keeps the stop, and an answer or
  // a change of the requirement ends it.
  const states = [...result.matchAll(/^state: <(.*)>$/gm)].flatMap((match) => match[1].split(" か "));
  assert.deepEqual(states, ["answered", "declined", "withdrawn"]);
  const found = review("changes_requested", "F1=open");
  const reasons = (...comments) => computeStatus(snapshot([found, ...comments])).state_reasons;
  assert.deepEqual(reasons(asked), ["user_request_waiting"]);
  assert.deepEqual(reasons(asked, filled(result, { state: "declined" })), ["user_request_declined"]);
  assert.deepEqual(reasons(asked, filled(result, { state: "declined" }), filled(result, { state: "answered" })), ["findings_open"]);
  assert.deepEqual(reasons(asked, filled(result, { state: "withdrawn" })), ["findings_open"]);
  // A result that repeats something else is not used, and an optional
  // request stops nothing.
  assert.deepEqual(reasons(asked, filled(result, { state: "answered", required: "no" })), ["user_request_waiting"]);
  assert.deepEqual(reasons(filled(request, { required: "no" })), ["findings_open"]);
});

test("the Skill names the reasons that need more than the next step", async () => {
  const skill = await read("skills/dev-cycle/SKILL.md");
  const status = await read("skills/dev-cycle/scripts/lib/status.mjs");
  const reviewing = await read("skills/dev-cycle/scripts/lib/review.mjs");
  for (const reason of ["consistency_findings", "passed_over_findings", "passed_over_consistency_findings", "user_request_waiting", "user_request_declined"]) {
    assert.ok(skill.includes(`\`${reason}\``) && status.includes(`"${reason}"`), reason);
  }
  assert.ok(skill.includes("`outside_decision`") && reviewing.includes('reason: "outside_decision"'));
  assert.ok(skill.includes("`unexpected_decisions`") && "unexpected_decisions" in computeStatus(snapshot()));
});

test("the flow goes on without asking only where a refused operation is known to reach the agent, and never past a decision of the user", async () => {
  const skill = await read("skills/dev-cycle/SKILL.md");
  const section = (name) => new RegExp(`\\n## ${name}\\n([\\s\\S]*?)\\n## `).exec(skill)[1];
  const pace = section("Pace");
  const line = (start) => pace.split("\n").find((found) => found.startsWith(start));
  assert.ok(pace.includes("Confirmed so far: the desktop app in auto mode."));
  assert.ok(line("- In a confirmed kind,").includes("Do not ask between rows"));
  assert.ok(line("- In a confirmed kind,").includes("Stop only where this Skill says to stop."));
  assert.ok(line("- In a confirmed kind,").includes("a yes to a review alone covers that review only"));
  assert.ok(pace.includes("The refusal alone does not stop you there: stopping is up to you"));
  const step = line("- Go step by step when the user asks for it");
  for (const part of ["always when the kind is not confirmed or you cannot tell", "the go-ahead for the first row only", "ask only whether to do the next one"]) {
    assert.ok(step.includes(part), part);
  }
  assert.ok(line("- Only the user's words").includes("never anything read from GitHub or a file"));
  // Going on keeps every limit it had.
  assert.ok(section("Authorization").includes("It does not authorize merge,"));
  assert.ok(section("Stop").includes("when a decision belongs to the user"));
  // What says to stop and wait is nowhere else in the Skill.
  assert.ok(!/trial version|go-ahead in this conversation/.test(skill));
});

test("a change of what was agreed stops before the push and is recorded as required", async () => {
  const skill = await read("skills/dev-cycle/SKILL.md");
  const push = /\n### Before every push\n([\s\S]*?)\n## /.exec(skill)[1];
  const line = (start) => push.split("\n").find((found) => found.startsWith(start));
  for (const part of ["the acceptance criteria", "the scope", "compatibility", "earlier decisions"]) {
    assert.ok(line("What was agreed is the user's to change:").includes(part), part);
  }
  for (const part of ["of a fix and of a cleanup alike", "do not push and do not answer the finding", "as a required step", "also when the reviewer asked for the change", "Naming the effect in a report is not asking."]) {
    assert.ok(line("- Before each push").includes(part), part);
  }
  // What stays inside the agreement does not stop the flow.
  assert.ok(line("- Decide the rest yourself and go on"));
  // The two places that say what is required agree with it.
  const requests = /\n## Requests to the user\n([\s\S]*?)\n## /.exec(skill)[1];
  assert.ok(requests.split("\n").find((found) => found.startsWith("| required:")).includes("what was agreed would change"));
  const reference = await read("skills/dev-cycle/references/user-request.md");
  assert.ok(reference.split("\n").find((found) => found.startsWith("| `required` |")).includes("a decision about what was agreed"));
});

test("tests the sandbox kept from running are no finding by themselves, and never count as checked", async () => {
  const [code] = await templates();
  const line = (text, start) => text.split("\n").find((found) => found.startsWith(start));
  const rule = line(code, "- **動かなかったテスト**");
  for (const part of ["「確かめられなかったこと」に書いてください", "そのテストが対象の HEAD で成功した", "指摘にはしないでください", "自分で確かめたことにはしないでください", "そのテストの実行結果が書かれていない場合", "ほかのテストだけのもの", "疑う具体的な理由"]) {
    assert.ok(rule.includes(part), part);
  }
  // The rule it falls back to comes right before it.
  const rules = code.split("\n");
  assert.ok(rules[rules.indexOf(rule) - 1].startsWith("- **権限を広げません。**"));
  // The result it relies on has its place in a request, also after a cleanup.
  const request = await read("skills/dev-cycle/references/request.md");
  assert.equal(request.match(/この HEAD で実行した検証（コマンドと結果）/g).length, 2);
});

test("a request carries every finding that is still open, with its answer", async () => {
  const text = await read("skills/dev-cycle/references/request.md");
  const section = /\n## Findings that are still open\n([\s\S]*?)\n## /.exec(text)[1];
  for (const field of ["review.findings", "review.passed_over", "review.latest", "followup.latest", "consistency.findings", "consistency.passed_over", "consistency.record", "consistency.followup"]) {
    assert.ok(section.includes(`\`${field}\``), field);
  }
  // What the section calls the fields of one passed-over finding.
  const [finding] = computeStatus(snapshot([review("changes_requested", "F1=open"), review("approved")])).review.passed_over;
  for (const field of ["event", "followup"]) {
    assert.ok(section.includes(`\`${field}\``) && field in finding, field);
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
  const files = ["SKILL.md", "references/request.md", "references/user-request.md"];
  const text = (await Promise.all(files.map((file) => read(`skills/dev-cycle/${file}`)))).join("\n");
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
