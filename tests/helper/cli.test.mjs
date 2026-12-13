import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { main, PROJECT_CHAT_SCHEMA, projectChat, status } from "../../skills/dev-cycle/scripts/bridge.mjs";
import { isProjectChat, isRevision, noteAsking, readProjectChat, readProjectChatId, RegistryError, removeProjectChat, whyNotToAsk, writeProjectChat } from "../../skills/dev-cycle/scripts/lib/registry.mjs";
import { parseTarget, UsageError } from "../../skills/dev-cycle/scripts/lib/target.mjs";
import { BASE, BASE2, HEAD, MERGE_BASE, NEWER, OLD, WF2, cleanup, consistency, review } from "./fixtures.mjs";

const REPO = "repos/example/project";
const user = (login, type = "User") => ({ login, type });
const comment = (id, body, extra = {}) => ({
  id,
  node_id: `IC_${id}`,
  user: user("maintainer"),
  created_at: `2026-01-01T00:00:${String(id % 60).padStart(2, "0")}Z`,
  updated_at: `2026-01-01T00:00:${String(id % 60).padStart(2, "0")}Z`,
  body,
  ...extra,
});

// A stand-in for `gh` that answers from a table and records every call. A
// table entry may be a function of how many times its path has been read, so
// that a test can move the head or the base branch during a read.
function fakeGh(routes, { graphql = "ok", calls = [] } = {}) {
  const reads = new Map();
  const gh = async (args, { input } = {}) => {
    calls.push(args.join(" "));
    if (args[0] === "repo") {
      return { code: 0, stdout: "example/project\n", stderr: "" };
    }
    if (args[1] === "graphql") {
      if (graphql !== "ok") {
        return { code: 1, stdout: "", stderr: "gh: Bad credentials (HTTP 401)" };
      }
      const ids = JSON.parse(input).variables.ids;
      const nodes = ids.map((id) => ({ id, lastEditedAt: routes.edited?.includes(id) ? "2026-01-02T00:00:00Z" : null }));
      return { code: 0, stdout: JSON.stringify({ data: { nodes } }), stderr: "" };
    }
    const [path, query = ""] = args.at(-1).split("?");
    reads.set(path, (reads.get(path) ?? 0) + 1);
    const value = (typeof routes[path] === "function" ? routes[path](reads.get(path)) : routes[path]) ?? routes.fallback?.(path);
    if (value === undefined) {
      return { code: 1, stdout: "{}", stderr: "gh: Not Found (HTTP 404)" };
    }
    if (typeof value === "number") {
      return { code: 1, stdout: "{}", stderr: `gh: error (HTTP ${value})` };
    }
    if (Array.isArray(value)) {
      const page = Number(/(?:^|&)page=(\d+)/.exec(query)?.[1] ?? 1);
      return { code: 0, stdout: JSON.stringify(value.slice((page - 1) * 100, page * 100)), stderr: "" };
    }
    return { code: 0, stdout: JSON.stringify(value), stderr: "" };
  };
  gh.calls = calls;
  return gh;
}

function routes(comments = [], extra = {}) {
  return {
    [`${REPO}/issues/7`]: { pull_request: {}, html_url: "https://github.com/example/project/pull/7", state: "open" },
    [`${REPO}/pulls/7`]: {
      html_url: "https://github.com/example/project/pull/7",
      state: "open",
      merged: false,
      draft: false,
      changed_files: 1,
      user: user("maintainer"),
      base: { ref: "release/1.x", repo: { full_name: "example/project" } },
      head: { ref: "feature", sha: HEAD, repo: { full_name: "example/project" } },
    },
    [`${REPO}/branches/release%2F1.x`]: { commit: { sha: BASE } },
    [`${REPO}/pulls/7/files`]: [{ filename: "src/app.js" }],
    [`${REPO}/issues/7/comments`]: comments,
    [`${REPO}/pulls/7/reviews`]: [],
    [`${REPO}/pulls/7/comments`]: [],
    [`${REPO}/collaborators/maintainer/permission`]: { permission: "admin", user: { permissions: { push: true } } },
    // The merge base of a tip of the base branch and the head, whichever
    // they are. A comparison with a commit of the cleanup is left to each test.
    fallback: (path) => {
      const compared = /\/compare\/([0-9a-f]{40})\.\.\.[0-9a-f]{40}$/.exec(path);
      return compared && ![NEWER, OLD].includes(compared[1]) ? { status: "diverged", merge_base_commit: { sha: MERGE_BASE } } : undefined;
    },
    ...extra,
  };
}

