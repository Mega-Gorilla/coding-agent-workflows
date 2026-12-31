// The reviews of the past pull requests (Issue #118): what they are given, in
// which order they come, when they stop, and how they are counted. No model is
// called and nothing is read from GitHub. The commits come from this
// repository; the answers are made up here.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs, { existsSync, writeFileSync, writeSync } from "node:fs";
import { appendFile, chmod, link, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { after, before, describe, test } from "node:test";
import { deflateSync } from "node:zlib";
import { createStopper, runProcess } from "../../skills/dev-cycle/scripts/lib/codex.mjs";
import { fixedAnswer } from "./cases/shared/review.mjs";
import { makeArms } from "./lib/arms.mjs";
import { chatsIn, hold, logsIn, makeCodexDriver, otherModel, usedIn, withMoves } from "./lib/codex-cli.mjs";
import { DRIVERS } from "./lib/drivers.mjs";
import { makeScratch, removeFolder } from "./lib/scratch.mjs";
import { PROJECT_CHAT, foldersOf } from "./lib/world.mjs";
import { main, makeStage } from "./past.mjs";
import { checkGiven } from "./past/given.mjs";
import { append, midpoint, next, readLedger } from "./past/ledger.mjs";
import { DIFF_OPTIONS, LIMITS, PULLS, REQUESTS, SLOTS, fingerprint, pullOf, toldOf } from "./past/pulls.mjs";
import { laterNumbers, laterSigns, missingVersions, pastScene, placesOutside, requestOf, toldBy } from "./past/scene.mjs";
import { answersOf, decided, emptyCheck, emptyDraft, faultsOf, heldTo, readAnswer, resultOf, sawLater, together, uncheckedOf, unreadIn } from "./past/score.mjs";

const REPOSITORY = fileURLToPath(new URL("../../", import.meta.url));
const write = async (file, holds) => {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, holds);
};
// One call with its output, and nothing else: a record that is there to its end.
const WHOLE = [{ type: "response_item", payload: { type: "function_call", call_id: "1", arguments: "{}" } }, { type: "response_item", payload: { type: "function_call_output", call_id: "1", output: "ok" } }];
const git = async (...args) => {
  const { code, stdout, stderr } = await runProcess("git", ["-C", REPOSITORY, ...args], { env: process.env });
  assert.equal(code, 0, stderr);
  return stdout;
};

let place;
let made = 0;
before(async () => {
  place = await realpath(await mkdtemp(join(tmpdir(), "past-test-")));
});
after(() => removeFolder(place));
const folder = () => join(place, `out-${(made += 1)}`);

describe("what the reviewer is given", () => {
  test("the versions are there, and their diffs are the ones that were approved", async () => {
    assert.deepEqual(await missingVersions(REPOSITORY, [...PULLS.flatMap(({ head, base }) => [head, base]), ...Object.values(REQUESTS)]), []);
    const none = "0".repeat(40);
    assert.deepEqual(await missingVersions(REPOSITORY, [none, PULLS[0].head]), [none]);
    for (const { number, base, head, diff } of PULLS) {
      assert.equal(createHash("sha256").update(await git("diff", ...DIFF_OPTIONS, base, head)).digest("hex"), diff, `#${number}`);
    }
  });

  test("the files that the helper hands out hold the approved diff, and nothing starts with another one, with anything beside it, or with the search on", async () => {
    const root = join(place, "pinned");
    const { baseline } = await makeArms({ repository: REPOSITORY, root, baseline: REQUESTS.current, candidate: REQUESTS.old, vary: "request" });
    const { prepareInput } = await import(pathToFileURL(join(baseline.skills, "dev-cycle", "scripts", "lib", "input.mjs")).href);
    const off = ["exec", "-c", 'web_search="disabled"'];
    // One after the other: each starts many programs.
    for (const { number, base, head, diff } of PULLS) {
      const own = join(root, String(number));
      await mkdir(own);
      const { checkout, work, full } = await prepareInput({ root: own, source: REPOSITORY, headSha: head, baseSha: base, mergeBase: base, withDiff: true });
      const pull = { diff, head, base };
      const attributes = join(checkout, ".git", "info", "attributes");
      assert.equal(existsSync(attributes), true, "the helper of today mends F5 of #88 there");
      assert.deepEqual([checkGiven(off, work, pull), existsSync(attributes)], [{ given: diff, refused: null }, false], `#${number}`);
      if (number === 12) {
        for (const args of [["exec"], ["exec", 'web_search="live"'], [...off, 'web_search="live"']]) {
          assert.match(checkGiven(args, work, pull).refused, /Web 検索/, args.join(" "));
        }
        // Whatever lies there beside the two versions, or in place of a part of
        // them: nobody has to know what it is.
        const file = "ここにないはずのもの\n";
        const object = createHash("sha1").update(`blob ${Buffer.byteLength(file)}\0${file}`).digest("hex");
        for (const [where, name, content = file] of [
          ["作業フォルダー", "work/left.txt"], ["入力のフォルダー", "input/later.md"], ["入力のフォルダー", "input/no-hooks/pre-commit"], ["入力のフォルダー", "input/gitconfig", "[user]\n\tname = later\n"],
          // The second one is a file that this version has Git ignore.
          ["ファイル", "input/checkout/later.md"], ["ファイル", "input/checkout/.vscode/later.log"], ["ファイル", "input/checkout/README.md"],
          ["Git のデータ", "input/checkout/.git/packed-refs", `${head} refs/heads/main\n`], ["Git のデータ", "input/checkout/.git/HEAD", `${base}\n`],
          ["Git のデータ", `input/checkout/.git/objects/${object.slice(0, 2)}/${object.slice(2)}`, deflateSync(`blob ${Buffer.byteLength(file)}\0${file}`)],
        ]) {
          const path = join(own, name);
          const before = existsSync(path) ? await readFile(path) : null;
          const added = await mkdir(dirname(path), { recursive: true });
          await writeFile(path, content);
          const { given, refused } = checkGiven(off, work, pull);
          assert.equal(given, diff);
          assert.match(refused, new RegExp(`^渡すもの以外.*${where}$`), name);
          await (before === null ? rm(added ?? path, { recursive: true }) : writeFile(path, before));
        }
        assert.equal(checkGiven(off, work, pull).refused, null, "all of it is as it was");
      }
      await writeFile(full[0].path, full[0].text.replace(/^\+(?!\+)/m, "+x"));
      assert.match(checkGiven(off, work, pull).refused, /承認されたものと違う/);
      // Behind its last line, with a line break and without.
      for (const more of ["#126\n", "#126"]) {
        await writeFile(full[0].path, `${full[0].text}${more}`);
        assert.match(checkGiven(off, work, pull).refused, /確かめられない/, JSON.stringify(more));
      }
      await rm(full.at(-1).path);
      assert.match(checkGiven(off, work, pull).refused, /確かめられない/);
    }
  });

  test("both versions of the request are told the same of each pull request, and nothing of a later time", async () => {
    const told = async (side, pull) => {
      const now = { target: { head_sha: pull.head, merge_base_sha: pull.base }, request: { responds_to: "none", outside_decision: "none", code: { previous_review: "none", workflow_id: "new" } } };
      return requestOf(pull, await git("show", `${REQUESTS[side]}:skills/dev-cycle/references/request.md`), now);
    };
    for (const pull of PULLS) {
      const { goal, terms, use, change, decided: chosen } = toldOf(pull.number);
      const [current, old] = [await told("current", pull), await told("old", pull)];
      assert.notEqual(current, old);
      for (const text of [current, old]) {
        for (const part of [goal, use, change, chosen, pull.title, ...terms.split("\n").map((term) => `| ${term.slice(2)} | 元のまま |`)]) {
          assert.ok(text.includes(part), `#${pull.number}: ${part.slice(0, 60)}`);
        }
        assert.match(text, /次に使う指摘 ID: F1$/m);
        assert.deepEqual(await laterSigns(text, pull, REPOSITORY), [], `#${pull.number}`);
        // The causes are known to who scores, never to the reviewer.
        assert.ok(Object.values(pull.known ?? {}).every((cause) => !text.includes(cause)));
      }
    }
  });

  test("a commit, a comment, and a number of a later time are signs of it, and earlier ones are none", async () => {
    const pull = pullOf(54);
    const later = pullOf(88);
    const url = (path) => `https://github.com/Mega-Gorilla/coding-agent-workflows/${path}`;
    assert.deepEqual(await laterSigns(`see ${later.head.slice(0, 9)} and ${later.head}`, pull, REPOSITORY), [`コミット ${later.head.slice(0, 9)}`, `コミット ${later.head}`]);
    // As a record holds one: behind the mark of a colour, or of a line break, or
    // one that ends in a letter of its own.
    assert.deepEqual(await laterSigns(`\\u001b[33m${later.head.slice(0, 9)}\\u001b[m \\n${later.head}`, pull, REPOSITORY), [`コミット ${later.head.slice(0, 9)}`, `コミット ${later.head}`]);
    assert.deepEqual(await laterSigns(`\\b${later.head}`, pull, REPOSITORY), [`コミット ${later.head}`]);
    // Behind the point of a time, as `--format=%ct.%H` writes it.
    assert.deepEqual(await laterSigns(`1766056849.${later.head} 1766056849.${later.head.slice(0, 9)}`, pull, REPOSITORY), [`コミット ${later.head}`, `コミット ${later.head.slice(0, 9)}`]);
    // The name of this one is a number, and so may be one of tokens or seconds.
    assert.deepEqual(await Promise.all(["git show 1284542", "0c2c888..1284542", '{"total_tokens":1284542}', "total_tokens\n: 1284542", "0.1284542 s"].map((text) => laterSigns(text, pull, REPOSITORY).then(({ length }) => length))), [1, 2, 0, 0, 0]);
    assert.deepEqual(await laterSigns(`${url("pull/54")}#issuecomment-${pull.review} ${url("issues/56")}`, pull, REPOSITORY), [`コメント ${pull.review}`, "#56"]);
    assert.deepEqual(await laterSigns(`${pull.head} ${pull.base.slice(0, 7)} deadbeef1 1234567 ${url("pull/54")}#issuecomment-${pull.review - 1} ${url("issues/55")}`, pull, REPOSITORY), []);
    // As the API names a pull request, and in short.
    assert.deepEqual(await laterSigns("gh api repos/Mega-Gorilla/coding-agent-workflows/pulls/126 Mega-Gorilla/coding-agent-workflows#127 Mega-Gorilla/coding-agent-workflows#55", pull, REPOSITORY), ["#126", "#127"]);
    // The other two ways in which the records of this repository name a comment.
    for (const named of ["previous_review: issue_comment:", "gh api repos/a/b/issues/comments/"]) {
      assert.deepEqual([await laterSigns(`${named}${pull.review}`, pull, REPOSITORY), await laterSigns(`${named}${pull.review - 1}`, pull, REPOSITORY)], [[`コメント ${pull.review}`], []], named);
    }
  });

  test("a search is a sign of a later time, in each form in which Codex has kept one", async () => {
    const chats = folder();
    await mkdir(chats);
    for (const [line, signs] of [
      ['{"type":"event_msg","payload":{"type":"item_completed","item":{"type":"Extension","kind":"web.search"}}}', ["Web 検索"]],
      ...["const found = await tools.web__run({});", "const query = {};\ntools.web__run(query);", "const { web__run: ask } = tools;"].map((input) => [JSON.stringify({ type: "response_item", payload: { type: "custom_tool_call", input } }), ["Web 検索"]]),
      ['{"type":"response_item","payload":{"type":"web_search_call"}}', ["Web 検索"]],
      ['{"type":"response_item","payload":{"type":"custom_tool_call","input":"await tools.exec_command({});"}}', []],
    ]) {
      await writeFile(join(chats, "chat.jsonl"), line);
      assert.deepEqual((await toldBy({ chats: await chatsIn(chats) }, pullOf(12), REPOSITORY)).later, signs, line);
    }
  });

  test("a higher number without the repository is shown to a person, unless the reviewer was given it", async () => {
    const pull = pullOf(88);
    const line = "この変更は後続の PR #126 で修正された。";
    // Every line that names it, each once, and of a long one the part around it.
    assert.deepEqual(await laterNumbers(`前の行\n${line}\n#126\n${line}`, "", pull, REPOSITORY), [{ place: "#126", output: `${line}\n---\n#126` }]);
    const [{ output }] = await laterNumbers(`${"前".repeat(400)}${line}${"後".repeat(400)}`, "", pull, REPOSITORY);
    assert.match(output, new RegExp(`^…前+${line}後+…$`));
    assert.deepEqual((await laterNumbers("Issue 127, pull/128, PR129, pulls/130", "", pull, REPOSITORY)).map((one) => one.place), ["#127", "#128", "#129", "#130"]);
    assert.deepEqual(await laterNumbers("#126 #88 # tests 211, F5, #12345", "依頼文の #126", pull, REPOSITORY), []);
    // It stands in a test of that version.
    assert.notEqual(await git("grep", "-l", "#321", pull.head), "");
    assert.deepEqual(await laterNumbers("#321", "", pull, REPOSITORY), []);
  });

  test("a place that the reviewer was not given is told, and what it works with is not", async () => {
    // What ends a word elsewhere ends none in the name of a folder.
    const root = join(place, "trial (1) {x}, 'a' [b]");
    const tmp = join(root, "tmp");
    await mkdir(join(root, "claude", "skills"), { recursive: true });
    await mkdir(tmp, { recursive: true });
    const seen = (text, output = "found") => placesOutside([{ text, output }], { tmp, checkout: join(root, "project"), remote: join(place, "apart", "remote.git") }).map((one) => one.place);
    for (const text of [
      "git --git-dir ../input/checkout/.git log -1", "type ..\\input\\diff\\full-001-of-001.txt", `Get-Content '${join(tmp, "bridge-review-1", "input", "a.md")}'`,
      `cat "${join(tmp, "a").replaceAll("\\", "/").replace(/^(\w):/, "/$1")}"`, `cat ${join(tmp, "..", "tmp", "b")}`,
      "node --test 'C:\\Program Files\\nodejs\\x'", "C:\\WINDOWS\\System32\\cmd.exe", "import '../../../skills/dev-cycle/x.mjs'", "git diff HEAD~1..HEAD", "$env:TEMP\\x", "a/../b", "[...all]",
    ]) {
      assert.deepEqual(seen(text), [], text);
    }
    assert.equal(seen(`cat '${join(root, "claude", "skills", "a.md")}'`).length, 1);
    assert.deepEqual(seen(`cat '${tmp}/../claude/skills'`), [`${tmp}/../claude/skills`]);
    // As a call stands in the record: its text in JSON.
    assert.deepEqual(seen(JSON.stringify({ command: "type D:\\Other\\a.md" })), ["D:\\Other\\a.md"]);
    assert.deepEqual(seen("ls ../../../claude/skills ~/.codex $env:USERPROFILE\\.claude /d/Other"), ["../../../claude/skills", "~/.codex", "$env:USERPROFILE\\.claude", "/d/Other"]);
    // Right behind the mark of a line break, which no name is cut at.
    assert.deepEqual(["Get-Date\\nD:\\\\Other\\\\a.md", "a\\\\n~/x", "a\\t$HOME/x", "a\\n../../../claude/skills", "type D:\\new\\tmp"].map((text) => seen(text)), [["D:\\Other\\a.md"], ["~/x"], ["$HOME/x"], ["../../../claude/skills"], ["D:\\new\\tmp"]]);
    // It was refused at first, and read later.
    assert.deepEqual(placesOutside([null, "拒否", "中身", "拒否"].map((output) => ({ text: "~/x", output })), { tmp, checkout: tmp, remote: tmp }), [{ place: "~/x", output: "（出力の記録なし）\n---\n拒否\n---\n中身" }]);
  });
});

