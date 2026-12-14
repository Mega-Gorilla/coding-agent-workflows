import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runProcess } from "../../skills/dev-cycle/scripts/lib/codex.mjs";
import { buildParts, commandOutputs, missingParts, PART_MAX_BYTES, PART_MAX_LINES, splitLines, unreadParts } from "../../skills/dev-cycle/scripts/lib/diff.mjs";
import { inputIntact, InputError, prepareInput } from "../../skills/dev-cycle/scripts/lib/input.mjs";

const A = "a".repeat(40);
const B = "b".repeat(40);
const parts = (text, limits = {}) => buildParts({ name: "full", token: "t0ken", from: A, head: B, text, ...limits });
// The log line of one command, as `codex exec --json` prints it.
const command = (output, extra = {}) => JSON.stringify({ type: "item.completed", item: { id: "item_1", type: "command_execution", command: "Get-Content", aggregated_output: output, exit_code: 0, status: "completed", ...extra } });
const shown = (part) => part.text.replace(/\n/g, "\r\n");

test("cuts a diff into small files", () => {
  assert.deepEqual(splitLines(""), [[]]);
  assert.deepEqual(splitLines("one\ntwo\n"), [["one", "two"]]);
  assert.deepEqual(splitLines("one\n\ntwo"), [["one", "", "two"]]);
  const many = Array.from({ length: PART_MAX_LINES * 2 + 1 }, (_, index) => `line ${index}`);
  assert.deepEqual(splitLines(many.join("\n")).map((group) => group.length), [PART_MAX_LINES, PART_MAX_LINES, 1]);
  // Size counts in bytes.
  const wide = "あ".repeat(Math.ceil(PART_MAX_BYTES / 3) + 10);
  assert.deepEqual(splitLines("ab\ncd\nef\n", { maxBytes: 6 }).map((group) => group.join("+")), ["ab+cd", "ef"]);
  assert.equal(splitLines(many.join("\n")).flat().join("\n"), many.join("\n"));
  // A line that is too long is cut into pieces that each fit, never inside
  // a character, with the given line where it was cut.
  const pieces = splitLines(`short\n${wide}\nshort\n`, { continues: "[cut]" });
  assert.ok(pieces.every((group) => Buffer.byteLength(group.join("\n"), "utf8") < PART_MAX_BYTES));
  assert.equal(pieces.flat().filter((line) => line === "[cut]").length, 1);
  assert.equal(pieces.flat().join("\n").replace(/\n\[cut\]\n/g, ""), `short\n${wide}\nshort`);
  assert.deepEqual(splitLines("abcdefgh\nij\n", { maxBytes: 4, continues: "+" }), [["abc"], ["+"], ["def"], ["+"], ["gh"], ["ij"]]);
});

test("each file names the run, the versions, and its place in the series", () => {
  const [first, second] = parts("one\ntwo\nthree\n", { maxLines: 2 });
  assert.equal(first.file, "full-001-of-002.txt");
  assert.equal(first.text, `[bridge-diff t0ken full 1/2 ${A}..${B} begin]\none\ntwo\n[bridge-diff t0ken full 1/2 end]\n`);
  assert.equal(second.text, `[bridge-diff t0ken full 2/2 ${A}..${B} begin]\nthree\n[bridge-diff t0ken full 2/2 end]\n`);
  assert.equal(parts("")[0].text, `[bridge-diff t0ken full 1/1 ${A}..${B} begin]\n[bridge-diff t0ken full 1/1 end]\n`);
});

test("a line that is too long for one file is cut, and every file still fits", () => {
  const note = "[bridge-diff t0ken the line above is cut here and continues on the next line]";
  const long = `+${"x".repeat(PART_MAX_BYTES * 3)}`;
  const all = parts(`+before\n${long}\n+after\n`);
  assert.ok(all.length >= 4);
  for (const part of all) {
    assert.ok(Buffer.byteLength(part.lines.join("\n"), "utf8") <= PART_MAX_BYTES, part.file);
  }
  // Taking the helper's lines out gives the diff back.
  const lines = all.flatMap((part) => part.lines);
  assert.equal(lines.join("\n").split(`\n${note}\n`).join(""), `+before\n${long}\n+after`);
  assert.equal(lines.filter((line) => line === note).length, 3);
  assert.ok(all.some((part) => part.cut));
  assert.deepEqual(parts("+short\n").map((part) => part.cut), [false]);
  // A line of the diff that only looks like the helper's line is not one.
  assert.deepEqual(parts("+[bridge-diff other the line above is cut here and continues on the next line]\n").map((part) => part.cut), [false]);
});

