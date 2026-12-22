import assert from "node:assert/strict";
import { test } from "node:test";
import { conditionStops } from "../../skills/dev-cycle/scripts/lib/basis.mjs";
import { readPullRequest } from "../../skills/dev-cycle/scripts/lib/read.mjs";
import { collectIssueSnapshot, collectSnapshot } from "../../skills/dev-cycle/scripts/lib/snapshot.mjs";
import { computeIssueStatus } from "../../skills/dev-cycle/scripts/lib/status.mjs";
import { BASE, HEAD, MERGE_BASE, userRequest } from "./fixtures.mjs";

const target = { owner: "example", repo: "project", number: 7 };
const comments = "issues/7/comments";
const reviews = "pulls/7/reviews";
const inline = "pulls/7/comments";
const note = (id) => ({ id, body: "メモ" });

// GitHub with a fresh list for each page request. Different kinds of event
// may share a numeric id. Only the list under test spans several pages.
function github(path, list, author) {
  const routes = {
    "issues/7": { state: "open" },
    "issues/7/timeline": [],
    "pulls/7": { state: "open", user: author, base: { ref: "main" }, head: { ref: "feature", sha: HEAD } },
    "branches/main": { commit: { sha: BASE } },
    [`compare/${BASE}...${HEAD}`]: { merge_base_commit: { sha: MERGE_BASE } },
    "pulls/7/files": [],
    "pulls/7/commits": [],
    [comments]: [note(101)],
    [reviews]: [note(101)],
    [inline]: [note(101)],
  };
  const calls = [];
  const gh = async (args) => {
    if (args[1] === "graphql") return { code: 1, stderr: "unavailable" };
    const [endpoint, query] = args.at(-1).replace("repos/example/project/", "").split("?");
    const page = Number(new URLSearchParams(query).get("page"));
    if (endpoint === path) calls.push(page);
    const value = endpoint === path ? list(calls.length) : routes[endpoint];
    assert.ok(value, endpoint);
    const result = Array.isArray(value) ? value.slice((page - 1) * 100, page * 100) : value;
    return { code: 0, stdout: JSON.stringify(result), stderr: "" };
  };
  return { gh, calls };
}

test("F41 a linked Issue needs no permission lookup for a known bot's question", async () => {
  const body = userRequest("waiting", { workflow_id: "none", head_sha: "sha256:" + "0".repeat(64) });
  const at = "2026-01-01T00:00:00Z";
  async function read(type, push) {
    const user = { login: "someone", type };
    const { gh } = github(comments, () => type ? [{ id: 1, body, user, created_at: at, updated_at: at }] : []);
    let checks = 0;
    const snapshot = await collectIssueSnapshot(async (args) => {
      if (!args.at(-1).endsWith("/collaborators/someone/permission")) return gh(args);
      checks++;
      if (push === 403) return { code: 1, stderr: "HTTP 403" };
      return { code: 0, stdout: JSON.stringify({ user: { permissions: { push } } }) };
    }, target, { includePullRequests: false });
    const status = computeIssueStatus(snapshot);
    return { checks, version: status.target.issue_version, stops: conditionStops({ snapshot, status }) };
  }
  const empty = await read();
  for (const permission of [true, false, 403]) assert.deepEqual(await read("Bot", permission), empty);
  await assert.rejects(read("User", 403), { code: "github" });
  assert.deepEqual((await read("User", true)).stops.reasons, ["user_request_waiting"]);
});

test("F49 bot comments, reviews and inline replies cannot break PR permission checks", async () => {
  const at = "2026-01-01T00:00:00Z";
  async function read(path, type) {
    const { gh } = github(path, () => type === undefined ? [] : [{
      id: 1, body: userRequest("waiting"), user: { login: "someone", type }, created_at: at, submitted_at: at, updated_at: at,
    }], { login: "author", type: "User" });
    const { status, snapshot } = await readPullRequest(async (args) => {
      if (args.at(-1).endsWith("/collaborators/someone/permission")) return { code: 1, stderr: "connection lost" };
      if (args.at(-1).endsWith("/collaborators/author/permission")) {
        return { code: 0, stdout: JSON.stringify({ user: { permissions: { push: true } } }) };
      }
      return gh(args);
    }, target, { home: null });
    assert.deepEqual(snapshot.permissions, { author: true });
    assert.equal(snapshot.events.some((event) => event.author === "someone"), type === "Bot");
    return [status.next, status.request.review_basis];
  }
  for (const path of [comments, reviews, inline]) {
    const control = await read(path);
    assert.equal(control[0], "review");
    assert.deepEqual(await read(path, "Bot"), control);
    await assert.rejects(read(path, "User"), { code: "github" });
    await assert.rejects(read(path, null), { code: "github" });
  }
});

