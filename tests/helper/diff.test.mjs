import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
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

test("whitespace at an artificial line break is part of the diff in both records", () => {
  const room = PART_MAX_BYTES - 1;
  for (const gap of [" ", "\t", "　"]) {
    for (const end of [room - 1, room, 2 * room]) {
      const prefix = "+" + "a".repeat(end - 1 - Buffer.byteLength(gap));
      const all = parts(prefix + gap + "RIGHT  \n");
      const at = all.findIndex((part) => part.lines.some((line) => line.includes("a" + gap)));
      const intact = all.map(shown);
      assert.deepEqual(missingParts(intact, all), []);
      assert.deepEqual(unreadParts(intact.map((text) => command(text)).join("\n"), all), []);
      for (const change of ["", gap + gap]) {
        const altered = [...intact];
        altered[at] = altered[at].replace("a" + gap, "a" + change);
        assert.deepEqual(missingParts(altered, all), [all[at]]);
        assert.deepEqual(unreadParts(altered.map((text) => command(text)).join("\n"), all), [all[at]]);
      }
    }
  }
});

test("Git CR bytes remain visible and distinct from the display's line breaks and literal escapes", () => {
  const source = "-LEFT\n+LEFT\r\n+LEFT␍r\n+\r\r␍\rMID\r\n";
  const all = parts(source);
  assert.deepEqual(all[0].lines, ["-LEFT", "+LEFT␍r", "+LEFT␍␍r", "+␍r␍r␍␍␍rMID␍r"]);
  for (const display of [all[0].text, shown(all[0])]) {
    assert.deepEqual(unreadParts(command(display), all), []);
    assert.deepEqual(missingParts([display], all), []);
    const lost = display.replace("LEFT␍r", "LEFT");
    assert.deepEqual(unreadParts(command(lost), all), all);
    assert.deepEqual(missingParts([lost], all), all);
  }
  // Rejoin the fragments before decoding, even if a marker straddles files.
  const long = "+" + "a".repeat(PART_MAX_BYTES - 5) + "\r␍r\r\n";
  const pieces = parts(long).flatMap((part) => part.lines);
  const encoded = pieces.filter((line) => !line.startsWith("[bridge-diff ")).join("");
  assert.equal(encoded.replace(/␍([r␍])/g, (_, code) => code === "r" ? "\r" : "␍") + "\n", long);
});

test("line endings may change but trailing whitespace must reach the model intact", () => {
  for (const gap of [" ", "\t", "　"]) {
    const all = parts("-LEFT\r\n+LEFT" + gap + "\r\n");
    const intact = shown(all[0]);
    assert.deepEqual(missingParts([intact], all), []);
    assert.deepEqual(unreadParts(command(intact.replaceAll("\r\n", "\n")), all), []);
    for (const changed of ["", gap + gap]) {
      const edited = intact.replace("+LEFT" + gap, "+LEFT" + changed);
      assert.deepEqual(missingParts([edited], all), all);
      assert.deepEqual(unreadParts(command(edited), all), all);
    }
  }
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
  // A different encoding does not prove that the original text was read.
  assert.deepEqual(unread([command(shown(first)), command(shown(second).replace("日本語の行", "譌･譛ｬ隱槭"))].join("\n")), [2]);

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

test("a cut inside a non-ASCII line is detected even when no line goes missing", () => {
  const all = parts("+const total = price * count; // 金額\n");
  const whole = shown(all[0]);
  const cut = whole.replace("price * count", "…12 tokens truncated…");
  assert.deepEqual(unreadParts(command(whole), all), []);
  assert.deepEqual(missingParts([whole], all), []);
  assert.deepEqual(unreadParts(command(cut), all), all);
  assert.deepEqual(missingParts([cut], all), all);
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
    const prepared = await prepareInput({ root, source: repo.path, headSha: repo.head, baseSha: repo.base, withDiff: true, token: "t0ken" });
    assert.equal(prepared.mergeBase, repo.fork);
    // The checkout is the head, byte for byte, and not the base branch.
    assert.deepEqual((await readdir(prepared.checkout)).sort(), [".git", "a.txt", "b.txt"]);
    assert.equal(await readFile(join(prepared.checkout, "b.txt"), "utf8"), "bee\r\nsecond line\r\n");
    assert.equal(await readFile(prepared.gitConfig, "utf8"), "");
    // The whole diff starts at the merge base, so the base branch's own change is not in it.
    const full = prepared.full.map((part) => part.text).join("");
    assert.ok(full.startsWith(`[bridge-diff t0ken full 1/1 ${repo.fork}..${repo.head} begin]\n`));
    assert.ok(full.includes("+two") && full.includes("+bee") && !full.includes("c.txt"));
    assert.deepEqual(await readdir(join(prepared.input, "diff")), ["full-001-of-001.txt"]);
    assert.equal(await readFile(prepared.full[0].path, "utf8"), prepared.full[0].text);

    assert.equal(await inputIntact(prepared), true);
    await writeFile(prepared.full[0].path, `${prepared.full[0].text}more\n`);
    assert.equal(await inputIntact(prepared), false);
    await writeFile(prepared.full[0].path, prepared.full[0].text);
    await writeFile(prepared.gitConfig, "[alias]\n");
    assert.equal(await inputIntact(prepared), false);
  });
});