test("what the model was given is checked apart from what the command printed", () => {
  const all = parts("+const a = 1;\n-const b = 2;\n+const c = 3;\n+const d = 4;\n", { maxLines: 2 });
  const [first, second] = all;
  const header = "Script completed\nWall time 0.6 seconds\nOutput:\n";
  const missing = (texts) => missingParts(texts, all).map((part) => part.index);
  assert.deepEqual(missing([]), [1, 2]);
  assert.deepEqual(missing([header + shown(first), header + shown(second)]), []);
  // The command printed everything, and Codex dropped the middle on the way.
  const dropped = shown(first).replace("-const b = 2;", "…12 tokens truncated…");
  assert.deepEqual(unreadParts([command(shown(first)), command(shown(second))].join("\n"), all), []);
  assert.deepEqual(missing([header + dropped, header + shown(second)]), [1]);
  assert.deepEqual(missing([header + shown(first).split("\r\n").slice(0, 2).join("\r\n"), header + shown(second)]), [1]);
});

test("a file counts as read only when one command printed all of it", () => {
  const all = parts("+const a = 1;\n-const b = 2;  \n \tindented\n+日本語の行\n", { maxLines: 2 });
  const [first, second] = all;
  const unread = (log) => unreadParts(log, all).map((part) => part.index);

  assert.deepEqual(unread(""), [1, 2]);
  assert.deepEqual(unread([command(shown(first)), command(shown(second))].join("\n")), []);
  // Both files in one command, with other output around them.
  assert.deepEqual(unread(command(`PS> cat\r\n${shown(first)}\r\n${shown(second)}done\r\n`)), []);
  // A shell may print a line that is not plain ASCII in another encoding.
  assert.deepEqual(unread([command(shown(first)), command(shown(second).replace("日本語の行", "譌･譛ｬ隱槭"))].join("\n")), []);

  const broken = {
    "only the top": shown(first).split("\r\n").slice(0, 2).join("\r\n"),
    "the closing line missing": shown(first).replace(first.end, ""),
    "a line left out": shown(first).replace("-const b = 2;  \r\n", ""),
    "the middle replaced": shown(first).replace("-const b = 2;  ", "[... 12 tokens truncated ...]"),
    "a line changed": shown(first).replace("const a = 1", "const a = 2"),
    "line numbers added": shown(first).split("\r\n").map((line, at) => `${at + 1}: ${line}`).join("\r\n"),
    "the file of another run": shown(first).replaceAll("t0ken", "other"),
    "another version": shown(first).replaceAll(B, "c".repeat(40)),
  };
  for (const [what, output] of Object.entries(broken)) {
    assert.deepEqual(unread([command(output), command(shown(second))].join("\n")), [1], what);
  }
  // The two halves in two commands do not add up to one reading.
  const half = shown(first).split("\r\n");
  assert.deepEqual(unread([command(half.slice(0, 2).join("\r\n")), command(half.slice(2).join("\r\n")), command(shown(second))].join("\n")), [1]);
  // A command that failed, or is still running, shows nothing.
  assert.deepEqual(unread([command(shown(first), { exit_code: 1, status: "failed" }), command(shown(second))].join("\n")), [1]);
  assert.deepEqual(unread([command(shown(first), { exit_code: null, status: "in_progress" }), command(shown(second))].join("\n")), [1]);
  assert.deepEqual(unread([command(shown(first)).replace("item.completed", "item.started"), command(shown(second))].join("\n")), [1]);
  // What the model says it read is not evidence.
  const message = JSON.stringify({ type: "item.completed", item: { id: "item_2", type: "agent_message", text: first.text } });
  assert.deepEqual(unread([message, command(shown(second))].join("\n")), [1]);
  assert.deepEqual(commandOutputs(`not json\n${command("x")}\n{"type":"item.completed","item":{"type":"command_execution"}}`), ["x"]);
});

// A repository with a base branch that moved on and a feature branch of two
// commits, to fetch from by SHA as from GitHub.
async function origin(directory) {
  const path = join(directory, "origin");
  await mkdir(path);
  const config = join(directory, "gitconfig-for-tests");
  await writeFile(config, "");
  const env = { ...process.env, GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: "1" };
  const git = (...args) => execFileSync("git", ["-C", path, "-c", "user.name=test", "-c", "user.email=test@example.invalid", ...args], { encoding: "utf8", env }).trim();
  const commit = async (file, text) => {
    await writeFile(join(path, file), text);
    git("add", ".");
    git("commit", "-q", "-m", `change ${file}`);
    return git("rev-parse", "HEAD");
  };
  git("init", "-q", "-b", "main", "--template=");
  git("config", "uploadpack.allowAnySHA1InWant", "true");
  const fork = await commit("a.txt", "one\n");
  git("checkout", "-q", "-b", "feature");
  const previous = await commit("a.txt", "one\ntwo\n");
  const head = await commit("b.txt", "bee\r\nsecond line\r\n");
  git("checkout", "-q", "main");
  const base = await commit("c.txt", "only on the base branch\n");
  return { path, fork, previous, head, base, git, commit };
}