for (const [name, collect, path, kind] of [
  ["PR comments", collectSnapshot, comments, "issue_comment"],
  ["reviews", collectSnapshot, reviews, "pull_review"],
  ["inline comments", collectSnapshot, inline, "review_comment"],
  ["Issue comments", collectIssueSnapshot, comments, "issue_comment"],
]) {
  test(`${name} retain a record shifted to the previous page without a change in total count`, async () => {
    const before = [...Array.from({ length: 100 }, (_, index) => note(index + 1)), { id: 101, body: userRequest("waiting") }];
    const after = [...before.slice(1), note(102)];
    const { gh } = github(path, (read) => read === 1 ? before : after);
    const result = await collect(gh, target);
    const events = result.events.filter((event) => event.kind === kind);
    assert.equal(events.length, after.length);
    assert.equal(events.find((event) => event.rest_id === 101)?.body, userRequest("waiting"));
    assert.deepEqual(events.map((event) => event.rest_id), after.map((event) => event.id));
  });
}

test("a last page made empty by a deletion does not hide the last event", async () => {
  const before = Array.from({ length: 101 }, (_, index) => note(index + 1));
  const { gh } = github(comments, (read) => read === 1 ? before : before.slice(1));
  const result = await collectIssueSnapshot(gh, target);
  assert.equal(result.events.at(-1).rest_id, 101);
});

test("a list that shrinks from 100 to 99 events must still settle", async () => {
  const before = Array.from({ length: 100 }, (_, index) => note(index + 1));
  const after = before.slice(1);
  const stable = github(comments, (read) => read === 1 ? before : after);
  const result = await collectIssueSnapshot(stable.gh, target);
  assert.deepEqual(result.events.map((event) => event.rest_id), after.map((item) => item.id));
  assert.deepEqual(stable.calls, [1, 2, 1, 1]);

  const versions = [before, after, after, after.slice(1)];
  const moving = github(comments, (read) => versions[read - 1]);
  await assert.rejects(collectSnapshot(moving.gh, target), { code: "changed_while_reading" });
});

test("a review changed in place must also settle, even when the ids match", async () => {
  const rest = Array.from({ length: 100 }, (_, index) => note(index + 2));
  const item = { id: 1, submitted_at: "2026-01-01T00:00:00Z", commit_id: HEAD };
  const { gh, calls } = github(reviews, (read) => [{ ...item, state: read === 1 ? "APPROVED" : "DISMISSED" }, ...rest]);
  const result = await collectSnapshot(gh, target);
  const review = result.events.find((event) => event.id === "pull_review:1");
  assert.deepEqual([review.review_state, review.created_at, review.commit_id], ["DISMISSED", item.submitted_at, HEAD]);
  assert.deepEqual(calls, [1, 2, 1, 2, 1, 2]);
});

test("a list that keeps shifting stops after three reads", async () => {
  const { gh, calls } = github(comments, (read) => Array.from({ length: 101 }, (_, index) => note(index + read)));
  await assert.rejects(collectSnapshot(gh, target), { code: "changed_while_reading" });
  assert.deepEqual(calls, [1, 2, 1, 2, 1, 2]);
});

test("missing or repeated event ids cannot establish that all pages were read", async () => {
  const items = Array.from({ length: 100 }, (_, index) => note(index + 1));
  const missing = github(comments, () => [...items, {}]);
  await assert.rejects(collectIssueSnapshot(missing.gh, target), { code: "github" });
  const repeated = github(inline, () => [...items, items.at(-1)]);
  await assert.rejects(collectSnapshot(repeated.gh, target), { code: "changed_while_reading" });
});

test("a short page needs no second read and the page cap still marks a list incomplete", async () => {
  const short = github(comments, () => [note(1)]);
  const result = await collectSnapshot(short.gh, target);
  assert.equal(result.events_truncated, false);
  assert.deepEqual(short.calls, [1]);
  const items = Array.from({ length: 10001 }, (_, index) => note(index + 1));
  const capped = github(reviews, () => items);
  assert.equal((await collectSnapshot(capped.gh, target)).events_truncated, true);
  assert.equal(capped.calls.length, 100);
});