test("a -diff attribute added by the PR cannot hide UTF-8 code from the full diff", async () => {
  await scratch(async (directory, repo) => {
    // A literal replacement character is valid UTF-8, not evidence of a decoding error.
    const baseSha = await repo.commit("labels.js", 'const label = "あ"; // \uFFFD\n');
    await writeFile(join(repo.path, ".gitattributes"), "labels.js -diff\n");
    const headSha = await repo.commit("labels.js", 'const label = "い"; // \uFFFD\n');
    const prepared = await prepareInput({ root: join(directory, "run"), source: repo.path, headSha, baseSha, withDiff: true });
    const lines = prepared.full.flatMap((part) => part.lines);
    assert.ok(lines.includes('-const label = "あ"; // \uFFFD'));
    assert.ok(lines.includes('+const label = "い"; // \uFFFD'));
  });
});

test("a submodule pinned to a new commit is reviewed even with ignore = all", async () => {
  await scratch(async (directory, repo) => {
    // Stage gitlinks directly. No submodule repository is created or fetched.
    const pin = (id) => repo.git("update-index", "--add", "--cacheinfo", "160000", id, "lib");
    await writeFile(join(repo.path, ".gitmodules"), '[submodule "lib"]\n\tpath = lib\n\tignore = all\n');
    repo.git("add", ".gitmodules");
    pin(A);
    repo.git("commit", "-qm", "pin library");
    const baseSha = repo.git("rev-parse", "HEAD");
    pin(B);
    repo.git("commit", "-qm", "update library");
    const changes = [];
    for (const kind of ["only", "mixed"]) {
      if (kind === "mixed") {
        await writeFile(join(repo.path, "app.js"), "useLibrary();\n");
        repo.git("add", "app.js");
        repo.git("commit", "-qm", "use library");
      }
      const headSha = repo.git("rev-parse", "HEAD");
      const prepared = await prepareInput({ root: join(directory, kind), source: repo.path, headSha, baseSha, withDiff: true });
      const lines = prepared.full.flatMap((part) => part.lines);
      changes.push(lines.filter((line) => /^[+-]Subproject commit /.test(line)));
      assert.equal(lines.includes("+useLibrary();"), kind === "mixed");
    }
    const expected = ["-Subproject commit " + A, "+Subproject commit " + B];
    assert.deepEqual(changes, [expected, expected]);
  });
});

test("consistency checks prepare a checkout without a diff", async () => {
  await scratch(async (directory, repo) => {
    const common = { source: repo.path, headSha: repo.head, baseSha: repo.base };
    // A consistency check gets the checkout and no diff.
    const plain = await prepareInput({ ...common, root: join(directory, "plain"), withDiff: false });
    assert.deepEqual([plain.full, plain.mergeBase], [null, null]);
    assert.deepEqual((await readdir(plain.input)).sort(), ["checkout", "gitconfig", "no-hooks"]);
  });
});

test("the whole diff starts at the merge base selected by GitHub", async () => {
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