async function scratch(run) {
  const directory = await mkdtemp(join(tmpdir(), "bridge-input-test-"));
  try {
    return await run(directory, await origin(directory));
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}

test("prepares a checkout at the head and the diff from the merge base", async () => {
  await scratch(async (directory, repo) => {
    const root = join(directory, "run");
    const prepared = await prepareInput({ root, source: repo.path, headSha: repo.head, baseSha: repo.base, previousSha: repo.previous, previousMergeBase: repo.fork, withDiff: true, token: "t0ken" });
    assert.equal(prepared.mergeBase, repo.fork);
    assert.equal(prepared.previousSha, repo.previous);
    assert.equal(prepared.sinceUnavailable, null);
    // The checkout is the head, byte for byte, and not the base branch.
    assert.deepEqual((await readdir(prepared.checkout)).sort(), [".git", "a.txt", "b.txt"]);
    assert.equal(await readFile(join(prepared.checkout, "b.txt"), "utf8"), "bee\r\nsecond line\r\n");
    assert.equal(await readFile(prepared.gitConfig, "utf8"), "");
    // The whole diff starts at the merge base, so the base branch's own change is not in it.
    const full = prepared.full.map((part) => part.text).join("");
    assert.ok(full.startsWith(`[bridge-diff t0ken full 1/1 ${repo.fork}..${repo.head} begin]\n`));
    assert.ok(full.includes("+two") && full.includes("+bee") && !full.includes("c.txt"));
    const since = prepared.since.map((part) => part.text).join("");
    assert.ok(since.startsWith(`[bridge-diff t0ken since 1/1 ${repo.previous}..${repo.head} begin]\n`));
    assert.ok(since.includes("+bee") && !since.includes("+two"));
    assert.deepEqual((await readdir(join(prepared.input, "diff"))).sort(), ["full-001-of-001.txt", "since-001-of-001.txt"]);
    assert.equal(await readFile(prepared.full[0].path, "utf8"), prepared.full[0].text);

    assert.equal(await inputIntact(prepared), true);
    await writeFile(prepared.since[0].path, `${prepared.since[0].text}more\n`);
    assert.equal(await inputIntact(prepared), false);
    await writeFile(prepared.since[0].path, prepared.since[0].text);
    await writeFile(prepared.gitConfig, "[alias]\n");
    assert.equal(await inputIntact(prepared), false);
  });
});

test("leaves out what is not asked for or cannot be had", async () => {
  await scratch(async (directory, repo) => {
    const common = { source: repo.path, headSha: repo.head, baseSha: repo.base, previousMergeBase: repo.fork };
    // A consistency check gets the checkout and no diff.
    const plain = await prepareInput({ ...common, root: join(directory, "plain"), previousSha: repo.previous, withDiff: false });
    assert.deepEqual([plain.full, plain.since, plain.mergeBase], [null, null, null]);
    assert.deepEqual((await readdir(plain.input)).sort(), ["checkout", "gitconfig", "no-hooks"]);
    // An earlier head that no longer exists, or that is the head itself, gives no second diff.
    const gone = await prepareInput({ ...common, root: join(directory, "gone"), previousSha: "f".repeat(40), withDiff: true });
    assert.deepEqual([gone.since, gone.previousSha, gone.sinceUnavailable], [null, null, "earlier_head_not_fetched"]);
    const same = await prepareInput({ ...common, root: join(directory, "same"), previousSha: repo.head, withDiff: true });
    assert.deepEqual([same.since, same.previousSha, same.sinceUnavailable], [null, null, null]);
    // Nor does one that is not in the history of the head, as after a
    // rewrite: a diff from it would show the rewrite, not what changed.
    const apart = await prepareInput({ ...common, root: join(directory, "apart"), previousSha: repo.base, withDiff: true });
    assert.deepEqual([apart.since, apart.previousSha, apart.sinceUnavailable], [null, null, "earlier_head_not_ancestor"]);
    assert.ok(apart.full.length > 0);
    // Any commit before the head in its history is compared with.
    const older = await prepareInput({ ...common, root: join(directory, "older"), previousSha: repo.fork, withDiff: true });
    assert.deepEqual([older.previousSha, older.sinceUnavailable], [repo.fork, null]);
    assert.ok(older.since[0].text.includes(`since 1/1 ${repo.fork}..${repo.head} begin`));
  });
});

test("an earlier head whose place in the history cannot be checked is not called a rewrite", async () => {
  await scratch(async (directory, repo) => {
    const common = { source: repo.path, headSha: repo.head, baseSha: repo.base, previousSha: repo.fork, previousMergeBase: repo.fork, withDiff: true };
    // Git runs as usual, except the question whether the earlier head comes
    // before this one, which ends as given.
    const ancestry = (ending) => async (command, args, options) =>
      args.includes("--is-ancestor") ? { code: null, signal: null, stdout: "", stderr: "", timed_out: false, ...ending } : runProcess(command, args, options);
    for (const [name, ending, why] of [
      ["no", { code: 1 }, "earlier_head_not_ancestor"],
      ["broken", { code: 128, stderr: "fatal: bad object" }, "earlier_head_unverified"],
      ["slow", { timed_out: true }, "earlier_head_unverified"],
      ["yes", { code: 0 }, null],
    ]) {
      const prepared = await prepareInput({ ...common, root: join(directory, name), run: ancestry(ending) });
      assert.equal(prepared.sinceUnavailable, why, name);
      assert.equal(prepared.since === null, why !== null, name);
      assert.equal(prepared.previousSha, why === null ? repo.fork : null, name);
      assert.ok(prepared.full.length > 0, name);
    }
  });
});

test("the whole diff starts where GitHub starts it, and the one since the last review needs the same merge base", async () => {
  await scratch(async (directory, repo) => {
    const common = { source: repo.path, headSha: repo.head, baseSha: repo.base, withDiff: true };
    let runs = 0;
    const prepare = (change) => prepareInput({ ...common, root: join(directory, `run-${(runs += 1)}`), ...change });
    const named = await prepare({ mergeBase: repo.fork });
    assert.equal(named.mergeBase, repo.fork);
    assert.ok(named.full[0].text.includes(`full 1/1 ${repo.fork}..${repo.head} begin`));
    // A commit that Git does not find to be a merge base is not taken.
    for (const wrong of [repo.previous, repo.base]) {
      await assert.rejects(prepare({ mergeBase: wrong }), (error) => error instanceof InputError && error.code === "merge_base_mismatch");
    }
    // The step since the earlier review makes up the whole diff only when
    // that review was about the same merge base.
    const moved = await prepare({ mergeBase: repo.fork, previousSha: repo.previous, previousMergeBase: repo.base });
    assert.deepEqual([moved.since, moved.previousSha, moved.sinceUnavailable], [null, null, "merge_base_changed"]);
    const unnamed = await prepare({ mergeBase: repo.fork, previousSha: repo.previous, previousMergeBase: null });
    assert.deepEqual([unnamed.since, unnamed.previousSha, unnamed.sinceUnavailable], [null, null, "earlier_scope_unknown"]);
    const same = await prepare({ mergeBase: repo.fork, previousSha: repo.previous, previousMergeBase: repo.fork });
    assert.deepEqual([same.previousSha, same.sinceUnavailable], [repo.previous, null]);

    // After criss-cross merges, two commits are merge bases. Whichever one
    // GitHub names is taken.
    repo.git("checkout", "-q", "-b", "left", repo.fork);
    const left = await repo.commit("l.txt", "left\n");
    repo.git("checkout", "-q", "-b", "right", repo.fork);
    const right = await repo.commit("r.txt", "right\n");
    repo.git("merge", "-q", "--no-edit", "left");
    const rightTip = repo.git("rev-parse", "HEAD");
    repo.git("checkout", "-q", "left");
    repo.git("merge", "-q", "--no-edit", right);
    const leftTip = repo.git("rev-parse", "HEAD");
    assert.deepEqual(repo.git("merge-base", "--all", leftTip, rightTip).split("\n").sort(), [left, right].sort());
    for (const mergeBase of [left, right]) {
      const crossed = await prepare({ headSha: rightTip, baseSha: leftTip, mergeBase });
      assert.equal(crossed.mergeBase, mergeBase);
    }
  });
});

test("fails with a reason when the commits or the source are not usable", async () => {
  await scratch(async (directory, repo) => {
    const common = { source: repo.path, headSha: repo.head, baseSha: repo.base, withDiff: true };
    const reason = async (change) => {
      try {
        await prepareInput({ ...common, root: join(directory, `run-${Math.random().toString(16).slice(2)}`), ...change });
        return "no error";
      } catch (error) {
        assert.ok(error instanceof InputError, String(error));
        return error.code;
      }
    };
    assert.equal(await reason({ headSha: "0".repeat(39) + "1" }), "fetch_failed");
    assert.equal(await reason({ source: join(directory, "nowhere") }), "fetch_failed");
    assert.equal(await reason({ headSha: repo.head.slice(0, 12) }), "invalid_commit");
    assert.equal(await reason({ baseSha: "main" }), "invalid_commit");
    assert.equal(await reason({ source: "--upload-pack=calc" }), "invalid_source");
    assert.equal(await reason({ run: async () => ({ code: null, signal: null, stdout: "", stderr: "spawn git ENOENT", timed_out: false }) }), "git_not_found");
  });
});