const noChat = async () => ({ registered: false });
const run = (gh, target = "7") => status(gh, { target: parseTarget(target), repository: null }, { projectChat: noChat });

test("accepts the documented target forms and rejects others", () => {
  assert.deepEqual(parseTarget("32"), { number: 32 });
  assert.deepEqual(parseTarget("#32"), { number: 32 });
  assert.deepEqual(parseTarget("example/project#32"), { owner: "example", repo: "project", number: 32 });
  assert.deepEqual(parseTarget("https://github.com/example/project/pull/32#issuecomment-1"), { owner: "example", repo: "project", number: 32 });
  assert.deepEqual(parseTarget("https://github.com/example/project/issues/5"), { owner: "example", repo: "project", number: 5 });
  for (const bad of ["", "0", "abc", "example/project", "a/b/c#1", "example/pro ject#1", "$(id)#1", "https://example.com/a/b/pull/1", "-1"]) {
    assert.throws(() => parseTarget(bad), UsageError, bad);
  }
});

test("reads the records and reports the state", async () => {
  const gh = fakeGh(routes([comment(1, review("approved"))]));
  const result = await run(gh);
  assert.equal(result.state, "approved_waiting_cleanup");
  assert.equal(result.target.repository, "example/project");
  assert.equal(result.target.base_sha, BASE);
  assert.equal(result.project_chat.registered, false);
  assert.equal("needs" in result, false);
});

test("only reads: every call is a GET or the edit lookup", async () => {
  const gh = fakeGh(routes([comment(1, review("approved"))]));
  await run(gh);
  for (const call of gh.calls) {
    assert.ok(/^(repo view |api -H |api graphql --input -$)/.test(call), call);
    assert.ok(!/(-X|--method|-f |-F |--field)/.test(call), call);
  }
});

test("reads every page of a long comment list", async () => {
  const many = Array.from({ length: 150 }, (_, index) => comment(1000 + index, `note ${index}`));
  many.push(comment(2000, review("approved"), { created_at: "2026-02-01T00:00:00Z", updated_at: "2026-02-01T00:00:00Z" }));
  const result = await run(fakeGh(routes(many)));
  assert.equal(result.events.length, 151);
  assert.equal(result.review.latest.event, "issue_comment:2000");
});

test("an edited comment is found through the edit lookup, and through timestamps when the lookup fails", async () => {
  const edited = await run(fakeGh({ ...routes([comment(1, review("approved"))]), edited: ["IC_1"] }));
  assert.equal(edited.state, "waiting_review");
  assert.deepEqual(edited.events[0].reasons, ["edited"]);
  const changed = comment(1, review("approved"), { updated_at: "2026-03-01T00:00:00Z" });
  const fallback = await run(fakeGh(routes([changed]), { graphql: "down" }));
  assert.equal(fallback.state, "waiting_review");
  assert.ok(fallback.diagnostics.some((item) => item.problem === "edit_status_from_rest_timestamps"));
  const untouched = await run(fakeGh(routes([comment(1, review("approved"))]), { graphql: "down" }));
  assert.equal(untouched.state, "approved_waiting_cleanup");
});

test("an author who is not a collaborator, or whose permission cannot be read, is not trusted", async () => {
  const outsider = comment(1, review("approved"), { user: user("outsider") });
  const missing = await run(fakeGh(routes([outsider])));
  assert.deepEqual(missing.events[0].reasons, ["no_push_permission"]);
  const forbidden = await run(fakeGh(routes([outsider], { [`${REPO}/collaborators/outsider/permission`]: 403 })));
  assert.deepEqual(forbidden.events[0].reasons, ["permission_unverified"]);
  const bot = comment(1, review("approved"), { user: user("helper[bot]", "Bot") });
  const botResult = await run(fakeGh(routes([bot], { [`${REPO}/collaborators/helper%5Bbot%5D/permission`]: { user: { permissions: { push: true } } } })));
  assert.deepEqual(botResult.events[0].reasons, ["bot"]);
});

