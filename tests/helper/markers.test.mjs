import assert from "node:assert/strict";
import { test } from "node:test";
import { parseMarkers, withoutFences } from "../../skills/dev-cycle/scripts/lib/markers.mjs";
import { HEAD, OLD, WF, cleanup, marker, review, userRequest } from "./fixtures.mjs";

test("reads a valid review record surrounded by prose", () => {
  // Earlier comments end with a name of the role instead of the agent.
  for (const signature of ["Reviewer: Codex (model-x.1, reasoning effort: xhigh)", "by.Spock"]) {
    const [found, ...rest] = parseMarkers(`## Review\n\ntext\n\n${review("approved")}\n\n${signature}\n`);
    assert.equal(rest.length, 0);
    assert.equal(found.type, "review");
    assert.equal(found.valid, true);
    assert.equal(found.data.head_sha, HEAD);
    assert.equal(found.data.workflow_id, WF);
  }
});

test("accepts CRLF line endings", () => {
  const [found] = parseMarkers(review("changes_requested", "F1=open").replace(/\n/g, "\r\n"));
  assert.equal(found.valid, true);
});

test("ignores a record quoted inside a fenced code block", () => {
  assert.equal(parseMarkers(`Example:\n\n\`\`\`html\n${review("approved")}\n\`\`\`\n`).length, 0);
  assert.equal(parseMarkers(`~~~\n${review("approved")}\n~~~\n`).length, 0);
});

test("reads a record that follows a closed code block", () => {
  const found = parseMarkers(`\`\`\`\ncode\n\`\`\`\n\n${review("approved")}\n`);
  assert.equal(found.length, 1);
  assert.equal(found[0].valid, true);
});

test("reports every record when a comment holds more than one", () => {
  assert.equal(parseMarkers(`${review("approved")}\n\n${cleanup("clean")}\n`).length, 2);
});

test("rejects a short SHA, an unknown field, a repeated field, and a missing field", () => {
  const short = parseMarkers(review("approved", "none", { head_sha: "abc1234" }))[0];
  assert.equal(short.valid, false);
  const unknown = parseMarkers(review("approved", "none", { extra: "x" }))[0];
  assert.equal(unknown.valid, false);
  const repeated = parseMarkers(review("approved").replace("-->", "decision: approved\n-->"))[0];
  assert.equal(repeated.valid, false);
  const missing = parseMarkers(marker("review", { workflow_id: WF, decision: "approved" }))[0];
  assert.equal(missing.valid, false);
  assert.ok(missing.errors.some((error) => error.includes("head_sha")));
});

test("applies the decision rules of the review record", () => {
  assert.equal(parseMarkers(review("approved", "F1=open"))[0].valid, false);
  assert.equal(parseMarkers(review("changes_requested", "F1=resolved"))[0].valid, false);
  assert.equal(parseMarkers(review("commented", "F1=open"))[0].valid, false);
  assert.equal(parseMarkers(review("approved", "F1=resolved,F2=resolved"))[0].valid, true);
  assert.equal(parseMarkers(review("changes_requested", "F1=open,F1=open"))[0].valid, false);
});

test("marks an unknown version or type as not known", () => {
  const version = parseMarkers(review("approved").replace(":v1", ":v2"))[0];
  assert.equal(version.known, false);
  const type = parseMarkers(marker("mystery", { a: "b" }))[0];
  assert.equal(type.known, false);
});

test("requires the same SHA before and after for a clean cleanup", () => {
  assert.equal(parseMarkers(cleanup("clean"))[0].valid, true);
  assert.equal(parseMarkers(cleanup("clean", { before_head_sha: OLD }))[0].valid, false);
  assert.equal(parseMarkers(cleanup("cleaned", { before_head_sha: OLD, cleanup_items: "C1=cleaned" }))[0].valid, true);
});

test("reads the user-request record", () => {
  const found = parseMarkers(userRequest("waiting", { items: "F9" }))[0];
  assert.equal(found.valid, true);
  assert.equal(parseMarkers(userRequest("maybe"))[0].valid, false);
});

test("does not read a record that is not closed before another comment", () => {
  const broken = `<!-- coding-agent-review:v1\nworkflow_id: ${WF}\n<!-- other -->\n-->`;
  assert.ok(parseMarkers(broken).every((found) => !found.valid));
});

