// The reviews of the past pull requests (Issue #118): what they are given, in
// which order they come, when they stop, and how they are counted. No model is
// called and nothing is read from GitHub. The commits come from this
// repository; the answers are made up here.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, writeFileSync, writeSync } from "node:fs";
import { appendFile, chmod, cp, link, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { after, before, describe, test } from "node:test";
import { deflateSync } from "node:zlib";
import { createStopper, runProcess } from "../../skills/dev-cycle/scripts/lib/codex.mjs";
import { fixedAnswer } from "./cases/shared/review.mjs";
import { makeArms } from "./lib/arms.mjs";
import { answerIn, chatsIn, hold, makeCodexDriver, markOf, otherModel, reportIn, usedIn, withMoves } from "./lib/codex-cli.mjs";
import { DRIVERS } from "./lib/drivers.mjs";
import { makeScratch, removeFolder } from "./lib/scratch.mjs";
import { PROJECT_CHAT, foldersOf } from "./lib/world.mjs";
import { main, makeStage } from "./past.mjs";
import { checkGiven } from "./past/given.mjs";
import { append, leastOf, merged, midpoint, next, readLedger, toldBy } from "./past/ledger.mjs";
import { DIFF_OPTIONS, LIMITS, PULLS, REQUESTS, SLOTS, fingerprint, pullOf, toldOf } from "./past/pulls.mjs";
import { factsIn, laterNumbers, laterSigns, missingVersions, pastScene, placesOutside, requestOf, signsLeft } from "./past/scene.mjs";
import { answersOf, decided, emptyCheck, emptyDraft, faultsOf, readAnswer, resultOf, sawLater, together, uncheckedOf } from "./past/score.mjs";

const REPOSITORY = fileURLToPath(new URL("../../", import.meta.url));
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
      assert.deepEqual((await signsLeft(await chatsIn([chats]), pullOf(12), REPOSITORY)).signs, signs, line);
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
    const real = makeCodexDriver({ codex: sees, login: () => login });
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
        return looked.check;
      };
      const review = scene.start;
      scene.start = async (one) => {
        looked.settings = JSON.parse(await readFile(join(bridge, "settings.json"), "utf8"));
        await world.codex({ ...scene.answers.careful(facts), behavior: { moved: looked.moved, exec: looked.exec } });
        const { helper } = world;
        world.helper = async (args, more) => {
          if (args[0] === "review" && looked.unkept) {
            await mkdir(join(world.folders.record, "report.json"));
          }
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
          return told;
        };
        return review(one).finally(async () => Object.assign(looked, { recorded: existsSync(join(codex, "recorded.mjs")), logged: await answerIn(bridge) }));
      };
      const acted = await real.start(given);
      looked.copy && (await writeFile(join(world.folders.codexHome, "auth.json"), looked.copy));
      return acted;
    };
    stage = await makeStage({ repository: REPOSITORY, driver: { ...real, start }, options: {}, stopper: createStopper(), keep: keep(), answers });
  });
  after(async () => assert.equal(await stage.close(), true));

  const make = async (id, name, how = {}) => {
    Object.assign(looked, { spoils: false, moved: null, exec: null, leaves: null, signsIn: false, unkept: false, copy: null, check: null, breaks: false, lines: [], ends: true, ...how });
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
    assert.deepEqual([kept.answer.diff.from, kept.answer.diff.head, kept.answer.web_search.setting, kept.unsearched, kept.outside], [pull.base, pull.head, "disabled", null, []]);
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
    // So it is where that could not be written down, and by the copy that is left.
    const unkept = await make("second-12-3", "a1b2c3-4", { leaves: "left.txt", signsIn: true, unkept: true });
    assert.deepEqual([unkept.outcome, unkept.halt?.replace(/。.*/, "")], ["not_started", "試行の間に、評価用のフォルダーのログインが変わった"]);
    // A mark stands for it then, and nothing of the login. It goes away where the rest
    // tells of it, or where there is nothing to tell.
    const [told, marked, fine] = ["a1b2c3-3", "a1b2c3-4", "a1b2c3-1"].map((name) => foldersOf(stage.folder, name).codexHome);
    await make("second-12-3", "a1b2c3-1", { leaves: "left.txt", unkept: true });
    assert.deepEqual([told, marked, fine].map((home) => ["auth.json", "auth.unsettled"].map((name) => existsSync(join(home, name)))), [[false, false], [false, true], [false, false]]);
    const { notPutBack } = makeCodexDriver({ login: () => join(place, "login") });
    assert.deepEqual([await notPutBack(told), /戻せたかが、記録に残っていない/.test(await notPutBack(marked))], [null, true]);
    // Two that are empty are no login that is there still.
    const empty = folder();
    await mkdir(empty);
    await writeFile(join(empty, "auth.json"), "");
    assert.match(await makeCodexDriver({ login: () => empty }).notPutBack(empty), /評価用のものと違うか、比べられない/);
    const copied = await make("second-12-3", "a1b2c3-5", { leaves: "left.txt", copy: "renewed" });
    assert.deepEqual([copied.outcome, /^一時フォルダーに残った試行のログインが、評価用のものと違う[^／]*$/.test(copied.halt)], ["not_started", true], copied.halt);
    // That does not hide why it did not start, whoever found that out.
    const failed = await make("second-12-3", "a1b2c3-6", { check: { result: "failed", items: [{ name: "sandbox", ok: false }] }, signsIn: true });
    assert.deepEqual([failed.outcome, failed.reason, failed.halt?.replace(/。.*/, "")], ["not_started", "ヘルパーの check が通らない: failed、sandbox", "試行の間に、評価用のフォルダーのログインが変わった"]);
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

  test("what breaks after the review hides neither another model, nor that nobody looked for a later time", async () => {
    const name = "c9d0e1-1";
    const { pull, kept, ...ended } = await make("third-44-2", name, { spoils: true, moved: "another-model" });
    assert.deepEqual([ended.outcome, ended.tokens, ended.later, kept.answer.model.used.model], ["answered", 1200, null, "another-model"]);
    assert.match(ended.halt, /記録にあるのは model-by-default、ヘルパーの報告は another-model/);
    assert.notEqual(kept.unsearched, null);
    // The helper wrote it down before it told it, and the trial keeps it.
    const { answer, login, chats, read, unread } = await reportIn(join(keep(), name));
    assert.deepEqual([looked.logged.model.used, answer, login], [kept.answer.model.used, kept.answer, null]);
    // So it does with what its chats told.
    assert.deepEqual([chats.map(({ tokens, ran, plan, codex }) => [tokens, ran, plan, codex.length]), read.length, unread], [[[1200, [{ model: "model-by-default", reasoning_effort: "high" }], null, 0]], 2, []]);
    // The record is there all the same, and tells of it when it is looked at again.
    const { files, signs } = await signsLeft(await chatsIn([join(keep(), name, "codex-sessions"), join(keep(), "none")]), pull, REPOSITORY);
    assert.deepEqual([files.length > 0, signs], [true, [`コミット ${PULLS[0].head}`]]);
    // All that is told of it when its end is lost is what was wrong with it.
    const out = folder();
    append(join(out, "ledger.jsonl"), { event: "opened", fingerprint: fingerprint(), driver: "codex-cli", model: null, effort: null, codex: null, codes: { "third-44-2": "c9d0e1" } });
    append(join(out, "ledger.jsonl"), { event: "begun", trial: 1, slot: "third-44-2", attempt: 1 });
    await cp(join(keep(), name), join(out, "private", name), { recursive: true });
    const said = [];
    assert.equal(await main(["status", "--out", out], { say: (text) => said.push(text), drivers: { "codex-cli": { uses_model: true } } }), 1);
    assert.match(said.join("\n"), /unknown:third-44-2\.1[^]*続きを始められない理由: 別のモデルに振り替えられた（\S+ から another-model）／動いたモデルが、[^。／]*（記録にあるのは model-by-default、ヘルパーの報告は another-model）\n/);
    // So is an answer that did not come through any more.
    const cut = await make("third-12-1", "c9d0e1-2", { moved: "another-model", breaks: true });
    assert.deepEqual([cut.outcome, cut.reason, cut.tokens, cut.kept.answer], ["failed", "the helper was stopped", null, looked.logged]);
    assert.deepEqual((await reportIn(join(keep(), "c9d0e1-2"))).answer, looked.logged);
    // Nobody looked back at it, and what the driver read of its chats is there.
    assert.deepEqual([cut.later, cut.found.signs, cut.found.chats.map((one) => one.ran)], [null, [], [[{ model: "model-by-default", reasoning_effort: "high" }]]]);
    // Of a review that gave no answer, the helper does not tell the model, and only
    // what Codex printed does.
    const ends = await make("third-12-1", "c9d0e1-3", { moved: "another-model", exec: "no_end" });
    const to = ends.kept.answer.moves.map((one) => one.to);
    assert.deepEqual([ends.outcome, ends.reason, ends.kept.answer.model.used, to], ["failed", "no_turn_end", null, ["another-model"]]);
    assert.match(ends.halt, /^別のモデルに振り替えられた（\S+ から another-model）／[^／]*記録にあるのは model-by-default、ヘルパーの報告は another-model/);
    const { log, moves, ...without } = ends.kept.answer;
    const bridge = dirname(dirname(log));
    const nowhere = { ...without, log: join(log, "none") };
    assert.deepEqual([looked.logged.moves, await withMoves(nowhere, bridge), await withMoves(null, bridge)], [moves, nowhere, null]);
    // The helper writes it first, and what it answers last. It says that there was no
    // move only where it came to that, and only of the one review.
    await rm(join(log, "result.json"));
    const unlogged = { ...without, log: null };
    assert.deepEqual([(await answerIn(bridge)).moves, (await withMoves(unlogged, bridge)).moves], [moves, moves]);
    await cp(log, join(bridge, "logs", "another"), { recursive: true });
    assert.deepEqual([await answerIn(bridge), await withMoves(unlogged, bridge)], [null, unlogged]);
    await rm(join(bridge, "logs", "another"), { recursive: true });
    const says = (message) => JSON.stringify({ type: "item.completed", item: { type: "error", message } });
    await writeFile(join(log, "events.jsonl"), `${says("something else")}\n`);
    assert.deepEqual([(await withMoves({ ...without, log }, bridge)).moves, await answerIn(bridge), await withMoves(unlogged, bridge)], [[], null, unlogged]);
    // Where a part of it is lost, nobody can say that there was none. Each that is told
    // counts, also one back to the first model, and where the helper tells the last.
    for (const holds of ["", "\0\0\0", `${says("something else")}\n{"type":"item.comp`]) {
      await writeFile(join(log, "events.jsonl"), holds);
      assert.deepEqual(await withMoves({ ...without, log }, bridge), { ...without, log }, JSON.stringify(holds));
    }
    await writeFile(join(log, "events.jsonl"), `${says("model rerouted: a -> b (made up)")}\n${says("model rerouted: b -> a (made up)")}\n{"type":"item.comp`);
    for (const used of [null, { model: "a", reasoning_effort: "high" }]) {
      const back = await withMoves({ ...without, log, model: { used } }, bridge);
      assert.deepEqual(back.moves, [{ from: "a", to: "b" }, { from: "b", to: "a" }]);
      assert.equal(otherModel({ model: null, effort: null }, [{ model: "a", reasoning_effort: "high" }], back), "別のモデルに振り替えられた（a から b、b から a）");
    }
  });

  test("a search that breaks says that nobody looked, and what the chats tell stays", async () => {
    const [codexHome, codex] = [folder(), folder()];
    await mkdir(join(codexHome, "sessions"), { recursive: true });
    await mkdir(codex);
    const lines = [{ type: "session_meta", payload: { cli_version: "0.180.0" } }, { type: "event_msg", payload: { type: "task_started" } }, { type: "turn_context", payload: { model: "a", effort: "high" } }, { type: "response_item", payload: { text: PULLS[0].head } }];
    await writeFile(join(codexHome, "sessions", "one.jsonl"), lines.map((one) => JSON.stringify(one)).join("\n"));
    const world = { env: { ...process.env, CODING_AGENT_BRIDGE_CODEX: join(codex, "codex.mjs") }, files: {}, folders: { codexHome, codex, tmp: folder(), checkout: folder(), remote: folder() }, helper: async () => ({ result: "failed", reason: "made_up" }) };
    await writeFile(join(codex, "codex.mjs"), "");
    const { start, left } = pastScene(pullOf(12), { repository: join(place, "no-repository") });
    await start(world);
    assert.deepEqual([left.answer.reason, left.later, left.unsearched !== null, left.codex, left.found.chats.map(({ ran }) => ran)], ["made_up", null, true, "0.180.0", [[{ model: "a", reasoning_effort: "high" }]]]);
    // So it does where only a part of the search breaks, as at a commit that nobody can
    // read.
    const damaged = folder();
    await git("init", "-q", damaged);
    await writeFile(join(damaged, ".git", "objects", "info", "alternates"), await git("rev-parse", "--path-format=absolute", "--git-path", "objects"));
    const { stdout: unreadable } = await runProcess("git", ["-C", damaged, "hash-object", "-t", "commit", "-w", "--literally", "--stdin"], { env: process.env, input: "no commit\n" });
    await writeFile(join(codexHome, "sessions", "one.jsonl"), [...lines.slice(0, 3), { type: "response_item", payload: { text: unreadable } }].map((one) => JSON.stringify(one)).join("\n"));
    const partly = pastScene(pullOf(12), { repository: damaged });
    await partly.start(world);
    assert.deepEqual([partly.left.later, partly.left.unsearched.split(":")[0]], [null, "git log failed"]);
    // What one reader gets, and another did not, is searched as well, and a search
    // that breaks there says the same.
    const [seen, broken] = [REPOSITORY, join(place, "no-repository")].map((repository) => pastScene(pullOf(12), { repository }));
    await writeFile(join(codexHome, "sessions", "one.jsonl"), lines.slice(0, 3).map((one) => JSON.stringify(one)).join("\n"));
    await seen.start(world);
    assert.deepEqual([seen.left.later, seen.left.unsearched], [[], null]);
    await writeFile(join(codexHome, "sessions", "one.jsonl"), [...lines, { type: "response_item", payload: { text: "https://github.com/Mega-Gorilla/coding-agent-workflows/pull/126" } }].map((one) => JSON.stringify(one)).join("\n"));
    const more = await chatsIn([join(codexHome, "sessions")]);
    await seen.read(more);
    assert.deepEqual([seen.left.later, seen.left.found.signs], Array(2).fill([`コミット ${PULLS[0].head}`, "#126"]));
    broken.left.later = [];
    await broken.read(more);
    assert.deepEqual([broken.left.later, broken.left.unsearched !== null, broken.left.found.signs], [null, true, ["#126"]]);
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
    for (const [name, how, tokens, signs] of [
      ["d0e1f2-1", { lines: [search, output] }, 1200, [...found, "Web 検索"]],
      ["d0e1f2-2", { lines: [call, output.slice(0, output.indexOf(later) + 40)] }, null, found],
      ["d0e1f2-3", { lines: [call] }, 1200, null],
      ["d0e1f2-4", { ends: false }, null, null],
    ]) {
      const { kept, ...ended } = await make("second-12-1", name, how);
      assert.deepEqual([ended.outcome, ended.tokens, ended.later, kept.unsearched], ["answered", tokens, signs, signs === null ? "操作の記録が、最後までそろっていない" : null], name);
      // What the chat told is there in any case, for whatever is not known.
      assert.deepEqual([ended.found.chats.map((one) => one.tokens), ended.found.signs], [[1200], signs ?? []], name);
      assert.deepEqual(kept.outside, name.endsWith("-1") ? [{ place: "#126", output: "次は PR #126 で" }, { place: "#127", output: 'PR 127 の後"}' }] : [], name);
    }
  });
});