test("checks that a cleanup commit is still in the history of the head", async () => {
  const comments = [
    comment(1, review("approved", "none", { head_sha: OLD })),
    comment(2, cleanup("cleaned", { before_head_sha: OLD, after_head_sha: NEWER, cleanup_items: "C1=cleaned" })),
    comment(3, review("approved", "none", { workflow_id: WF2 })),
  ];
  const inHistory = await run(fakeGh(routes(comments, { [`${REPO}/compare/${NEWER}...${HEAD}`]: { status: "ahead" } })));
  assert.equal(inHistory.state, "waiting_consistency");
  const rewritten = await run(fakeGh(routes(comments, { [`${REPO}/compare/${NEWER}...${HEAD}`]: { status: "diverged" } })));
  assert.equal(rewritten.state, "approved_waiting_cleanup");
  assert.equal(rewritten.cleanup.reason, "not_in_current_history");
  const unknown = await run(fakeGh(routes(comments)));
  assert.equal(unknown.cleanup.reason, "history_unverified");
});

const settled = [comment(1, review("approved")), comment(2, cleanup("clean")), comment(3, consistency("approved"))];
const branch = `${REPO}/branches/release%2F1.x`;
const tip = (sha) => ({ commit: { sha } });

test("a base branch that moves during the read is not answered with the older base", async () => {
  assert.equal((await run(fakeGh(routes(settled)))).state, "ready");
  // The first read of the branch sees the older tip; every later read sees the new one.
  const result = await run(fakeGh(routes(settled, { [branch]: (count) => tip(count === 1 ? BASE : BASE2) })));
  assert.equal(result.state, "waiting_consistency");
  assert.deepEqual(result.state_reasons, ["base_advanced"]);
  assert.equal(result.target.base_sha, BASE2);
});

test("a head that moves during the read is not answered with the older head", async () => {
  const table = routes(settled);
  const pull = table[`${REPO}/pulls/7`];
  table[`${REPO}/pulls/7`] = (count) => ({ ...pull, head: { ...pull.head, sha: count === 1 ? HEAD : NEWER } });
  const result = await run(fakeGh(table));
  assert.equal(result.target.head_sha, NEWER);
  assert.equal(result.state, "waiting_review");
});

test("versions that keep moving give an error instead of an answer", async () => {
  const moving = { [branch]: (count) => tip(String(count % 10).repeat(40)) };
  await assert.rejects(run(fakeGh(routes(settled, moving))), { code: "changed_while_reading" });
  const printed = [];
  const code = await main(["status", "example/project#7"], { gh: fakeGh(routes(settled, moving)), write: (text) => printed.push(JSON.parse(text)) });
  assert.equal(code, 1);
  assert.equal(printed[0].error.code, "changed_while_reading");
});

test("the file list is complete only when it has as many entries as the pull request changed", async () => {
  const approved = [comment(1, review("approved"))];
  const documents = (count) => Array.from({ length: count }, (_, index) => ({ filename: `docs/page-${index}.md` }));
  const table = (count, changed) => {
    const all = routes(approved, { [`${REPO}/pulls/7/files`]: documents(count) });
    all[`${REPO}/pulls/7`].changed_files = changed;
    return all;
  };
  assert.equal((await run(fakeGh(table(2, 2)))).cleanup.exempt, "docs_only");
  // GitHub stops listing at 3,000 files; the 3,001st could be code.
  const capped = await run(fakeGh(table(3000, 3001)));
  assert.equal(capped.cleanup.exempt, null);
  assert.equal(capped.state, "approved_waiting_cleanup");
  const unknown = table(2, 2);
  delete unknown[`${REPO}/pulls/7`].changed_files;
  assert.equal((await run(fakeGh(unknown))).cleanup.exempt, null);
});

test("an unreadable base branch leaves the consistency check unconfirmed", async () => {
  const result = await run(fakeGh(routes([], { [`${REPO}/branches/release%2F1.x`]: 404 })));
  assert.equal(result.target.base_sha, null);
});

test("a fork is reported as an untrusted pull request", async () => {
  const table = routes();
  table[`${REPO}/pulls/7`].head.repo = { full_name: "someone/project" };
  assert.deepEqual((await run(fakeGh(table))).pr_trust.reasons, ["fork"]);
  table[`${REPO}/pulls/7`].head.repo = null;
  assert.deepEqual((await run(fakeGh(table))).pr_trust.reasons, ["fork"]);
});

test("an issue target is reported as not supported yet", async () => {
  const table = routes();
  table[`${REPO}/issues/7`] = { html_url: "https://github.com/example/project/issues/7", state: "open" };
  const result = await run(fakeGh(table));
  assert.equal(result.target.kind, "issue");
  assert.equal(result.state, "unsupported");
});

