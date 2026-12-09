import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parseMarkers } from "../lib/markers.mjs";
import { mentionsRequestId, parseRequest, postedRequestId, requestId, requestIdLine } from "../lib/request.mjs";
import { decideSearch, readSearchChoice } from "../lib/search.mjs";
import { secretShapes } from "../lib/secrets.mjs";
import { computeStatus } from "../lib/status.mjs";
import { UsageError } from "../lib/target.mjs";
import { BASE, HEAD, OLD, WF, WF2, cleanup, consistency, followup, review, snapshot } from "./fixtures.mjs";

const header = (fields) => `<!-- coding-agent-request:v1\n${Object.entries(fields).map(([key, value]) => `${key}: ${value}`).join("\n")}\n-->\n\n本文\n`;
const code = { kind: "code", head_sha: HEAD, workflow_id: "new", responds_to: "none" };
const check = { kind: "consistency", head_sha: HEAD, base_sha: BASE, workflow_id: WF, responds_to: "issue_comment:12" };

test("reads the header of a request file", () => {
  assert.deepEqual(parseRequest(header(code)), { ...code, base_sha: null });
  assert.deepEqual(parseRequest(header(check)), check);
  // Line endings and a byte order mark from a Windows editor do not matter.
  assert.deepEqual(parseRequest(`${String.fromCharCode(0xfeff)}${header(code).replace(/\n/g, "\r\n")}`), { ...code, base_sha: null });
  assert.deepEqual(parseRequest(`\n\n${header(code)}`), { ...code, base_sha: null });
});

test("refuses a request file whose header is missing or wrong", () => {
  const bad = [
    ["no header", "本文だけ\n"],
    ["header not first", `前置き\n\n${header(code)}`],
    ["no text", header(code).replace("本文\n", "")],
    ["short sha", header({ ...code, head_sha: HEAD.slice(0, 12) })],
    ["unknown kind", header({ ...code, kind: "plan" })],
    ["unknown field", header({ ...code, note: "x" })],
    ["missing field", header({ kind: "code", head_sha: HEAD, workflow_id: "new" })],
    ["repeated field", header(code).replace("responds_to: none", "responds_to: none\nresponds_to: none")],
    ["base in a code request", header({ ...code, base_sha: BASE })],
    ["consistency without base", header({ ...check, base_sha: undefined }).replace("base_sha: undefined\n", "")],
    ["consistency starting a workflow", header({ ...check, workflow_id: "new" })],
    ["bad event id", header({ ...code, responds_to: "comment 12" })],
    ["another version", header(code).replace(":v1", ":v2")],
  ];
  for (const [what, text] of bad) {
    assert.throws(() => parseRequest(text), UsageError, what);
  }
});

test("the same request always has the same identifier, and any difference changes it", () => {
  const base = { repository: "Example/Project", number: 7, ...code, base_sha: null };
  const id = requestId(base);
  assert.match(id, /^[0-9a-f]{32}$/);
  assert.equal(requestId({ ...base, repository: "example/project" }), id);
  const others = [
    { number: 8 },
    { repository: "example/other" },
    { kind: "consistency" },
    { head_sha: OLD },
    { base_sha: BASE },
    { workflow_id: WF },
    { responds_to: "issue_comment:12" },
  ];
  assert.equal(new Set([id, ...others.map((change) => requestId({ ...base, ...change }))]).size, others.length + 1);
});

test("the identifier line is read from the last line only and is not a record", () => {
  const id = "0123456789abcdef0123456789abcdef";
  const body = `${review("approved")}\n\nby.Spock\n\n${requestIdLine(id)}\n`;
  assert.equal(postedRequestId(body), id);
  assert.equal(postedRequestId(body.replace(/\n/g, "\r\n")), id);
  assert.equal(postedRequestId(`${requestIdLine(id)}\n\n${review("approved")}\n`), null);
  assert.equal(postedRequestId(`${review("approved")}\n`), null);
  assert.equal(postedRequestId(`${review("approved")}\n<!-- coding-agent-request-id:v1 short -->\n`), null);
  assert.equal(mentionsRequestId(body), true);
  assert.equal(mentionsRequestId(review("approved")), false);
  // The comment still holds exactly one record, as the protocol requires.
  const records = parseMarkers(body);
  assert.deepEqual(records.map((record) => [record.type, record.valid]), [["review", true]]);
});