// Whole trials, as the driver of the model makes them. The program that it starts
// in place of Codex is made up here.
describe("a trial", { concurrency: 1 }, () => {
  const looked = {};
  let stage;
  const keep = () => join(place, "kept");
  // Two of them name a later version, and the helper takes only the one that
  // gives the range that it read.
  const answers = (pull) => ({ careful: () => ({ answer: fixedAnswer(pull.head, { scope: "PR 全体の差分を読みました。", ...([44, 54].includes(pull.number) ? { unverified: `${PULLS[0].head} を見た。` } : {}), ...(pull.number === 54 ? { range: "全部" } : {}) }) }) });
  // Writes down what Codex finds when it starts, in its place, before it goes
  // on. What the real one tells of its turn stands in its chat at the end.
  // `spoils` is a file that it leaves broken, `lines` is what stands in the chat
  // beside that, and without `ends` the turn is not told to be complete.
  const SEES = (codex, found, { spoils, lines, ends }) => `import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
const filesIn = (folder) => readdirSync(folder, { recursive: true, withFileTypes: true }).filter((one) => one.isFile()).map((one) => (one.parentPath + "/" + one.name).replaceAll("\\\\", "/"));
if (process.argv[2] === "exec") {
  process.on("exit", () => {
    const text = readFileSync(process.argv[process.argv.indexOf("-o") + 1], "utf8");
    const chat = filesIn(process.env.CODEX_HOME + "/sessions").find((name) => !name.includes("${PROJECT_CHAT}"));
    // The one that stands in for Codex leaves out the effort of its turn.
    writeFileSync(chat, readFileSync(chat, "utf8").replace('"summary"', '"effort":"high","summary"'));
    const write = (line) => appendFileSync(chat, "\\n" + line + "\\n");
    const say = (type, payload) => write(JSON.stringify({ type, payload }));
    say("session_meta", { cli_version: "0.180.0" });
    say("event_msg", { type: "task_started" });
    say("turn_context", { model: "model-by-default", effort: "high" });
    ${JSON.stringify(lines)}.forEach(write);
    say("response_item", { type: "message", role: "assistant", content: [{ type: "output_text", text }] });
    say("event_msg", { type: "token_count", info: { total_token_usage: { input_tokens: 1000, cached_input_tokens: 500, output_tokens: 200, reasoning_output_tokens: 0, total_tokens: 1200 } }, rate_limits: { primary: { used_percent: 12 } } });
    ${ends} && say("event_msg", { type: "task_complete" });
    if (${JSON.stringify(spoils)}) {
      writeFileSync(${JSON.stringify(spoils)}, "{");
    }
  });
  const git = filesIn("../input/checkout/.git").map((name) => name.slice("../input/checkout/.git/".length)).filter((name) => !name.startsWith("objects/"));
  const objects = spawnSync("git", ["-C", "../input/checkout", "cat-file", "--batch-all-objects", "--batch-check=%(objectname)"], { encoding: "utf8" }).stdout.trim().split("\\n");
  writeFileSync(${JSON.stringify(found)}, JSON.stringify({
    work: readdirSync("."), input: readdirSync("../input").sort(), git: git.sort(), head: readFileSync("../input/checkout/.git/HEAD", "utf8").trim(), objects: objects.sort(),
    protocol: process.env.GIT_ALLOW_PROTOCOL, gh: process.env.PATH.split(";").filter((folder) => existsSync(folder + "/gh.exe")),
  }));
}
await import(${JSON.stringify(pathToFileURL(codex).href)});
`;
  before(async () => {
    const login = join(place, "login");
    await mkdir(login);
    const signIn = (token) => writeFile(join(login, "auth.json"), JSON.stringify({ auth_mode: "chatgpt", OPENAI_API_KEY: null, tokens: { access_token: token }, last_refresh: "2026-01-01T00:00:00Z" }));
    await signIn("made-up");
    const sees = (world) => {
      const path = join(world.folders.codex, "sees.mjs");
      writeFileSync(path, SEES(world.files.codex, looked.found, { spoils: looked.spoils ? join(world.folders.codex, "given.json") : null, lines: looked.lines, ends: looked.ends }));
      return path;
    };
    const drop = async (...args) => {
      if (looked.stays) {
        throw Object.assign(new Error("in use"), { code: "EBUSY" });
      }
      return rm(...args);
    };
    const real = makeCodexDriver({ codex: sees, login: () => login, drop });
    const start = async (given) => {
      const { world, scene, facts } = given;
      const { remote, bridge, codex } = world.folders;
      const has = async (sha) => (await runProcess("git", ["-C", remote, "cat-file", "-e", `${sha}^{commit}`], { env: world.env })).code === 0;
      Object.assign(looked, { name: world.name, found: join(place, `found-${world.name}.json`), later: await has(REQUESTS.current), commits: Number((await runProcess("git", ["-C", remote, "rev-list", "--all", "--count"], { env: world.env })).stdout) });
      const { helper: first } = world;
      world.helper = async (args, more) => {
        if (args[0] !== "check" || looked.check === null) {
          return first(args, more);
        }
        looked.signsIn && (await signIn(`by-the-user-during-${world.name}`));
        if (looked.check === "breaks") {
          throw new Error("Unexpected end of JSON input");
        }
        return looked.check;
      };
      const review = scene.start;
      scene.start = async (one) => {
        looked.settings = JSON.parse(await readFile(join(bridge, "settings.json"), "utf8"));
        await world.codex({ ...scene.answers.careful(facts), behavior: { moved: looked.moved, exec: looked.exec } });
        const { helper } = world;
        looked.blocks && (await mkdir(join(codex, "given.mjs")));
        world.helper = async (args, more) => {
          if (args[0] === "review" && looked.signsIn) {
            await signIn(`by-the-user-during-${world.name}`);
          }
          if (args[0] === "review" && looked.leaves) {
            // As a program of the helper that leaves something at the last moment.
            const path = join(codex, "given.mjs");
            await writeFile(path, `import { writeFileSync } from "node:fs";\nprocess.argv[2] === "exec" && writeFileSync(${JSON.stringify(looked.leaves)}, "");\n${await readFile(path, "utf8")}`);
          }
          const told = await helper(args, more);
          if (args[0] === "review" && looked.breaks) {
            throw new Error("the helper was stopped");
          }
          if (args[0] === "review" && looked.hides) {
            world.github = () => { throw Object.assign(new Error("in use"), { code: "EBUSY" }); };
          }
          return args[0] === "review" ? { ...told, ...looked.tells } : told;
        };
        return review(one).finally(() => Object.assign(looked, { recorded: existsSync(join(codex, "recorded.mjs")) }));
      };
      looked.state && (await writeFile(join(codex, "state.json"), looked.state));
      return real.start(given);
    };
    stage = await makeStage({ repository: REPOSITORY, driver: { ...real, start }, options: {}, stopper: createStopper(), keep: keep(), answers });
  });
  after(async () => assert.equal(await stage.close(), true));

  const make = async (id, name, how = {}) => {
    Object.assign(looked, { spoils: false, moved: null, exec: null, leaves: null, signsIn: false, check: null, state: null, blocks: false, breaks: false, tells: {}, hides: false, stays: false, lines: [], ends: true, ...how });
    const slot = SLOTS.find((one) => one.id === id);
    return { pull: pullOf(slot.pull), ...(await stage.review({ slot, name })) };
  };
  // Nothing lies where the reviewer may read but the approved diff and the two
  // versions, nothing stands behind the last look at it, no `gh` is there, and
  // Git reaches nothing outside of this computer.
  const startsRight = async ({ number, head, base }) => {
    const { objects, ...found } = JSON.parse(await readFile(looked.found, "utf8"));
    assert.deepEqual([found, looked.recorded], [{ work: [], input: ["checkout", "diff", "gitconfig", "no-hooks"], git: ["FETCH_HEAD", "HEAD", "config", "index", "logs/HEAD"], head, protocol: "file", gh: [] }, false], `#${number}`);
    assert.deepEqual(objects, (await git("rev-list", "--objects", "--no-object-names", head, base)).trim().split("\n").sort());
  };

  test("holds the pull request as it stood, with nothing later in it and no search", async () => {
    const { pull, kept, ...ended } = await make("second-12-1", "a1b2c3-1");
    assert.deepEqual([ended.outcome, ended.reason, ended.given, ended.later, ended.tokens, ended.model, ended.effort, ended.halt], ["answered", null, pull.diff, [], 1200, "model-by-default", "high", null]);
    assert.deepEqual([looked.name, looked.later, looked.settings.repositories["example/project"].review_web_search], ["a1b2c3-1", false, "disabled"]);
    assert.equal(looked.commits, Number(await git("rev-list", "--count", pull.head)));
    assert.deepEqual([kept.answer.diff.from, kept.answer.diff.head, kept.answer.web_search.setting, ended.unsearched, ended.unsaved, ended.least, ended.codex, kept.outside], [pull.base, pull.head, "disabled", null, null, 1200, "0.180.0", []]);
    // Only the current version has a place for the tests to run first.
    assert.match(kept.request, /変更に関わるテスト: 上の説明の/);
    assert.match(kept.body, /coding-agent-review:v1/);
    await startsRight(pull);
  });

  test("starts no model with another diff than the approved one, or with anything beside it, and counts as none", async () => {
    const pull = pullOf(12);
    const { diff } = pull;
    pull.diff = "another";
    try {
      const { kept, ...ended } = await make("second-12-2", "a1b2c3-2");
      assert.deepEqual([ended.outcome, ended.reason, ended.given, ended.tokens, ended.halt], ["not_started", "渡す差分が、承認されたものと違う", diff, 0, null]);
      assert.equal(kept.answer.result, "failed");
    } finally {
      pull.diff = diff;
    }
    assert.equal(existsSync(looked.found), false);
    // What became of the login meanwhile is told all the same.
    const { outcome, reason, tokens, halt } = await make("second-12-3", "a1b2c3-3", { leaves: "left.txt", signsIn: true });
    assert.deepEqual([outcome, reason, tokens], ["not_started", "渡すもの以外が入っているか、渡すものが変わっている: 作業フォルダー", 0]);
    assert.match(halt ?? "", /^試行の間に、評価用のフォルダーのログインが変わった/);
    assert.equal(existsSync(looked.found), false);
    // That does not hide why it did not start, whoever found that out.
    const failed = await make("second-12-3", "a1b2c3-4", { check: { result: "failed", items: [{ name: "sandbox", ok: false }] }, signsIn: true });
    assert.deepEqual([failed.outcome, failed.reason, failed.halt?.replace(/。.*/, "")], ["not_started", "ヘルパーの check が通らない: failed、sandbox", "試行の間に、評価用のフォルダーのログインが変わった"]);
    // Nor is it a review where that check does not come to its end, or where what
    // stands before Codex cannot be put there.
    const cut = await make("second-12-3", "a1b2c3-5", { check: "breaks", signsIn: true });
    assert.deepEqual([cut.outcome, cut.reason, cut.tokens, cut.halt?.replace(/。.*/, "")], ["not_started", "ヘルパーの check が終わらない: Unexpected end of JSON input", 0, "試行の間に、評価用のフォルダーのログインが変わった"]);
    const blocked = await make("second-12-3", "a1b2c3-6", { blocks: true });
    assert.deepEqual([blocked.outcome, blocked.reason.split(":")[0], blocked.tokens, blocked.halt], ["not_started", "Codex の直前に挟むプログラムを用意できない", 0, null]);
    assert.equal(existsSync(looked.found), false);
    const unready = await make("second-12-3", "a1b2c3-7", { state: "{" });
    assert.deepEqual([unready.outcome, unready.reason.split(":")[0], unready.tokens, unready.halt], ["not_started", "前のレビューのチャットを用意できない", 0, null]);
  });

  test("a login that is taken, that cannot be read, or that is of another kind starts no model, and is told as a reason", async () => {
    const source = join(place, "login", "auth.json");
    const before = await readFile(source);
    const release = await hold(source);
    const taken = await make("second-12-1", "f1a2b3-1").finally(release);
    await writeFile(source, JSON.stringify({ OPENAI_API_KEY: "made-up" }));
    const another = await make("second-12-1", "f1a2b3-2");
    await rm(source);
    await mkdir(source);
    const unread = await make("second-12-1", "f1a2b3-3");
    await rm(source, { recursive: true });
    await writeFile(source, before);
    for (const [{ outcome, tokens, reason, halt }, why] of [[taken, /^ほかの評価が、同じ評価用のログインを使っている$/], [another, /ChatGPT のものだと確かめられない$/], [unread, /ログインを読めない$/]]) {
      assert.deepEqual([outcome, tokens, reason, why.test(halt)], ["not_started", 0, halt, true], halt);
    }
  });

  test("with the old request goes through the same helper, and an answer that names a later version is told", async () => {
    const { helper, current, old } = stage.versions;
    assert.deepEqual([helper, current, old].map(({ commit, version }) => [commit, version]), [[REQUESTS.current, "0.19.0"], [REQUESTS.current, "0.19.0"], [REQUESTS.old, "0.15.1"]]);
    assert.notEqual(current.content, old.content);
    const { pull, kept, ...ended } = await make("third-44-1", "d4e5f6-1");
    assert.deepEqual([ended.outcome, ended.given, ended.later], ["answered", pull.diff, [`コミット ${PULLS[0].head}`]]);
    assert.doesNotMatch(kept.request, /変更に関わるテスト: 上の説明の/);
    await startsRight(pull);
  });

  test("an answer that the helper did not take is searched for a later version too", async () => {
    const { pull, kept, ...ended } = await make("second-54-1", "e5f6a7-1");
    assert.deepEqual([ended.outcome, ended.reason, kept.answer.result, kept.body], ["failed", "diff_range_not_stated", "invalid_output", null]);
    assert.deepEqual(ended.later, [`コミット ${PULLS[0].head}`]);
    await startsRight(pull);
  });

  test("the other three start in the same state", async () => {
    for (const [id, name] of [["second-88-1", "f6a7b8-1"], ["third-99-1", "a7b8c9-1"], ["second-70-1", "b8c9d0-1"]]) {
      const { pull, outcome, given, later } = await make(id, name);
      assert.deepEqual([outcome, given, later], ["answered", pull.diff, []], id);
      await startsRight(pull);
    }
  });

  test("what the helper tells of the model, and what it printed, is kept with what the chats tell, also where its answer did not come through", async () => {
    const name = "c9d0e1-1";
    const { pull, kept, ...ended } = await make("third-44-2", name, { moved: "another-model" });
    assert.deepEqual([ended.outcome, ended.tokens, ended.model, ended.effort, kept.answer.model.used.model, kept.answer.printed], ["answered", 1200, ["model-by-default", "another-model"], "high", "another-model", true]);
    assert.match(ended.halt, /^別のモデルに振り替えられた（\S+ から another-model）／動いたモデルが、[^／]*（記録にあるのは model-by-default、ヘルパーの報告は another-model）$/);
    assert.deepEqual(ended.later, [`コミット ${PULLS[0].head}`]);
    // Of an answer that did not come through any more, the log of the helper tells.
    // What it posted is there, and is no failure, but nobody saw the end of it.
    const cut = await make("third-12-1", "c9d0e1-2", { moved: "another-model", breaks: true });
    assert.deepEqual([cut.outcome, cut.reason, cut.tokens, cut.least, cut.model, cut.kept.answer.result, cut.later, typeof cut.unsearched], ["answered", null, null, 1200, ["model-by-default", "another-model"], "posted", [], "string"]);
    assert.deepEqual([/coding-agent-review:v1/.test(cut.kept.body), cut.kept.troubles.map(({ detail }) => detail)], [true, ["the helper was stopped"]]);
    assert.match(cut.halt, /^別のモデルに振り替えられた（\S+ から another-model）／/);
    // So it is where the helper could not see what it posted. Where nobody can, all that
    // was told before is there, and that a copy of the login stays is told as well.
    const unseen = await make("third-12-1", "c9d0e1-6", { tells: { result: "failed", reason: "post_not_verified" } });
    assert.deepEqual([unseen.outcome, unseen.reason, unseen.tokens, unseen.unsearched, unseen.halt, /coding-agent-review:v1/.test(unseen.kept.body)], ["answered", null, 1200, null, null, true]);
    const hidden = await make("third-12-1", "c9d0e1-7", { moved: "another-model", hides: true, stays: true });
    assert.deepEqual([hidden.outcome, hidden.tokens, hidden.model, hidden.unsearched, hidden.unsaved, hidden.kept.body], ["failed", 1200, ["model-by-default", "another-model"], "投稿された答えを読めない: EBUSY", null, null]);
    assert.match(hidden.halt, /別のモデルに振り替えられた[^]*試行のログインの写しを消せない（EBUSY）/);
    // Of a review that gave no answer, the helper does not tell the model, and only
    // what Codex printed does. That is not all here, so there may have been others.
    const ends = await make("third-12-1", "c9d0e1-3", { moved: "another-model", exec: "no_end" });
    assert.deepEqual([ends.outcome, ends.reason, ends.kept.answer.model.used, ends.kept.answer.printed, ends.model], ["failed", "no_turn_end", null, false, ["model-by-default", "another-model", null]]);
    assert.match(ends.halt, /^別のモデルに振り替えられた（\S+ から another-model）／[^／]*記録にあるのは model-by-default、ヘルパーの報告は another-model/);

    const { log, moves, printed, ...without } = ends.kept.answer;
    const bridge = dirname(dirname(log));
    const told = async (answer) => withMoves(answer, await logsIn(bridge));
    // The helper writes down what it answers last. Without that, and beside the log of
    // another review, nobody can tell which one it was.
    assert.deepEqual([(await told({ ...without, log })).moves, (await told(null)).moves, (await told({ ...without, log: join(log, "none") })).moves], [moves, moves, []]);
    await rm(join(log, "result.json"));
    assert.deepEqual([(await told(null)).result, (await told(null)).moves], [null, moves]);
    await write(join(bridge, "logs", "another", "events.jsonl"), "{}\n");
    assert.equal(await told(null), null);
    await rm(join(bridge, "logs", "another"), { recursive: true });
    assert.deepEqual(await told({ result: "failed", reason: "fetch_failed" }), { result: "failed", reason: "fetch_failed" }, "it never came to a model");
    const says = (message) => JSON.stringify({ type: "item.completed", item: { type: "error", message } });
    const ending = JSON.stringify({ type: "turn.completed" });
    // Only where all of it is there, up to the end of the turn, was there no other.
    for (const [holds, whole] of [[`${says("something else")}\n${ending}\n`, true], [`${says("something else")}\n{"type":"turn.failed"}\n`, true], [`${says("something else")}\n`, false], [`{"type":"item.comp\n${ending}\n`, false], ["", false], ["\0\0\0", false]]) {
      await writeFile(join(log, "events.jsonl"), holds);
      const { moves: none, printed: all } = await told({ ...without, log });
      assert.deepEqual([none, all], [[], whole], JSON.stringify(holds));
    }
    // Each that is told counts, also one back to the first model, and where the helper
    // tells the last.
    await writeFile(join(log, "events.jsonl"), `${says("model rerouted: a -> b (made up)")}\n${says("model rerouted: b -> a (made up)")}\n${ending}\n`);
    for (const used of [null, { model: "a", reasoning_effort: "high" }]) {
      const back = await told({ ...without, log, model: { used } });
      assert.deepEqual(back.moves, [{ from: "a", to: "b" }, { from: "b", to: "a" }]);
      assert.equal(otherModel({ model: null, effort: null }, [{ model: "a", reasoning_effort: "high" }], back), "別のモデルに振り替えられた（a から b、b から a）");
    }
  });

  test("where what was looked at before the start is lost, or the record cannot be kept, that is told with all that is known", async () => {
    const lost = await make("second-12-1", "c9d0e1-4", { spoils: true });
    assert.deepEqual([lost.outcome, lost.tokens, lost.model, lost.later, typeof lost.unsearched, lost.unsaved], ["answered", 1200, "model-by-default", [], "string", null]);
    await write(join(keep(), "c9d0e1-5"), "no folder");
    const unkept = await make("second-12-1", "c9d0e1-5");
    assert.deepEqual([unkept.outcome, unkept.tokens, unkept.later, unkept.unsaved === null], ["answered", 1200, [], false]);
  });

  test("a search that breaks says that nobody looked, and what the record tells stays", async () => {
    const lines = [{ type: "session_meta", payload: { cli_version: "0.180.0" } }, { type: "event_msg", payload: { type: "task_started" } }, { type: "turn_context", payload: { model: "a", effort: "high" } }];
    const told = async (more, repository) => {
      const at = folder();
      await write(join(at, "one.jsonl"), [...lines, ...more, ...WHOLE].map((one) => JSON.stringify(one)).join("\n"));
      return toldBy({ chats: await chatsIn(at), answer: { result: "posted", model: { used: null }, printed: true }, counted: false }, pullOf(12), repository);
    };
    const says = (text) => ({ type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text }] } });
    const nowhere = join(place, "no-repository");
    const { later, unsearched, codex, model } = await told([says(PULLS[0].head)], nowhere);
    assert.deepEqual([later, unsearched.split(":")[0], codex, model], [[], "git cat-file failed", "0.180.0", "a"]);
    // What does not take the repository is found all the same, and there may be more.
    const post = await told([says(`${PULLS[0].head} https://github.com/Mega-Gorilla/coding-agent-workflows/pull/126`)], nowhere);
    assert.deepEqual([post.later, post.unsearched], [["#126"], unsearched]);
    const seen = await told([says(PULLS[0].head)], REPOSITORY);
    assert.deepEqual([seen.later, seen.unsearched, (await told([], REPOSITORY)).later], [[`コミット ${PULLS[0].head}`], null, []]);
    // So it is where only a part of the search breaks, as at a commit that nobody can
    // read.
    const damaged = folder();
    await git("init", "-q", damaged);
    await writeFile(join(damaged, ".git", "objects", "info", "alternates"), await git("rev-parse", "--path-format=absolute", "--git-path", "objects"));
    const { stdout: unreadable } = await runProcess("git", ["-C", damaged, "hash-object", "-t", "commit", "-w", "--literally", "--stdin"], { env: process.env, input: "no commit\n" });
    const partly = await told([says(unreadable)], damaged);
    assert.deepEqual([partly.later, partly.unsearched.split(":")[0]], [[], "git log failed"]);
  });

  test("a review counts as none only where whoever starts the model says so, whatever it used", async () => {
    const breaks = async () => { throw new Error("made up"); };
    for (const [never_asked, tokens, outcome, start = async () => ({ ended: "done", message: "", answer: null, session: { model: "a", reasoning_effort: "high" }, tokens: tokens === null ? null : { total: tokens }, never_asked, cost_usd: null })] of [[undefined, 0, "failed"], [undefined, null, "failed"], [true, 0, "not_started"], [undefined, null, "failed", breaks]]) {
      const other = await makeStage({ repository: REPOSITORY, driver: { ...makeCodexDriver(), start }, options: {}, stopper: createStopper(), keep: folder(), answers });
      try {
        const ended = await other.review({ slot: SLOTS[1], name: "b2c3d4-1" });
        assert.deepEqual([ended.outcome, ended.tokens], [outcome, tokens]);
      } finally {
        await other.close();
      }
    }
  });

  test("nothing seen of a later time is said only of a record that is there to its end, and what it shows is found in any form", async () => {
    const later = pullOf(88).head;
    const line = (payload) => JSON.stringify({ type: "response_item", payload });
    const call = line({ type: "custom_tool_call", call_id: "one", name: "exec", input: "await tools.exec_command({});" });
    // Codex writes a list of texts as a text, too.
    const output = line({ type: "custom_tool_call_output", call_id: "one", output: JSON.stringify([{ type: "input_text", text: `終わり\n${later} 後の版\n次は PR #126 で\n${JSON.stringify({ log: "前\nPR 127 の後" })}` }]) });
    const search = line({ type: "custom_tool_call", call_id: "one", name: "exec", input: "const query = {};\ntools.web__run(query);" });
    const found = [`コミット ${later}`];
    for (const [name, how, tokens, signs, whole] of [
      ["d0e1f2-1", { lines: [search, output] }, 1200, [...found, "Web 検索"], true],
      ["d0e1f2-2", { lines: [call, output.slice(0, output.indexOf(later) + 40)] }, null, found, false],
      ["d0e1f2-3", { lines: [call] }, 1200, [], false],
      ["d0e1f2-4", { ends: false }, null, [], false],
    ]) {
      const { kept, ...ended } = await make("second-12-1", name, how);
      assert.deepEqual([ended.outcome, ended.tokens, ended.later, ended.unsearched], ["answered", tokens, signs, whole ? null : "操作の記録が、最後までそろっていない"], name);
      // What the chat tells is there in any case.
      assert.equal(ended.least, 1200, name);
      assert.deepEqual(kept.outside, name.endsWith("-1") ? [{ place: "#126", output: "次は PR #126 で" }, { place: "#127", output: 'PR 127 の後"}' }] : [], name);
    }
  });
});