test("reads the link record of a pull request and the plan record of an Issue", () => {
  const [link] = parseMarkers(`- 実装対象: #45\n\n${marker("issue-link", { issue: 45, scope: "partial" })}`);
  assert.equal(link.type, "issue-link");
  assert.equal(link.valid, true);
  assert.deepEqual(link.data, { issue: "45", scope: "partial" });
  for (const scope of ["full", "partial", "plan"]) {
    assert.equal(parseMarkers(marker("issue-link", { issue: 1, scope }))[0].valid, true, scope);
  }
  for (const fields of [{ issue: 0, scope: "full" }, { issue: "#45", scope: "full" }, { issue: 45, scope: "done" }, { issue: 45 }, { scope: "full" }]) {
    assert.equal(parseMarkers(marker("issue-link", fields))[0].valid, false, JSON.stringify(fields));
  }
  for (const route of ["plan", "split"]) {
    assert.equal(parseMarkers(marker("issue-plan", { route }))[0].valid, true, route);
  }
  assert.equal(parseMarkers(marker("issue-plan", { route: "direct" }))[0].valid, false);
  // A request on an Issue names a version of the Issue in place of a head.
  assert.equal(parseMarkers(userRequest("waiting", { head_sha: `sha256:${"a".repeat(64)}` }))[0].valid, true);
});

// Where a code block starts and ends in list items and quotes. A record
// starts at the left margin, so each case asks, of its lines at the left
// margin that are named L0, L1, ..., which ones GitHub shows as code.
//
// The answers were taken from GitHub on 2026-12-15: each body was rendered
// by the Markdown endpoint of the REST API in the mode "gfm", and a line
// counts as code when it came back inside a "pre" element. This test calls
// nothing: it keeps the reading equal to what GitHub returned then.
const SHOWN_AS_CODE = [
  ["a line that goes on with the paragraph of an item stays in it", ["- 項目","続きの行","  ~~~","L0","~~~","L1","~~~"], ["L1"]],
  ["the same in a quote", ["> 引用","続きの行","> ~~~","L0","~~~","L1","~~~"], ["L1"]],
  ["a heading goes on with no paragraph", ["- 項目","# 見出し","  ~~~","L0","  ~~~","L1"], ["L0"]],
  ["an item of its marker alone", ["-","  ~~~","L0","~~~","L1","~~~"], ["L1"]],
  ["which an empty line right after it ends", ["-","","  ~~~","L0","  ~~~","L1"], ["L0"]],
  ["and which is text under a paragraph", ["段落","-","  ~~~","L0","  ~~~","L1"], ["L0"]],
  ["but an item after a heading made by a line of =", ["段落","===","*","  ~~~","L0","~~~","L1","~~~"], ["L1"]],
  ["a thematic break is no item", ["- - -","","  ~~~","L0","  ~~~","L1"], ["L0"]],
  ["nor is one of asterisks", ["* * *","","  ~~~","L0","  ~~~","L1"], ["L0"]],
  ["a number other than 1 in a paragraph is text", ["段落","2. 続き","","   ~~~","L0","   ~~~","L1"], ["L0"]],
  ["1. starts an item there", ["段落","1. 項目","","   ~~~","L0","~~~","L1","~~~"], ["L1"]],
  ["and any number after an empty line", ["段落","","2. 項目","","   ~~~","L0","~~~","L1","~~~"], ["L1"]],
  ["a closing line indented further in an item", ["1. 項目","続き","      ~~~","L0","- - -","~~~~","L1"], ["L1"]],
  ["a block on a later line of an item", ["- 実行例","","  ~~~js","  example()","    ~~~","","~~~","L0","~~~","L1"], ["L0"]],
  ["a block where an item starts", ["- ~~~js","  example()","  ~~~","","~~~","L0","~~~","L1"], ["L0"]],
  ["an item in an item", ["- a","  - b","","    ~~~","    example()","       ~~~","","~~~","L0","~~~","L1"], ["L0"]],
  ["an item in a quote", ["> - 実行例",">",">   ~~~",">   example()",">     ~~~","","~~~","L0","~~~","L1"], ["L0"]],
  ["a code span of three backticks opens nothing", ["```html``` と書きます。","","```","L0","```","L1"], ["L0"]],
  ["an item wider than its marker", ["-   広い","","    ~~~","L0","~~~","L1","~~~"], ["L1"]],
  ["four spaces after text go on with it", ["- 項目","    続き","L0","  ~~~","L1","~~~","L2","~~~"], ["L2"]],
];

test("code blocks in list items and quotes start and end where GitHub shows them", () => {
  for (const [name, lines, code] of SHOWN_AS_CODE) {
    const kept = withoutFences(lines.join("\n")).split("\n");
    assert.equal(kept.length, lines.length, name);
    assert.deepEqual(lines.filter((line, index) => /^L[0-9]+$/.test(line) && kept[index] === ""), code, name);
    // A record in place of such a line is an example, or a record, the same way.
    for (const [index, line] of lines.entries()) {
      if (/^L[0-9]+$/.test(line)) {
        const body = lines.map((other, at) => (at === index ? cleanup("clean") : other)).join("\n");
        assert.deepEqual(parseMarkers(body).map((found) => found.type), code.includes(line) ? [] : ["cleanup"], `${name}: ${line}`);
      }
    }
  }
});
