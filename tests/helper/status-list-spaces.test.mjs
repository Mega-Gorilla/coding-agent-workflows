// A list in a record is split at each comma, and nothing is trimmed: an entry
// after ", " is not valid, and the helper refuses the record (Issue #79).
// That refusal stays, because a helper of an earlier version reads such a
// record from GitHub too. So every template and every rule that asks an agent
// for such a list says that no space follows a comma, and gives an example of
// two entries at least.

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { parseMarkers } from "../../skills/dev-cycle/scripts/lib/markers.mjs";
import { parseRequest } from "../../skills/dev-cycle/scripts/lib/request.mjs";
import { HEAD, MERGE_BASE, checkRequest, cleanup, consistency, followup, review, userRequest, userResult } from "./fixtures.mjs";

const read = async (path) => (await readFile(new URL(`../../${path}`, import.meta.url), "utf8")).replace(/\r\n/g, "\n");

const RULE = "カンマで区切った一覧（カンマの後に空白を入れない）";
const NO_SPACE = "no space after a comma";

// The lines of the templates that ask for a list, by the field they fill.
async function templateLines() {
  const lines = [];
  for (const path of ["skills/dev-cycle/references/request.md", "skills/dev-cycle/references/user-request.md"]) {
    for (const found of (await read(path)).split("\n")) {
      const match = /^(finding_statuses|checks): <(.*)>$/.exec(found);
      if (match) {
        lines.push({ path, field: match[1], text: match[2] });
      }
    }
  }
  return lines;
}

// The example a template line gives, such as "F1=open,F2=resolved".
const example = (text) => /^(\S+) のような、/.exec(text)?.[1];

// The same list as an agent might write it, with a space after each comma.
const spaced = (list) => list.split(",").join(", ");

test("every template that asks for a list says that no space follows a comma, with two entries at least", async () => {
  const lines = await templateLines();
  // The code review, the consistency check, and the two records of a check of the user.
  assert.deepEqual(lines.map(({ field }) => field), ["finding_statuses", "finding_statuses", "checks", "checks"]);
  for (const { path, text } of lines) {
    assert.ok(text.includes(RULE), `${path}: ${text}`);
    const list = example(text);
    assert.ok(list, `${path}: ${text}`);
    assert.ok(!list.includes(" "), list);
    assert.ok(list.split(",").length >= 2, list);
  }
});

test("the examples of the templates are records the helper accepts, and the same lists with spaces are refused", async () => {
  const [code, check, waiting, answered] = (await templateLines()).map(({ text }) => example(text));
  const records = [
    [review("changes_requested", code), "finding_statuses"],
    [consistency("changes_requested", { finding_statuses: check }), "finding_statuses"],
    [checkRequest(waiting), "checks"],
    [userResult("verification", { checks: answered, verified_sha: HEAD }), "checks"],
  ];
  for (const [record, field] of records) {
    const [found] = parseMarkers(record);
    assert.equal(found.valid, true, `${record}: ${found.errors}`);
    const list = found.data[field];
    const [refused] = parseMarkers(record.replace(`${field}: ${list}`, `${field}: ${spaced(list)}`));
    assert.equal(refused.valid, false, record);
    const second = ` ${list.split(",")[1]}`;
    assert.ok(refused.errors.some((error) => error.includes(`${field} has an invalid entry "${second}"`)), refused.errors.join("; "));
  }
});

test("every other list an agent writes is refused with a space, and its rule says so", async () => {
  // Lists that Claude writes, whose rules are in English.
  const request = await read("skills/dev-cycle/references/request.md");
  assert.ok(request.includes(`\`carried_findings: <ID in this request>=<event>/<ID there>\`, separated by commas with ${NO_SPACE}, such as \`carried_findings: F7=issue_comment:123/F2,F8=issue_comment:123/F3\``));
  const userRequestText = await read("skills/dev-cycle/references/user-request.md");
  assert.ok(userRequestText.includes(`| \`items\` | The findings that wait for it, separated by commas with ${NO_SPACE}, such as \`F2,F4\`, or \`none\`.`));
  const cleanupText = await read("skills/pr-cleanup/references/cleanup.md");
  assert.ok(cleanupText.includes(`- \`cleanup_items\`: comma-separated \`Cx=outcome\` entries with ${NO_SPACE} and no duplicate IDs`));
  for (const skill of ["pr-review", "pr-followup", "pr-cleanup"]) {
    const protocol = await read(`skills/${skill}/references/protocol.md`);
    assert.ok(protocol.includes(`- \`finding_statuses\`: \`none\` or comma-separated \`Fx=open|resolved\` entries with ${NO_SPACE} and no duplicate IDs.`), skill);
    assert.ok(protocol.includes(`- \`finding_statuses\`: comma-separated \`Fx=<finding value>\` entries with ${NO_SPACE} and no duplicate IDs, or \`none\` only when`), skill);
  }

  // The helper refuses each of them with a space after a comma.
  const header = (carried) => `<!-- coding-agent-request:v1\nkind: code\nhead_sha: ${HEAD}\nmerge_base_sha: ${MERGE_BASE}\nprevious_review: none\nworkflow_id: new\nresponds_to: none\noutside_decision: none\ncarried_findings: ${carried}\n-->\n\n# コードレビューの依頼\n`;
  assert.equal(parseRequest(header("F7=issue_comment:123/F2,F8=issue_comment:123/F3")).carried.length, 2);
  assert.throws(() => parseRequest(header("F7=issue_comment:123/F2, F8=issue_comment:123/F3")), /carried_findings must be none or a list/);
  for (const [good, bad] of [
    [userRequest("waiting", { items: "F2,F4" }), userRequest("waiting", { items: "F2, F4" })],
    [cleanup("cleaned", { cleanup_items: "C1=cleaned,C2=kept_intended" }), cleanup("cleaned", { cleanup_items: "C1=cleaned, C2=kept_intended" })],
    [followup("partially_applied", "F1=applied,F2=not_applied"), followup("partially_applied", "F1=applied, F2=not_applied")],
  ]) {
    assert.equal(parseMarkers(good)[0].valid, true, good);
    assert.equal(parseMarkers(bad)[0].valid, false, bad);
  }
});