// A record of reviews as the ledger gives it, without a file.
const model = { model: "some-codex", effort: "high" };
const ledgerOf = (reviews, more = {}) => ({
  opened: { fingerprint: fingerprint() }, allowed: new Map(), cut: 0, not_started: [],
  reviews: reviews.map(({ slot, attempt = 1, ...one }) => ({ name: `${slot}.${attempt}`, slot, attempt, outcome: "answered", tokens: 1_000_000, written: null, told: true, halt: null, later: [], given: pullOf(SLOTS.find(({ id }) => id === slot).pull).diff, ...model, ...one })),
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
    assert.deepEqual([over.stop, over.settle], ["tokens", null]);
    assert.equal(next(ledgerOf([{ slot: SLOTS[0].id, tokens: most + 1 }], { allowed: new Map([...large.allowed, ...allow("tokens")]) })).stop, "tokens");
  });

  test("the user is asked first about each thing that nobody else may decide", () => {
    const [start, other, third] = SLOTS.map(({ id }) => id);
    for (const [reviews, stop, settle] of [
      [[{ slot: start, outcome: null, tokens: null, later: null }], `unknown:${start}.1`, ["tokens", "later"]],
      [[{ slot: start, outcome: "failed", tokens: null }], `unknown:${start}.1`, ["tokens"]],
      // Nobody looked: that is not the same as nothing found.
      [[{ slot: start, later: null }], `unknown:${start}.1`, ["later"]],
      [[{ slot: start, later: ["#120"] }], `later:${start}.1`, []],
      [[{ slot: start }, { slot: other, effort: "low" }], `model:${other}.1`, []],
      [[{ slot: start, model: null }], `model:${start}.1`, []],
      [[{ slot: start, effort: null }], `model:${start}.1`, []],
      // A review that gave no answer ran with a model as well.
      [[{ slot: start, outcome: "failed", model: null }], `model:${start}.1`, []],
      [[{ slot: start, outcome: "failed", model: null, told: false, asked: true }], `model:${start}.1`, []],
      [[{ slot: start, outcome: "failed", model: "another" }, { slot: start, attempt: 2 }], `model:${start}.2`, []],
      [[{ slot: start, halt: "使い切った" }], `halt:${start}.1`, []],
      [[{ slot: start, tokens: LIMITS.start.tokens + 1 }], `start_large:${start}.1`, []],
    ]) {
      const to = next(ledgerOf(reviews));
      assert.deepEqual([to.stop, to.settle], [stop, settle]);
      if (settle.length > 0) {
        assert.equal(next(ledgerOf(reviews, { allowed: allow(stop) })).stop, stop, "words alone do not make it known");
      } else {
        const { slot, attempt } = next(ledgerOf(reviews, { allowed: allow(stop) }));
        const [last] = reviews.slice(-1);
        assert.deepEqual([slot?.id, attempt], last.outcome === "failed" ? [start, 2] : [last.slot === start ? other : third, 1], stop);
      }
    }
    // What was decided about one that was too large says nothing of the next.
    const twice = [{ slot: start, outcome: "failed", tokens: LIMITS.start.tokens + 1 }, { slot: start, attempt: 2, tokens: LIMITS.start.tokens + 2 }];
    assert.equal(next(ledgerOf(twice, { allowed: allow(`start_large:${start}.1`) })).stop, `start_large:${start}.2`);
    // The user has decided about one of which nothing is known.
    assert.equal(next(ledgerOf([{ slot: start, outcome: "failed", model: null, told: false }])).attempt, 2);
    // Behind one of which nobody can tell what it ran with, or that tells several,
    // the next is held to the last of which that is known.
    for (const model of [null, ["some-codex", "another"]]) {
      const after = (one) => next(ledgerOf([{ slot: start }, { slot: other, outcome: "failed", model, asked: true }, { slot: other, attempt: 2, ...one }], { allowed: allow(`model:${other}.1`) }));
      assert.deepEqual([after({}).slot?.id, after({ model: "another" }).stop], [third, `model:${other}.2`]);
    }
    // Each of the two for itself: the one of them that is known counts, whatever
    // else is not, also where no review before it told both.
    const allowed = (...stops) => ({ allowed: new Map(stops.map((stop) => [stop, { stop }])) });
    const [one, two] = [1, 2].map((attempt) => `model:${start}.${attempt}`);
    const second = (begun, more) => next(ledgerOf([{ slot: start, outcome: "failed", ...begun }, { slot: start, attempt: 2, ...more }], allowed(one)));
    for (const begun of [{ effort: null }, { model: [null, "some-codex"] }, { model: ["some-codex", null], effort: null }]) {
      assert.deepEqual([second(begun, {}).slot?.id, second(begun, { model: "another" }).stop], [other, two], JSON.stringify(begun));
    }
    assert.deepEqual([second({ model: null }, { model: "another" }).slot?.id, second({ model: null }, { effort: "low" }).stop], [other, two]);
    assert.match(second({ effort: null }, { model: "another" }).why, /（モデル: another、推論の設定: high。それまでは、モデル: some-codex、推論の設定: 分からない）/);
    assert.match(next(ledgerOf([{ slot: start, model: [null, "some-codex"] }])).why, /（モデル: 分からない、some-codex、推論の設定: high）/);
    // Several say nothing of the next: it is held to what was there before them.
    const third3 = (more) => next(ledgerOf([{ slot: start }, { slot: other, outcome: "failed", model: ["another", null, "third"] }, { slot: other, attempt: 2, ...more }], allowed(`model:${other}.1`)));
    assert.deepEqual([third3({}).slot?.id, third3({ model: "another" }).stop], [third, `model:${other}.2`]);
    // A model that ran only where the effort is not known, and the one before it again.
    const back = ledgerOf([{ slot: start }, { slot: other, model: "another", effort: null }, { slot: third }], allowed(`model:${other}.1`));
    assert.match(next(back).why, /（モデル: some-codex、推論の設定: high。それまでは、モデル: another、推論の設定: high）/);
    // What was decided holds for the reasons that there were, and for fewer of them. With
    // another one, the user is asked again.
    for (const [kind, less, more, one, both] of [
      ["later", { later: ["#120"] }, { later: ["#120", "#121"] }, ["#120"], ["#120", "#121"]],
      ["halt", { halt: "a" }, { halt: "a／b" }, ["a"], ["a", "b"]],
      ["model", { model: ["a", null] }, { model: ["a", null, "b"] }, ["model: a", "model: null", "effort: high"], ["model: a", "model: null", "model: b", "effort: high"]],
      ["model", { effort: null }, { effort: ["low", null] }, ["model: some-codex", "effort: null"], ["model: some-codex", "effort: low", "effort: null"]],
      ["start_large", { tokens: 10_000_001 }, { tokens: 10_000_002 }, ["tokens: 10000001"], ["tokens: 10000002"]],
    ]) {
      const id = `${kind}:${start}.1`;
      const stops = (ran, about) => next(ledgerOf([{ slot: start, ...ran }], about ? { allowed: allow(id, { about }) } : {}));
      assert.deepEqual([stops(less).about, stops(more).about], [one, both], kind);
      assert.deepEqual([stops(less, one).slot?.id, stops(more, both).slot?.id, stops(more, one).stop], [other, other, id], kind);
      kind !== "start_large" && assert.equal(stops(less, both).slot?.id, other, kind);
    }
    // What a person found stops at any time, as what the program found does.
    const all = ledgerOf(first(56));
    const seen = { draftOf: () => drafted, seen: ["third-12-1.1"] };
    assert.equal(next(all, seen).stop, "later:third-12-1.1");
    assert.deepEqual(next({ ...all, allowed: allow("later:third-12-1.1") }, seen), { done: true });
    assert.equal(next(ledgerOf([{ slot: start, tokens: LIMITS.start.tokens }])).slot.id, other);
    const changed = next(ledgerOf(first(1), { opened: { fingerprint: "another" }, allowed: allow("changed") }));
    assert.deepEqual([changed.stop, changed.settle], ["changed", null]);
  });

  test("no review starts with another version of Codex than the first, by what ran and by what would run, until the user says so", () => {
    const opened = { fingerprint: fingerprint(), codex: "1.0" };
    const to = (ran, codex, allowed = new Map()) => next(ledgerOf(first(2).map((one) => ({ ...one, codex: ran })), { opened, allowed }), { codex });
    const third = { slot: SLOTS[2], attempt: 1 };
    assert.deepEqual(to("1.0", "1.0"), third);
    for (const [ran, now] of [["1.0", "2.0"], ["2.0", "1.0"], ["2.0", "2.0"]]) {
      assert.deepEqual([to(ran, now).stop, to(ran, now).settle, to(ran, now, allow("codex:2.0"))], ["codex:2.0", [], third], `${ran}, ${now}`);
    }
    // What was decided about one says nothing of the next, and nobody decides
    // about one that is not known.
    assert.equal(to("2.0", "3.0", allow("codex:2.0")).stop, "codex:3.0");
    assert.deepEqual([to("1.0", null).stop, to("1.0", null).settle], ["codex:null", null]);
    // A review of which nobody can tell it is not one of the same version. What
    // was decided about it says nothing of the next.
    const untold = SLOTS.slice(0, 2).map(({ id }) => `codex:${id}.1`);
    assert.deepEqual([to(null, "1.0").stop, to(null, "1.0").settle, to(null, "1.0", allow(untold[0])).stop], [untold[0], [], untold[1]]);
    assert.deepEqual(to(null, "1.0", new Map(untold.map((stop) => [stop, { stop }]))), third);
    // Of several, each is asked about, and so is the one that nobody can tell.
    const several = (...allowed) => next(ledgerOf([{ slot: SLOTS[0].id, codex: ["1.0", null, "2.0", "3.0"] }], { opened, allowed: new Map(allowed.map((stop) => [stop, { stop }])) }), { codex: "1.0" });
    assert.match(several().why, /記録から分からない（分かるのは 1\.0、2\.0、3\.0。始めたときは 1\.0）/);
    assert.deepEqual([several().stop, several(untold[0]).stop, several(untold[0], "codex:2.0").stop, several(untold[0], "codex:2.0", "codex:3.0").slot], [untold[0], "codex:2.0", "codex:3.0", SLOTS[1]]);
    // The user has decided about one of which nothing is known.
    assert.equal(next(ledgerOf([{ slot: SLOTS[0].id, outcome: "failed", model: null, told: false }], { opened }), { codex: "1.0" }).attempt, 2);
    // Where no other review comes, it holds nothing up.
    assert.deepEqual(next(ledgerOf(first(56), { opened }), { draftOf: () => drafted, codex: "2.0" }), { done: true });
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
    assert.deepEqual([held.stop, held.settle, held.conditions.length], ["midpoint:20", [], 5]);
    assert.equal(next(ledgerOf(first(20), { allowed: allow("midpoint:20") }), none).slot, SLOTS[20]);
    assert.deepEqual(next(ledgerOf(first(56)), { draftOf: () => drafted }), { done: true });
  });

  test("the check comes after 20 reviews also when one was made again, and once more when the round is whole", () => {
    // 20 reviews for 19 places. Nothing but the scoring can tell what is wrong.
    const more = (one = {}) => [...first(3), { slot: SLOTS[2].id, attempt: 2 }, ...first(19).slice(3)].map((review, at) => ({ ...review, ...one, ...(at === 2 ? { outcome: "failed" } : {}) }));
    const none = { found: 0, open: 0 };
    assert.equal(next(ledgerOf(more())).stop, "draft");
    assert.equal(next(ledgerOf(more()), { draftOf: () => none }).stop, "midpoint:20");
    assert.deepEqual(next(ledgerOf(more()), { draftOf: () => drafted }), { slot: SLOTS[19], attempt: 1 });
    // What was decided about 20 says nothing of the answer that came after them.
    const all = ledgerOf([...more(), { slot: SLOTS[19].id }], { allowed: allow("midpoint:20") });
    const later = (draft) => next(all, { draftOf: ({ reviews }) => (reviews.length === 20 ? drafted : draft) });
    assert.deepEqual([later(null).stop, later(none).stop, later(drafted).slot], ["draft", "midpoint:21", SLOTS[20]]);
    // What the user was asked about at 20 is not asked again before the next.
    assert.equal(next(ledgerOf(more({ tokens: 4_600_000 }), { allowed: allow("midpoint:20") }), { draftOf: () => drafted }).slot, SLOTS[19]);
    // What broke after them is.
    const [, , third, fourth] = SLOTS.map(({ id }) => id);
    const failing = [...first(4), { slot: third, attempt: 2 }, { slot: fourth, attempt: 2 }, ...first(18).slice(4), { slot: SLOTS[18].id }].map((review, at) => ({ ...review, ...([2, 3, 20].includes(at) ? { outcome: "failed" } : {}) }));
    assert.equal(next(ledgerOf(failing), { draftOf: () => drafted }).stop, "early_failures");
  });

  test("a condition of that check that is broken for good stops before the next review", () => {
    const large = first(19).map((one) => ({ ...one, tokens: 4_800_000 }));
    const to = next(ledgerOf(large));
    assert.deepEqual([to.stop, to.settle], ["early_tokens", []]);
    assert.deepEqual(next(ledgerOf(large, { allowed: allow("early_tokens") })), { slot: SLOTS[19], attempt: 1 });
    // The check itself still has its say about all of it.
    assert.equal(next(ledgerOf([...large, { slot: SLOTS[19].id }], { allowed: allow("early_tokens") }), { draftOf: () => drafted }).stop, "midpoint:20");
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
    append(path, { event: "ended", trial: 1, slot, attempt: 1, outcome: "not_started", tokens: 0, later: null });
    assert.deepEqual([readLedger(path).reviews.length, readLedger(path).not_started.length, next(readLedger(path)).attempt], [0, 1, 1]);
    const failing = (entry, how) => assert.throws(() => append(path, entry, how));
    const begun = { event: "begun", trial: 2, slot, attempt: 1 };
    // Neither a line of which only the top is there, nor one that is there and of
    // which nobody knows whether it would last, makes two of what is written again.
    failing(begun, { sync: () => { throw new Error("EIO"); } });
    append(path, begun);
    assert.equal(next(readLedger(path)).stop, `unknown:${slot}.1`);
    const ended = { event: "ended", trial: 2, slot, attempt: 1, outcome: "answered", tokens: 5, given: pullOf(88).diff, later: [], kept: { body: "答え" }, ...model };
    failing(ended, { write: (file, bytes, done) => (done === 0 ? writeSync(file, bytes, 0, 20) : 0) });
    assert.equal(next(readLedger(path)).stop, `unknown:${slot}.1`);
    failing(ended, { sync: () => { throw new Error("EIO"); } });
    append(path, ended, { write: (file, bytes, done) => writeSync(file, bytes, done, Math.min(7, bytes.length - done)) });
    append(path, { event: "begun", trial: 3, slot: other, attempt: 1 });
    // The computer went off in the middle of a line.
    await appendFile(path, '\n{"event":"ended","slot":"');
    const cut = readLedger(path);
    assert.deepEqual([cut.cut, cut.begun, cut.not_started.length, cut.reviews.map(({ outcome, tokens, later, kept }) => [outcome, tokens, later, kept?.body])], [2, 3, 1, [["answered", 5, [], "答え"], [null, null, null, undefined]]]);
    assert.deepEqual([next(cut).stop, next(cut).settle], [`unknown:${other}.1`, ["tokens", "later"]]);
    // What a person found in its record, and what the program found there.
    for (const [later, signs, held] of [["none", [], []], ["seen", [], ["人が記録で見つけた"]], ["unclear", [], ["記録では確かめられない"]], ["none", ["#126"], ["#126"]]]) {
      append(path, { event: "found", trial: 3, found: { signs } });
      append(path, { event: "allowed", stop: `unknown:${other}.1`, tokens: 7, later, words: "7 と数える" });
      const settled = readLedger(path);
      assert.deepEqual(settled.reviews.map((one) => [one.outcome, one.tokens, one.later]), [["answered", 5, []], ["failed", 7, held]]);
      const to = next(settled);
      held.length === 0 ? assert.deepEqual(to, { slot: SLOTS[1], attempt: 2 }) : assert.equal(to.stop, `later:${other}.1`);
      assert.equal(midpoint(settled, { draft: drafted }).find(({ id }) => id === "後の情報").ok, held.length === 0);
    }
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
    // So does one of which nobody could tell it, up to the end.
    const unclear = { ...ledger, reviews: ledger.reviews.map((one, at) => (at === 1 ? { ...one, later: ["記録では確かめられない"] } : one)) };
    const without = answersOf(unclear, [trialOf("second-88-1", bodyOf("right"))]);
    const ended = resultOf({ ledger: unclear, answers: without, draft: { "c-second-88-1": draft["c-second-88-1"] }, check: { "c-second-88-1": check("found")["c-second-88-1"] } });
    assert.deepEqual([ended.rounds[1].answered, ended.works[0].ok, ended.works[0].tells], [1, false, "1 回"]);

    // A review without an answer, and the one that was made in its place.
    const outside = [{ place: "#126", output: "PR #126" }];
    const both = ledgerOf([{ slot: "first-88-1", outcome: "failed" }, { slot: "first-88-1", attempt: 2 }]);
    const all = answersOf(both, [trialOf("first-88-1", null, { code: "c-1", outside }), { ...trialOf("first-88-1", bodyOf("empty")), name: "first-88-1.2" }]);
    const blank = emptyDraft(all);
    assert.deepEqual([[...all.keys()], blank["c-1"]], [["c-1", "c-first-88-1"], { pull: 88, saw_later: null }]);
    assert.match(faultsOf(blank, all).join(), /c-1: 後の情報を見たかどうかの記入がない/);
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
  const stageOf = ({ tokens = 1_000_000, more = () => ({}), outside = [], adds = "", root = null, leaves = async () => {} } = {}) => {
    const reviewed = [];
    const names = [];
    const clear = (name) => root && Promise.all(["trials", "apart"].map((part) => removeFolder(join(root, part, name))));
    return { reviewed, names, stage: async () => ({ versions, folder: root, clear, close: async () => true, review: async ({ slot, name }) => {
      reviewed.push(slot.id);
      names.push(name);
      await leaves(name);
      const given = { outcome: "answered", reason: null, tokens, given: pullOf(slot.pull).diff, later: [], halt: null, duration_ms: 1, codex: "0.180.0", ...model, ...more(slot, name) };
      return { ...given, kept: { body: given.outcome === "answered" ? answerFor(slot) + adds : null, outside } };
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
  const leave = async (out, id, content, name = "chat") => {
    const chats = join(out, "private", await keptAs(out, id), "codex-sessions");
    await mkdir(chats, { recursive: true });
    await writeFile(join(chats, `${name}.jsonl`), content);
  };
  const write = async (file, holds) => {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, holds);
  };
  // What Codex writes of one chat, up to a count that is not its last word.
  const line = (type, payload) => JSON.stringify({ type, payload });
  const chat = ({ codex = "0.180.0", ran = model, used = 10, tokens = 5 } = {}) => [
    line("session_meta", { cli_version: codex }),
    line("event_msg", { type: "task_started" }),
    ...(ran === null ? [] : [line("turn_context", ran)]),
    line("event_msg", { type: "token_count", info: { total_token_usage: { total_tokens: tokens } }, rate_limits: used === null ? null : { primary: { used_percent: used } } }),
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
    for (const argv of [["run", "--driver", "codex-cli"], [...RUN.slice(0, 4), String(LIMITS.tokens + 1)], ["run"], ["run", "--driver", "claude-cli", "--max-tokens", "5"], ["other"], [], ["status", "--count", "1"], [...RUN, "--count", "0"], ...["", " ", "3e6", "0x10", "-1"].map((tokens) => ["allow", "--stop", "a", "--words", "b", "--tokens", tokens])]) {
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
    // Of the last one but one, nobody looked for what came later.
    const [unseen] = SLOTS.slice(-2).map(({ id }) => id);
    const { stage, reviewed } = stageOf({ more: ({ id }) => (id === unseen ? { later: null } : {}) });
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

    assert.deepEqual([(await call(out, RUN, { stage })).code, reviewed.length], [1, 55]);
    // The file with the entries is never written over: a stop in the middle
    // would empty it.
    await link(join(out, "draft.json"), join(out, "held.json"));
    assert.deepEqual([(await call(out, ["sheet"])).code, (await call(out, ["score"])).code], [0, 1], "nothing is counted before it is known");
    await leave(out, unseen, `${line("session_meta", { cli_version: "0.180.0" })}\n`);
    assert.equal((await call(out, ["allow", "--stop", `unknown:${unseen}.1`, "--words", "見ていない", "--later", "none"])).code, 0);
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
    const run = async (onHeld) => {
      const out = folder();
      const path = join(out, "ledger.jsonl");
      const stopper = createStopper();
      // Another program keeps the file from being written to.
      const { stage, reviewed } = stageOf({ more: () => ({ later: ["#126"], halt: "使い切った" }) });
      const locks = async () => ({ ...(await stage()), review: async (one) => { const ended = await (await stage()).review(one); await chmod(path, 0o444); return ended; } });
      const told = [];
      const { code } = await call(out, [...RUN, "--count", "1"], { stage: locks, stopper, say: (text) => { told.push(text); /記録を書けません/.test(text) && onHeld({ path, stopper }); } });
      await chmod(path, 0o666);
      return { out, code, reviewed, told: told.join("\n"), ledger: readLedger(path), status: await call(out, ["status"]) };
    };
    const written = await run(({ path }) => setTimeout(() => chmod(path, 0o666), 700));
    assert.deepEqual([written.code, written.reviewed, written.ledger.reviews.map(({ outcome, tokens, later, halt }) => [outcome, tokens, later, halt])], [1, ["start-88"], [["answered", 1_000_000, ["#126"], "使い切った"]]]);
    assert.match(written.ledger.reviews[0].kept.body, /判定: changes_requested/);
    assert.match(written.told, /記録を書けません（E[A-Z]+）/);
    assert.match(written.status.said, /失敗は 0 回[^]*later:start-88\.1[^]*#126/);
    // The user stops it before that. All that was held is told then, and the
    // next run asks about it.
    const lost = await run(({ stopper }) => stopper.cancel());
    assert.deepEqual([lost.code, lost.reviewed, lost.ledger.reviews.map(({ outcome }) => outcome)], [1, ["start-88"], [null]]);
    assert.match(lost.told, /書けなかった記録: 使った量は 1000000、モデルは some-codex、後の情報は #126、続きを始められない理由は 使い切った/);
    assert.match(lost.status.said, /unknown:start-88\.1[^]*残っていないか、中身がない。none とは書けない[^]*--tokens <使った量> --later <none\|seen\|unclear>/);
    // A record in which nothing stands, as the computer leaves one when it goes
    // off, shows that nothing was seen no more than none does.
    await leave(lost.out, "start-88", "\0\0\n");
    const about = async (later) => (await call(lost.out, ["allow", "--stop", "unknown:start-88.1", "--words", "300 万と数える", "--tokens", "3000000", "--later", later])).code;
    assert.deepEqual([await about("none"), await about("unclear")], [1, 0]);
  });

  test("a run goes on with the model that it was begun with only, and shows what a review without an answer did", async () => {
    const out = folder();
    const homeOf = async (name) => {
      const home = join(place, `home-${name}`);
      await mkdir(home, { recursive: true });
      await writeFile(join(home, "settings.json"), JSON.stringify({ codex: { model: name } }));
      return home;
    };
    const { stage, reviewed } = stageOf({ more: () => ({ outcome: "failed", reason: "invalid_output" }), outside: [{ place: "#126", output: "PR #126" }] });
    assert.equal((await call(out, [...RUN, "--count", "1"], { stage, home: await homeOf("one") })).code, 0);
    const other = await call(out, RUN, { stage, home: await homeOf("two") });
    assert.deepEqual([other.code, reviewed.length], [1, 1]);
    assert.match(other.said, /始めたとき（one、指定なし）と違う/);
    assert.equal((await call(out, ["sheet"])).code, 0);
    assert.match(await readFile(join(out, "sheet.md"), "utf8"), /答えを得られなかった回[^]*`#126`/);
    assert.deepEqual(Object.values(JSON.parse(await readFile(join(out, "draft.json"), "utf8"))), [{ pull: 88, saw_later: null }]);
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

  test("a stop of the user is taken only as it stands, with all that it needs, and what the record shows counts whatever they say", async () => {
    const out = folder();
    const { stage, reviewed } = stageOf({ more: (_, name) => (name.endsWith("-1") ? { outcome: "failed", reason: "timeout", tokens: null, later: null } : {}) });
    assert.equal((await call(out, RUN, { stage })).code, 1);
    const name = "unknown:start-88.1";
    const allowed = async (...argv) => (await call(out, ["allow", ...argv])).code;
    const all = ["--stop", name, "--words", "300 万と数える", "--tokens", "3000000"];
    assert.deepEqual(reviewed, ["start-88"]);
    for (const [argv, code] of [[["--stop", name], 2], [all.slice(0, 4), 2], [all, 2], [[...all.slice(0, 4), "--later", "unclear"], 2], [[...all, "--later", "maybe"], 2], [["--stop", "midpoint", "--words", "進める"], 1], [[...all, "--later", "none"], 1]]) {
      assert.equal(await allowed(...argv), code, argv.join(" "));
    }
    // The project chat was there before the review, and shows nothing of it.
    await leave(out, "start-88", "{}\n", `rollout-${PROJECT_CHAT}`);
    assert.equal(await allowed(...all, "--later", "none"), 1);
    // What the record shows is no less there for a line that is cut off. No
    // less can have been used than it tells.
    const held = chat({ used: null, tokens: 2_000_000 });
    await leave(out, "start-88", `${held}\n{"payload":{"output":"[{\\"text\\":\\"見た\\\\n1 https://github.com/Mega-Gorilla/coding-agent-workflows/pull/126`);
    assert.match((await call(out, ["status"])).said, /確かな跡: #126。記録の場所: .*chat\.jsonl[^]*少なくとも 2,000,000 トークン/);
    assert.equal(await allowed(...all.slice(0, 5), "1999999", "--later", "none"), 1);
    assert.equal(await allowed(...all, "--later", "none"), 0);
    assert.match((await call(out, ["status"])).said, /使った量は 3,000,000 トークン[^]*later:start-88\.1[^]*#126/);
    assert.deepEqual([await allowed("--stop", "later:start-88.1", "--words", "進める", "--later", "none"), await allowed("--stop", "later:start-88.1", "--words", "進める")], [2, 0]);
    // It tells what ran, and not what is left of the plan.
    assert.match((await call(out, ["status"])).said, /（halt:start-88\.1）[^]*残りが分からない/);
    assert.equal(await allowed("--stop", "halt:start-88.1", "--words", "進める"), 0);
    // Nor does it tell what stood in the line that is cut off.
    assert.match((await call(out, ["status"])).said, /（model:start-88\.1）[^]*モデル: some-codex、分からない/);
    assert.equal(await allowed("--stop", "model:start-88.1", "--words", "進める"), 0);
    assert.match((await call(out, ["status"])).said, /PR #88（やり直し）/);

    // So does what the answer shows, where its chat does not.
    const answered = folder();
    await call(answered, RUN, { stage: stageOf({ more: () => ({ later: null }), adds: "\nhttps://github.com/Mega-Gorilla/coding-agent-workflows/pull/127" }).stage });
    await leave(answered, "start-88", '{"payload":{"input":"const query = {};\\ntools.web__run(query);"}}\n');
    assert.equal((await call(answered, ["allow", ...all.slice(0, 4), "--later", "none"])).code, 0);
    assert.match((await call(answered, ["status"])).said, /later:start-88\.1[^]*#127、Web 検索/);

    // While a review goes on, nobody can say how it ended.
    const busy = folder();
    const meanwhile = [];
    const during = async () => {
      const made = await stageOf().stage();
      return { ...made, review: async (one) => {
        for (const argv of [["allow", ...all, "--later", "unclear"], RUN]) {
          const { code, said } = await call(busy, argv, { stage });
          meanwhile.push(code, /動いています/.test(said));
        }
        // It can be looked at, and nothing of that is the last word.
        await leave(busy, "start-88", chat());
        meanwhile.push(/少なくとも 5 トークン[^]*いま分かったことを、記録に書いていません。/.test((await call(busy, ["status"])).said));
        return made.review(one);
      } };
    };
    assert.equal((await call(busy, [...RUN, "--count", "1"], { stage: during })).code, 0);
    assert.deepEqual([meanwhile, readLedger(join(busy, "ledger.jsonl")).reviews.map(({ found }) => found)], [[1, true, 1, true, true], [null]]);

    // A record that cannot be read holds nobody up, and shows nothing.
    const unread = folder();
    await call(unread, RUN, { stage });
    const kept = join(unread, "private", await keptAs(unread, "start-88"));
    await mkdir(kept, { recursive: true });
    await writeFile(join(kept, "codex-sessions"), "");
    assert.match((await call(unread, ["status"])).said, /調べられない（ENOTDIR）。none とは書けない/);
    assert.deepEqual([(await call(unread, ["allow", ...all, "--later", "none"])).code, (await call(unread, ["allow", ...all, "--later", "unclear"])).code], [1, 0]);
    assert.match((await call(unread, ["status"])).said, /later:start-88\.1[^]*記録では確かめられない/);
  });

  // What the user decided on 2026-12-30 (the table in docs/evals-past-prs.md):
  // which reasons are looked for, of a review that broke off, and of one that broke
  // off where the one before it had never started. Each is told, nothing starts
  // before the user has decided about it, and then the next review does.
  test("a review whose end is not on record is held to what is left of it, also where the one before it never started, and no reason hides another", async (t) => {
    // The computer went off before the last line was written, or in the middle of
    // it, or the trial broke and nothing could be read then, or not all of it.
    const endings = {
      none: () => "",
      cut: (last) => last.slice(0, last.length / 2),
      broken: (last, { kept = null, halt = null }) => JSON.stringify({ ...JSON.parse(last), outcome: "failed", tokens: null, model: null, effort: null, codex: undefined, later: null, halt, kept: kept && { body: null, outside: [], answer: kept } }),
      half: (last, { halt = null }) => JSON.stringify({ ...JSON.parse(last), outcome: "failed", tokens: null, later: null, halt, kept: null }),
    };
    const homeWith = async (name, codex) => {
      const home = join(place, name);
      await mkdir(home, { recursive: true });
      await writeFile(join(home, "settings.json"), JSON.stringify({ codex }));
      return home;
    };
    const asked = await homeWith("home-asked", { model: model.model });
    const both = await homeWith("home-asked-both", { model: model.model, reasoning_effort: model.effort });
    // The login of a trial goes back into its place at the end.
    const login = join(place, "login-left");
    await mkdir(login);
    await writeFile(join(login, "auth.json"), "before");
    const real = { "codex-cli": { ...drivers["codex-cli"], notPutBack: makeCodexDriver({ login: () => login }).notPutBack } };
    const root = await makeScratch();
    t.after(() => removeFolder(root));

    // The helper alone tells of a model that the review was moved to.
    const told = (used, more = {}) => ({ result: "posted", model: { used: { model: model.model, reasoning_effort: model.effort, ...used } }, ...more });
    const moved = told({ model: "another" });
    const apart = /動いたモデルが、Codex の記録とヘルパーの報告で違う（記録にあるのは some-codex、ヘルパーの報告は another）/;
    const two = /（モデル: some-codex、another、推論の設定: high。それまでは、モデル: some-codex、/;
    const other = [chat({ codex: "0.181.0" })];
    const bare = [line("session_meta", { cli_version: "0.180.0" })];
    const lost = "更新されたログインを戻せない";
    const cases = [
      // Another model or effort than was asked for or ran before, or an unknown one.
      { chats: [chat({ ran: { ...model, model: "another" } })], stops: { model: /（モデル: another、推論の設定: high。それまでは、モデル: some-codex、推論の設定: high）/ } },
      { chats: [chat({ ran: { ...model, effort: "low" } })], stops: { model: /（モデル: some-codex、推論の設定: low。それまでは、/ } },
      { chats: [chat({ ran: { ...model, model: "another" } })], home: asked, stops: { halt: /指定したモデル[^]*another/, model: /another/ } },
      { chats: [chat({ ran: { ...model, effort: "low" } })], home: both, stops: { halt: /指定した推論の設定[^]*low/, model: /low/ } },
      { chats: [chat()], report: { answer: told({ reasoning_effort: "low" }), login: null }, stops: { halt: /動いた推論の設定が[^]*違う（記録にあるのは high、ヘルパーの報告は low）/, model: /（モデル: some-codex、推論の設定: high、low。/ } },
      { chats: [chat({ ran: null })], stops: { model: /（モデル: 分からない、推論の設定: 分からない。/ } },
      { chats: [chat({ ran: { model: model.model } })], stops: { model: /（モデル: some-codex、推論の設定: 分からない。/ } },
      { chats: [chat(), chat({ ran: { ...model, model: "another" } })], stops: { model: /（モデル: some-codex、another、推論の設定: high。/ } },
      // There may be no other review yet, from which it could differ.
      { chats: [chat(), chat({ ran: { model: "another", effort: "low" } })], first: true, stops: { model: /（モデル: some-codex、another、推論の設定: high、low）/ } },
      { chats: [chat(), chat({ ran: null })], first: true, stops: { model: /（モデル: some-codex、分からない、推論の設定: high、分からない）/ } },
      { chats: [chat({ ran: null })], first: true, stops: { model: /（モデル: 分からない、推論の設定: 分からない）/ } },
      { chats: [chat()], first: true, stops: {} },
      // The answer of the helper, in each place where it may be left.
      { chats: [chat()], ending: "broken", kept: moved, stops: { halt: apart, model: two } },
      { chats: [chat()], report: { answer: moved, login: null }, stops: { halt: apart, model: two } },
      { chats: [chat()], record: { answer: moved, login: null }, stops: { halt: apart, model: two } },
      { chats: [chat()], log: moved, stops: { halt: apart, model: two } },
      // Of a review that took too long, only what Codex printed tells it.
      { chats: [chat()], log: { result: "timeout", model: { used: null } }, printed: "model rerouted: some-codex -> another (made up)", stops: { halt: apart, model: two } },
      // A move is told also where the names are the same in the end.
      { chats: [chat()], log: told({}), printed: "model rerouted: another -> some-codex (made up)", stops: { halt: /: 別のモデルに振り替えられた（another から some-codex）[。\n]/ } },
      { chats: [chat()], log: { result: "timeout", model: { used: null } }, printed: "something else", stops: {} },
      { chats: [chat()], log: { result: "timeout", model: { used: null } }, stops: {} },
      // The helper writes that first, and what it answers last.
      { chats: [chat()], printed: "model rerouted: some-codex -> another (made up)", stops: { halt: apart, model: two } },
      { chats: [chat()], ending: "broken", kept: { result: "timeout", model: { used: null }, log: null }, printed: "model rerouted: some-codex -> another (made up)", stops: { halt: apart, model: two } },
      { chats: [chat()], printed: "something else", stops: {} },
      { chats: [chat()], ending: "cut", home: asked, log: { result: "failed", reason: "model_not_used", model: { used: { model: null } } }, stops: { halt: /指定したモデル/ } },
      // Where no chat tells of a model, the helper may.
      { chats: bare, home: asked, report: { answer: moved, login: null }, stops: { halt: /記録にあるのは なし、ヘルパーの報告は another[^]*／[^]*残りが分からない/, model: /another/ } },
      { chats: [], home: asked, report: { answer: moved, login: null }, stops: { later: /記録では確かめられない/, halt: /ヘルパーの報告は another[^]*／[^]*残りが分からない/, model: /another/, codex: /記録から分からない/ } },
      { chats: bare, report: { answer: { result: "failed", reason: "diff_failed" }, login: null }, stops: {} },
      // Chats that are there, and that nobody can read, may tell of anything.
      ...[["folder", /（モデル: some-codex、分からない、推論の設定: high、分からない。/], ["chat", /（モデル: 分からない、推論の設定: 分からない。/]].map(([unread, why]) => ({ chats: [chat()], unread, stops: { later: /記録では確かめられない/, halt: /残りが分からない/, model: why, codex: /記録から分からない/ } })),
      // Another version of Codex, or one that nobody can tell.
      ...["none", "cut", "broken"].map((ending) => ({ chats: other, ending, stops: { "codex:0.181.0": /始めたとき（0\.180\.0）と違う（0\.181\.0）/ } })),
      { chats: [chat().replace(/"cli_version":"[^"]*"/, "")], stops: { codex: /記録から分からない/ } },
      // Nothing left, or nobody can tell, by what each chat told last.
      { chats: [chat({ used: 100 })], stops: { halt: /使い切り/ } },
      { chats: [chat({ used: null })], stops: { halt: /残りが分からない/ } },
      // The last word on it is cut off, or what a model did is all that is left.
      ...["\n{\"type\":\"event_msg\",\"payload\":{\"type\":\"token_co", "\0\0\0"].map((rest) => ({ chats: [`${chat()}${rest}`], stops: { halt: /残りが分からない/, model: /（モデル: some-codex、分からない、推論の設定: high、分からない。それまでは、モデル: some-codex、/ } })),
      // So may anything be behind the first line of a chat, or between two of them.
      { chats: [`${bare[0]}\n{"type":"event_ms`], stops: { halt: /残りが分からない/, model: /（モデル: 分からない、推論の設定: 分からない。/ } },
      { chats: [chat().replace("\n", "\n{\n")], stops: { model: /（モデル: some-codex、分からない、/ } },
      { chats: [`${line("session_meta", { cli_version: "0.180.0" })}\n{"type":"event_ms\n${line("response_item", { type: "message", role: "assistant" })}\n${line("event_msg", { type: "task_complete" })}`], stops: { halt: /残りが分からない/, model: /（モデル: 分からない、推論の設定: 分からない。/ } },
      { chats: [chat({ used: 100 }), chat()], stops: { halt: /使い切り/ } },
      { chats: [chat({ ran: null, used: 100 })], report: { answer: told({}), login: null }, stops: { halt: /使い切り/ } },
      // The login was not put back, by each of the places that may tell it.
      { chats: [chat()], ending: "half", halt: lost, stops: { halt: /更新されたログインを戻せない/ } },
      { chats: [chat()], report: { answer: null, login: lost }, stops: { halt: /更新されたログインを戻せない/ } },
      { chats: [chat()], record: { answer: null, login: lost }, stops: { halt: /更新されたログインを戻せない/ } },
      { chats: [chat()], copy: "renewed", stops: { halt: /評価用のものと違う/ } },
      { chats: [chat()], copy: null, stops: { halt: /評価用のものと違うか、比べられない/ } },
      { chats: [chat()], copy: "before", stops: {} },
      // More than one of them.
      { chats: [chat({ codex: "0.181.0", ran: { model: "another", effort: "low" }, used: 100 })], home: both, report: { answer: null, login: lost }, stops: { halt: /指定したモデル[^]*／指定した推論の設定[^]*／[^]*使い切り[^]*／更新されたログインを戻せない/, model: /モデル: another、推論の設定: low/, "codex:0.181.0": /違う/ } },
      { chats: [chat({ used: 100 })], ending: "half", halt: "残りが分からない", report: { answer: moved, login: null }, stops: { halt: /: 残りが分からない／[^]*違う（[^]*／[^]*使い切り/, model: two } },
      { chats: [chat()], stops: {} },
    ];
    for (const again of [false, true]) {
      for (const { chats, stops, ending = "none", first = false, unread = null, home, kept, halt, report, record, log, printed, copy } of cases) {
        const about = JSON.stringify({ again, first, ending, unread, stops: Object.keys(stops), kept, halt, report, record, log, printed, copy, chats });
        const [slot, before] = first ? ["start-88", 0] : ["start-12", 1];
        const out = folder();
        const path = join(out, "ledger.jsonl");
        let idle = again;
        const { stage, reviewed, names } = stageOf({ root, more: ({ id }) => (id === slot && idle ? { outcome: "not_started", reason: "fetch_failed", tokens: 0, model: null, effort: null, halt: lost } : {}) });
        const go = (...argv) => call(out, argv, { stage, drivers: real, ...(home ? { home } : {}) });
        assert.equal((await go(...RUN, "--count", String(before + 1))).code, again ? 1 : 0, about);
        if (again) {
          // Neither what that one left, wherever it lies, nor what the user decided
          // about it stands for the next one.
          idle = false;
          const former = `${(await codesOf(out))[slot]}-${before + 1}`;
          const left = foldersOf(root, former);
          for (const folderOfIt of [join(out, "private", former), left.record]) {
            await write(join(folderOfIt, "report.json"), JSON.stringify({ answer: told({}, { result: "failed", reason: "fetch_failed" }), login: lost }));
          }
          await write(join(left.codexHome, "auth.json"), "renewed");
          assert.equal((await go("allow", "--stop", `not_started:${before + 1}`, "--words", "続ける")).code, 0, about);
          assert.equal((await go(...RUN, "--count", "1")).code, 0, about);
        }
        const made = reviewed.length;
        const lines = (await readFile(path, "utf8")).trimEnd().split("\n");
        await writeFile(path, [...lines.slice(0, -1), endings[ending](lines.at(-1), { kept, halt })].join("\n"));
        const name = await keptAs(out, slot);
        assert.deepEqual([name, names.at(-1)], Array(2).fill(`${(await codesOf(out))[slot]}-${before + (again ? 2 : 1)}`));
        // The project chat is there in any case, and tells nothing of the review.
        // The chats are kept beside the results at the end only: before that, they
        // lie where Codex wrote them.
        const { bridge, codexHome, record: beside } = foldersOf(root, name);
        const at = ending === "none" ? join(codexHome, "sessions") : join(out, "private", name, "codex-sessions");
        await write(join(at, `rollout-${PROJECT_CHAT}.jsonl`), line("session_meta", { id: PROJECT_CHAT }));
        await Promise.all(chats.map((content, one) => write(join(at, `chat-${one}.jsonl`), content)));
        report && (await write(join(out, "private", name, "report.json"), JSON.stringify(report)));
        record && (await write(join(beside, "report.json"), JSON.stringify(record)));
        log && (await write(join(bridge, "logs", "one", "result.json"), JSON.stringify(log)));
        printed && (await write(join(bridge, "logs", "one", "events.jsonl"), JSON.stringify({ type: "item.completed", item: { type: "error", message: printed } })));
        copy && (await write(join(codexHome, "auth.json"), copy));
        copy === null && (await mkdir(join(codexHome, "auth.json"), { recursive: true }));
        unread === "folder" && (await write(join(out, "private", name, "codex-sessions"), "no folder"));
        unread === "chat" && (await spoil(join(at, "chat-0.jsonl")));

        const { said: shown } = await go(...RUN);
        const answer = kept ?? report?.answer ?? record?.answer ?? log;
        const moves = Boolean(printed?.includes("rerouted") || (answer && (printed || !answer.model || answer.model.used?.model)));
        const stopped = `${slot}.1`;
        assert.equal(shown.includes("振り替えられていなかったかは、残っている記録では確かめられない"), !moves, about);
        assert.ok(shown.includes(`（unknown:${stopped}）`), about);
        assert.match(shown, /動いたモデル: [^]*Codex の版: [^]*利用枠: [^]*ログイン: [^]*続きを始められない理由: [^]*ほかにあるかもしれません/, about);
        assert.equal(/理由: 記録からは見つからない/.test(shown), !stops.halt, about);
        stops.halt && assert.match(shown, stops.halt, about);
        assert.equal((await go("allow", "--stop", `unknown:${stopped}`, "--words", "続ける", "--tokens", String(5 * Math.max(1, chats.length)), "--later", stops.later ? "unclear" : "none")).code, 0, about);
        for (const [kind, why] of Object.entries(stops)) {
          const stop = kind.includes(":") ? kind : `${kind}:${stopped}`;
          const { code, said } = await go(...RUN);
          assert.deepEqual([code, reviewed.length, said.includes(`（${stop}）`), why.test(said), said.includes("ほかにあるかもしれません")], [1, made, true, true, true], `${about}: ${said}`);
          assert.equal((await go("allow", "--stop", stop, "--words", "続ける")).code, 0, about);
        }
        await go(...RUN, "--count", "1");
        const { reviews, not_started: idles } = readLedger(path);
        assert.deepEqual([reviewed.slice(made), reviews.map((one) => one.name), idles.length], [[slot], [...(first ? [] : ["start-88.1"]), stopped, `${slot}.2`], again ? 1 : 0], about);
        assert.equal(reviews.find((one) => one.name === stopped).moves, moves, about);
      }
    }
  });

  test("each file of a record is read for itself, and the copies of a chat are one chat", async () => {
    const [codex, way, results] = [folder(), folder(), folder()];
    const told = async () => {
      const { least, tokens, lost, each } = usedIn(await chatsIn([results, codex, way, folder()]));
      const ran = each.flatMap((one) => one.ran.map(({ model: name, reasoning_effort: effort }) => [name, effort, ...one.limits.map((limits) => limits?.primary.used_percent ?? null)]));
      return { least: least.total, tokens, chats: each.length, lost, ran: ran.sort() };
    };
    const one = join("2026", "12", "one.jsonl");
    const whole = `${chat({ tokens: 3 })}\n${chat({ used: 100, tokens: 7 })}`;
    // The copies end before the last lines: one of them in the middle of a line, and
    // the other in the zeros that stand for the rest. The one that goes on tells all.
    await Promise.all([write(join(codex, one), whole), write(join(way, one), whole.slice(0, 150)), write(join(results, one), `${chat({ tokens: 3 })}\0\0\0`)]);
    const first = [model.model, model.effort, 100];
    assert.deepEqual(await told(), { least: 7, tokens: null, chats: 1, lost: 0, ran: [first] });
    // Where the zeros hide nothing, the one without them counts, whichever is read first.
    await write(join(results, one), `${whole}\0\0\0`);
    assert.deepEqual(await told(), { least: 7, tokens: null, chats: 1, lost: 0, ran: [first] });
    // Alone, it tells as much, and that there may be more.
    const zeros = usedIn(await chatsIn([results]));
    assert.deepEqual([zeros.least.total, zeros.cut, zeros.each[0].limits], [7, 1, [{ primary: { used_percent: 100 } }, null]]);
    // One that is broken in another way holds what the others do not, whichever of them
    // is the longest: a model, what is left of the plan, or the highest count.
    await write(join(results, one), `\0\0\0${chat({ ran: { model: "another", effort: "low" }, used: 20, tokens: 8 })}`);
    const both = [[null, null, 100, 20], ["another", "low", 100, 20], [...first, 20]];
    assert.deepEqual(await told(), { least: 8, tokens: null, chats: 1, lost: 0, ran: both });
    assert.deepEqual(factsIn(await chatsIn([results, codex, way])).chats, [{ chat: one, tokens: 8, ran: [{ model: model.model, reasoning_effort: model.effort }, { model: "another", reasoning_effort: "low" }, { model: null, reasoning_effort: null }], plan: "契約の利用枠を使い切り、購入済みのクレジットもない", codex: ["0.180.0"], marks: (await Promise.all([codex, results].map((at) => readFile(join(at, one), "utf8")))).map(markOf) }]);
    // Another chat adds up, wherever it lies, and one with two models tells both.
    await write(join(results, "two.jsonl"), `${chat()}\n${chat({ ran: { model: "third", effort: "low" }, used: 30, tokens: 11 })}`);
    const all = [...both, [model.model, model.effort, 30], ["third", "low", 30]].sort();
    assert.deepEqual(await told(), { least: 19, tokens: null, chats: 2, lost: 0, ran: all });
    // What cannot be read is not known, and takes nothing from the others: a chat, a
    // copy of one, a file in which nothing stands, and a folder that is none.
    await write(join(way, "three.jsonl"), chat({ tokens: 1_000 }));
    await spoil(join(way, "three.jsonl"));
    assert.deepEqual(await told(), { least: 19, tokens: null, chats: 3, lost: 1, ran: all });
    await spoil(join(way, one));
    await write(join(codex, "four.jsonl"), "\0\0\n");
    // What is left of its only line is searched all the same. One that holds something
    // else than an entry is none either.
    await write(join(codex, "five.jsonl"), `null\n7\n[]\n[{}]\n${line("response_item", { text: "https://github.com/Mega-Gorilla/coding-agent-workflows/pull/126" }).slice(0, -1)}`);
    assert.deepEqual(await told(), { least: 19, tokens: null, chats: 5, lost: 4, ran: [[null, null, null, null], ...all] });
    const none = join(place, "no-folder");
    await writeFile(none, "");
    const chats = await chatsIn([none, codex]);
    const unread = [[none, "ENOTDIR"], [join(codex, "four.jsonl"), "中身がない"], [join(codex, "five.jsonl"), "読める行がない"]].map(([path, why]) => ({ path, why }));
    const byPath = (all) => all.toSorted((a, b) => (a.path < b.path ? -1 : 1));
    assert.deepEqual([byPath(factsIn(chats).unread), factsIn(chats).read], [byPath(unread), [join(codex, one)]]);
    const signs = await signsLeft(chats, pullOf(12), REPOSITORY);
    assert.deepEqual([signs.files.sort(), signs.signs, signs.failed], [[join(codex, "five.jsonl"), join(codex, one)].sort(), ["#126"], null]);
    // A search that did not come to its end is not one that found nothing.
    // What needs no search in the repository is found all the same.
    const { failed, files, signs: some } = await signsLeft(chats, pullOf(12), join(place, "no-repository"), pullOf(88).head);
    assert.deepEqual([failed !== null, files.length, some], [true, 2, ["#126"]]);
  });

  test("each turn of a chat is held to what it tells, also where its beginning is lost", async () => {
    const at = folder();
    const event = (type, more) => line("event_msg", { type, ...more });
    const ran = async (...lines) => {
      await write(join(at, "one.jsonl"), lines.join("\n"));
      return usedIn(await chatsIn([at])).each[0].ran.map((one) => one.model);
    };
    const [begin, count, answer] = [event("task_started"), event("token_count", { info: null }), line("response_item", { type: "message", role: "assistant" })];
    const meta = (version) => line("session_meta", { cli_version: version });
    assert.deepEqual(await ran(meta("0.180.0"), begin, count, begin, line("turn_context", model)), [model.model, null]);
    // A model did something, or was only asked, or not even that.
    for (const [lines, models] of [[[answer], [null]], [[line("response_item", { type: "function_call" })], [null]], [[event("task_complete")], [null]], [[count], [null]], [[line("turn_context", model)], [null, model.model]], [[line("response_item", { type: "message", role: "user" }), line("response_item", { type: "message", role: "developer" }), event("user_message")], []], [[], []]]) {
      assert.deepEqual(await ran(meta("0.180.0"), ...lines), models, lines.join());
    }
    // An answer that was made up for the trial is none of a model. A turn behind it is.
    assert.deepEqual([await ran(meta("evals"), answer), await ran(meta("evals"), answer, begin, line("turn_context", model)), await ran(meta("evals"), answer, count)], [[], [model.model], [null]]);
    // No model answers for nothing. A line in which nothing stands is none.
    const usage = (total) => event("token_count", { info: { total_token_usage: { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, total_tokens: total } } });
    const tokens = async (total) => { await ran(meta("0.180.0"), begin, line("turn_context", model), " \t", usage(total), event("task_complete")); return usedIn(await chatsIn([at])).tokens?.total ?? null; };
    assert.deepEqual([await tokens(0), await tokens(1)], [null, 1]);
    // Of two copies that differ, nobody can tell which one has the last word.
    const other = folder();
    await cp(at, other, { recursive: true });
    const both = async () => { const { tokens: all, least } = usedIn(await chatsIn([at, other])); return [all?.total ?? null, least.total]; };
    assert.deepEqual([await both(), await tokens(2), await both()], [[1, 1], 2, [null, 2]]);
  });

  test("what was found of a review once stands, whatever can be read of it the next time", () => {
    const entry = (more = {}) => ({ chat: "one", tokens: 5, ran: [{ model: "a", reasoning_effort: "high" }], plan: null, codex: ["1.0"], ...more });
    const by = (...times) => toldBy(null, merged(...times), { model: null, effort: null });
    const unread = { unread: [{ path: join("c", "two"), why: "EBUSY" }, { path: "d", why: "EACCES" }] };
    // Copies of one chat are the same one at any time, and another one adds up.
    const two = [{ chats: [entry(), entry({ tokens: 7, ran: [{ model: "b", reasoning_effort: null }], plan: "使い切り", codex: [] })] }, { chats: [entry({ chat: "two", tokens: 6, codex: ["2.0"] })] }];
    for (const times of [two, two.toReversed()]) {
      const { model: name, effort, codex, plan } = by(...times);
      assert.deepEqual([leastOf(merged(...times)), name.toSorted(), effort.length, codex.toSorted(), plan], [13, ["a", "b"], 2, ["1.0", "2.0"], "使い切り"]);
    }
    // One that was never read may tell of anything, and one that was read at any time
    // is known, a folder by what lies in it.
    assert.deepEqual([by({ chats: [entry()], ...unread }).model, by({ chats: [entry()], ...unread }).codex, by({ chats: [entry()], ...unread }).plan], [["a", null], ["1.0", null], "契約の利用枠の残りが分からない"]);
    for (const times of [[unread, { chats: [entry()], read: [join("c", "two"), join("d", "three")] }], [{ chats: [entry()], read: [join("c", "two"), join("d", "three")] }, unread]]) {
      assert.deepEqual([merged(...times).unread, by(...times).model, by(...times).plan], [[], "a", null]);
    }
    // The end tells one of them, and the rest tells another.
    const told = toldBy({ model: "a", effort: "high", codex: "1.0", halt: "止まる" }, merged({ chats: [entry({ ran: [{ model: "b", reasoning_effort: "low" }], codex: ["2.0"] })], login: "戻せない" }), {});
    assert.deepEqual([told.model, told.effort, told.codex, told.halt], [["a", "b"], ["high", "low"], ["1.0", "2.0"], "止まる／戻せない"]);
    // The answer that says more stands in for the others, and nothing for none.
    const answer = { result: "timeout", model: { used: null } };
    const none = { ...answer, moves: [] };
    const moved = { ...answer, moves: [{ from: "a", to: "b" }] };
    assert.deepEqual([by({ answer }).moves, by({ answer }, { answer: none }).moves, by({ answer: moved }, { answer }).model, by({}).moves, merged({ signs: ["#1"] }, {}, { signs: ["#1", "#2"] }).signs], [false, true, "b", false, ["#1", "#2"]]);
    // A move that was told once was made, whatever else is told, and what the helper
    // answered is not lost behind it.
    const whole = { result: "posted", model: { used: { model: "c", reasoning_effort: "low" } }, moves: [] };
    for (const times of [[{ answer: none }, { answer: moved }], [{ answer: moved }, { answer: none }], [{ answer: moved }, { answer: { ...moved, moves: [...moved.moves, { from: "b", to: "c" }] } }, { answer: whole }]]) {
      const { answer: found } = merged(...times);
      assert.deepEqual([found.moves[0], found.moves.length, found.result, merged({ answer: found }).answer], [moved.moves[0], times.length - 1, times.length === 3 ? "posted" : "timeout", found]);
      assert.match(by(...times).halt, /^別のモデルに振り替えられた（a から b/);
    }
    // What the chats and the helper tell counts side by side, a model on the way too.
    assert.deepEqual([by({ chats: [entry()], answer: moved }).model, by({ chats: [entry()], answer: { ...whole, moves: moved.moves } }).model, by({ chats: [entry()], answer: whole }).effort], [["a", "b"], ["a", "c", "b"], ["high", "low"]]);
    // What the helper tells does not stand for a file that nobody could read.
    assert.deepEqual(by({ answer: moved, ...unread }).model, ["b", null]);
    // Of several chats, one may not tell what wrote it.
    assert.deepEqual(by({ chats: [entry(), entry({ chat: "two", codex: [] })] }).codex, ["1.0", null]);
    assert.deepEqual([by({ answer }).asked, by({ answer: { result: "failed", reason: "diff_failed" } }).asked, by({ chats: [entry({ ran: [] })] }).asked, by().asked], [true, false, false, false]);
  });

  // The three of them together, each as the end of a trial leaves it, and as a
  // computer that went off does.
  test("a record of which a part cannot be read or kept holds the user to all that the rest tells", async (t) => {
    const [root, another] = [await makeScratch(), await makeScratch()];
    t.after(() => Promise.all([root, another].map(removeFolder)));
    const large = { used: 100, tokens: 11_000_000, ran: { model: "another", effort: "low" } };
    const start = "start-88.1";
    for (const broken of [false, true]) {
      const out = folder();
      const path = join(out, "ledger.jsonl");
      // The results get the smallest chat only: the disk was full, for example. The
      // rest lies in the temporary folder, which goes away with the trial: one chat
      // was moved to another model, and one can be read on the way to the results only.
      const leaves = async (name) => {
        if (!name.endsWith("-1")) {
          return;
        }
        const { codexHome, record } = foldersOf(root, name);
        const [chats, kept] = [join(codexHome, "sessions"), join(out, "private", name, "codex-sessions")];
        await Promise.all([[chats, "one", chat(large)], [chats, "two", chat({ tokens: 1_000 })], [chats, "three", chat()], [join(record, "codex-sessions"), "one", chat({ ...large, tokens: 4 })], [join(record, "codex-sessions"), "two", chat({ tokens: 1_000 })], [join(record, "codex-sessions"), "three", chat({ tokens: 2_000 })], [kept, "two", chat({ tokens: 1_000 })]].map(([to, one, holds]) => write(join(to, `${one}.jsonl`), holds)));
        await write(join(record, "report.json"), JSON.stringify({ answer: { result: "posted", model: { used: { model: "another" } } }, login: null }));
        await spoil(join(chats, "three.jsonl"));
      };
      const { stage, reviewed } = stageOf({ root, leaves, more: (_, name) => (name.endsWith("-1") ? { outcome: "failed", reason: "壊れた", tokens: null, later: null, model: null, effort: null, codex: undefined, halt: null } : {}) });
      const go = (...argv) => call(out, argv, { stage });
      const { code, said } = await go(...RUN, "--count", "1");
      const name = await keptAs(out, "start-88");
      assert.deepEqual([code, existsSync(foldersOf(root, name).apart)], [1, false]);
      assert.match(said, /使った量は不明（少なくとも 11,003,000 トークン）/);
      if (broken) {
        // The computer went off before the end was there, and all of it still is.
        const lines = (await readFile(path, "utf8")).split("\n");
        await writeFile(path, lines.slice(0, lines.findIndex((one) => one.includes('"event":"ended"'))).join("\n"));
        await leaves(name);
      }
      const { said: shown } = await go("status");
      assert.match(shown, /動いたモデル: [^\n]*(?=.*another)(?=.*some-codex)(?=.*分からない)[^\n]*\n/);
      assert.match(shown, /three\.jsonl を調べられない（[^）]+）[^\n]*。none とは書けない\n[^]*少なくとも 11,003,000 トークン/);
      assert.match(shown, /続きを始められない理由: (?=[^\n]*ヘルパーの報告は another)(?=[^\n]*残りが分からない)(?=[^\n]*使い切り)/);
      assert.deepEqual([shown.includes("保存先に写せなかった記録がある"), shown.includes("振り替えられていなかったかは")], [!broken, false]);
      const allowed = async (tokens, later) => (await go("allow", "--stop", `unknown:${start}`, "--words", "続ける", "--tokens", tokens, "--later", later)).code;
      assert.deepEqual([await allowed("5000000", "unclear"), await allowed("11003000", "none"), await allowed("11003000", "unclear")], [1, 1, 0]);
      // Each of the reasons is asked about for itself, the size of #88 among them.
      for (const [stop, why] of [[`later:${start}`, /記録では確かめられない/], [`halt:${start}`, /使い切り/], [`model:${start}`, /another/], [`start_large:${start}`, /11,003,000 トークンを使った/], [`codex:${start}`, /記録から分からない（分かるのは 0\.180\.0/]]) {
        const held = await go(...RUN);
        assert.deepEqual([held.code, reviewed.length, held.said.includes(`（${stop}）`), why.test(held.said)], [1, 1, true, true], held.said);
        assert.equal((await go("allow", "--stop", stop, "--words", "続ける")).code, 0);
      }
      assert.equal((await go(...RUN, "--count", "1")).code, 0);
      assert.deepEqual(reviewed, ["start-88", "start-88"]);
    }

    // One name is known, and the other of the two not, or not of each chat: the next
    // is held to it. Nothing is kept beside the results, so what the end told is all
    // that is left, a sign of a later time among it, and each thing is asked about that
    // is so, and nothing else.
    const seen = line("response_item", { text: "https://github.com/Mega-Gorilla/coding-agent-workflows/pull/126" });
    const half = [`${chat({ ran: { model: "another" } })}\n${seen}`];
    const some = [chat({ ran: { ...model, model: "another" } }), chat()];
    for (const [chats, asks, then, stops] of [
      [half, ["unknown", "later", "model"], { model: "another" }, false],
      [half, ["unknown", "later", "model"], {}, true],
      [some, ["unknown", "later", "halt", "model", "codex"], { model: "another" }, false],
      [some, ["unknown", "later", "halt", "model", "codex"], {}, true],
    ]) {
      const out = folder();
      const leaves = async (name) => {
        const at = join(foldersOf(root, name).codexHome, "sessions");
        await Promise.all(name.endsWith("-1") ? chats.map((holds, one) => write(join(at, `chat-${one}.jsonl`), holds)) : []);
        name.endsWith("-1") && chats === some && (await spoil(join(at, "chat-1.jsonl")));
      };
      const { stage, reviewed } = stageOf({ root, leaves, more: (_, name) => (name.endsWith("-1") ? { outcome: "failed", reason: "壊れた", tokens: null, later: null, model: null, effort: null, codex: undefined } : then) });
      const go = (...argv) => call(out, argv, { stage });
      await go(...RUN, "--count", "1");
      const asked = [];
      for (const stop of ["unknown", "later", "halt", "model", "codex"]) {
        const { code } = await go("allow", "--stop", `${stop}:${start}`, "--words", "続ける", ...(stop === "unknown" ? ["--tokens", "10", "--later", "unclear"] : []));
        asked.push(...(code === 0 ? [stop] : []));
      }
      assert.deepEqual([asked, readLedger(join(out, "ledger.jsonl")).reviews[0].later.some((sign) => sign.includes("#126"))], [asks, chats === half]);
      await go(...RUN, "--count", "1");
      const { said } = await go("status");
      assert.deepEqual([reviewed.length, said.includes("（model:start-88.2）")], [2, stops], said);
    }

    // Where all of it could be read, and was kept, the user can still say that nothing
    // of a later time was seen.
    for (const lost of [false, true]) {
      const out = folder();
      const { stage } = stageOf({ root, more: () => ({ later: null }), leaves: async (name) => {
        await write(join(foldersOf(root, name).codexHome, "sessions", "one.jsonl"), chat());
        await write(join(out, "private", name, "codex-sessions", "one.jsonl"), lost ? chat().slice(0, -200) : chat());
      } });
      const go = (...argv) => call(out, argv, { stage });
      await go(...RUN, "--count", "1");
      const none = await go("allow", "--stop", `unknown:${start}`, "--words", "続ける", "--later", "none");
      assert.deepEqual([none.code, (await go("status")).said.includes("保存先に写せなかった記録がある")], lost ? [1, true] : [0, false], none.said);
    }

    // What another run left counts for nothing, whatever its name is, nor does what is
    // there under the name of a review that says nothing of where it ran.
    const out = folder();
    const { stage } = stageOf({ root });
    const go = (...argv) => call(out, argv, { stage, drivers: { "codex-cli": { ...drivers["codex-cli"], notPutBack: async (home) => (existsSync(home) ? "戻せなかった" : null) } } });
    assert.equal((await go(...RUN, "--count", "1")).code, 0);
    const path = join(out, "ledger.jsonl");
    const begun = (await readFile(path, "utf8")).trimEnd().split("\n").slice(0, -1);
    const name = await keptAs(out, "start-88");
    const left = foldersOf(another, name);
    await write(join(left.codexHome, "sessions", "one.jsonl"), chat({ ...large, codex: "0.181.0" }));
    await write(join(left.record, "report.json"), JSON.stringify({ answer: { result: "posted", model: { used: { model: "another" } } }, login: "戻せなかった" }));
    await write(join(left.bridge, "logs", "one", "result.json"), JSON.stringify({ result: "posted", model: {} }));
    for (const lines of [begun, begun.map((one) => one.replace(/,"folder":"[^"]*"/, ""))]) {
      await writeFile(path, lines.join("\n"));
      const { said } = await go("status");
      assert.match(said, /記録の場所: 操作の記録が、残っていないか、中身がない。none とは書けない\n記録に残っている使った量は、少なくとも 0 トークン[^]*動いたモデル: 分からない（[^]*振り替えられていなかったかは[^]*戻せなかったとは書かれていない\n- 続きを始められない理由: 記録からは見つからない/);
      assert.equal((await go("allow", "--stop", `unknown:${start}`, "--words", "続ける", "--tokens", "0", "--later", "none")).code, 1);
    }
    // Where it ran, it does.
    await writeFile(path, begun.map((one) => one.replace(JSON.stringify(root), () => JSON.stringify(another))).join("\n"));
    assert.match((await go("status")).said, /少なくとも 11,000,000 トークン[^]*動いたモデル: another（[^]*0\.181\.0[^]*戻せなかった/);
  });

  // What can be read of a record may change between the end of its review, what status
  // tells, and what the user decides.
  test("what was told of a review once holds, whatever can be read of it the next time", async (t) => {
    const root = await makeScratch();
    t.after(() => removeFolder(root));
    const start = "start-88.1";
    const mended = async (path, holds) => { await rm(path); await writeFile(path, holds); };
    const nothing = { outcome: "failed", reason: "壊れた", tokens: null, later: null, model: null, effort: null, codex: undefined, halt: null };
    // Runs the reviews up to one that breaks off. Then the ledger lacks its end where
    // the computer went off.
    const broken = async ({ ends = {}, off = false, before = 0, then = {}, leaves = async () => {}, home }) => {
      const out = folder();
      const path = join(out, "ledger.jsonl");
      const { stage, reviewed } = stageOf({ root, leaves: (name) => (name.endsWith(`-${before + 1}`) ? leaves(foldersOf(root, name), join(out, "private", name, "codex-sessions")) : null), more: (_, name) => (name.endsWith(`-${before + 1}`) ? { ...nothing, ...ends } : Number(name.split("-").at(-1)) > before + 1 ? then : {}) });
      const go = (...argv) => call(out, argv, { stage, ...(home ? { home } : {}) });
      const { said } = await go(...RUN, "--count", String(before + 1));
      const name = await keptAs(out, before === 0 ? "start-88" : "start-12");
      if (off) {
        const lines = (await readFile(path, "utf8")).split("\n");
        await writeFile(path, lines.slice(0, lines.findIndex((one) => one.includes(`"event":"ended","trial":${before + 1}`))).join("\n"));
        await leaves(foldersOf(root, name), join(out, "private", name, "codex-sessions"));
      }
      const decide = async (stop, ...more) => (await go("allow", "--stop", stop, "--words", "続ける", ...more)).code;
      const lines = async () => (await readFile(path, "utf8")).split("\n").filter((one) => one.includes('"event":"found"')).length;
      return { out, path, said, name, go, decide, lines, reviewed, kept: join(out, "private", name, "codex-sessions"), own: foldersOf(root, name) };
    };

    // What the driver read, and nobody can read any more when the end is written down.
    const read = { chats: [{ chat: "one.jsonl", tokens: 11_000_000, ran: [{ model: model.model, reasoning_effort: model.effort }], plan: null, codex: ["0.180.0"], marks: [markOf("one")] }], read: ["one.jsonl"], unread: [], answer: { result: "timeout", model: { used: null }, moves: [] }, login: null, signs: ["#126"] };
    const driver = await broken({ ends: { ...model, codex: "0.180.0", found: read } });
    assert.match(driver.said, /少なくとも 11,000,000 トークン/);
    assert.match((await driver.go("status")).said, /確かな跡: #126。[^]*前に読めた記録が、もう残っていない。none とは書けない\n[^]*少なくとも 11,000,000 トークン/);
    assert.deepEqual([await driver.decide(`unknown:${start}`, "--tokens", "0", "--later", "unclear"), await driver.decide(`unknown:${start}`, "--tokens", "11000000", "--later", "none"), await driver.decide(`unknown:${start}`, "--tokens", "11000000", "--later", "unclear")], [1, 1, 0]);
    assert.deepEqual([await driver.decide(`later:${start}`), await driver.decide(`start_large:${start}`), (await driver.go(...RUN, "--count", "1")).code, driver.reviewed.length], [0, 0, 0, 2]);

    // So it does where the end tells of less, whatever else it knows: the tokens are not
    // known then, and what lies in the temporary folder only is looked at before that
    // goes away.
    const less = await broken({ ends: { tokens: 6_000_000, later: [], ...model, codex: "0.180.0", found: { ...read, signs: [] } }, leaves: ({ codexHome }) => write(join(codexHome, "sessions", "two.jsonl"), chat()) });
    assert.match(less.said, /使った量は不明（少なくとも 11,000,005 トークン）[^]*（unknown:start-88\.1）: [^]*使ったトークンの量（6,000,000 と書かれているが、記録では、少なくとも 11,000,005）が分からない/);
    assert.deepEqual([await less.decide(`unknown:${start}`, "--later", "unclear"), await less.decide(`unknown:${start}`, "--tokens", "11000000"), await less.decide(`unknown:${start}`, "--tokens", "11000005"), await less.decide(`start_large:${start}`), (await less.go(...RUN, "--count", "1")).code], [2, 1, 0, 0, 0]);
    // An end that knows all is held to what else was found.
    const full = await broken({ ends: { tokens: 11_000_000, later: [], ...model, codex: "0.180.0", found: { ...read, chats: [{ ...read.chats[0], plan: "使い切り" }], signs: [] } } });
    assert.match(full.said, /（halt:start-88\.1）: [^]*続きを始められない理由がある: 使い切り/);

    // One chat could be read at the end, and went away. Another one can be read since:
    // both of them add up.
    const apart = await broken({ leaves: async ({ codexHome }, kept) => {
      await write(join(codexHome, "sessions", "one.jsonl"), chat({ tokens: 6_000_000 }));
      await write(join(kept, "two.jsonl"), chat());
      await spoil(join(kept, "two.jsonl"));
    } });
    assert.match(apart.said, /少なくとも 6,000,000 トークン/);
    await mended(join(apart.kept, "two.jsonl"), chat({ tokens: 5_000_000 }));
    const { said: both } = await apart.go("status");
    assert.match(both, /保存先に写せなかった記録がある。前に読めた記録が、もう残っていない。none とは書けない\n[^]*少なくとも 11,000,000 トークン[^]*動いたモデル: some-codex（推論の設定は high）[^]*利用枠: 最後の値では、残っていた/);
    assert.doesNotMatch(both, /調べられない/);
    assert.deepEqual([await apart.decide(`unknown:${start}`, "--tokens", "6000000", "--later", "unclear"), await apart.decide(`unknown:${start}`, "--tokens", "11000000", "--later", "unclear"), await apart.decide(`later:${start}`), await apart.decide(`start_large:${start}`)], [1, 0, 0, 0]);

    // What status told holds, where the computer went off before the end was there: as
    // long as it can be written down, once, and not again when nothing is added.
    const off = await broken({ off: true, leaves: async ({ codexHome }) => {
      await write(join(codexHome, "sessions", "one.jsonl"), `${chat({ used: 100, tokens: 11_000_000 })}\n${line("response_item", { text: `${PULLS[0].head} https://github.com/Mega-Gorilla/coding-agent-workflows/pull/126` })}`);
      await write(join(codexHome, "sessions", "two.jsonl"), chat({ tokens: 1 }));
    } });
    const large = /確かな跡: #126。[^]*少なくとも 11,000,001 トークン[^]*利用枠: 契約の利用枠を使い切り/;
    await chmod(off.path, 0o444);
    const held = await off.go("status").finally(() => chmod(off.path, 0o666));
    assert.deepEqual([/いま分かったことを、記録に書けません（E[A-Z]+）/.test(held.said), large.test(held.said), await off.lines()], [true, true, 0], held.said);
    for (const argv of [["status"], ["status"], RUN]) {
      assert.match((await off.go(...argv)).said, large);
      assert.equal(await off.lines(), 1);
    }
    // Where the search for signs breaks, nobody looked.
    const blind = (...argv) => call(off.out, argv, { repository: join(place, "no-repository") });
    assert.match((await blind("status")).said, /跡を調べられない（git [^\n]*）。none とは書けない\n/);
    assert.equal((await blind("allow", "--stop", `unknown:${start}`, "--words", "続ける", "--tokens", "11000001", "--later", "none")).code, 1);
    await spoil(join(off.own.codexHome, "sessions", "one.jsonl"));
    assert.match((await off.go("status")).said, /one\.jsonl を調べられない（[^]*少なくとも 11,000,001 トークン[^]*利用枠: 契約の利用枠を使い切り、購入済みのクレジットもない\n/);
    assert.deepEqual([await off.decide(`unknown:${start}`, "--tokens", "1", "--later", "unclear"), await off.decide(`unknown:${start}`, "--tokens", "11000001", "--later", "none"), await off.decide(`unknown:${start}`, "--tokens", "11000001", "--later", "unclear")], [1, 1, 0]);
    assert.deepEqual([await off.decide(`later:${start}`), (await off.go("status")).said.includes("理由がある: 契約の利用枠を使い切り、購入済みのクレジットもない。"), await off.decide(`halt:${start}`), await off.decide(`start_large:${start}`), (await off.go(...RUN, "--count", "1")).code, off.reviewed.length], [0, true, 0, 0, 0, 2]);

    // What can be read only after the user has decided is told, and asked about, until
    // the next review begins: the tokens again where there are more than was written
    // down, and each stop again for a reason that was not there.
    const shut = async (tokens) => {
      const one = await broken({ off: true, leaves: async ({ codexHome }) => {
        await write(join(codexHome, "sessions", "one.jsonl"), chat({ used: 100 }));
        await write(join(codexHome, "sessions", "two.jsonl"), chat());
        await spoil(join(codexHome, "sessions", "two.jsonl"));
      } });
      assert.deepEqual([await one.decide(`unknown:${start}`, "--tokens", tokens, "--later", "unclear"), await one.decide(`later:${start}`)], [0, 0]);
      return { ...one, opens: () => mended(join(one.own.codexHome, "sessions", "two.jsonl"), `${chat({ tokens: 11_000_000, ran: { model: "another", effort: "low" } })}\n${line("response_item", { text: "https://github.com/Mega-Gorilla/coding-agent-workflows/pull/126" })}`) };
    };
    const small = await shut("10");
    await small.opens();
    await chmod(small.path, 0o444);
    const unsaved = await small.go("status").finally(() => chmod(small.path, 0o666));
    assert.match(unsaved.said, /（unknown:start-88\.1）: [^]*いま分かったことを、記録に書けません/);
    assert.match((await small.go("status")).said, /（unknown:start-88\.1）: [^]*使ったトークンの量（10 と書かれているが、記録では、少なくとも 11,000,005）[^]*動いたモデル: some-codex、another（/);
    const again = [];
    for (const [stop, ...more] of [["halt"], ["unknown", "--tokens", "11000005"], ["halt"], ["later"], ["halt"], ["model"], ["start_large"]]) {
      again.push(await small.decide(`${stop}:${start}`, ...more));
    }
    assert.deepEqual([again, (await small.go(...RUN, "--count", "1")).code, small.reviewed.length], [[1, 0, 1, 0, 0, 0, 0], 0, 2]);
    // Where enough was written down, the decision in between is about what the user
    // did not see yet, and does not count.
    const large2 = await shut("20000000");
    assert.match((await large2.go("status")).said, /（halt:start-88\.1）[^]*残りが分からない/);
    await large2.opens();
    const unseen = await large2.go("allow", "--stop", `later:${start}`, "--words", "続ける");
    assert.deepEqual([unseen.code, /新しく分かったことがあります[^]*（later:start-88\.1）[^]*#126/.test(unseen.said), await large2.decide(`later:${start}`), await large2.decide(`halt:${start}`), await large2.decide(`model:${start}`), await large2.decide(`start_large:${start}`), (await large2.go(...RUN, "--count", "1")).code], [1, true, 0, 0, 0, 0, 0], unseen.said);
    // Once the next one has begun, nobody looks there again.
    await write(join(large2.own.codexHome, "sessions", "three.jsonl"), chat({ tokens: 30_000_000 }));
    assert.equal((await large2.go("status")).said.includes("unknown"), false);

    // A copy that holds less than what was read before does not stand in for it.
    const short = await broken({ off: true, leaves: async ({ codexHome }, kept) => {
      await write(join(codexHome, "sessions", "one.jsonl"), `${chat()}\n${line("response_item", { text: "見た" })}`);
      await write(join(kept, "one.jsonl"), line("session_meta", { cli_version: "0.180.0" }));
    } });
    assert.doesNotMatch((await short.go("status")).said, /none とは書けない/);
    await rm(join(short.own.codexHome, "sessions", "one.jsonl"));
    assert.match((await short.go("status")).said, /前に読めた記録が、もう残っていない。none とは書けない/);
    // Nor does another one, however much it holds.
    await write(join(short.own.codexHome, "sessions", "one.jsonl"), `${chat({ tokens: 4 })}\n${line("response_item", { text: "ほかのものを、見た" })}`);
    assert.match((await short.go("status")).said, /前に読めた記録が、もう残っていない。none とは書けない/);
    assert.equal(await short.decide(`unknown:${start}`, "--tokens", "5", "--later", "none"), 1);

    // What the helper wrote down of the review is searched as well, and has to be there.
    for (const [name, holds, tells] of [["last-message.md", "https://github.com/Mega-Gorilla/coding-agent-workflows/pull/126 を見た", /確かな跡: #126。/], ["events.jsonl", JSON.stringify({ type: "item.completed", item: { type: "web_search" } }), /確かな跡: Web 検索。/], ["last-message.md", "\0\0", /確かな跡: なし。[^\n]*last-message\.md を調べられない（中身がない）。none とは書けない/], ["last-message.md", "", /確かな跡: なし。(?![^\n]*none とは書けない)/], ["result.json", '{"comment":"https://github.com/Mega-Gorilla/coding-agent-workflows/pull/126"}', /確かな跡: なし。/]]) {
      const logged = await broken({ off: true, leaves: async ({ codexHome, bridge }) => {
        await write(join(codexHome, "sessions", "one.jsonl"), chat());
        await write(join(bridge, "logs", "one", name), holds);
      } });
      assert.match((await logged.go("status")).said, tells);
      assert.equal(await logged.decide(`unknown:${start}`, "--tokens", "5", "--later", "none"), holds.startsWith("\0") ? 1 : 0);
      assert.equal(await logged.decide(`later:${start}`), /126|web/.test(holds) && name !== "result.json" ? 0 : 1);
    }

    // The end tells one model, one effort, and one version, and what is read since
    // tells others. The next review is held to those before them.
    const ran = { model: "another", effort: "low" };
    const since = await broken({ before: 1, ends: { ...ran, codex: "0.180.0" }, then: ran, leaves: async ({ codexHome }, kept) => {
      await write(join(codexHome, "sessions", "one.jsonl"), chat({ ran }));
      await write(join(kept, "two.jsonl"), chat());
      await spoil(join(kept, "two.jsonl"));
    } });
    await mended(join(since.kept, "two.jsonl"), chat({ codex: "0.181.0", ran: { model: "third", effort: "max" } }));
    assert.match((await since.go("status")).said, /動いたモデル: another、third（推論の設定は low、max）[^]*Codex の版: 0\.180\.0、0\.181\.0。/);
    const stops = [];
    for (const [stop, ...more] of [["unknown:start-12.1", "--tokens", "10", "--later", "unclear"], ["later:start-12.1"], ["halt:start-12.1"], ["model:start-12.1"], ["codex:0.181.0"]]) {
      stops.push(await since.decide(stop, ...more));
    }
    assert.deepEqual(stops, [0, 0, 1, 0, 0]);
    await since.go(...RUN, "--count", "1");
    assert.match((await since.go("status")).said, /（model:start-12\.2）[^]*（モデル: another、推論の設定: low。それまでは、モデル: some-codex、推論の設定: high）/);

    // Nothing could be read at the end, and the answer of the helper can be since.
    const home = join(place, "home-late");
    await write(join(home, "settings.json"), JSON.stringify({ codex: { model: model.model } }));
    const late = await broken({ home });
    assert.match(late.said, /動いたモデル: 分からない（[^]*利用枠: 分からない\n[^]*理由: 記録からは見つからない/);
    await write(join(late.out, "private", late.name, "report.json"), JSON.stringify({ answer: { result: "failed", reason: "model_not_used", model: { used: { model: "another" } } }, login: null }));
    assert.match((await late.go("status")).said, /動いたモデル: another（推論の設定は 分からない）[^]*利用枠: 契約の利用枠の残りが分からない\n[^]*理由: 指定したモデルで動いたと確かめられない（[^\n]*ヘルパーの報告は another）／契約の利用枠の残りが分からない/);
    const asked = [];
    for (const [stop, ...more] of [["unknown", "--tokens", "10", "--later", "unclear"], ["later"], ["halt"], ["model"], ["codex"]]) {
      asked.push(await late.decide(`${stop}:${start}`, ...more));
    }
    assert.deepEqual(asked, [0, 0, 0, 0, 0]);
  });

  test("the temporary folder goes away once the end of its review is on record, and not before", async () => {
    const root = await makeScratch();
    const out = folder();
    const path = join(out, "ledger.jsonl");
    const seen = [];
    const stopper = createStopper();
    const { stage } = stageOf({ root, more: () => ({ tokens: null, later: null }), leaves: async (name) => {
      await write(join(foldersOf(root, name).codexHome, "sessions", "one.jsonl"), chat({ tokens: 9 }));
      await chmod(path, 0o444);
    } });
    const closes = async () => ({ ...(await stage()), close: () => (seen.push("closed"), removeFolder(root)) });
    const told = [];
    // Nothing can be written there, and the user ends it.
    assert.equal((await call(out, [...RUN, "--count", "1"], { stage: closes, stopper, say: (text) => { told.push(text); /記録を書けません/.test(text) && stopper.cancel(); } })).code, 1);
    await chmod(path, 0o666);
    assert.deepEqual([seen, /書けなかった記録: 使った量は 不明（少なくとも 9）/.test(told.join("\n")), /一時フォルダーを残しました/.test(told.join("\n"))], [[], true, true], told.join("\n"));
    const { said } = await call(out, ["status"]);
    assert.match(said, /unknown:start-88\.1[^]*one\.jsonl[^]*少なくとも 9 トークン/);
    await removeFolder(root);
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
    assert.match((await go("status")).said, /レビューは 0 回[^]*失敗は 0 回。使った量は 0 [^]*モデルを呼ぶ前に止まった試行が 8 回[^]*次は 1 回目の PR #88 です/);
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
    assert.match((await call(broken, ["status"])).said, /失敗は 1 回[^]*unknown:start-88\.1[^]*--tokens <使った量> --later/);
    // Reviews of a fixed answer never stand beside those of the model.
    assert.equal((await call(broken, ["run", "--driver", "fixed"], { stage: breaks })).code, 2);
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