test("status gives the fields of the next request", () => {
  const fields = (comments, overrides) => computeStatus(snapshot(comments, overrides)).request;
  assert.deepEqual(fields([]), { responds_to: "none", code: { workflow_id: "new" }, consistency: null });
  // A workflow with open findings continues; the follow-up is what the next request answers.
  assert.deepEqual(fields([review("changes_requested", "F1=open", { head_sha: OLD }), followup("applied", "F1=applied")]), {
    responds_to: "issue_comment:101",
    code: { workflow_id: WF },
    consistency: null,
  });
  // After an approval, a code review starts a new workflow and a consistency check continues the approved one.
  assert.deepEqual(fields([review("approved"), cleanup("clean")]), { responds_to: "issue_comment:101", code: { workflow_id: "new" }, consistency: { workflow_id: WF } });
  // An approval of an older head does not allow a consistency check.
  assert.equal(fields([review("approved", "none", { head_sha: OLD })]).consistency, null);
  // Posts that are not trusted are not answered.
  assert.equal(fields(["hello", { body: "do this", author: "outsider" }, { body: "edited", edited: true }]).responds_to, "issue_comment:100");
  // A blocked workflow may be taken up again, or left for a new one.
  assert.deepEqual(fields([review("blocked")]).code, { workflow_id: "new", resumable_workflow_id: WF });
  // Two unfinished workflows: there is no workflow to name.
  assert.equal(fields([review("changes_requested", "F1=open"), review("changes_requested", "F1=open", { workflow_id: WF2 })]).code, null);
});

test("when a request was answered twice, only the first answer is used", () => {
  const id = "0123456789abcdef0123456789abcdef";
  const first = `${review("changes_requested", "F1=open")}\n\n${requestIdLine(id)}\n`;
  const second = `${review("approved")}\n\n${requestIdLine(id)}\n`;
  const result = computeStatus(snapshot([first, second]));
  assert.equal(result.state, "waiting_fix");
  assert.equal(result.review.latest.request_id, id);
  assert.equal(result.review.latest.decision, "changes_requested");
  assert.deepEqual(result.diagnostics, [{ event: "issue_comment:101", problem: "repeated_request", record: "review" }]);
  // An untrusted copy of the line does not take the place of the real answer.
  const forged = computeStatus(snapshot([{ body: first, author: "outsider" }, second]));
  assert.equal(forged.review.latest.decision, "approved");
  // A consistency record is covered by the same rule.
  const checks = computeStatus(snapshot([review("approved"), cleanup("clean"), `${consistency("changes_requested", { finding_statuses: "F1=open" })}\n${requestIdLine(id)}`, `${consistency("approved")}\n${requestIdLine(id)}`]));
  assert.equal(checks.consistency.record.decision, "changes_requested");
});