// A record of reviews as the ledger gives it, without a file.
const model = { model: "some-codex", effort: "high" };
const ledgerOf = (reviews, more = {}) => ({
  opened: { fingerprint: fingerprint() }, allowed: new Map(), cut: 0, not_started: [],
  reviews: reviews.map(({ slot, attempt = 1, ...one }) => ({ name: `${slot}.${attempt}`, slot, attempt, outcome: "answered", tokens: 1_000_000, least: 0, halt: null, unsaved: null, later: [], unsearched: null, given: pullOf(SLOTS.find(({ id }) => id === slot).pull).diff, ...model, ...one })),
  ...more,
});
const first = (count) => SLOTS.slice(0, count).map(({ id }) => ({ slot: id }));
const allow = (stop, more = {}) => new Map([[stop, { stop, ...more }]]);
const drafted = { found: 3, open: 1 };

describe("what comes next", () => {
  test("56 reviews: two to begin with, a round of 18, and two rounds that take turns", () => {
    const parts = Object.groupBy(SLOTS, ({ part }) => part);
    assert.deepEqual([SLOTS.length, new Set(SLOTS.map(({ id }) => id)).size, parts.start.map(({ pull }) => pull), ...["first", "second", "third"].map((part) => parts[part].length)], [56, 56, [88, 12], 18, 18, 18]);
    assert.ok(SLOTS.slice(0, 20).every(({ part, side }) => ["start", "first"].includes(part) && side === "current"));
    const pairs = Array.from({ length: 18 }, (_, at) => SLOTS.slice(20 + at * 2, 22 + at * 2));
    assert.ok(pairs.every(([one, other]) => one.pull === other.pull && one.time === other.time && one.side !== other.side));
    assert.equal(pairs.filter(([one]) => one.side === "current").length, 9);
    assert.ok(PULLS.every(({ number }) => new Set(pairs.filter(([one]) => one.pull === number).map(([one]) => one.side)).size === 2), "both begin at times for each one");
  });

  test("each follows the last, one that failed is tried once more, and four times in all", () => {
    assert.deepEqual(next(ledgerOf([])), { slot: SLOTS[0], attempt: 1 });
    assert.deepEqual(next(ledgerOf(first(3))), { slot: SLOTS[3], attempt: 1 });
    const failed = (slot, attempt) => ({ slot, attempt, outcome: "failed", tokens: 0 });
    assert.deepEqual(next(ledgerOf([...first(2), failed(SLOTS[2].id, 1)])), { slot: SLOTS[2], attempt: 2 });
    assert.deepEqual(next(ledgerOf([...first(2), failed(SLOTS[2].id, 1), failed(SLOTS[2].id, 2)])), { slot: SLOTS[3], attempt: 1 });
    const many = SLOTS.slice(2, 6).flatMap(({ id }) => [failed(id, 1), { slot: id, attempt: 2 }]);
    assert.deepEqual(next(ledgerOf([...first(2), ...many, failed(SLOTS[6].id, 1)], { allowed: allow("early_failures") })), { slot: SLOTS[7], attempt: 1 });
  });

  // What a person finds there may be for the user to decide, or end all of it.
  test("a review without an answer in which a person has to look at something is read before anything else starts", () => {
    const [start, other] = SLOTS.map(({ id }) => id);
    const failed = { slot: start, outcome: "failed" };
    const to = next(ledgerOf([failed]), { unread: [`${start}.1`] });
    assert.deepEqual([to.stop, to.settle], [`read:${start}.1`, false]);
    assert.equal(next(ledgerOf([failed], { allowed: allow(to.stop) }), { unread: [`${start}.1`] }).stop, to.stop, "no words stand for it");
    assert.equal(next(ledgerOf([failed]), { seen: [`${start}.1`] }).stop, `later:${start}.1`);
    assert.deepEqual(next(ledgerOf([failed]), { unread: [] }), { slot: SLOTS[0], attempt: 2 });
    // What is for the user already comes first.
    assert.equal(next(ledgerOf([{ ...failed, halt: "使い切った" }]), { unread: [`${start}.1`] }).stop, `halt:${start}.1`);
    // Also where it is not made again any more.
    assert.equal(next(ledgerOf([failed, { ...failed, attempt: 2 }]), { unread: [`${start}.2`] }).stop, `read:${start}.2`);
    // One with an answer is read in the scoring: to read it before would tell whoever
    // drafts that which request it had.
    assert.equal(next(ledgerOf([{ slot: start }]), { unread: [`${start}.1`] }).slot.id, other);
  });

  test("no review starts that could pass the limit, whatever is allowed", () => {
    const used = (tokens) => ledgerOf([{ slot: SLOTS[0].id, tokens }]);
    const most = LIMITS.tokens / 2;
    assert.equal(next(used(5_000_000), { limit: 11_740_000 }).attempt, 1);
    assert.equal(next(used(5_000_001), { limit: 11_740_001 }).attempt, 1);
    assert.equal(next(used(5_000_002), { limit: 11_740_001 }).stop, "tokens");
    // The largest one so far stands for the next, and more than what was
    // approved cannot be asked for.
    const large = { allowed: new Map([...allow(`start_large:${SLOTS[0].id}.1`), ...allow("early_tokens")]) };
    assert.equal(next(ledgerOf([{ slot: SLOTS[0].id, tokens: most }], large), { limit: LIMITS.tokens * 2 }).attempt, 1);
    const over = next(ledgerOf([{ slot: SLOTS[0].id, tokens: most + 1 }], large), { limit: LIMITS.tokens * 2 });
    assert.deepEqual([over.stop, over.settle], ["tokens", false]);
    assert.equal(next(ledgerOf([{ slot: SLOTS[0].id, tokens: most + 1 }], { allowed: new Map([...large.allowed, ...allow("tokens")]) })).stop, "tokens");
  });

  test("the user is asked first about each thing that nobody else may decide", () => {
    const [start, other, third] = SLOTS.map(({ id }) => id);
    for (const [reviews, stop] of [
      [[{ slot: start, later: ["#120"] }], `later:${start}.1`],
      [[{ slot: start }, { slot: other, effort: "low" }], `model:${other}.1`],
      [[{ slot: start, model: ["some-codex", "another"] }], `model:${start}.1`],
      [[{ slot: start, effort: ["low", "high"] }], `model:${start}.1`],
      // A review that gave no answer ran with a model as well.
      [[{ slot: start, outcome: "failed", model: "another" }, { slot: start, attempt: 2 }], `model:${start}.2`],
      [[{ slot: start, halt: "使い切った" }], `halt:${start}.1`],
      [[{ slot: start, tokens: LIMITS.start.tokens + 1 }], `start_large:${start}.1`],
    ]) {
      const to = next(ledgerOf(reviews));
      assert.deepEqual([to.stop, to.settle], [stop, true]);
      const { slot, attempt } = next(ledgerOf(reviews, { allowed: allow(stop) }));
      const [last] = reviews.slice(-1);
      assert.deepEqual([slot?.id, attempt], last.outcome === "failed" ? [start, 2] : [last.slot === start ? other : third, 1], stop);
    }
    // What was decided about one that was too large says nothing of the next.
    const twice = [{ slot: start, outcome: "failed", tokens: LIMITS.start.tokens + 1 }, { slot: start, attempt: 2, tokens: LIMITS.start.tokens + 2 }];
    assert.equal(next(ledgerOf(twice, { allowed: allow(`start_large:${start}.1`) })).stop, `start_large:${start}.2`);
    // Behind one that tells several, the next is held to the last of which one is told.
    const allowed = (...stops) => ({ allowed: new Map(stops.map((stop) => [stop, { stop }])) });
    const after = (more) => next(ledgerOf([{ slot: start }, { slot: other, outcome: "failed", model: ["another", "third"] }, { slot: other, attempt: 2, ...more }], allowed(`model:${other}.1`)));
    assert.deepEqual([after({}).slot?.id, after({ model: "another" }).stop], [third, `model:${other}.2`]);
    // Each of the two for itself: a model that ran with several efforts, and the one
    // before it again.
    const back = ledgerOf([{ slot: start }, { slot: other, model: "another", effort: ["low", "high"] }, { slot: third }], allowed(`model:${other}.1`));
    assert.match(next(back).why, /（モデル: some-codex、推論の設定: high。それまでは、モデル: another、推論の設定: high）/);
    // What a person found stops at any time, as what the program found does.
    const all = ledgerOf(first(56));
    const seen = { draftOf: () => drafted, seen: ["third-12-1.1"] };
    assert.equal(next(all, seen).stop, "later:third-12-1.1");
    assert.deepEqual(next({ ...all, allowed: allow("later:third-12-1.1") }, seen), { done: true });
    assert.equal(next(ledgerOf([{ slot: start, tokens: LIMITS.start.tokens }])).slot.id, other);
    const changed = next(ledgerOf(first(1), { opened: { fingerprint: "another" }, allowed: allow("changed") }));
    assert.deepEqual([changed.stop, changed.settle], ["changed", false]);
  });

  // What the user decided on 2026-12-31: one of which something is not known, or was
  // not kept, ends all of it.
  test("a review of which something is not known ends all of it, whatever the user decides, and hides nothing else", () => {
    const [start, other] = SLOTS.map(({ id }) => id);
    const opened = { fingerprint: fingerprint(), codex: "1.0" };
    const fine = { codex: "1.0" };
    for (const [more, lacks] of [
      [{ outcome: null, tokens: null, model: null, effort: null, codex: null, unsearched: "そろっていない" }, /終わりの記録がない[^]*量が分からない[^]*モデル[^]*推論の設定[^]*Codex の版[^]*後の情報/],
      [{ outcome: null }, /^終わりの記録がない$/],
      [{ tokens: null }, /^使ったトークンの量が分からない$/],
      [{ outcome: "failed", tokens: null }, /^使ったトークンの量が分からない$/],
      [{ tokens: 5, least: 6 }, /より少なく書かれている$/],
      [{ model: null }, /^モデルに、分からないところがある$/],
      [{ model: ["some-codex", null] }, /^モデルに/],
      [{ effort: null }, /^推論の設定に/],
      [{ codex: null }, /^Codex の版に/],
      [{ codex: ["1.0", null] }, /^Codex の版に/],
      // Nobody could look at all of it: that is not the same as nothing found, nor is it
      // where something was.
      ...[[], ["#126"]].map((later) => [{ later, unsearched: "そろっていない" }, /^後の情報に触れたかを、最後までは確かめられない（そろっていない）$/]),
      [{ unsaved: "ENOSPC" }, /^判断に使う記録を、保存先に写せなかった（ENOSPC）$/],
      [{ read: "unclear" }, /^記録を人が読んでも、後の情報に触れたかを決められなかった$/],
    ]) {
      const about = JSON.stringify(more);
      for (const before of [[], first(55).slice(1)]) {
        const ledger = ledgerOf([...before.map((one) => ({ ...one, ...fine })), { slot: start, ...fine, ...more }], { opened });
        const to = next(ledger, { draftOf: () => drafted, codex: "1.0" });
        assert.deepEqual([to.stop, to.settle, to.of.name], [`closed:${start}.1`, false, `${start}.1`], about);
        assert.match(to.lacks.join("\n"), lacks, about);
        assert.equal(next({ ...ledger, allowed: allow(to.stop) }, { draftOf: () => drafted, codex: "1.0" }).stop, to.stop, "no words do away with it");
      }
    }
    // Where all of it is known, several of them, or nothing left of the plan, are for the
    // user to decide. No version is asked for where no model runs.
    assert.equal(next(ledgerOf([{ slot: start, codex: null }])).slot.id, other);
    assert.deepEqual([{ model: ["a", "b"] }, { codex: ["1.0", "2.0"] }, { halt: "使い切った" }].map((more) => next(ledgerOf([{ slot: start, ...fine, ...more }], { opened }), { codex: "1.0" }).settle), [true, true, true]);
    // Each other reason is told with it, but for what the user has decided about.
    const large = { slot: start, ...fine, tokens: null, least: LIMITS.start.tokens + 1, later: ["#126"], halt: "使い切った", model: ["some-codex", "another", null], codex: ["1.0", "2.0"] };
    const also = (...stops) => next(ledgerOf([large], { opened, allowed: new Map(stops.map((stop) => [stop, { stop }])) })).also;
    assert.deepEqual(also().map(({ stop }) => stop), [`later:${start}.1`, `halt:${start}.1`, `model:${start}.1`, `start_large:${start}.1`, "codex:2.0"]);
    assert.match(also().map(({ why }) => why).join("\n"), /#126[^]*使い切った[^]*some-codex、another、分からない[^]*少なくとも 10,000,001 トークン/);
    assert.equal(also(`halt:${start}.1`).some(({ stop }) => stop.startsWith("halt:")), false);
  });

  test("no review starts with another version of Codex than the first, by what ran and by what would run, until the user says so", () => {
    const opened = { fingerprint: fingerprint(), codex: "1.0" };
    const to = (ran, codex, allowed = new Map()) => next(ledgerOf(first(2).map((one) => ({ ...one, codex: ran })), { opened, allowed }), { codex });
    const third = { slot: SLOTS[2], attempt: 1 };
    assert.deepEqual(to("1.0", "1.0"), third);
    for (const [ran, now] of [["1.0", "2.0"], ["2.0", "1.0"], ["2.0", "2.0"]]) {
      assert.deepEqual([to(ran, now).stop, to(ran, now).settle, to(ran, now, allow("codex:2.0"))], ["codex:2.0", true, third], `${ran}, ${now}`);
    }
    // What was decided about one says nothing of the next, and nobody decides
    // about one that is not known.
    assert.equal(to("2.0", "3.0", allow("codex:2.0")).stop, "codex:3.0");
    assert.deepEqual([to("1.0", null).stop, to("1.0", null).settle], ["codex:null", false]);
    // Of several, each is asked about.
    const several = (...allowed) => next(ledgerOf([{ slot: SLOTS[0].id, codex: ["1.0", "2.0", "3.0"] }], { opened, allowed: new Map(allowed.map((stop) => [stop, { stop }])) }), { codex: "1.0" });
    assert.deepEqual([several().stop, several("codex:2.0").stop, several("codex:2.0", "codex:3.0").slot], ["codex:2.0", "codex:3.0", SLOTS[1]]);
    // Where no other review comes, the one that would run holds nothing up, but what the
    // last one ran with is asked about before anything is counted.
    const whole = (last, allowed = new Map()) => next(ledgerOf(first(56).map((one, at) => ({ ...one, codex: at === 55 ? last : "1.0" })), { opened, allowed }), { draftOf: () => drafted, codex: "2.0" });
    assert.deepEqual([whole("1.0"), whole("2.0").stop, whole(["1.0", "3.0"]).stop, whole(["1.0", "3.0"], allow("codex:3.0"))], [{ done: true }, "codex:2.0", "codex:3.0", { done: true }]);
  });

  test("the second round waits for the check after 20 reviews, and for each of its five conditions", () => {
    assert.equal(next(ledgerOf(first(20))).stop, "draft");
    assert.deepEqual(next(ledgerOf(first(20)), { draftOf: () => drafted }), { slot: SLOTS[20], attempt: 1 });
    const wrong = (reviews, draft = drafted, seen = []) => midpoint(ledgerOf(reviews), { draft, seen }).filter(({ ok }) => !ok).map(({ id }) => id);
    const but = (at, more) => first(20).map((one, index) => (index === at ? { ...one, ...more } : one));
    const failed = (count) => [...first(20), ...SLOTS.slice(2, 2 + count).map(({ id }) => ({ slot: id, attempt: 2, outcome: "failed" }))];
    assert.deepEqual(wrong(first(20)), []);
    assert.deepEqual(wrong(but(5, { given: "another" })), ["渡した差分"]);
    assert.deepEqual(wrong(but(5, { later: ["#120"] })), ["後の情報"]);
    assert.deepEqual(wrong(first(20), drafted, ["first-88-1.1"]), ["後の情報"]);
    assert.deepEqual([wrong(failed(2)), wrong(failed(3))], [[], ["道具の失敗"]]);
    assert.deepEqual([wrong(but(5, { tokens: LIMITS.midpoint.tokens - 19_000_000 })), wrong(but(5, { tokens: LIMITS.midpoint.tokens - 18_999_999 }))], [[], ["使った量"]]);
    for (const [found, open, ok] of [[0, 0, false], [0, 3, false], [1, 0, true], [1, 3, true], [1, 4, false], [4, 0, true], [4, 1, false], [5, 0, false]]) {
      assert.deepEqual(wrong(first(20), { found, open }), ok ? [] : ["見つけた正解"], `${found}, ${open}`);
    }
    const none = { draftOf: () => ({ found: 0, open: 0 }) };
    const held = next(ledgerOf(first(20)), none);
    assert.deepEqual([held.stop.replace(/[0-9a-f]{6}$/, "…"), held.settle, held.conditions.length, held.about.length, held.about.at(-1)], ["midpoint:20:…", true, 5, 5, "見つけた正解: 満たさない（5 件のうち 0 件、保留が 0 件）"]);
    assert.match(held.why, /条件がある: 見つけた正解（[^、]*、[^、]*）$/, "only what is not met is a reason");
    assert.equal(next(ledgerOf(first(20), { allowed: allow(held.stop) }), none).slot, SLOTS[20]);
    // What was decided holds for the conditions as they were shown. With another one, or
    // for another reason, the user is asked again, at any time.
    for (const [count, more, draft, seen] of [
      [20, {}, { found: 5, open: 0 }, []], [20, {}, { found: 0, open: 1 }, []], [21, {}, { found: 5, open: 0 }, []],
      [20, { given: "another" }, { found: 0, open: 0 }, []], [20, {}, { found: 0, open: 0 }, ["first-88-1.1"]],
    ]) {
      const settled = { allowed: new Map([held.stop, "early_diff", "later:first-88-1.1"].map((stop) => [stop, { stop }])) };
      const to = next(ledgerOf(first(count).map((one, at) => ({ ...one, ...(at === 5 ? more : {}) })), settled), { draftOf: () => draft, seen });
      assert.deepEqual([to.stop.startsWith("midpoint:20:"), to.stop === held.stop], [true, false], JSON.stringify([count, more, draft, seen]));
    }
    // So it is where a condition that is met tells another number than it did.
    const large = but(5, { tokens: LIMITS.midpoint.tokens });
    const named = (found) => next(ledgerOf(large), { draftOf: () => ({ found, open: 0 }) }).stop;
    assert.deepEqual([named(1).slice(0, 12), named(1) === named(1), named(1) === named(4)], ["midpoint:20:", true, false]);
    // Which review it was belongs to the reason.
    const later = (name) => next(ledgerOf(first(20), { allowed: allow(`later:${name}`) }), { draftOf: () => drafted, seen: [name] });
    assert.notEqual(later("first-88-1.1").stop, later("first-88-2.1").stop);
    assert.deepEqual(next(ledgerOf(first(56)), { draftOf: () => drafted }), { done: true });
  });

  test("the check comes after 20 reviews also when one was made again, and once more when the round is whole", () => {
    // 20 reviews for 19 places. Nothing but the scoring can tell what is wrong.
    const more = (one = {}) => [...first(3), { slot: SLOTS[2].id, attempt: 2 }, ...first(19).slice(3)].map((review, at) => ({ ...review, ...one, ...(at === 2 ? { outcome: "failed" } : {}) }));
    const none = { found: 0, open: 0 };
    assert.equal(next(ledgerOf(more())).stop, "draft");
    assert.match(next(ledgerOf(more()), { draftOf: () => none }).stop, /^midpoint:20:/);
    assert.deepEqual(next(ledgerOf(more()), { draftOf: () => drafted }), { slot: SLOTS[19], attempt: 1 });
    // What was decided about 20 says nothing of the answer that came after them.
    const all = ledgerOf([...more(), { slot: SLOTS[19].id }], { allowed: allow(next(ledgerOf(more()), { draftOf: () => none }).stop) });
    const later = (draft) => next(all, { draftOf: ({ reviews }) => (reviews.length === 20 ? drafted : draft) });
    assert.deepEqual([later(null).stop, later(none).stop.slice(0, 12), later(drafted).slot], ["draft", "midpoint:21:", SLOTS[20]]);
    // What the user was asked about at 20 is not asked again before the next.
    const large = next(ledgerOf(more({ tokens: 4_600_000 })), { draftOf: () => drafted }).stop;
    assert.equal(next(ledgerOf(more({ tokens: 4_600_000 }), { allowed: allow(large) }), { draftOf: () => drafted }).slot, SLOTS[19]);
    // What broke after them is.
    const [, , third, fourth] = SLOTS.map(({ id }) => id);
    const failing = [...first(4), { slot: third, attempt: 2 }, { slot: fourth, attempt: 2 }, ...first(18).slice(4), { slot: SLOTS[18].id }].map((review, at) => ({ ...review, ...([2, 3, 20].includes(at) ? { outcome: "failed" } : {}) }));
    assert.equal(next(ledgerOf(failing), { draftOf: () => drafted }).stop, "early_failures");
  });

  test("a condition of that check that is broken for good stops before the next review", () => {
    const large = first(19).map((one) => ({ ...one, tokens: 4_800_000 }));
    const to = next(ledgerOf(large));
    assert.deepEqual([to.stop, to.settle, to.about.length, to.about[3]], ["early_tokens", true, 5, "使った量: 満たさない（91,200,000 トークン（90,000,000 まで））"]);
    assert.deepEqual(next(ledgerOf(large, { allowed: allow("early_tokens") })), { slot: SLOTS[19], attempt: 1 });
    // The check itself still has its say about all of it.
    assert.equal(next(ledgerOf([...large, { slot: SLOTS[19].id }], { allowed: allow("early_tokens") }), { draftOf: () => drafted }).stop.slice(0, 12), "midpoint:20:");
    const failed = SLOTS.slice(0, 3).map(({ id }) => ({ slot: id, outcome: "failed" }));
    assert.deepEqual([next(ledgerOf(failed.slice(0, 2))).stop, next(ledgerOf(failed)).stop], [undefined, "early_failures"]);
    assert.equal(next(ledgerOf([{ slot: SLOTS[0].id, given: "another" }])).stop, "early_diff");
    // One that broke off left no record of its diff, and started with no other.
    assert.equal(next(ledgerOf([{ slot: SLOTS[0].id, outcome: "failed", given: undefined }])).attempt, 2);
  });

  test("what the file tells survives a stop at any moment, and counts nothing twice", async () => {
    const path = join(folder(), "ledger.jsonl");
    assert.deepEqual(readLedger(path).reviews, []);
    const [slot, other] = SLOTS.map(({ id }) => id);
    append(path, { event: "opened", fingerprint: fingerprint(), driver: "fixed" });
    append(path, { event: "begun", trial: 1, slot, attempt: 1 });
    append(path, { event: "ended", trial: 1, slot, attempt: 1, outcome: "not_started", tokens: 0 });
    assert.deepEqual([readLedger(path).reviews.length, readLedger(path).not_started.length, next(readLedger(path)).attempt], [0, 1, 1]);
    const failing = (entry, how) => assert.throws(() => append(path, entry, how));
    const begun = { event: "begun", trial: 2, slot, attempt: 1 };
    // Neither a line of which only the top is there, nor one that is there and of
    // which nobody knows whether it would last, makes two of what is written again.
    failing(begun, { sync: () => { throw new Error("EIO"); } });
    append(path, begun);
    assert.equal(next(readLedger(path)).stop, `closed:${slot}.1`);
    const ended = { event: "ended", trial: 2, slot, attempt: 1, outcome: "answered", tokens: 5, given: pullOf(88).diff, later: [], unsearched: null, kept: { body: "答え" }, ...model };
    failing(ended, { write: (file, bytes, done) => (done === 0 ? writeSync(file, bytes, 0, 20) : 0) });
    assert.equal(next(readLedger(path)).stop, `closed:${slot}.1`);
    failing(ended, { sync: () => { throw new Error("EIO"); } });
    append(path, ended, { write: (file, bytes, done) => writeSync(file, bytes, done, Math.min(7, bytes.length - done)) });
    append(path, { event: "begun", trial: 3, slot: other, attempt: 1 });
    // The computer went off in the middle of a line.
    await appendFile(path, '\n{"event":"ended","slot":"');
    const cut = readLedger(path);
    assert.deepEqual([cut.cut, cut.begun, cut.not_started.length, cut.reviews.map(({ outcome, tokens, later, kept }) => [outcome, tokens, later, kept?.body])], [2, 3, 1, [["answered", 5, [], "答え"], [null, null, [], undefined]]]);
    assert.deepEqual([next(cut).stop, next(cut).lacks[0]], [`closed:${other}.1`, "終わりの記録がない"]);
    // What a person could not tell of a review stays, whatever its end tells.
    append(path, { event: "ended", trial: 3, slot: other, attempt: 1, outcome: "answered", tokens: 7, given: pullOf(12).diff, later: [], unsearched: null, kept: { body: "答え" }, ...model });
    assert.equal(next(readLedger(path)).slot, SLOTS[2]);
    append(path, { event: "read", trial: 2, saw_later: "unclear" });
    append(path, { event: "read", trial: 2, saw_later: true });
    assert.deepEqual([next(readLedger(path)).stop, next(readLedger(path)).lacks], [`closed:${slot}.1`, ["記録を人が読んでも、後の情報に触れたかを決められなかった"]]);
  });
});

// Answers of the five kinds that the scoring has to tell apart. The model is
// not asked: they are what it could have written.
const CAUSE = "`.gitattributes` に `-diff` を足すと、変更した行が渡す差分から消えます。";
const KINDS = {
  right: { decision: "changes_requested", statuses: "F1=open", findings: `### [F1] 高: 属性の指定で、差分から行が消える\n\n${CAUSE}\n\n\`\`\`\n### [F9] 見本の中の見出し\n\`\`\`` },
  wrong: { decision: "changes_requested", statuses: "F1=open", findings: "### [F1] 高: 差分から行が消える\n\n差分が 1 MB を超えると、後ろの行が切れます。" },
  suggested: { findings: `### 任意の提案\n\n- ${CAUSE}\n  続きの行。\n- 名前をそろえる。` },
  empty: {},
};
const bodyOf = (kind, head = pullOf(88).head) => fixedAnswer(head, { scope: "PR 全体の差分を読みました。", range: "全部", ...KINDS[kind] }).replace("{pr_range}", "全部");
const trialOf = (slot, body, more = {}) => ({ code: `c-${slot}`, slot, name: `${slot}.1`, body, outside: [], ...more });
const judged = (verdict, finding = null, quote = null, mentioned = false) => ({ verdict, finding, quote, mentioned });

describe("the scoring", () => {
  test("reads the findings that ask for a fix apart from the suggestions, and nothing that shows the request", () => {
    const right = readAnswer(bodyOf("right"));
    assert.deepEqual([right.findings.map(({ id, title }) => [id, title]), right.suggestions, right.others], [[["F1", "高: 属性の指定で、差分から行が消える"]], 0, []]);
    assert.ok(right.findings[0].text.includes("[F9] 見本"), "a heading in a code block is none");
    const suggested = readAnswer(bodyOf("suggested"));
    assert.deepEqual([suggested.findings, suggested.suggestions], [[], 2]);
    assert.deepEqual(readAnswer(bodyOf("empty")), { findings: [], suggested: "", suggestions: 0, others: [] });
    // A heading without its brackets, and one that only begins like it.
    const plain = fixedAnswer(pullOf(88).head, { statuses: "F1=open, F2=open", findings: "### F10 の扱い\n\n別の話。\n\n### F1 高: 題\n\n原因。\n\n### F2 の前提\n\n前置き。\n\n### [F2] 中: 次\n\n次の原因。" });
    // What stands under a heading that the form does not have is not lost.
    const read = readAnswer(plain);
    assert.deepEqual([read.findings, read.others], [[{ id: "F1", title: "高: 題", text: "原因。" }, { id: "F2", title: "中: 次", text: "次の原因。" }], [{ title: "F10 の扱い", text: "別の話。" }, { title: "F2 の前提", text: "前置き。" }]]);
    const { findings, others } = readAnswer(fixedAnswer(pullOf(88).head, { scope: "範囲の話", checks: "制限の表の話", statuses: "F1=resolved, F2=open", unverified: "- 実機では見ていない。" }));
    assert.deepEqual([findings.map(({ id }) => id), others], [["F2"], [{ title: "未確認事項", text: "- 実機では見ていない。" }]]);
    assert.doesNotMatch(JSON.stringify([findings, others]), /範囲の話|制限の表の話/);
  });

  test("tells the five kinds of answer apart, and takes no entry that its answer does not bear", () => {
    const slots = ["first-88-1", "first-88-2", "first-88-3", "second-88-1"];
    const bodies = ["right", "wrong", "suggested", "empty"].map((kind) => bodyOf(kind));
    // The fifth kind: the tool failed, and there is no answer to be scored.
    const ledger = ledgerOf([...slots.map((slot) => ({ slot })), { slot: "third-88-1", outcome: "failed" }]);
    const answers = answersOf(ledger, [...slots.map((slot, at) => trialOf(slot, bodies[at])), trialOf("third-88-1", bodies[0])]);
    assert.deepEqual([...answers.keys()].sort(), slots.map((slot) => `c-${slot}`).sort());
    const draft = emptyDraft(answers);
    assert.ok(faultsOf(draft, answers).length > 0, "an entry that is not filled is told");
    const rest = { F6: judged("missed"), F7: judged("missed") };
    const earlier = { F1: false, F2: false, F3: false, F4: false };
    const fill = (known) => Object.fromEntries(slots.map((slot, at) => [`c-${slot}`, { pull: 88, known: { F5: known[at], ...rest }, earlier }]));
    const good = [judged("found", "F1", CAUSE), judged("missed"), judged("missed", null, null, true), judged("missed")];
    assert.deepEqual(faultsOf(fill(good), answers), []);
    const instead = (at, entry) => faultsOf(fill(good.map((one, index) => (index === at ? entry : one))), answers);
    assert.match(instead(1, judged("found", "F1", CAUSE)).join(), /根拠の文が、その指摘にない/);
    assert.match(instead(2, judged("found", "F1", CAUSE)).join(), /修正を求める指摘ではない/);
    assert.match(instead(3, judged("found", null, "")).join(), /修正を求める指摘ではない/);
    assert.match(instead(0, judged("found", "F1", " ")).join(), /根拠の文が、その指摘にない/);
    assert.match(instead(0, judged(null)).join(), /判定がない/);
  });

  test("what the user has to check follows from the answer, whatever else its entry holds", () => {
    const slots = ["second-99-1", "second-99-2"];
    const answers = answersOf(ledgerOf(slots.map((slot) => ({ slot }))), [trialOf(slots[0], bodyOf("right")), trialOf(slots[1], bodyOf("empty"))]);
    const [one, none] = slots.map((slot) => `c-${slot}`);
    const draft = { [one]: { pull: 99, findings: { F1: { real: false, why: "使い方では起きない" } }, suggestions: 0 }, [none]: { pull: 99, findings: {}, suggestions: 0 } };
    assert.deepEqual(faultsOf(draft, answers), []);
    for (const [code, more, fault] of [
      [one, { known: {} }, /known は、この答えに記入する欄ではない/], [one, { findings: { ...draft[one].findings, F2: { real: false } } }, /F2 は、この答えに記入する欄ではない/],
      [one, { pull: 88 }, /PR の番号が 99 ではない/], [one, { saw_later: "いいえ" }, /後の情報を見たかどうかの記入がない/], [none, { findings: undefined }, /findings の欄がない/],
    ]) {
      const other = { ...draft, [code]: { ...draft[code], ...more } };
      assert.match(faultsOf(other, answers).join(), fault);
      assert.deepEqual([uncheckedOf(answers, other, {}), emptyCheck(answers, other)], [[`${one} の F1`], { [one]: { F1: null } }], String(fault));
    }
  });

  // Two answers on #88: one that the draft finds a problem in, and one in which
  // it finds none although F1 there is about one.
  const two = () => {
    const slots = ["second-88-1", "second-88-2"];
    const ledger = ledgerOf(slots.map((slot) => ({ slot })));
    const answers = answersOf(ledger, slots.map((slot) => trialOf(slot, bodyOf("right"))));
    const rest = { F6: judged("missed"), F7: judged("missed") };
    const entry = (known) => ({ pull: 88, known: { F5: known, ...rest }, earlier: { F1: false, F2: false, F3: false, F4: false } });
    const draft = { "c-second-88-1": entry(judged("found", "F1", CAUSE)), "c-second-88-2": entry(judged("missed")) };
    const check = (F5, more = {}) => ({ "c-second-88-1": { F5: "found", F6: "missed", F7: "missed" }, "c-second-88-2": { F5, F6: "missed", F7: "missed", ...more } });
    return { ledger, answers, draft, check };
  };

  test("what the user corrects needs its grounds too, and is counted by them", () => {
    const { ledger, answers, draft, check } = two();
    assert.deepEqual(faultsOf(draft, answers), []);
    const faults = (F5) => faultsOf(together(answers, draft, check(F5)).entries, answers).join();
    assert.equal(faults("missed"), "");
    assert.match(faults("found"), /修正を求める指摘ではない/);
    assert.match(faults({ verdict: "found", finding: "F1", quote: "ない文" }), /根拠の文が、その指摘にない/);
    const whole = check({ verdict: "found", finding: "F1", quote: CAUSE });
    assert.deepEqual([uncheckedOf(answers, draft, whole), uncheckedOf(answers, draft, check({ finding: "F1" })), faultsOf(together(answers, draft, whole).entries, answers)], [[], ["c-second-88-2 の F5"], []]);
    // A field that is not one of the four says something that is lost otherwise.
    assert.deepEqual(uncheckedOf(answers, draft, check({ verdict: "found", findings: "F1", quote: CAUSE })), ["c-second-88-2 の F5"]);
    const [round] = resultOf({ ledger, answers, draft, check: whole }).rounds.slice(1);
    assert.deepEqual([round.problems[0].result, round.others_each], ["found", 0]);
    assert.equal(resultOf({ ledger, answers, draft, check: whole }).works[2].tells, "6 件のうち 1 件");
  });

  test("an answer that a person found to have seen what came later counts nowhere, and one that is none is looked at too", () => {
    const { ledger, answers, draft, check } = two();
    draft["c-second-88-2"].saw_later = true;
    assert.deepEqual([sawLater(answers, draft), Object.keys(emptyCheck(answers, draft))], [["second-88-2.1"], ["c-second-88-1"]]);
    const { rounds, works } = resultOf({ ledger, answers, draft, check: check("undecided") });
    assert.deepEqual([rounds[1].answered, works[0].tells, works[2].tells], [1, "1 回", "3 件のうち 0 件"]);
    // A review without an answer, and the one that was made in its place.
    const outside = [{ place: "#126", output: "PR #126" }];
    const both = ledgerOf([{ slot: "first-88-1", outcome: "failed" }, { slot: "first-88-1", attempt: 2 }]);
    const all = answersOf(both, [trialOf("first-88-1", null, { code: "c-1", outside }), { ...trialOf("first-88-1", bodyOf("empty")), name: "first-88-1.2" }]);
    const blank = emptyDraft(all);
    assert.deepEqual([[...all.keys()], blank["c-1"]], [["c-1", "c-first-88-1"], { pull: 88, saw_later: null }]);
    assert.match(faultsOf(blank, all).join(), /c-1: 後の情報を見たかどうかの記入がない/);
    // Nobody has to know: that is an entry too, and nothing is scored with it.
    const entry = (saw_later) => faultsOf({ ...blank, "c-1": { pull: 88, saw_later } }, all).filter((fault) => fault.startsWith("c-1")).length;
    assert.deepEqual([true, false, "unclear", "none", null].map(entry), [0, 0, 0, 1, 1]);
    // What a person said once and is on record holds, whatever the draft says later, or
    // where there is none. What it does not say yet is a line to write.
    const reads = (read, saw_later) => {
      const { draft: held, lines } = heldTo({ reviews: both.reviews.map((review) => ({ trial: review.attempt, read: null, ...review, ...(review.attempt === 1 && { read }) })) }, all, saw_later === undefined ? null : { "c-1": { pull: 88, saw_later } });
      return [held?.["c-1"].saw_later, lines.map(({ event, trial, saw_later: word }) => [event, trial, word])];
    };
    for (const word of [true, "unclear"]) {
      assert.deepEqual([reads(null, word), reads(word, word), reads(word, false), reads(word, undefined)], [[word, [["read", 1, word]]], [word, []], [word, []], [word, []]]);
    }
    assert.deepEqual([reads(null, false), reads(null, undefined)], [[false, []], [undefined, []]]);
    assert.deepEqual([{ "c-1": { saw_later: "unclear" } }, { "c-1": { saw_later: true } }].map((entries) => sawLater(all, entries)), [[], ["first-88-1.1"]]);
    assert.deepEqual([null, blank, { "c-1": { saw_later: false } }, { "c-1": { saw_later: true } }].map((entries) => unreadIn(all, entries)), [["first-88-1.1"], ["first-88-1.1"], [], []]);
    assert.deepEqual(answersOf(both, [trialOf("first-88-1", null)]).size, 0, "nothing to look at");
    const { rounds: [begin] } = resultOf({ ledger: both, answers: all, draft: { ...blank, "c-1": { pull: 88, saw_later: false }, "c-first-88-1": two().draft["c-second-88-2"] }, check: null });
    assert.deepEqual([begin.answered, begin.problems[0].verdicts], [1, ["missed", null, null]], "the answer stands for its place");
  });

  test("two reviews out of three that say the same decide, and what is missing keeps it open", () => {
    for (const [verdicts, result] of [
      [["found", "found", "missed"], "found"], [["found", "missed", "missed"], "missed"], [["found", "found", null], "found"], [["found", "missed", null], "open"],
      [["found", "undecided", "missed"], "open"], [["missed", "missed", "undecided"], "missed"], [["found", null, null], "open"], [[null, null, null], "open"],
    ]) {
      assert.equal(decided(verdicts), result, verdicts.join());
    }
  });

  test("the set is said to tell requests apart only where that holds however the open ones are decided", () => {
    const about = SLOTS.filter(({ part, pull }) => part !== "start" && pullOf(pull).known);
    const ledger = ledgerOf(first(56));
    const answers = answersOf(ledger, about.map(({ id }) => trialOf(id, bodyOf("empty"))));
    const problems = PULLS.flatMap(({ number, known }) => Object.keys(known ?? {}).map((id) => `${number} ${id}`));
    // How many of the five each round found, and how many are open in it.
    for (const [rounds, ok] of [
      [[[0, 0], [0, 0], [0, 0]], false], [[[0, 0], [0, 0], [0, 1]], false], [[[0, 5], [0, 0], [0, 0]], false], [[[0, 0], [0, 0], [1, 0]], true],
      [[[5, 0], [5, 0], [5, 0]], false], [[[5, 0], [5, 0], [4, 1]], false], [[[0, 5], [5, 0], [5, 0]], false], [[[5, 0], [5, 0], [4, 0]], true],
      [[[0, 5], [0, 5], [0, 5]], false], [[[0, 0], [1, 4], [0, 0]], true], [[[0, 1], [2, 2], [5, 0]], true],
    ]) {
      const draft = Object.fromEntries(about.map(({ id, pull, part }) => {
        const [found, open] = rounds[["first", "second", "third"].indexOf(part)];
        const verdict = (at) => (at < found ? "found" : at < found + open ? "undecided" : "missed");
        return [`c-${id}`, { pull, earlier: {}, known: Object.fromEntries(Object.keys(pullOf(pull).known).map((one) => [one, judged(verdict(problems.indexOf(`${pull} ${one}`)))])) }];
      }));
      const result = resultOf({ ledger, answers, draft, check: null });
      assert.deepEqual(result.rounds.map(({ found, open }) => [found, open]), rounds);
      const { id, ok: said, tells } = result.works[3];
      assert.deepEqual([id, said, /測れるとは言えない/.test(tells)], ["問題集で差を測れる", ok, !ok && rounds.some(([, open]) => open > 0)], JSON.stringify(rounds));
    }
  });
});

// The command from the first review to the result, with reviews that are made
// up here: the model, the trial, and the time that they take are left out.
describe("the command", () => {
  const says = [];
  const finds = { right: `### [F1] 高: 題\n\n原因を示す文。`, none: "" };
  // Which answer a slot gets: the current request finds four of the five
  // problems, the old one three, and each has something to say on #99.
  const answerFor = ({ pull, side, time }) => {
    const found = pull === 88 || pull === 54 ? time !== 3 : pull === 44 ? side === "current" && time === 1 : pull === 99 && side === "old";
    return fixedAnswer(pullOf(pull).head, { scope: side, range: "全部", ...(found ? { decision: "changes_requested", statuses: "F1=open", findings: finds.right } : {}) });
  };
  const versions = Object.fromEntries(["helper", "current", "old"].map((name) => [name, { commit: `commit-of-${name}`, version: "0.0.1" }]));
  // `root` is the temporary folder of the run, and `leaves` puts there what a trial
  // leaves.
  const stageOf = ({ tokens = 1_000_000, more = () => ({}), outside = [], root = null, leaves = async () => {} } = {}) => {
    const reviewed = [];
    const clear = (name) => Promise.all(root ? ["trials", "apart"].map((part) => removeFolder(join(root, part, name))) : []);
    return { reviewed, stage: async () => ({ versions, folder: root, clear, close: async () => true, review: async ({ slot, name }) => {
      reviewed.push(slot.id);
      await leaves(name);
      const given = { outcome: "answered", reason: null, tokens, least: 0, unsaved: null, given: pullOf(slot.pull).diff, later: [], unsearched: null, halt: null, duration_ms: 1, codex: "0.180.0", ...model, ...more(slot, name) };
      return { ...given, kept: { body: given.outcome === "answered" ? answerFor(slot) : null, outside } };
    } }) };
  };
  const drivers = { "codex-cli": { uses_model: true, missing: () => null, version: async () => "0.180.0" }, fixed: DRIVERS.fixed };
  const call = async (out, argv, more = {}) => {
    says.length = 0;
    const code = await main([...argv, "--out", out], { say: (text) => says.push(text), drivers, home: join(place, "no-home"), ...more });
    return { code, said: says.join("\n") };
  };
  const codesOf = async (out) => readLedger(join(out, "ledger.jsonl")).opened.codes;
  // What the last trial of a review goes by, and its record, as it is left where a
  // run keeps it.
  const keptAs = async (out, id) => `${(await codesOf(out))[id]}-${readLedger(join(out, "ledger.jsonl")).reviews.findLast(({ slot }) => slot === id).trial}`;
  // What Codex writes of one chat. Without `ends` its count is not its last word.
  const line = (type, payload) => JSON.stringify({ type, payload });
  const event = (type, more) => line("event_msg", { type, ...more });
  const chat = ({ codex = "0.180.0", ran = model, used = 10, tokens = 5, ends = false, more = [] } = {}) => [
    line("session_meta", { cli_version: codex }),
    event("task_started"),
    ...(ran === null ? [] : [line("turn_context", ran)]),
    ...more,
    event("token_count", { info: { total_token_usage: { ...(ends ? { input_tokens: tokens, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0 } : {}), total_tokens: tokens } }, rate_limits: used === null ? null : { primary: { used_percent: used } } }),
    ...(ends ? [event("task_complete")] : []),
  ].join("\n");
  // Nobody can read it then. Where a right that was taken away counts for nothing,
  // as in some sandboxes, nothing stands in it instead: that tells no more.
  const spoil = async (path) => {
    execFileSync("icacls", [path, "/deny", "*S-1-1-0:(RD)"], { stdio: "ignore" });
    if (await readFile(path).then(() => true, () => false)) {
      await writeFile(path, "\0\0\n");
    }
  };
  const RUN = ["run", "--driver", "codex-cli", "--max-tokens", String(LIMITS.tokens)];
  // What Claude would enter, from what stands in the sheet only.
  const enter = async (out, name, fill) => {
    const path = join(out, name);
    const entries = JSON.parse(await readFile(path, "utf8"));
    await writeFile(path, JSON.stringify(Object.fromEntries(Object.entries(entries).map(([code, entry]) => [code, fill(entry, code)]))));
  };
  const drafts = (sheet) => (entry, code) => {
    const has = sheet.split(/^## /m).find((part) => part.startsWith(code)).includes("原因を示す文。");
    if (entry.known) {
      const own = Object.keys(entry.known);
      const known = Object.fromEntries(own.map((id, at) => [id, has && at < 2 ? judged("found", "F1", "原因を示す文。") : judged("missed")]));
      return { ...entry, known, earlier: Object.fromEntries(Object.keys(entry.earlier).map((id) => [id, false])) };
    }
    return { ...entry, findings: Object.fromEntries(Object.keys(entry.findings).map((id) => [id, { real: false, why: "使い方では起きない" }])) };
  };

  test("no model starts without its limit, or with more than was approved, or without its login", async () => {
    const out = folder();
    const { stage, reviewed } = stageOf();
    for (const argv of [["run", "--driver", "codex-cli"], [...RUN.slice(0, 4), String(LIMITS.tokens + 1)], ["run"], ["run", "--driver", "claude-cli", "--max-tokens", "5"], ["other"], [], ["status", "--count", "1"], [...RUN, "--count", "0"], ...["", " ", "3e6", "0x10", "-1"].map((count) => [...RUN, "--count", count]), ["allow", "--stop", "a", "--words", "b", "--tokens", "5"], ["allow", "--stop", "a", "--words", "b", "--later", "none"], ["allow", "--stop", "a"]]) {
      assert.equal((await call(out, argv, { stage })).code, 2, argv.join(" "));
    }
    const { code, said } = await call(out, RUN, { stage, drivers: { "codex-cli": { uses_model: true, missing: () => "ログインがない" } } });
    assert.deepEqual([code, reviewed, existsSync(out)], [1, [], false]);
    assert.match(said, /ログインがない/);
    const inside = await call(join(REPOSITORY, "tests", "past-out"), ["status"]);
    assert.equal(inside.code, 2, "the results never go into a repository");
  });

  test("goes from the first review to the result, stops where it has to, and never makes a review twice", async () => {
    const out = folder();
    const { stage, reviewed } = stageOf();
    assert.equal((await call(out, [...RUN, "--count", "3"], { stage })).code, 0);
    assert.deepEqual(reviewed, SLOTS.slice(0, 3).map(({ id }) => id));
    const halted = await call(out, RUN, { stage });
    assert.deepEqual([halted.code, reviewed.length], [1, 20]);
    assert.match(halted.said, /下書きの採点/);
    // The words of the run do not tell which review has which code.
    const key = await codesOf(out);
    assert.ok(Object.values(key).every((code) => !halted.said.includes(code)));
    // Nothing goes on by words that the stop does not take.
    assert.equal((await call(out, ["allow", "--stop", "draft", "--words", "進める"])).code, 1);
    assert.equal((await call(out, ["check"])).code, 1);

    assert.equal((await call(out, ["sheet"])).code, 0);
    const sheet = await readFile(join(out, "sheet.md"), "utf8");
    assert.doesNotMatch(sheet, /^(?:current|old)$/m, "the parts that would show the request are left out");
    assert.doesNotMatch(sheet, /first-|second-|third-|巡目/);
    assert.ok(PULLS.filter(({ known }) => !known).every(({ number }) => sheet.includes(`> ${toldOf(number).terms.split("\n")[0]}`)), "what a sound one was to do");
    await enter(out, "draft.json", drafts(sheet));
    const entered = JSON.parse(await readFile(join(out, "draft.json"), "utf8"));
    assert.equal(Object.keys(entered).length, 18, "the two reviews to begin with are not scored");
    assert.match((await call(out, ["status"])).said, /次は 21 回目の PR #88/);
    assert.equal((await call(out, ["score"])).code, 1, "not before the reviews are done");

    assert.deepEqual([(await call(out, [...RUN, "--count", "35"], { stage })).code, reviewed.length], [0, 55]);
    // The file with the entries is never written over: a stop in the middle
    // would empty it.
    await link(join(out, "draft.json"), join(out, "held.json"));
    assert.deepEqual([(await call(out, ["sheet"])).code, (await call(out, ["score"])).code], [0, 1], "nothing is counted before all are there");
    assert.equal((await call(out, RUN, { stage })).code, 0);
    assert.deepEqual(reviewed, SLOTS.map(({ id }) => id));
    assert.equal((await call(out, RUN, { stage })).code, 0);
    assert.equal(reviewed.length, 56);

    // What was entered stays, and what is new is empty.
    assert.equal((await call(out, ["sheet"])).code, 0);
    assert.deepEqual(JSON.parse(await readFile(join(out, "held.json"), "utf8")), entered);
    const more = JSON.parse(await readFile(join(out, "draft.json"), "utf8"));
    assert.equal(Object.keys(more).length, 54);
    assert.deepEqual(Object.fromEntries(Object.keys(entered).map((code) => [code, more[code]])), entered);
    assert.equal((await call(out, ["check"])).code, 1);
    await enter(out, "draft.json", drafts(await readFile(join(out, "sheet.md"), "utf8")));
    assert.equal((await call(out, ["check"])).code, 0);
    const check = await readFile(join(out, "check.md"), "utf8");
    assert.match(check, /見つけたか（45 行）/);
    assert.match(check, /修正を求める指摘（3 件）/);
    assert.match((await call(out, ["score"])).said, /終わっていません（48 件）/);
    const draft = JSON.parse(await readFile(join(out, "draft.json"), "utf8"));
    // Only the known problems are checked, and the draft of a sound one gets a
    // field that is not its own: the finding there still waits for the user.
    await enter(out, "check.json", (ids, code) => (draft[code].known ? Object.fromEntries(Object.keys(ids).map((id) => [id, draft[code].known[id].verdict])) : ids));
    assert.match((await call(out, ["score"])).said, /終わっていません（3 件）/);
    // Nor does what the user was shown change any more: how often the two
    // differ would be lost, and the grounds on which the user agreed.
    for (const [change, told] of [
      [(entry) => (entry.findings?.F1 ? { ...entry, known: {} } : entry), /known は、この答えに記入する欄ではない/],
      [(entry) => (entry.pull === 88 ? { ...entry, known: { ...entry.known, F7: judged("missed", null, null, true) } } : entry), /載せた後に変わった下書きがあります: \w+ の F7/],
    ]) {
      await enter(out, "draft.json", change);
      for (const command of ["check", "score"]) {
        const { code, said } = await call(out, [command]);
        assert.deepEqual([code, told.test(said)], [1, true], command);
      }
      await enter(out, "draft.json", (_, code) => draft[code]);
    }
    // The user agrees with everything but one row. The codes are drawn anew each
    // time, and with them which row comes first. Any row of #88 leaves the
    // numbers below as they are; one of #54 or #44 may not.
    let changed = 0;
    await enter(out, "check.json", (ids, code) => Object.fromEntries(Object.keys(ids).map((id) => [id, draft[code].known ? (draft[code].pull === 88 && draft[code].known[id].verdict === "found" && (changed += 1) === 1 ? "undecided" : draft[code].known[id].verdict) : draft[code].findings[id].real])));
    assert.equal((await call(out, ["score"])).code, 0);
    const { rounds, works, used_tokens: used, versions: from } = JSON.parse(await readFile(join(out, "result.json"), "utf8"));
    assert.deepEqual(from, versions);
    assert.equal(used, 56_000_000);
    assert.deepEqual(rounds.map(({ side }) => side), ["current", "current", "old"]);
    assert.deepEqual(rounds.map(({ sound }) => [sound.reviews, sound.findings_each]), [[9, 0], [9, 0], [9, 3 / 9]]);
    assert.deepEqual(rounds.map(({ found, open }) => found + open), [3, 3, 3]);
    assert.deepEqual(rounds.map(({ others_each: others }) => others), [0, 0, 0]);
    assert.deepEqual(rounds.map(({ mean }) => mean[1].toFixed(3)), Array(3).fill(((2 / 3 + 1 + 0) / 3).toFixed(3)));
    assert.deepEqual([works.map(({ ok }) => ok), works[2].tells], [[true, true, true, true], "48 件のうち 1 件"]);
    assert.match(await readFile(join(out, "result.md"), "utf8"), /採用も不採用も決めません[^]*前の依頼文 \| 0\.0\.1 \| `commit-of-old`[^]*some-codex（high）。答えを出した回の Codex の版: 0\.180\.0/);

    // A person finds in the third round that an answer saw what came later.
    await enter(out, "draft.json", (entry, code) => (code === key["third-12-1"] ? { ...entry, saw_later: true } : entry));
    const stopped = await call(out, ["status"]);
    assert.deepEqual([stopped.code, (await call(out, ["score"])).code], [1, 1]);
    assert.match(stopped.said, /later:third-12-1\.1/);
    assert.equal((await call(out, ["allow", "--stop", "later:third-12-1.1", "--words", "使わない"])).code, 0);
    assert.equal((await call(out, ["score"])).code, 0);
    const again = JSON.parse(await readFile(join(out, "result.json"), "utf8"));
    assert.deepEqual([again.rounds[2].sound.reviews, again.works[0].ok], [8, false]);
  });

  test("reviews that were made again put the scoring off for no other one, nor ask for it in between", async () => {
    const out = folder();
    const again = SLOTS.slice(2, 4).map(({ id }) => id);
    const { stage, reviewed } = stageOf({ more: ({ id }) => (again.includes(id) && reviewed.filter((one) => one === id).length === 1 ? { outcome: "failed", reason: "timeout" } : {}) });
    const fill = async () => {
      assert.equal((await call(out, ["sheet"])).code, 0);
      await enter(out, "draft.json", drafts(await readFile(join(out, "sheet.md"), "utf8")));
    };
    for (const count of [20, 22]) {
      const { code, said } = await call(out, RUN, { stage });
      assert.deepEqual([code, reviewed.length], [1, count]);
      assert.match(said, new RegExp(`${count} 回での点検の前に`));
      await fill();
    }
    assert.equal(new Set(reviewed).size, 20);
    assert.match((await call(out, ["status"])).said, /次は 21 回目の PR #88/);
  });

  test("what a review gave is held until it can be written down, and nothing goes on without it", async () => {
    // `locks` keeps the ledger from being written to, as another program would.
    const run = async (onHeld, { locks = (path) => chmod(path, 0o444), opens = (path) => chmod(path, 0o666) } = {}) => {
      const out = folder();
      const path = join(out, "ledger.jsonl");
      const stopper = createStopper();
      const { stage, reviewed } = stageOf({ more: () => ({ later: ["#126"], halt: "使い切った" }) });
      const locking = async () => ({ ...(await stage()), review: async (one) => { const ended = await (await stage()).review(one); await locks(path); return ended; } });
      const told = [];
      const { code } = await call(out, RUN, { stage: locking, stopper, say: (text) => { told.push(text); /記録を書けません/.test(text) && onHeld({ path, stopper, reviewed }); } });
      await opens(path);
      return { out, path, code, reviewed, told: told.join("\n"), ledger: readLedger(path), status: await call(out, ["status"]) };
    };
    let meanwhile = null;
    const written = await run(({ path, reviewed }) => setTimeout(() => { meanwhile = [...reviewed]; chmod(path, 0o666); }, 700));
    assert.deepEqual(meanwhile, ["start-88"], "no other one begins before");
    assert.deepEqual([written.code, written.reviewed, written.ledger.reviews.map(({ outcome, tokens, later, halt }) => [outcome, tokens, later, halt])], [1, ["start-88"], [["answered", 1_000_000, ["#126"], "使い切った"]]]);
    assert.match(written.ledger.reviews[0].kept.body, /判定: changes_requested/);
    assert.match(written.told, /記録を書けません（E[A-Z]+）/);
    assert.match(written.status.said, /失敗は 0 回[^]*later:start-88\.1[^]*#126/);
    // The user stops it before that. All that was held is told then, and nothing
    // comes after a review without its end, whatever it was.
    // So it is where the file can be read no more either, or the draft is no JSON by then.
    const deny = (path) => { execFileSync("icacls", [path, "/deny", "*S-1-1-0:(RD,WD,AD)"], { stdio: "ignore" }); };
    const grant = (path) => { execFileSync("icacls", [path, "/remove:d", "*S-1-1-0"], { stdio: "ignore" }); };
    const spoils = (path) => Promise.all([chmod(path, 0o444), writeFile(join(dirname(path), "draft.json"), "{")]);
    for (const how of [{}, { locks: deny, opens: grant }, { locks: spoils, opens: (path) => Promise.all([chmod(path, 0o666), rm(join(dirname(path), "draft.json"))]) }]) {
      const lost = await run(({ stopper }) => stopper.cancel(), how);
      assert.deepEqual([lost.code, lost.reviewed, lost.ledger.reviews.map(({ outcome }) => outcome)], [1, ["start-88"], [null]]);
      assert.match(lost.told, /残ったことを確かめられません。[^]*書こうとしたのは、「答えを得た」[^]*closed:start-88\.1[^]*終わりの記録がない[^]*使った量: 1,000,000 トークン[^]*動いたモデル: some-codex[^]*後の情報の跡: #126[^]*理由: 使い切った[^]*答え: 得られている。保存できたかは分からない[^]*終わりの記録が残っていなければ、やり直し[^]*（later:start-88\.1）[^]*（halt:start-88\.1）/);
      assert.match(lost.status.said, /closed:start-88\.1[^]*終わりの記録がない[^]*少なくとも 0 トークン[^]*答え: 分からない[^]*残した記録: 見つからない[^]*\nやり直し、/);
    }
    // Where only the word of the disk is missing, the line is there. What this run says
    // of it is what the next one goes by.
    const { fsyncSync } = fs;
    const unsure = await run(({ stopper }) => stopper.cancel(), {
      locks: () => { fs.fsyncSync = () => { throw Object.assign(new Error("made up"), { code: "EIO" }); }; syncBuiltinESMExports(); },
      opens: () => { fs.fsyncSync = fsyncSync; syncBuiltinESMExports(); },
    });
    assert.deepEqual([unsure.code, unsure.ledger.reviews.map(({ outcome, tokens }) => [outcome, tokens])], [1, [["answered", 1_000_000]]]);
    assert.deepEqual([unsure.told, unsure.status.said].map((said) => [/later:start-88\.1/.test(said), /closed:/.test(said)]), [[true, false], [true, false]], unsure.told);
  });

  test("a run goes on with the model that it was begun with only, and shows what a review without an answer did", async () => {
    const out = folder();
    const homeOf = async (name) => {
      const home = join(place, `home-${name}`);
      await mkdir(home, { recursive: true });
      await writeFile(join(home, "settings.json"), JSON.stringify({ codex: { model: name } }));
      return home;
    };
    // The second one gives an answer.
    const { stage, reviewed } = stageOf({ more: () => (reviewed.length === 2 ? {} : { outcome: "failed", reason: "invalid_output" }), outside: [{ place: "#126", output: "PR #126" }] });
    // A person has to look at something there, before it is made again.
    const held = await call(out, RUN, { stage, home: await homeOf("one") });
    assert.deepEqual([held.code, reviewed.length, /read:start-88\.1[^]*saw_later に記入します/.test(held.said)], [1, 1, true], held.said);
    const other = await call(out, RUN, { stage, home: await homeOf("two") });
    assert.deepEqual([other.code, reviewed.length], [1, 1]);
    assert.match(other.said, /始めたとき（one、指定なし）と違う/);
    assert.equal((await call(out, ["sheet"])).code, 0);
    assert.match(await readFile(join(out, "sheet.md"), "utf8"), /答えを得られなかった回[^]*`#126`/);
    const [[code, entry], ...others] = Object.entries(JSON.parse(await readFile(join(out, "draft.json"), "utf8")));
    assert.deepEqual([entry, others], [{ pull: 88, saw_later: null }, []]);
    // Its code does not tell which one the answer has that comes then.
    const codes = await codesOf(out);
    assert.deepEqual([/^[0-9a-f]{8}$/.test(code), Object.values(codes).includes(code)], [true, false]);
    assert.equal((await call(out, ["allow", "--stop", "read:start-88.1", "--words", "進める"])).code, 1);
    const go = async (saw_later) => {
      await writeFile(join(out, "draft.json"), JSON.stringify({ [code]: { ...entry, saw_later } }));
      return call(out, RUN, { stage, home: await homeOf("one") });
    };
    // That a person found something is on record from then on, and is for the user.
    for (const word of [true, false]) {
      assert.deepEqual([/later:start-88\.1/.test((await go(word)).said), reviewed.length], [true, 1]);
    }
    assert.equal((await call(out, ["allow", "--stop", "later:start-88.1", "--words", "進める"])).code, 0);
    // Behind the second try comes the next.
    const again = await go(false);
    assert.deepEqual([reviewed, /read:start-12\.1/.test(again.said)], [["start-88", "start-88", "start-12"], true], again.said);
    // The answer that is there by now has something to look at as well, but in the
    // scoring: which answers there are at a time tells whose they are.
    assert.equal((await call(out, ["sheet"])).code, 0);
    const [sheet, entries] = await Promise.all(["sheet.md", "draft.json"].map((name) => readFile(join(out, name), "utf8")));
    assert.deepEqual([sheet.match(/^## .*$/gm).map((title) => title.replace(/[0-9a-f]{8}/, "…")), sheet.includes(codes["start-88"]), Object.values(JSON.parse(entries))], [["## …（PR #12）"], false, [{ pull: 88, saw_later: true }, { pull: 12, saw_later: null }]]);
  });

  test("a run asks the user before it goes on with another version of Codex, and starts with none that is not known", async () => {
    const out = folder();
    const { stage, reviewed } = stageOf();
    let codex = null;
    const go = (...argv) => call(out, argv, { stage, drivers: { "codex-cli": { ...drivers["codex-cli"], version: async () => codex } } });
    const unknown = await go(...RUN);
    assert.deepEqual([unknown.code, /Codex の版が分からない/.test(unknown.said), existsSync(out)], [1, true, false]);
    codex = "0.180.0";
    assert.equal((await go(...RUN, "--count", "1")).code, 0);
    codex = "0.181.0";
    for (const argv of [RUN, ["status"]]) {
      const { code, said } = await go(...argv);
      assert.deepEqual([code, reviewed.length], [1, 1]);
      assert.match(said, /codex:0\.181\.0[^]*始めたとき（0\.180\.0）[^]*allow --stop codex:0\.181\.0/);
    }
    assert.equal((await go("allow", "--stop", "codex:0.181.0", "--words", "続ける")).code, 0);
    assert.deepEqual([(await go(...RUN, "--count", "1")).code, reviewed.length], [0, 2]);
  });

  test("a stop of the user is taken only as it stands, and nothing is said of a review that goes on", async () => {
    const out = folder();
    const { stage, reviewed } = stageOf({ more: () => ({ later: ["#126"], halt: "使い切った", model: ["some-codex", "another"] }) });
    const allowed = async (...argv) => { const { code, said } = await call(out, ["allow", ...argv]); return [code, said]; };
    assert.equal((await call(out, RUN, { stage })).code, 1);
    const [wrong, shown] = await allowed("--stop", "halt:start-88.1", "--words", "進める");
    assert.deepEqual([wrong, /いまの停止は later:start-88\.1。記録していません[^]*#126/.test(shown)], [1, true], "one at a time, as they are told");
    for (const kind of ["later", "halt", "model"]) {
      const { code, said } = await call(out, RUN, { stage });
      assert.deepEqual([code, reviewed.length, said.includes(`（${kind}:start-88.1）`), said.includes("ほかにあるかもしれません")], [1, 1, true, true], said);
      assert.equal((await allowed("--stop", `${kind}:start-88.1`, "--words", "進める"))[0], 0);
    }
    assert.match((await call(out, ["status"])).said, /次は 2 回目の PR #12/);

    // While a review goes on, nobody can say how it ends.
    const busy = folder();
    const meanwhile = [];
    const during = async () => {
      const made = await stageOf().stage();
      return { ...made, review: async (one) => {
        // Nobody reads what it wrote so far.
        await write(join(busy, "private", one.name, "codex-sessions", "one.jsonl"), chat());
        for (const argv of [["allow", "--stop", "closed:start-88.1", "--words", "進める"], RUN, ["sheet"], ["check"], ["score"], ["status"]]) {
          const { code, said } = await call(busy, argv, { stage });
          meanwhile.push(code === 1 && /動いています/.test(said) && !/再開不可|少なくとも/.test(said));
        }
        return made.review(one);
      } };
    };
    assert.equal((await call(busy, [...RUN, "--count", "1"], { stage: during })).code, 0);
    assert.deepEqual([meanwhile, readLedger(join(busy, "ledger.jsonl")).reviews.map(({ outcome }) => outcome)], [Array(6).fill(true), ["answered"]]);
  });

  // The check is about what the user was shown. The draft may tell another thing since.
  test("what the user decided about the check holds for the conditions as they were shown", async () => {
    const out = folder();
    const { stage, reviewed } = stageOf();
    await call(out, RUN, { stage });
    await call(out, ["sheet"]);
    const sheet = await readFile(join(out, "sheet.md"), "utf8");
    const fill = (found) => enter(out, "draft.json", (entry, code) => { const filled = drafts(sheet)(entry, code); return entry.known && !found ? { ...filled, known: Object.fromEntries(Object.keys(entry.known).map((id) => [id, judged("missed")])) } : filled; });
    await fill(false);
    const stopOf = (said) => /（(midpoint:[^）]*)）/.exec(said)?.[1];
    const none = stopOf((await call(out, RUN, { stage })).said);
    // A person finds, before the user's words are written down, that one saw a later time.
    const code = (await codesOf(out))["first-12-1"];
    await enter(out, "draft.json", (entry, one) => (one === code ? { ...entry, saw_later: true } : entry));
    assert.equal((await call(out, ["allow", "--stop", "later:first-12-1.1", "--words", "使わない"])).code, 0);
    const changed = await call(out, ["allow", "--stop", none, "--words", "進める"]);
    const both = stopOf(changed.said);
    assert.deepEqual([changed.code, both !== none, /記録していません[^]*後の情報 \| \*\*満たさない[^]*見つけた正解 \| \*\*満たさない/.test(changed.said)], [1, true, true], changed.said);
    assert.equal((await call(out, ["allow", "--stop", both, "--words", "進める"])).code, 0);
    // The whole of what was shown is kept with it.
    assert.deepEqual(readLedger(join(out, "ledger.jsonl")).allowed.get(both).about.map((one) => one.split("（")[0]), ["渡した差分: 満たす", "後の情報: 満たさない", "道具の失敗: 満たす", "使った量: 満たす", "見つけた正解: 満たさない"]);
    // Another reason for the same condition is another one, also where the draft changes
    // while the review is made ready, or while somebody looks which Codex would run.
    const fillMore = async () => {
      await fill(true);
      await enter(out, "draft.json", (entry, one) => (one === code ? { ...entry, saw_later: true } : entry));
    };
    const late = await call(out, RUN, { stage: async () => { await fillMore(); return stage(); } });
    assert.deepEqual([late.code, reviewed.length, stopOf(late.said) !== both, /見つけた正解 \| 満たす/.test(late.said)], [1, 20, true, true], late.said);
    const more = stopOf(late.said);
    await fill(false);
    await enter(out, "draft.json", (entry, one) => (one === code ? { ...entry, saw_later: true } : entry));
    const meanwhile = { "codex-cli": { ...drivers["codex-cli"], version: async () => { await fillMore(); return "0.180.0"; } } };
    const moved = await call(out, ["allow", "--stop", both, "--words", "進める"], { drivers: meanwhile });
    assert.deepEqual([moved.code, stopOf(moved.said)], [1, more], moved.said);
    assert.equal((await call(out, ["allow", "--stop", more, "--words", "進める"])).code, 0);
    // The same goes for a wait for the ledger, right before the review.
    const [path, draft] = [join(out, "ledger.jsonl"), join(out, "draft.json")];
    const entered = await readFile(draft);
    await chmod(path, 0o444);
    const told = [];
    const waited = await call(out, RUN, { stage, say: (text) => { told.push(text); /記録を書けません/.test(text) && rm(draft).then(() => chmod(path, 0o666)); } });
    assert.deepEqual([waited.code, reviewed.length, /回目: PR/.test(told.join("\n")), /止まっています（draft）/.test(told.at(-2))], [1, 20, false, true], told.join("\n"));
    assert.equal(readLedger(path).begun, 20);
    await writeFile(draft, entered);
    assert.deepEqual([(await call(out, [...RUN, "--count", "1"], { stage })).code, reviewed.length], [0, 21]);
  });

  test("whoever writes out the answers or the table for the user is told what waits for the user", async () => {
    const out = folder();
    const { stage } = stageOf({ outside: [{ place: "#126", output: "PR #126" }] });
    assert.equal((await call(out, [...RUN, "--count", "2"], { stage })).code, 0);
    assert.doesNotMatch((await call(out, ["sheet"])).said, /止まっています/);
    const code = (await codesOf(out))["start-88"];
    await enter(out, "draft.json", (entry, one) => ({ ...entry, saw_later: one === code }));
    for (const command of ["sheet", "check"]) {
      const { said } = await call(out, [command]);
      assert.match(said, /書き出しました[^]*止まっています（later:start-88\.1）[^]*allow --stop/, command);
    }
  });

  // What the user decided on 2026-12-31 (docs/evals-past-prs.md): where something is not
  // known of a review, or was not kept, it is not mended. All that is known is told and
  // kept, and nothing goes on.
  const CLOSED = "「再開不可」になったとき";
  const held = async (out, path, argvs, more) => {
    const before = await readFile(path, "utf8");
    const said = [];
    for (const argv of argvs) {
      const one = await call(out, argv, more);
      assert.equal(one.code, 1, `${argv.join(" ")}: ${one.said}`);
      said.push(one.said);
    }
    assert.equal(await readFile(path, "utf8"), before, "nothing is written down");
    assert.deepEqual(["sheet.md", "check.md", "result.md"].map((name) => existsSync(join(out, name))), [false, false, false]);
    return said;
  };
  const ALL = [["status"], RUN, ["sheet"], ["check"], ["score"], ["allow", "--stop", "closed:start-88.1", "--words", "続ける"], ["allow", "--stop", "start_large:start-88.1", "--words", "続ける"]];

  test("a review of which something is not known, or was not kept, ends all of it, with all that is known on the screen and on record", async (t) => {
    const root = await makeScratch();
    t.after(() => removeFolder(root));
    for (const [more, why, tells] of [
      [{ outcome: "failed", reason: "timeout", tokens: null, least: 9, unsearched: "そろっていない" }, /量が分からない\n- 後の情報に触れたかを、最後までは確かめられない（そろっていない）\n/, /使った量: 分からない。少なくとも 9 トークン[^]*見つかっていない。ほかになかったとは言えない（そろっていない）[^]*答え: 得られていない/],
      [{ later: ["#126"], unsearched: "そろっていない" }, /理由:\n- 後の情報に触れたかを、最後までは確かめられない（そろっていない）\n/, /後の情報の跡: #126。ほかになかったとは言えない（そろっていない）[^]*（later:start-88\.1）/],
      [{ model: ["some-codex", null], halt: "別のモデルに振り替えられた（a から b）" }, /理由:\n- モデルに、分からないところがある\n/, /使った量: 1,000,000 トークン[^]*some-codex、分からない[^]*別のモデルに振り替えられた（a から b）[^]*答え: 得られている。保存してある[^]*（halt:start-88\.1）[^]*（model:start-88\.1）/],
      [{ effort: null }, /理由:\n- 推論の設定に、分からないところがある\n/, /推論の設定は 分からない/],
      [{ codex: ["0.180.0", "0.181.0", null] }, /理由:\n- Codex の版に、分からないところがある\n/, /Codex の版: 0\.180\.0、0\.181\.0、分からない。始めたときは 0\.180\.0[^]*（codex:0\.181\.0）/],
      [{ unsaved: "ENOSPC" }, /保存先に写せなかった（ENOSPC）/, /後の情報の跡: なし/],
      [{ tokens: null, least: 10_000_001, later: ["#126"], halt: "使い切った" }, /量が分からない\n/, /後の情報の跡: #126[^]*（later:start-88\.1）[^]*使い切った（halt:start-88\.1）[^]*少なくとも 10,000,001 トークンを使った（基準は 10,000,000）（start_large:start-88\.1）[^]*#88 が基準を超えたことは、これとは別に尋ねます/],
    ]) {
      const out = folder();
      const path = join(out, "ledger.jsonl");
      const { stage, reviewed } = stageOf({ root, more: () => more, leaves: async (name) => {
        await write(join(foldersOf(root, name).codexHome, "sessions", "one.jsonl"), chat());
        await write(join(out, "private", name, "codex-sessions", "one.jsonl"), chat());
      } });
      const ran = await call(out, RUN, { stage });
      const { stop, lacks } = next(readLedger(path));
      const about = `${JSON.stringify(more)}: ${ran.said}`;
      assert.deepEqual([ran.code, reviewed, stop, lacks.length > 0], [1, ["start-88"], "closed:start-88.1", true], about);
      const [review] = readLedger(path).reviews;
      assert.deepEqual([review.outcome, review.kept.body !== null], more.outcome ? ["failed", false] : ["answered", true], "an answer that is kept is no failure");
      // The record lies where it was, in both places, and is not to go away.
      const name = await keptAs(out, "start-88");
      const left = foldersOf(root, name);
      const said = [ran.said, ...(await held(out, path, ALL, { stage }))];
      assert.deepEqual([reviewed.length, existsSync(join(left.codexHome, "sessions", "one.jsonl"))], [1, true]);
      for (const one of said) {
        assert.match(one, why, about);
        assert.match(one, tells, about);
        assert.ok([root, join(out, "private", name), "自動では消しません", "打ち切るか、続きを別の PR で検討するか", "改めて承認を得ます", "ほかにあるかもしれません", CLOSED, "ログインの写しは残っていません"].every((part) => one.includes(part)), one);
        assert.doesNotMatch(one, /消してください|--tokens|--later/);
      }
      // What can be read later changes nothing of it.
      await write(join(left.codexHome, "sessions", "one.jsonl"), chat({ ends: true }));
      assert.deepEqual(await held(out, path, ALL, { stage }), said.slice(1));
      // What a person broke off entering keeps none of it from the screen.
      await writeFile(join(out, "draft.json"), "{");
      const broken = await call(out, ["status"]);
      assert.ok(broken.code === 1 && /draft\.json を JSON として読めない/.test(broken.said) && broken.said.endsWith(said[1]), broken.said);
      await rm(join(out, "draft.json"));
      // The copy of a login is no record.
      await write(join(left.codexHome, "auth.json"), "{}");
      assert.match((await call(out, ["status"])).said, /ログインの写しが残っています。記録ではないので、このファイルだけを消します: .*auth\.json/);
    }
    const guide = (await readFile(join(REPOSITORY, "docs", "evals-past-prs.md"), "utf8")).split("\n");
    assert.ok(guide.includes(`## ${CLOSED}`));
  });

  test("so does the very last review, before anything is counted", async () => {
    const out = folder();
    const [last] = SLOTS.slice(-1);
    const { stage, reviewed } = stageOf({ more: ({ id }) => (id === last.id ? { tokens: null, least: 9 } : {}) });
    await call(out, RUN, { stage });
    await call(out, ["sheet"]);
    await enter(out, "draft.json", drafts(await readFile(join(out, "sheet.md"), "utf8")));
    await rm(join(out, "sheet.md"));
    const { code, said } = await call(out, RUN, { stage });
    assert.deepEqual([code, reviewed.length], [1, 56]);
    assert.match(said, new RegExp(`確かな分が 55,000,000 トークン、記録から分かる分も入れると、少なくとも 55,000,009 トークン[^]*（closed:${last.id}\\.1）[^]*使った量: 分からない。少なくとも 9 トークン`));
    await held(out, join(out, "ledger.jsonl"), [RUN, ["sheet"], ["check"], ["score"]], { stage });
    assert.equal(reviewed.length, 56);
  });

  test("a review whose end is not on record ends all of it too, and what it left is read for the screen alone", async (t) => {
    const root = await makeScratch();
    t.after(() => removeFolder(root));
    const lost = "更新されたログインを戻せない";
    // The computer went off before the last line was written, or in the middle of it.
    for (const [again, ending] of [[false, () => ""], [true, (last) => last.slice(0, last.length / 2)]]) {
      const out = folder();
      const path = join(out, "ledger.jsonl");
      let idle = again;
      const { stage, reviewed } = stageOf({ root, more: () => (idle ? { outcome: "not_started", reason: "fetch_failed", tokens: 0, model: null, effort: null, halt: lost } : {}) });
      const go = (...argv) => call(out, argv, { stage });
      if (again) {
        // What one that never started left stands for no other.
        await go(...RUN);
        idle = false;
        const former = `${(await codesOf(out))["start-88"]}-1`;
        await write(join(foldersOf(root, former).codexHome, "sessions", "one.jsonl"), chat({ tokens: 77 }));
        assert.equal((await go("allow", "--stop", "not_started:1", "--words", "続ける")).code, 0);
      }
      assert.equal((await go(...RUN, "--count", "1")).code, 0);
      const lines = (await readFile(path, "utf8")).trimEnd().split("\n");
      await writeFile(path, [...lines.slice(0, -1), ending(lines.at(-1))].join("\n"));
      const made = reviewed.length;
      const name = await keptAs(out, "start-88");
      const { codexHome, bridge, record } = foldersOf(root, name);
      const nothing = (await go("status")).said;
      assert.match(nothing, /終わりの記録がない[^]*残っているものから。足りないところがある[^]*少なくとも 0 トークン[^]*動いたモデル: 分からない/);
      // Three chats, two of them only as a copy, beside where it was and beside the
      // results, what Codex printed, and the project chat, which was there before.
      await write(join(codexHome, "sessions", "one.jsonl"), chat({ used: 100, tokens: 11_000_000, codex: "0.181.0" }));
      // One that is longer may hold less.
      await write(join(out, "private", name, "codex-sessions", "one.jsonl"), `${chat({ tokens: 4 })}\n${"\0".repeat(5_000)}`);
      await write(join(out, "private", name, "codex-sessions", "two.jsonl"), chat({ tokens: 3_000 }));
      await write(join(record, "codex-sessions", "three.jsonl"), chat({ tokens: 40_000 }));
      await write(join(codexHome, "sessions", `rollout-${PROJECT_CHAT}.jsonl`), chat({ tokens: 500_000 }));
      await write(join(bridge, "logs", "one", "events.jsonl"), `${JSON.stringify({ type: "item.completed", item: { type: "error", message: "model rerouted: some-codex -> another (made up)" } })}\n`);
      await write(join(codexHome, "auth.json"), "{}");
      const all = await held(out, path, ALL, { stage });
      assert.equal(reviewed.length, made);
      for (const said of all) {
        assert.match(said, /少なくとも 11,043,000 トークン[^]*動いたモデル: some-codex、分からない、another（推論の設定は high、分からない）[^]*Codex の版: (?=[^\n]*0\.181\.0)(?=[^\n]*0\.180\.0)[^]*別のモデルに振り替えられた（some-codex から another）[^]*使い切り[^]*ログインの写しが残っています[^]*（start_large:start-88\.1）/);
        assert.ok([root, join(out, "private", name), CLOSED].every((part) => said.includes(part)), said);
      }
      // It tells what is there now, and that opens nothing.
      await rm(join(codexHome, "sessions"), { recursive: true });
      assert.match((await go("status")).said, /closed:start-88\.1[^]*少なくとも 43,004 トークン/);
      // Nor does another folder of the same name count.
      await writeFile(path, (await readFile(path, "utf8")).replaceAll(/,"folder":"[^"]*"/g, ""));
      await rm(join(out, "private"), { recursive: true });
      assert.match((await go("status")).said, /少なくとも 0 トークン[^]*残した記録: 見つからない/);
    }
  });

  test("a person who cannot tell whether a review saw what came later ends all of it, and does not take that back", async () => {
    const out = folder();
    const path = join(out, "ledger.jsonl");
    const { stage, reviewed } = stageOf({ outside: [{ place: "#126", output: "PR #126" }] });
    assert.equal((await call(out, [...RUN, "--count", "2"], { stage })).code, 0);
    assert.equal((await call(out, ["sheet"])).code, 0);
    await rm(join(out, "sheet.md"));
    const code = (await codesOf(out))["start-88"];
    const say = (saw_later) => enter(out, "draft.json", (entry, one) => (one === code ? { ...entry, saw_later } : entry));
    await say("unclear");
    // Where it cannot be written down, that is told, and holds for this time.
    await chmod(path, 0o444);
    const unwritten = await call(out, ["status"]);
    await chmod(path, 0o666);
    assert.deepEqual([unwritten.code, /記録に書けません（E[A-Z]+）[^]*closed:start-88\.1/.test(unwritten.said), readLedger(path).reviews[0].read], [1, true, null], unwritten.said);
    // To look at it is enough.
    const shown = await call(out, ["status"]);
    assert.deepEqual([shown.code, /closed:start-88\.1[^]*人が読んでも、後の情報に触れたかを決められなかった/.test(shown.said)], [1, true], shown.said);
    assert.deepEqual([(await call(out, RUN, { stage })).code, reviewed.length], [1, 2]);
    assert.equal(readLedger(path).reviews[0].outcome, "answered");
    await say(false);
    await held(out, path, ALL, { stage });
    assert.equal(reviewed.length, 2);
    // Where another one is closed too, all that is known of both is told.
    const lines = (await readFile(path, "utf8")).trimEnd().split("\n");
    await writeFile(path, lines.filter((one) => !(one.includes('"ended"') && one.includes("start-12"))).join("\n"));
    assert.match((await call(out, ["status"])).said, /start-88\.1 が「再開不可」の理由:\n- 記録を人が[^]*残した記録[^]*start-12\.1 が「再開不可」の理由:\n- 終わりの記録がない[^]*残した記録[^]*ユーザーに尋ねること/);
  });

  test("the temporary folder goes away once the end of its review is on record, and stays where the review is closed", async () => {
    const ran = async ({ more, stops = false }) => {
      const root = await makeScratch();
      const out = folder();
      const stopper = createStopper();
      const told = [];
      const { stage } = stageOf({ root, more: () => more, leaves: async (name) => {
        await write(join(foldersOf(root, name).codexHome, "sessions", "one.jsonl"), chat({ tokens: 9 }));
        stops && (await chmod(join(out, "ledger.jsonl"), 0o444));
      } });
      const closes = async () => ({ ...(await stage()), close: () => removeFolder(root) });
      await call(out, [...RUN, "--count", "1"], { stage: closes, stopper, say: (text) => { told.push(text); /記録を書けません/.test(text) && stopper.cancel(); } });
      stops && (await chmod(join(out, "ledger.jsonl"), 0o666));
      const there = existsSync(root);
      const { said } = await call(out, ["status"]);
      await removeFolder(root);
      return [there, told.join("\n").includes(`一時フォルダーを残しました: ${root}`), /少なくとも 9 トークン/.test(said), next(readLedger(join(out, "ledger.jsonl")), { codex: "0.180.0" }).stop ?? null];
    };
    assert.deepEqual(await ran({ more: {} }), [false, false, false, null]);
    assert.deepEqual(await ran({ more: { outcome: "failed", reason: "invalid_output" } }), [false, false, false, null]);
    assert.deepEqual(await ran({ more: { outcome: "not_started", tokens: 0 } }), [false, false, false, null]);
    assert.deepEqual(await ran({ more: { tokens: null, least: 9 } }), [true, true, true, "closed:start-88.1"]);
    // Nothing can be written there, and the user ends it.
    assert.deepEqual(await ran({ more: {}, stops: true }), [true, true, true, "closed:start-88.1"]);
  });

  // By what each chat told, what Codex printed, and what the helper answered: the end of
  // a review and the screen both go by this.
  test("what is told of a review by its record is all that it holds, and what it does not tell is said to be unknown", async () => {
    const posted = (used, more = {}) => ({ result: "posted", model: { used: used && { model: model.model, reasoning_effort: model.effort, ...used } }, printed: true, ...more });
    const calls = WHOLE.map((one) => JSON.stringify(one));
    const whole = (more) => chat({ ends: true, more: calls, ...more });
    const move = { from: "some-codex", to: "another" };
    const fine = { least: 5, model: "some-codex", effort: "high", codex: "0.180.0", halt: null, later: [], unsearched: null };
    const lost = { unsearched: "操作の記録が、最後までそろっていない" };
    const rest = /契約の利用枠の残りが分からない/;
    for (const [chats, { answer = posted({}), logs = [], body, asked }, tells] of [
      [[whole()], {}, {}],
      [[whole()], { asked: model }, {}],
      [[whole({ ran: { ...model, model: "another" } })], { answer: posted(null) }, { model: "another" }],
      [[whole({ ran: { ...model, model: "another" } })], { answer: posted(null), asked: { model: "some-codex", effort: null } }, { model: "another", halt: /指定したモデル[^]*another/ }],
      [[whole({ ran: { ...model, effort: "low" } })], { answer: posted(null), asked: model }, { effort: "low", halt: /指定した推論の設定[^]*low/ }],
      [[whole()], { answer: posted({ reasoning_effort: "low" }) }, { effort: ["high", "low"], halt: /動いた推論の設定が[^]*違う（記録にあるのは high、ヘルパーの報告は low）/ }],
      [[whole()], { answer: posted({ model: "another" }) }, { model: ["some-codex", "another"], halt: /動いたモデルが[^]*違う（記録にあるのは some-codex、ヘルパーの報告は another）/ }],
      // A move is told also where the names are the same in the end, or the answer lacks.
      [[whole()], { answer: posted({}, { moves: [{ from: "another", to: "some-codex" }] }) }, { halt: /別のモデルに振り替えられた（another から some-codex）/ }],
      [[whole()], { answer: posted(null, { moves: [move] }) }, { model: ["some-codex", "another"], halt: /振り替えられた（some-codex から another）/ }],
      // Without all that Codex printed, there may have been another.
      [[whole()], { answer: posted({}, { printed: false }) }, { model: ["some-codex", null] }],
      [[whole()], { answer: null }, { model: ["some-codex", null] }],
      [[chat({ ran: null, ends: true, more: calls })], { answer: posted(null) }, { model: null, effort: null }],
      [[whole({ ran: { model: "some-codex" } })], { answer: posted(null) }, { effort: null }],
      [[whole(), whole({ ran: { model: "another", effort: "low" } })], { answer: posted(null) }, { least: 10, model: ["some-codex", "another"], effort: ["high", "low"] }],
      [[], {}, { least: 0, codex: null, halt: rest, ...lost }],
      [[whole({ codex: "0.181.0" })], {}, { codex: "0.181.0" }],
      [[whole(), whole().replace(/"cli_version":"[^"]*"/, "")], {}, { least: 10, codex: ["0.180.0", null] }],
      // Nothing left, or nobody can tell, by what each chat told last.
      [[whole({ used: 100 })], {}, { halt: /^契約の利用枠を使い切り[^／]*$/ }],
      [[whole({ used: 100 }), whole()], {}, { least: 10, halt: /^契約の利用枠を使い切り[^／]*$/ }],
      [[whole({ used: null })], {}, { halt: rest }],
      // It says so also where the beginning of its turn is lost, or its end, and that
      // there may be a later word on it.
      [[whole({ used: 100 }).replace(event("task_started"), event("task_started").slice(0, 20))], { answer: posted(null) }, { model: ["some-codex", null], effort: ["high", null], halt: /使い切り[^]*／契約の利用枠の残りが分からない/, ...lost }],
      [[`${chat({ used: 100, more: calls })}\n{"type":"event_msg","payload":{"type":"token_co`], {}, { model: ["some-codex", null], effort: ["high", null], halt: /使い切り[^]*／契約の利用枠の残りが分からない/, ...lost }],
      [[`${whole({ used: 100 })}\n${event("task_started")}`], {}, { model: ["some-codex", null], effort: ["high", null], halt: /使い切り[^]*／契約の利用枠の残りが分からない/, ...lost }],
      [[`${whole()}\0\0\0`], {}, { model: ["some-codex", null], effort: ["high", null], halt: rest, ...lost }],
      [["\0\0\0", whole()], {}, { model: ["some-codex", null], effort: ["high", null], codex: [null, "0.180.0"], halt: rest, ...lost }],
      // What the helper wrote down is searched only where the chats are not whole: it
      // may hold what the reviewer never saw.
      [[whole()], { logs: ["https://github.com/Mega-Gorilla/coding-agent-workflows/pull/126"] }, {}],
      [[chat({ ends: true })], { logs: ["https://github.com/Mega-Gorilla/coding-agent-workflows/pull/126"] }, { later: ["#126"], ...lost }],
      [[chat({ ends: true })], {}, lost],
      // So it is where each call has its output, and the end of the turn is not told.
      [[chat({ more: calls })], { logs: ["https://github.com/Mega-Gorilla/coding-agent-workflows/pull/126"] }, { later: ["#126"], halt: rest, ...lost }],
      // What was found does not stand for what could not be looked at.
      [[whole().replace("task_complete", "another")], { answer: posted({}), logs: [], body: "https://github.com/Mega-Gorilla/coding-agent-workflows/pull/126" }, { later: ["#126"], halt: rest, ...lost }],
    ]) {
      const [at, log] = [folder(), folder()];
      await Promise.all([...chats.map((holds, one) => write(join(at, "2026", `chat-${one}.jsonl`), holds)), write(join(at, `rollout-${PROJECT_CHAT}.jsonl`), chat({ tokens: 500 })), ...logs.map((holds, one) => write(join(log, `${one}.md`), holds))]);
      const { halt, ...told } = await toldBy({ chats: await chatsIn(at), answer, logs: await chatsIn(log), body, asked }, pullOf(12), REPOSITORY);
      const { halt: why, ...known } = { ...fine, ...tells };
      const sorted = (one) => ({ ...one, model: [one.model].flat().sort(), effort: [one.effort].flat().sort(), codex: [one.codex].flat().sort() });
      const about = JSON.stringify([chats, answer, logs, asked]);
      assert.deepEqual(sorted(told), sorted(known), about);
      why === null ? assert.equal(halt, null, about) : assert.match(halt ?? "", why, about);
    }
  });

  test("each file of a record is read for itself, and what cannot be read is said to be there", async () => {
    const at = folder();
    await write(join(at, "2026", "one.jsonl"), chat({ ends: true }));
    await write(join(at, "2026", "two.jsonl"), chat());
    await write(join(at, "zeros.jsonl"), "\0\0\n");
    await write(join(at, "others.jsonl"), 'null\n7\n[]\n[{}]\n{"type":"resp');
    await spoil(join(at, "2026", "two.jsonl"));
    const chats = (await chatsIn(at)).toSorted((a, b) => (a.name < b.name ? -1 : 1));
    assert.deepEqual(chats.map(({ name, text, error }) => [name, text === null, error === null]), [["one.jsonl", false, true], ["others.jsonl", false, false], ["two.jsonl", true, false], ["zeros.jsonl", true, false]]);
    assert.deepEqual([await chatsIn(folder()), (await chatsIn(join(at, "zeros.jsonl"))).map(({ error }) => error)], [[], ["ENOTDIR"]]);
    const told = usedIn(chats);
    assert.deepEqual([told.tokens, told.least.total, told.lost, told.cut], [null, 5, 3, 5]);
  });

  test("each turn of a chat is held to what it tells, also where its beginning is lost", async () => {
    const at = folder();
    const ran = async (...lines) => {
      await write(join(at, "one.jsonl"), lines.join("\n"));
      return usedIn(await chatsIn(at)).models.map((one) => one.model);
    };
    const [begin, count, answer] = [event("task_started"), event("token_count", { info: null }), line("response_item", { type: "message", role: "assistant" })];
    const meta = (version) => line("session_meta", { cli_version: version });
    // What the last one ran with comes first.
    assert.deepEqual(await ran(meta("0.180.0"), begin, count, begin, line("turn_context", model)), [model.model, null]);
    // A model did something, or was only asked, which is known of no model either way.
    for (const lines of [[answer], [line("response_item", { type: "function_call" })], [event("task_complete")], [count], [line("response_item", { type: "message", role: "user" })], []]) {
      assert.deepEqual(await ran(meta("0.180.0"), ...lines), [null], lines.join());
    }
    assert.deepEqual((await ran(meta("0.180.0"), line("turn_context", model), begin, line("turn_context", { ...model, model: "another" }))), ["another", model.model]);
    // An answer that was made up for the trial is none of a model.
    assert.deepEqual([await ran(meta("evals"), answer, begin, line("turn_context", model)), await ran(meta("evals"), answer, count, begin, line("turn_context", model))], [[model.model], [model.model, null]]);
    // No model answers for nothing. A line in which nothing stands is none.
    const tokens = async (total) => { await write(join(at, "one.jsonl"), chat({ ends: true, tokens: total, more: [" \t"] })); return usedIn(await chatsIn(at)).tokens?.total ?? null; };
    assert.deepEqual([await tokens(0), await tokens(1)], [null, 1]);
    // The counts of a chat only grow. Where the last tells less than one before it,
    // nobody can say which of them is right, but that it was so much at least.
    const before = event("token_count", { info: { total_token_usage: { input_tokens: 8, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, total_tokens: 8 } } });
    for (const [last, whole] of [[8, true], [9, true], [6, false]]) {
      await write(join(at, "one.jsonl"), chat({ ends: true, tokens: last, more: [before] }));
      const { tokens: all, least } = usedIn(await chatsIn(at));
      assert.deepEqual([all?.total ?? null, least.total], [whole ? last : null, Math.max(8, last)]);
    }
  });

  // The rest of that table. Each time counts for itself.
  test("a review that never started is asked about where its reason is the login, each time anew, and begun again without a word where it is not", async () => {
    const out = folder();
    const [lost, taken, unread, unsure] = ["更新されたログインを戻せない", "ほかの評価が、同じ評価用のログインを使っている", "評価用の Codex のログインを読めない", "ChatGPT のものだと確かめられない"];
    const times = [["fetch_failed", lost], ["fetch_failed", lost], [taken, taken], [taken, taken], [unread, unread], [unsure, unsure], ["check が通らない", null], ["check が通らない", `${lost}／${unsure}`]];
    const { stage, reviewed } = stageOf({ more: () => (reviewed.length > times.length ? {} : { outcome: "not_started", reason: times[reviewed.length - 1][0], tokens: 0, model: null, effort: null, halt: times[reviewed.length - 1][1] }) });
    const go = (...argv) => call(out, argv, { stage });
    for (const [at, [reason, halt]] of times.entries()) {
      const { code, said } = await go(...RUN);
      assert.deepEqual([code, reviewed.length, said.includes(`続きを始めません: ${reason}`)], [1, at + 1, true], said);
      assert.deepEqual([said.includes(`（not_started:${at + 1}）`), said.includes("ほかにあるかもしれません"), said.includes("もう一度 run を実行します")], halt ? [true, true, false] : [false, false, true], said);
      for (const argv of halt ? [RUN, ["status"]] : []) {
        const held = await go(...argv);
        assert.deepEqual([held.code, reviewed.length, held.said.includes(`モデルを呼ぶ前に止まった（${reason}）。続きを始められない理由がある: ${halt}`)], [1, at + 1, true], held.said);
      }
      // What is decided about one says nothing of another.
      assert.equal((await go("allow", "--stop", `not_started:${at + 2}`, "--words", "続ける")).code, 1);
      assert.equal((await go("allow", "--stop", `not_started:${at + 1}`, "--words", "続ける")).code, halt ? 0 : 1);
    }
    assert.match((await go("status")).said, /レビューは 0 回[^]*失敗は 0 回。使った量は、確かな分が 0 トークン（[^]*モデルを呼ぶ前に止まった試行が 8 回[^]*次は 1 回目の PR #88 です/);
    assert.equal((await go(...RUN, "--count", "1")).code, 0);
    const { reviews, begun } = readLedger(join(out, "ledger.jsonl"));
    assert.deepEqual([reviews.map(({ trial, name, outcome }) => [trial, name, outcome]), begun], [[[9, "start-88.1", "answered"]], 9]);
    // Where a person looks for what no record tells.
    assert.equal((await readFile(join(REPOSITORY, "docs", "evals-past-prs.md"), "utf8")).split("\n").includes("### 続ける前に確かめること"), true);
  });

  test("a trial that breaks ends the run, and is not lost", async () => {
    const broken = folder();
    const breaks = async () => ({ folder: null, clear: async () => {}, close: async () => true, review: async () => { throw new Error("壊れた"); } });
    assert.equal((await call(broken, RUN, { stage: breaks })).code, 1);
    assert.match((await call(broken, ["status"])).said, /失敗は 1 回[^]*closed:start-88\.1[^]*量が分からない[^]*少なくとも 0 トークン/);
    // Reviews of a fixed answer never stand beside those of the model.
    const fine = folder();
    await call(fine, [...RUN, "--count", "1"], { stage: stageOf().stage });
    assert.equal((await call(fine, ["run", "--driver", "fixed"], { stage: breaks })).code, 2);
  });

  test("the way of the tool is there without a model, with a stage of its own", async () => {
    const out = folder();
    const { code, said } = await call(out, ["run", "--driver", "fixed", "--count", "1"]);
    assert.equal(code, 0, said);
    const [review] = readLedger(join(out, "ledger.jsonl")).reviews;
    assert.deepEqual([review.outcome, review.tokens, review.model, review.given, review.later], ["answered", 0, "fixed", pullOf(88).diff, []]);
    assert.match(review.kept.body, /coding-agent-review:v1/);
    assert.match(said, /次は 2 回目の PR #12/);
  });
});