test("the command line prints JSON and uses exit codes 0, 1, and 2", async () => {
  const printed = [];
  const write = (text) => printed.push(JSON.parse(text));
  assert.equal(await main(["status", "example/project#7"], { gh: fakeGh(routes()), write }), 0);
  assert.equal(printed.at(-1).state, "waiting_review");
  assert.equal(await main(["status", "example/project#8"], { gh: fakeGh(routes()), write }), 1);
  assert.equal(printed.at(-1).error.code, "github");
  assert.equal(printed.at(-1).error.http_status, 404);
  for (const argv of [[], ["status"], ["review", "7"], ["status", "7", "8"], ["status", "7", "--repo"], ["status", "7", "--repo", "bad"], ["status", "7", "--force"]]) {
    assert.equal(await main(argv, { gh: fakeGh(routes()), write }), 2, argv.join(" "));
    assert.equal(printed.at(-1).error.code, "usage");
  }
});

test("reads the project chat note without returning the chat id", async () => {
  const home = await mkdtemp(join(tmpdir(), "bridge-test-"));
  try {
    assert.deepEqual(await registration("Example/Project", { home }), { registered: false });
    await writeFile(join(home, "project-chats.json"), JSON.stringify({ repositories: { "example/project": { chat_id: "11111111-2222-4333-8444-555555555555" } } }));
    assert.deepEqual(await registration("Example/Project", { home }), { registered: true });
    assert.deepEqual(await registration("example/other", { home }), { registered: false });
    await writeFile(join(home, "project-chats.json"), "{ not json");
    assert.deepEqual(await registration("example/project", { home }), { registered: false, problem: "unreadable_note" });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

const CHAT = "11111111-2222-4333-8444-555555555555";
// A revision in the right form, of no registration.
const SOME_REVISION = "0000000000000000";

// What readProjectChat says, with the revision of the registration checked and
// left out.
async function registration(repository, options) {
  const { revision, ...rest } = await readProjectChat(repository, options);
  assert.ok(rest.problem ? revision === undefined || isRevision(revision) : isRevision(revision), String(revision));
  return rest;
}

test("registers the project chat once and keeps the other repositories", async () => {
  const home = await mkdtemp(join(tmpdir(), "bridge-test-"));
  try {
    assert.deepEqual(await writeProjectChat("Example/Project", CHAT.toUpperCase(), { home }), { changed: true });
    assert.deepEqual(await writeProjectChat("example/project", CHAT, { home }), { changed: false });
    assert.deepEqual(await writeProjectChat("example/other", "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee", { home }), { changed: true });
    assert.deepEqual(await registration("example/project", { home }), { registered: true });
    assert.deepEqual(await registration("example/other", { home }), { registered: true });
    const note = JSON.parse(await readFile(join(home, "project-chats.json"), "utf8"));
    assert.equal(note.repositories["example/project"].chat_id, CHAT);
    assert.deepEqual(await readdir(home), ["project-chats.json"]);
    await assert.rejects(writeProjectChat("example/project", "not-an-id", { home }), (error) => error instanceof RegistryError && error.code === "invalid_chat_id");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("takes an entry that is not understood for a note that cannot be read, not for no registration", async () => {
  const home = await mkdtemp(join(tmpdir(), "bridge-test-"));
  try {
    const cases = [
      [{ "example/project": { chat_id: "not-a-chat" } }, true],
      [{ "example/project": {} }, true],
      [{ "example/project": null }, true],
      [{ "example/project": "text" }, true],
      ["text", false],
      [[], false],
      [null, false],
    ];
    for (const [repositories, entryOnly] of cases) {
      const text = JSON.stringify({ version: 1, repositories: entryOnly ? { "example/other": { chat_id: CHAT }, ...repositories } : repositories });
      await writeFile(join(home, "project-chats.json"), text);
      const what = JSON.stringify(repositories);
      assert.deepEqual(await registration("Example/Project", { home }), { registered: false, problem: "unreadable_note" }, what);
      // Only for an entry that is not understood is the revision of the
      // registration read, so that the user can agree to remove the entry.
      const { revision: entryRevision, ...entryRead } = await readProjectChatId("example/project", { home });
      assert.deepEqual([entryRead, isRevision(entryRevision)], [{ chatId: null, problem: "unreadable_note" }, entryOnly], what);
      assert.equal((await readProjectChat("example/project", { home })).revision, entryRevision, what);
      // The helper never registers a chat over it.
      for (const replacing of [null, CHAT]) {
        await assert.rejects(writeProjectChat("example/project", "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee", { home, replacing, revision: entryRevision ?? SOME_REVISION }), (error) => error.code === "unreadable_note", what);
      }
      assert.equal(await readFile(join(home, "project-chats.json"), "utf8"), text, what);
      if (entryOnly) {
        // The other repositories are read as before, and the user can mend
        // the entry by registering a chat or by removing it.
        assert.deepEqual(await registration("example/other", { home }), { registered: true }, what);
        assert.deepEqual(await isProjectChat(CHAT, { home }), { registered: true }, what);
        assert.deepEqual(await removeProjectChat("example/project", { home, revision: entryRevision }), { changed: true }, what);
        assert.deepEqual(await registration("example/project", { home }), { registered: false }, what);
        await writeFile(join(home, "project-chats.json"), text);
        assert.deepEqual(await writeProjectChat("example/project", CHAT, { home }), { changed: true }, what);
        assert.deepEqual(await registration("example/project", { home }), { registered: true }, what);
      } else {
        // Nothing is known of which chats are registered, so none is deleted.
        assert.deepEqual(await isProjectChat(CHAT, { home }), { registered: false, problem: "unreadable_note" }, what);
        await assert.rejects(removeProjectChat("example/project", { home }), (error) => error.code === "unreadable_note", what);
        await assert.rejects(writeProjectChat("example/project", CHAT, { home }), (error) => error.code === "unreadable_note", what);
      }
    }
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("registers a chat of the helper only over the registration it read, and never settles a chat", async () => {
  const home = await mkdtemp(join(tmpdir(), "bridge-test-"));
  const other = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  const third = "bbbbbbbb-cccc-4ddd-8eee-ffffffffffff";
  try {
    const changed = (error) => error instanceof RegistryError && error.code === "registration_changed";
    const read = () => readProjectChatId("example/project", { home });
    // None was registered, as it read.
    const empty = await read();
    assert.deepEqual([empty.chatId, isRevision(empty.revision)], [null, true]);
    assert.deepEqual(await writeProjectChat("example/project", CHAT, { home, replacing: null, revision: empty.revision }), { changed: true });
    const note = JSON.parse(await readFile(join(home, "project-chats.json"), "utf8"));
    assert.equal(note.repositories["example/project"].started_by_helper, true);
    const first = await read();
    assert.deepEqual([first.chatId, isRevision(first.revision), first.revision !== empty.revision], [CHAT, true, true]);
    // Something was registered meanwhile: that is kept.
    await assert.rejects(writeProjectChat("example/project", other, { home, replacing: null, revision: empty.revision }), changed);
    await assert.rejects(writeProjectChat("example/project", other, { home, replacing: third, revision: first.revision }), changed);
    assert.equal((await read()).chatId, CHAT);
    // In place of the chat it read, compared without case.
    assert.deepEqual(await writeProjectChat("example/project", other, { home, replacing: CHAT.toUpperCase(), revision: first.revision }), { changed: true });
    const second = (await read()).revision;
    assert.notEqual(second, first.revision);
    // Removed meanwhile: it stays removed.
    assert.deepEqual(await removeProjectChat("example/project", { home }), { changed: true });
    assert.deepEqual(await removeProjectChat("example/project", { home }), { changed: false });
    await assert.rejects(writeProjectChat("example/project", third, { home, replacing: other, revision: second }), changed);
    assert.deepEqual(await registration("example/project", { home }), { registered: false });
    // Registered and removed again meanwhile: the registration is none, as it
    // was read, but the removal is the user's and is kept.
    const before = await read();
    assert.equal(before.chatId, null);
    assert.deepEqual(await writeProjectChat("example/project", other, { home }), { changed: true });
    assert.deepEqual(await removeProjectChat("example/project", { home }), { changed: true });
    await assert.rejects(writeProjectChat("example/project", third, { home, replacing: before.chatId, revision: before.revision }), changed);
    const after = await read();
    assert.deepEqual([after.chatId, after.revision === before.revision], [null, false]);
    // A registration in place of another one needs the revision it was read with.
    await assert.rejects(writeProjectChat("example/project", third, { home, replacing: null }), TypeError);
    await assert.rejects(writeProjectChat("example/project", third, { home, replacing: null, revision: 3 }), TypeError);

    // A chat that may not be asked again is not registered by the helper,
    // and its note stays. The user's registration settles it.
    await noteAsking(third, { home });
    await assert.rejects(writeProjectChat("example/project", third, { home, replacing: null, revision: after.revision }), (error) => error.code === "chat_unsettled");
    assert.equal(await whyNotToAsk(third, { home }), "chat_unsettled");
    assert.deepEqual(await writeProjectChat("example/project", third, { home }), { changed: true });
    assert.equal(await whyNotToAsk(third, { home }), null);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("takes marks of registrations that are not understood for a note that cannot be read", async () => {
  const home = await mkdtemp(join(tmpdir(), "bridge-test-"));
  try {
    const cases = [
      ["text", ["example/project", "example/other"]],
      [[], ["example/project", "example/other"]],
      [null, ["example/project", "example/other"]],
      [{ "example/project": 1 }, ["example/project"]],
      [{ "example/project": "0123456789ABCDEF" }, ["example/project"]],
      [{ "example/project": "0123" }, ["example/project"]],
      [{ "example/project": "none" }, ["example/project"]],
      [{ "example/project": null }, ["example/project"]],
    ];
    for (const [revisions, unreadable] of cases) {
      const text = JSON.stringify({ version: 1, repositories: { "example/project": { chat_id: CHAT } }, revisions });
      await writeFile(join(home, "project-chats.json"), text);
      const what = JSON.stringify(revisions);
      for (const repository of ["example/project", "example/other"]) {
        const { revision, ...seen } = await readProjectChatId(repository, { home });
        const expected = unreadable.includes(repository) ? { chatId: null, problem: "unreadable_note" } : { chatId: repository === "example/project" ? CHAT : null };
        assert.deepEqual([seen, isRevision(revision)], [expected, !unreadable.includes(repository)], `${what} ${repository}`);
      }
      // Nothing is written over it, by the helper or by the user.
      await assert.rejects(writeProjectChat("example/project", "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee", { home, replacing: CHAT, revision: SOME_REVISION }), (error) => error.code === "unreadable_note", what);
      await assert.rejects(writeProjectChat("example/project", "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee", { home }), (error) => error.code === "unreadable_note", what);
      assert.equal(await readFile(join(home, "project-chats.json"), "utf8"), text, what);
    }
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("does not overwrite a note it cannot read", async () => {
  const home = await mkdtemp(join(tmpdir(), "bridge-test-"));
  try {
    await writeFile(join(home, "project-chats.json"), "{ not json");
    await assert.rejects(writeProjectChat("example/project", CHAT, { home }), (error) => error.code === "unreadable_note");
    assert.equal(await readFile(join(home, "project-chats.json"), "utf8"), "{ not json");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("project-chat reports and registers without printing the chat id", async () => {
  const stored = new Map();
  const options = {
    read: async (name) => ({ registered: stored.has(name.toLowerCase()) }),
    write: async (name, id) => {
      const changed = stored.get(name.toLowerCase()) !== id;
      stored.set(name.toLowerCase(), id);
      return { changed };
    },
  };
  const gh = fakeGh(routes());
  const before = await projectChat(gh, { chatId: null, repository: null }, options);
  assert.deepEqual(before, { schema: PROJECT_CHAT_SCHEMA, repository: "example/project", registered: false, changed: false, result: "will_create", reason: "not_registered" });
  const first = await projectChat(gh, { chatId: CHAT, repository: { owner: "example", repo: "project" } }, options);
  assert.deepEqual(first, { schema: PROJECT_CHAT_SCHEMA, repository: "example/project", registered: true, changed: true });
  const again = await projectChat(gh, { chatId: CHAT, repository: null }, options);
  assert.equal(again.changed, false);
  assert.ok(!JSON.stringify([before, first, again]).includes(CHAT));
});

test("the new commands reject arguments they do not take", async () => {
  const printed = [];
  const write = (text) => printed.push(JSON.parse(text));
  for (const argv of [
    ["check", "7"],
    ["check", "--repo", "example/project"],
    ["project-chat", "chat-1"],
    ["project-chat", CHAT, CHAT],
    ["project-chat", "--force"],
    ["project-chat", CHAT, "--unregister"],
    ["project-chat", "--unregister", "--unregister"],
    ["project-chat", "--unregister=yes"],
    ["status", "7", "--unregister"],
    ["check", "--unregister"],
    ["project-chat", "--unregister"],
    ["project-chat", "--revision", "none"],
    ["project-chat", CHAT, "--revision", "none"],
    ["project-chat", "--unregister", "--revision", "none"],
    ["project-chat", "--unregister", "--revision", "1"],
    ["project-chat", "--unregister", "--revision", "0123456789ABCDEF"],
    ["project-chat", "--unregister", "--revision", "0123456789abcde"],
    ["project-chat", "--unregister", "--revision"],
    ["project-chat", "--unregister", "--revision", "none", "--revision", "none"],
    ["status", "7", "--revision", "none"],
  ]) {
    assert.equal(await main(argv, { gh: fakeGh(routes()), write }), 2, argv.join(" "));
    assert.equal(printed.at(-1).error.code, "usage");
  }
});

test("the project-chat command prints no chat id", async () => {
  const home = await mkdtemp(join(tmpdir(), "bridge-test-"));
  // No Codex is started: there is none under this name.
  const own = { CODING_AGENT_BRIDGE_HOME: home, CODING_AGENT_BRIDGE_CODEX: join(home, "no-codex.mjs") };
  const previous = Object.fromEntries(Object.keys(own).map((key) => [key, process.env[key]]));
  Object.assign(process.env, own);
  try {
    const printed = [];
    const write = (text) => printed.push(text);
    assert.equal(await main(["project-chat", CHAT, "--repo", "example/project"], { gh: fakeGh(routes()), write }), 0);
    assert.equal(await main(["project-chat"], { gh: fakeGh(routes()), write }), 0);
    const [first, then] = printed.map((text) => JSON.parse(text));
    assert.deepEqual([first.registered, then.registered, then.result, then.reason, isRevision(then.revision)], [true, true, "failed", "codex_not_found", true]);
    // Removing the registration leaves the chat alone, and starts no Codex.
    assert.equal(await main(["project-chat", "--unregister", "--revision", then.revision, "--repo", "example/project"], { gh: fakeGh(routes()), write }), 0);
    assert.equal(await main(["project-chat", "--unregister", "--revision", then.revision], { gh: fakeGh(routes()), write }), 0);
    assert.equal(await main(["project-chat"], { gh: fakeGh(routes()), write }), 0);
    const [removed, again, after] = printed.slice(-3).map((text) => JSON.parse(text));
    assert.deepEqual(removed, { schema: PROJECT_CHAT_SCHEMA, repository: "example/project", registered: false, changed: true });
    assert.deepEqual([again.changed, again.reason], [false, "registration_changed"]);
    assert.deepEqual([after.registered, after.result, after.reason], [false, "will_create", "not_registered"]);
    assert.ok(!printed.join("").toLowerCase().includes(CHAT));
    // A note that cannot be read is an error, not a silent overwrite.
    await writeFile(join(home, "project-chats.json"), "{ not json");
    assert.equal(await main(["project-chat"], { gh: fakeGh(routes()), write }), 0);
    const unreadable = JSON.parse(printed.at(-1));
    assert.deepEqual([unreadable.registered, unreadable.result, unreadable.reason], [false, "no_project_chat", "unreadable_note"]);
    assert.equal(await main(["project-chat", CHAT, "--repo", "example/project"], { gh: fakeGh(routes()), write }), 1);
    assert.equal(JSON.parse(printed.at(-1)).error.code, "unreadable_note");
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    await rm(home, { recursive: true, force: true });
  }
});

test("removes a registration only while it is still the one the user agreed to remove", async () => {
  const home = await mkdtemp(join(tmpdir(), "bridge-test-"));
  try {
    const gh = fakeGh(routes());
    const repository = { owner: "example", repo: "project" };
    const other = "66666666-7777-4888-9999-aaaaaaaaaaaa";
    // No Codex is started: there is none under this name.
    const options = { home, source: { ...process.env, CODING_AGENT_BRIDGE_CODEX: join(home, "no-codex.mjs") } };
    await projectChat(gh, { chatId: CHAT, repository }, options);
    // What the user is told about carries the revision of the
    // registration, and no id.
    const told = await projectChat(gh, { chatId: null, repository }, options);
    assert.deepEqual([told.result, told.reason, isRevision(told.revision)], ["failed", "codex_not_found", true]);
    // Meanwhile, another session registers another chat. Removing the one
    // the user agreed to remove leaves it.
    await projectChat(gh, { chatId: other, repository }, options);
    const kept = await projectChat(gh, { chatId: null, unregister: true, revision: told.revision, repository }, options);
    assert.deepEqual(kept, { schema: PROJECT_CHAT_SCHEMA, repository: "example/project", registered: true, changed: false, reason: "registration_changed" });
    assert.equal((await readProjectChatId("example/project", { home })).chatId, other);
    // Also after it was removed and registered again.
    const meanwhile = (await readProjectChatId("example/project", { home })).revision;
    await removeProjectChat("example/project", { home });
    await writeProjectChat("example/project", CHAT, { home });
    assert.equal((await projectChat(gh, { chatId: null, unregister: true, revision: meanwhile, repository }, options)).reason, "registration_changed");
    assert.equal((await readProjectChatId("example/project", { home })).chatId, CHAT);
    // And after the note was lost and another chat registered in a note
    // written anew, as many times as the lost one had been changed.
    // The lost one was changed four times, and so is the new one.
    const lost = (await projectChat(gh, { chatId: null, repository }, options)).revision;
    await rm(join(home, "project-chats.json"));
    await writeProjectChat("example/project", CHAT, { home });
    await removeProjectChat("example/project", { home });
    await writeProjectChat("example/project", CHAT, { home });
    await writeProjectChat("example/project", other, { home });
    assert.equal((await projectChat(gh, { chatId: null, unregister: true, revision: lost, repository }, options)).reason, "registration_changed");
    assert.equal((await readProjectChatId("example/project", { home })).chatId, other);
    // And after a version of the helper that keeps what it does not know
    // registered another chat: as 0.8.0 does, it changes the entry only, and
    // leaves the mark.
    const asOlder = async (entry) => {
      const note = JSON.parse(await readFile(join(home, "project-chats.json"), "utf8"));
      await writeFile(join(home, "project-chats.json"), JSON.stringify({ version: 1, ...note, repositories: { ...note.repositories, "example/project": entry } }));
    };
    const agreed = (await projectChat(gh, { chatId: null, repository }, options)).revision;
    await asOlder({ chat_id: CHAT, registered_at: "2026-12-12T00:00:00.000Z" });
    assert.equal((await projectChat(gh, { chatId: null, unregister: true, revision: agreed, repository }, options)).reason, "registration_changed");
    assert.equal((await readProjectChatId("example/project", { home })).chatId, CHAT);
    // And after the user mended by hand an entry that was not understood,
    // when the yes was about removing it.
    await asOlder({ chat_id: "not-a-chat", registered_at: "2026-12-12T00:00:00.000Z" });
    const broken = await projectChat(gh, { chatId: null, repository }, options);
    assert.deepEqual([broken.result, broken.reason, isRevision(broken.revision)], ["no_project_chat", "unreadable_note", true]);
    await asOlder({ chat_id: other, registered_at: "2026-12-12T00:00:00.000Z" });
    assert.equal((await projectChat(gh, { chatId: null, unregister: true, revision: broken.revision, repository }, options)).reason, "registration_changed");
    assert.equal((await readProjectChatId("example/project", { home })).chatId, other);
    // The revision that is current removes it.
    const current = (await projectChat(gh, { chatId: null, repository }, options)).revision;
    const removed = await projectChat(gh, { chatId: null, unregister: true, revision: current, repository }, options);
    assert.deepEqual(removed, { schema: PROJECT_CHAT_SCHEMA, repository: "example/project", registered: false, changed: true });
    // With nothing registered, the revision still has to match.
    assert.deepEqual(await removeProjectChat("example/project", { home, revision: current }), { changed: false, kept: true });
    const now = (await readProjectChatId("example/project", { home })).revision;
    assert.deepEqual(await removeProjectChat("example/project", { home, revision: now }), { changed: false });
    await assert.rejects(removeProjectChat("example/project", { home, revision: 1 }), TypeError);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("the helper runs when its folder is reached through a link", async () => {
  const root = await mkdtemp(join(tmpdir(), "bridge-test-"));
  try {
    const linked = join(root, "linked");
    await symlink(fileURLToPath(new URL("../../skills/dev-cycle/scripts", import.meta.url)), linked, "junction");
    const out = execFileSync(process.execPath, [join(linked, "bridge.mjs"), "project-chat", "--repo", "example/project"], {
      encoding: "utf8",
      env: { ...process.env, CODING_AGENT_BRIDGE_HOME: join(root, "home") },
    });
    assert.equal(JSON.parse(out).registered, false);
  } finally {
    await rm(join(root, "linked"), { force: true });
    await rm(root, { recursive: true, force: true });
  }
});