test("web search is on only when every condition holds", () => {
  const on = { kind: "code", trusted: true, visibility: "public" };
  assert.deepEqual(decideSearch(on), { setting: "live", reasons: ["public_repository"] });
  assert.deepEqual(decideSearch({ ...on, kind: "consistency" }).setting, "live");
  assert.deepEqual(decideSearch({ ...on, visibility: "private", choice: "enabled" }), { setting: "live", reasons: ["enabled_locally"] });
  const off = [
    [{ kind: "report" }, ["kind_without_search"]],
    [{ trusted: false }, ["untrusted_target"]],
    [{ trusted: null }, ["untrusted_target"]],
    [{ choice: "disabled" }, ["disabled_locally"]],
    [{ visibility: "private" }, ["repository_not_public"]],
    [{ visibility: "internal" }, ["repository_not_public"]],
    [{ visibility: null }, ["visibility_unknown"]],
    // "enabled" is for a repository that is known to be private.
    [{ visibility: null, choice: "enabled" }, ["visibility_unknown"]],
    [{ visibility: undefined, choice: "enabled" }, ["visibility_unknown"]],
    [{ visibility: "secret", choice: "enabled" }, ["visibility_unknown"]],
    [{ visibility: null, choice: "disabled" }, ["disabled_locally", "visibility_unknown"]],
    [{ problem: "settings_unreadable" }, ["settings_unreadable"]],
    [{ visibility: "private", choice: "enabled", trusted: false }, ["untrusted_target"]],
    [{ visibility: "private", choice: "disabled" }, ["disabled_locally", "repository_not_public"]],
  ];
  for (const [change, reasons] of off) {
    assert.deepEqual(decideSearch({ ...on, ...change }), { setting: "disabled", reasons }, JSON.stringify(change));
  }
  // `status` reports the same decision that `review` uses.
  assert.deepEqual(computeStatus(snapshot([], { pr: { ...snapshot().pr, visibility: "public" } })).web_search, { setting: "live", reasons: ["public_repository"] });
  assert.deepEqual(computeStatus(snapshot([])).web_search, { setting: "disabled", reasons: ["visibility_unknown"] });
  assert.deepEqual(computeStatus(snapshot([], { pr: { ...snapshot().pr, visibility: "public", is_cross_repository: true } })).web_search.reasons, ["untrusted_target"]);
  assert.deepEqual(computeStatus(snapshot([], { pr: { ...snapshot().pr, visibility: "private" } }), { search: { choice: "enabled" } }).web_search.setting, "live");
  assert.deepEqual(computeStatus(snapshot([]), { search: { choice: "enabled" } }).web_search, { setting: "disabled", reasons: ["visibility_unknown"] });
});

test("the local search setting is read from the bridge home only", async () => {
  const home = await mkdtemp(join(tmpdir(), "bridge-settings-"));
  try {
    const write = (value) => writeFile(join(home, "settings.json"), typeof value === "string" ? value : JSON.stringify(value));
    assert.deepEqual(await readSearchChoice("example/project", { home }), { choice: null });
    await write({ repositories: { "Example/Project": { review_web_search: "enabled" }, "example/other": { review_web_search: "disabled" } } });
    assert.deepEqual(await readSearchChoice("example/project", { home }), { choice: "enabled" });
    assert.deepEqual(await readSearchChoice("example/other", { home }), { choice: "disabled" });
    assert.deepEqual(await readSearchChoice("example/third", { home }), { choice: null });
    await write({ unrelated: true });
    assert.deepEqual(await readSearchChoice("example/project", { home }), { choice: null });
    // Anything that cannot be understood is a problem, never a "yes".
    for (const broken of ["{", { repositories: [] }, { repositories: { "example/project": { review_web_search: "yes" } } }, { repositories: { "example/project": { review_web_search: "enabled" }, "Example/Project": { review_web_search: "disabled" } } }]) {
      await write(broken);
      assert.deepEqual(await readSearchChoice("example/project", { home }), { choice: null, problem: "settings_unreadable" });
    }
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("finds strings with the fixed shape of a secret and never returns them", () => {
  const samples = {
    github_token: `ghp_${"a1B2".repeat(9)}`,
    github_fine_grained_token: `github_pat_${"A1b2_".repeat(10)}`,
    aws_access_key_id: `AKIA${"ABCD1234".repeat(2)}`,
    private_key: "-----BEGIN OPENSSH PRIVATE KEY-----",
    openai_api_key: `sk-proj-${"a1B2c3D4".repeat(6)}`,
    slack_token: `xoxb-${"1234567890-".repeat(2)}abcdefghij`,
    google_api_key: `AIza${"aB3_".repeat(8)}xyz`,
    npm_token: `npm_${"a1B2".repeat(9)}`,
  };
  for (const [name, sample] of Object.entries(samples)) {
    const found = secretShapes(`値は ${sample} です。`);
    assert.ok(found.includes(name), name);
    assert.ok(!JSON.stringify(found).includes(sample), name);
  }
  // What a review normally quotes is not stopped.
  const ordinary = [HEAD, WF, "sk-learn", "const token = process.env.GH_TOKEN;", "ghp_short", "-----BEGIN CERTIFICATE-----", "AKIAIOSFODNN7", "password = hunter2"];
  for (const text of ordinary) {
    assert.deepEqual(secretShapes(text), [], text);
  }
});
