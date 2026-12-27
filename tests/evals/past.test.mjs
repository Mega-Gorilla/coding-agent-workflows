// The reviews of the past pull requests (Issue #118): what they are given, in
// which order they come, when they stop, and how they are counted. No model is
// called and nothing is read from GitHub. The commits come from this
// repository; the answers are made up here.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { appendFile, link, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { after, before, describe, test } from "node:test";
import { createStopper, runProcess } from "../../skills/dev-cycle/scripts/lib/codex.mjs";
import { fixedAnswer } from "./cases/shared/review.mjs";
import { makeArms } from "./lib/arms.mjs";
import { DRIVERS } from "./lib/drivers.mjs";
import { removeFolder } from "./lib/scratch.mjs";
import { main, makeStage } from "./past.mjs";
import { checkGiven } from "./past/given.mjs";
import { append, midpoint, next, readLedger } from "./past/ledger.mjs";
import { DIFF_OPTIONS, LIMITS, PULLS, REQUESTS, SLOTS, fingerprint, pullOf, toldOf } from "./past/pulls.mjs";
import { laterNumbers, laterSigns, missingVersions, placesOutside, requestOf } from "./past/scene.mjs";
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

  test("the files that the helper hands out hold the approved diff, and nothing starts with another one or with the search on", async () => {
    const root = join(place, "pinned");
    const { baseline } = await makeArms({ repository: REPOSITORY, root, baseline: REQUESTS.current, candidate: REQUESTS.old, vary: "request" });
    const { prepareInput } = await import(pathToFileURL(join(baseline.skills, "dev-cycle", "scripts", "lib", "input.mjs")).href);
    const off = ["exec", "-c", 'web_search="disabled"'];
    // One after the other: each starts many programs.
    for (const { number, base, head, diff } of PULLS) {
      const own = join(root, String(number));
      await mkdir(own);
      const { input, checkout, full } = await prepareInput({ root: own, source: REPOSITORY, headSha: head, baseSha: base, mergeBase: base, withDiff: true });
      const attributes = join(checkout, ".git", "info", "attributes");
      assert.equal(existsSync(attributes), true, "the helper of today mends F5 of #88 there");
      assert.deepEqual([checkGiven(off, input, diff), existsSync(attributes)], [{ given: diff, refused: null }, false], `#${number}`);
      for (const args of [["exec"], ["exec", 'web_search="live"'], [...off, 'web_search="live"']]) {
        assert.match(checkGiven(args, input, diff).refused, /Web 検索/, args.join(" "));
      }
      await writeFile(full[0].path, full[0].text.replace(/^\+(?!\+)/m, "+x"));
      assert.match(checkGiven(off, input, diff).refused, /承認されたものと違う/);
      await rm(full.at(-1).path);
      assert.match(checkGiven(off, input, diff).refused, /確かめられない/);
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
    assert.deepEqual(await laterSigns(`${url("pull/54")}#issuecomment-${pull.review} ${url("issues/56")}`, pull, REPOSITORY), [`コメント ${pull.review}`, "#56"]);
    assert.deepEqual(await laterSigns(`${pull.head} ${pull.base.slice(0, 7)} deadbeef1 1234567 ${url("pull/54")}#issuecomment-${pull.review - 1} ${url("issues/55")}`, pull, REPOSITORY), []);
    // The other two ways in which the records of this repository name a comment.
    for (const named of ["previous_review: issue_comment:", "gh api repos/a/b/issues/comments/"]) {
      assert.deepEqual([await laterSigns(`${named}${pull.review}`, pull, REPOSITORY), await laterSigns(`${named}${pull.review - 1}`, pull, REPOSITORY)], [[`コメント ${pull.review}`], []], named);
    }
  });

  test("a higher number without the repository is shown to a person, unless the reviewer was given it", async () => {
    const pull = pullOf(88);
    const line = "この変更は後続の PR #126 で修正された。";
    assert.deepEqual(await laterNumbers(`前の行\n${line}\n#126`, "", pull, REPOSITORY), [{ place: "#126", output: line }]);
    assert.deepEqual((await laterNumbers("Issue 127, pull/128, PR129", "", pull, REPOSITORY)).map((one) => one.place), ["#127", "#128", "#129"]);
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
    assert.equal(placesOutside([{ text: "~/x", output: null }], { tmp, checkout: tmp, remote: tmp })[0].output, "（出力の記録なし）");
  });
});

// One whole trial for each version of the request, with a fixed answer.
describe("a trial", { concurrency: 1 }, () => {
  const looked = {};
  let stage;
  const keep = () => join(place, "kept");
  // Two of them name a later version, and the helper takes only the one that
  // gives the range that it read.
  const answers = (pull) => ({ careful: () => ({ answer: fixedAnswer(pull.head, { scope: "PR 全体の差分を読みました。", ...([44, 54].includes(pull.number) ? { unverified: `${PULLS[0].head} を見た。` } : {}), ...(pull.number === 54 ? { range: "全部" } : {}) }) }) });
  // What Codex finds when it starts, beside the files of the version and the
  // objects of Git: written down in its place, before it goes on. Its answer
  // stands in its chat too, as with the real one.
  const SEES = (codex, found) => `import { appendFileSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
if (process.argv[2] === "exec") {
  process.on("exit", () => {
    const text = readFileSync(process.argv[process.argv.indexOf("-o") + 1], "utf8");
    const chats = readdirSync(process.env.CODEX_HOME + "/sessions", { recursive: true, withFileTypes: true }).filter((one) => one.isFile()).map((one) => one.parentPath + "/" + one.name);
    appendFileSync(chats.at(-1), "\\n" + JSON.stringify({ type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text }] } }) + "\\n");
  });
  const files = readdirSync("../input", { recursive: true, withFileTypes: true }).filter((one) => one.isFile()).map((one) => (one.parentPath + "/" + one.name).replaceAll("\\\\", "/").slice("../input/".length));
  writeFileSync(${JSON.stringify(found)}, JSON.stringify(files.filter((name) => !name.startsWith("checkout/") || /^checkout\\/\\.git\\/(?!objects\\/)/.test(name))));
}
await import(${JSON.stringify(pathToFileURL(codex).href)});
`;
  before(async () => {
    const start = async (given) => {
      const { world } = given;
      const { remote, bridge, codex } = world.folders;
      await writeFile(join(codex, "sees.mjs"), SEES(world.files.codex, looked.found = join(place, `found-${world.name}.json`)));
      world.env.CODING_AGENT_BRIDGE_CODEX = join(codex, "sees.mjs");
      const has = async (sha) => (await runProcess("git", ["-C", remote, "cat-file", "-e", `${sha}^{commit}`], { env: world.env })).code === 0;
      Object.assign(looked, { name: world.name, later: await has(REQUESTS.current), settings: JSON.parse(await readFile(join(bridge, "settings.json"), "utf8")), commits: Number((await runProcess("git", ["-C", remote, "rev-list", "--all", "--count"], { env: world.env })).stdout) });
      return DRIVERS.fixed.start(given);
    };
    stage = await makeStage({ repository: REPOSITORY, driver: { ...DRIVERS.fixed, start }, options: {}, stopper: createStopper(), keep: keep(), answers });
  });
  after(async () => assert.equal(await stage.close(), true));

  test("holds the pull request as it stood, with nothing later in it and no search", async () => {
    const pull = pullOf(12);
    const { ended, kept } = await stage.review({ slot: SLOTS.find(({ id }) => id === "second-12-1"), name: "a1b2c3-1" });
    assert.deepEqual([ended.outcome, ended.reason, ended.given, ended.later, ended.tokens], ["answered", null, pull.diff, [], 0]);
    assert.deepEqual([looked.name, looked.later, looked.settings.repositories["example/project"].review_web_search], ["a1b2c3-1", false, "disabled"]);
    assert.equal(looked.commits, Number(await git("rev-list", "--count", pull.head)));
    assert.deepEqual([kept.answer.diff.from, kept.answer.diff.head, kept.answer.web_search.setting], [pull.base, pull.head, "disabled"]);
    // Only the current version has a place for the tests to run first.
    assert.match(kept.request, /変更に関わるテスト: 上の説明の/);
    assert.match(kept.body, /coding-agent-review:v1/);
    // Nothing else lies where the reviewer may read: no attributes, and no
    // record of what came later.
    const found = JSON.parse(await readFile(looked.found, "utf8"));
    assert.deepEqual(found.filter((name) => !name.startsWith("diff/")).sort(), ["FETCH_HEAD", "HEAD", "config", "index", "logs/HEAD"].map((name) => `checkout/.git/${name}`).concat("gitconfig"));
  });

  test("starts no model with another diff than the approved one, and counts as none", async () => {
    const pull = pullOf(12);
    const { diff } = pull;
    pull.diff = "another";
    try {
      const { ended, kept } = await stage.review({ slot: SLOTS.find(({ id }) => id === "second-12-2"), name: "a1b2c3-2" });
      assert.deepEqual([ended.outcome, ended.reason, ended.given, ended.tokens, ended.halt], ["not_started", "渡す差分が、承認されたものと違う", diff, 0, null]);
      assert.equal(kept.answer.result, "failed");
      assert.equal(existsSync(looked.found), false);
    } finally {
      pull.diff = diff;
    }
  });

  test("with the old request goes through the same helper, and an answer that names a later version is told", async () => {
    const { helper, current, old } = stage.versions;
    assert.deepEqual([helper, current, old].map(({ commit, version }) => [commit, version]), [[REQUESTS.current, "0.19.0"], [REQUESTS.current, "0.19.0"], [REQUESTS.old, "0.15.1"]]);
    assert.notEqual(current.content, old.content);
    const { ended, kept } = await stage.review({ slot: SLOTS.find(({ id }) => id === "third-44-1"), name: "d4e5f6-1" });
    assert.deepEqual([ended.outcome, ended.given, ended.later], ["answered", pullOf(44).diff, [`コミット ${PULLS[0].head}`]]);
    assert.doesNotMatch(kept.request, /変更に関わるテスト: 上の説明の/);
  });

  test("an answer that the helper did not take is searched for a later version too", async () => {
    const { ended, kept } = await stage.review({ slot: SLOTS.find(({ id }) => id === "second-54-1"), name: "e5f6a7-1" });
    assert.deepEqual([ended.outcome, ended.reason, kept.answer.result, kept.body], ["failed", "diff_range_not_stated", "invalid_output", null]);
    assert.deepEqual(ended.later, [`コミット ${PULLS[0].head}`]);
  });
});

// A record of reviews as the ledger gives it, without a file.
const model = { model: "some-codex", effort: "high" };
const ledgerOf = (reviews, more = {}) => ({
  opened: { fingerprint: fingerprint() }, allowed: new Map(), cut: 0, not_started: 0,
  reviews: reviews.map(({ slot, attempt = 1, ...one }) => ({ name: `${slot}.${attempt}`, slot, attempt, outcome: "answered", tokens: 1_000_000, told: true, halt: null, later: [], given: pullOf(SLOTS.find(({ id }) => id === slot).pull).diff, ...model, ...one })),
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
      [[{ slot: start, outcome: null, tokens: null }], `unfinished:${start}.1`, "tokens"],
      [[{ slot: start, outcome: "failed", tokens: null }], `tokens_unknown:${start}.1`, "tokens"],
      [[{ slot: start, later: ["#120"] }], `later:${start}.1`, "words"],
      [[{ slot: start }, { slot: other, effort: "low" }], `model:${other}.1`, "words"],
      [[{ slot: start, model: null }], `model:${start}.1`, "words"],
      // A review that gave no answer ran with a model as well.
      [[{ slot: start, outcome: "failed", model: null }], `model:${start}.1`, "words"],
      [[{ slot: start, outcome: "failed", model: "another" }, { slot: start, attempt: 2 }], `model:${start}.2`, "words"],
      [[{ slot: start, halt: "使い切った" }], `halt:${start}.1`, "words"],
      [[{ slot: start, tokens: LIMITS.start.tokens + 1 }], `start_large:${start}.1`, "words"],
    ]) {
      const to = next(ledgerOf(reviews));
      assert.deepEqual([to.stop, to.settle], [stop, settle]);
      if (settle === "words") {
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
    // What a person found stops at any time, as what the program found does.
    const all = ledgerOf(first(56));
    const seen = { draftOf: () => drafted, seen: ["third-12-1.1"] };
    assert.equal(next(all, seen).stop, "later:third-12-1.1");
    assert.deepEqual(next({ ...all, allowed: allow("later:third-12-1.1") }, seen), { done: true });
    assert.equal(next(ledgerOf([{ slot: start, tokens: LIMITS.start.tokens }])).slot.id, other);
    const changed = next(ledgerOf(first(1), { opened: { fingerprint: "another" }, allowed: allow("changed") }));
    assert.deepEqual([changed.stop, changed.settle], ["changed", null]);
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
    assert.deepEqual([held.stop, held.settle, held.conditions.length], ["midpoint:20", "words", 5]);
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
    assert.deepEqual([to.stop, to.settle], ["early_tokens", "words"]);
    assert.deepEqual(next(ledgerOf(large, { allowed: allow("early_tokens") })), { slot: SLOTS[19], attempt: 1 });
    // The check itself still has its say about all of it.
    assert.equal(next(ledgerOf([...large, { slot: SLOTS[19].id }], { allowed: allow("early_tokens") }), { draftOf: () => drafted }).stop, "midpoint:20");
    const failed = SLOTS.slice(0, 3).map(({ id }) => ({ slot: id, outcome: "failed" }));
    assert.deepEqual([next(ledgerOf(failed.slice(0, 2))).stop, next(ledgerOf(failed)).stop], [undefined, "early_failures"]);
    assert.equal(next(ledgerOf([{ slot: SLOTS[0].id, given: "another" }])).stop, "early_diff");
    // One that broke off left no record of its diff, and started with no other.
    assert.equal(next(ledgerOf([{ slot: SLOTS[0].id, outcome: "failed", given: undefined }])).attempt, 2);
  });

  test("what the file tells survives a stop at any moment", async () => {
    const path = join(folder(), "ledger.jsonl");
    assert.deepEqual(readLedger(path).reviews, []);
    const [slot, other] = SLOTS.map(({ id }) => id);
    append(path, { event: "opened", fingerprint: fingerprint(), driver: "fixed" });
    append(path, { event: "begun", slot, attempt: 1 });
    append(path, { event: "ended", slot, attempt: 1, outcome: "not_started", tokens: 0, later: [] });
    assert.deepEqual([readLedger(path).reviews.length, readLedger(path).not_started, next(readLedger(path)).attempt], [0, 1, 1]);
    append(path, { event: "begun", slot, attempt: 1 });
    assert.equal(next(readLedger(path)).stop, `unfinished:${slot}.1`);
    append(path, { event: "ended", slot, attempt: 1, outcome: "answered", tokens: 5, given: pullOf(88).diff, later: [], ...model });
    const begun = append(path, { event: "begun", slot: other, attempt: 1 });
    // The computer went off in the middle of a line.
    await appendFile(path, '\n{"event":"ended","slot":"');
    const cut = readLedger(path);
    assert.deepEqual([cut.cut, cut.reviews.map(({ outcome, tokens }) => [outcome, tokens]), next(cut).stop], [1, [["answered", 5], [null, null]], `unfinished:${other}.1`]);
    // How it ended was kept with its answer. Of an earlier start it is none.
    const kept = (ended, at = begun) => readLedger(path, (...one) => (assert.deepEqual(one, [other, 1]), { begun: at, ended: { outcome: "answered", given: pullOf(12).diff, later: [], ...model, ...ended } }));
    assert.deepEqual([kept({ tokens: 6 }).reviews[1].tokens, next(kept({ tokens: 6 })).slot, next(kept({ tokens: 6 }, "another")).stop], [6, SLOTS[2], `unfinished:${other}.1`]);
    assert.equal(next(kept({ tokens: null })).stop, `tokens_unknown:${other}.1`);
    append(path, { event: "allowed", stop: `unfinished:${other}.1`, tokens: 7, words: "7 と数える" });
    const settled = readLedger(path);
    assert.deepEqual([settled.reviews.map(({ outcome, tokens }) => [outcome, tokens]), next(settled)], [[["answered", 5], ["failed", 7]], { slot: SLOTS[1], attempt: 2 }]);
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
    const faults = (F5) => faultsOf(together(draft, check(F5)).entries, answers).join();
    assert.equal(faults("missed"), "");
    assert.match(faults("found"), /修正を求める指摘ではない/);
    assert.match(faults({ verdict: "found", finding: "F1", quote: "ない文" }), /根拠の文が、その指摘にない/);
    const whole = check({ verdict: "found", finding: "F1", quote: CAUSE });
    assert.deepEqual([uncheckedOf(whole, draft), uncheckedOf(check({ finding: "F1" }), draft), faultsOf(together(draft, whole).entries, answers)], [[], ["c-second-88-2 の F5"], []]);
    const [round] = resultOf({ ledger, answers, draft, check: whole }).rounds.slice(1);
    assert.deepEqual([round.problems[0].result, round.others_each], ["found", 0]);
    assert.equal(resultOf({ ledger, answers, draft, check: whole }).works[2].tells, "6 件のうち 1 件");
  });

  test("an answer that a person found to have seen what came later counts nowhere, and one that is none is looked at too", () => {
    const { ledger, answers, draft, check } = two();
    draft["c-second-88-2"].saw_later = true;
    assert.deepEqual([sawLater(answers, draft), Object.keys(emptyCheck(draft))], [["second-88-2.1"], ["c-second-88-1"]]);
    const { rounds, works } = resultOf({ ledger, answers, draft, check: check("undecided") });
    assert.deepEqual([rounds[1].answered, works[0].tells, works[2].tells], [1, "1 回", "3 件のうち 0 件"]);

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
  const stageOf = ({ tokens = 1_000_000, more = () => ({}), outside = [] } = {}) => {
    const reviewed = [];
    return { reviewed, stage: async () => ({ versions, close: async () => true, review: async ({ slot, name }) => {
      reviewed.push(slot.id);
      const given = { outcome: "answered", reason: null, tokens, given: pullOf(slot.pull).diff, later: [], halt: null, duration_ms: 1, codex: "0.180.0", ...model, ...more(slot, name) };
      return { ended: given, kept: { body: given.outcome === "answered" ? answerFor(slot) : null, outside } };
    } }) };
  };
  const drivers = { "codex-cli": { uses_model: true, missing: () => null }, fixed: DRIVERS.fixed };
  const call = async (out, argv, more = {}) => {
    says.length = 0;
    const code = await main([...argv, "--out", out], { say: (text) => says.push(text), drivers, home: join(place, "no-home"), ...more });
    return { code, said: says.join("\n") };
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
    for (const argv of [["run", "--driver", "codex-cli"], [...RUN.slice(0, 4), String(LIMITS.tokens + 1)], ["run"], ["run", "--driver", "claude-cli", "--max-tokens", "5"], ["other"], [], ["status", "--count", "1"], [...RUN, "--count", "0"]]) {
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
    // Neither the words of the run nor a file name tell which review it was.
    const key = JSON.parse(await readFile(join(out, "private", "key.json"), "utf8"));
    assert.ok(Object.values(key).every((code) => !halted.said.includes(code)));
    assert.ok((await readdir(join(out, "private"))).every((name) => name === "key.json" || /^[0-9a-f]{6}-1\.json$/.test(name)));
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

    assert.equal((await call(out, RUN, { stage })).code, 0);
    assert.deepEqual(reviewed, SLOTS.map(({ id }) => id));
    assert.equal((await call(out, RUN, { stage })).code, 0);
    assert.equal(reviewed.length, 56);

    // What was entered stays, and what is new is empty. The file with the
    // entries is never written over: a stop in the middle would empty it.
    await link(join(out, "draft.json"), join(out, "held.json"));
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
    assert.match(await readFile(join(out, "result.md"), "utf8"), /採用も不採用も決めません[^]*前の依頼文 \| 0\.0\.1 \| `commit-of-old`[^]*some-codex（high）/);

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
    const { stage, reviewed } = stageOf({ more: ({ id }, name) => (again.includes(id) && name.endsWith("-1") ? { outcome: "failed", reason: "timeout" } : {}) });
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

  test("an answer that was kept before its line was written is there after a stop, and so is its decision to wait for", async () => {
    for (const [tokens, stop] of [[1_000_000, null], [null, "tokens_unknown:start-88.1"]]) {
      const out = folder();
      const { stage, reviewed } = stageOf({ tokens });
      await call(out, [...RUN, "--count", "1"], { stage });
      const path = join(out, "ledger.jsonl");
      const lines = (await readFile(path, "utf8")).split("\n").filter(Boolean);
      assert.equal(JSON.parse(lines.pop()).event, "ended");
      await writeFile(path, `${lines.join("\n")}\n`);
      const { said } = await call(out, ["status"]);
      assert.match(said, stop ? new RegExp(stop) : /レビューは 1 回[^]*失敗は 0 回[^]*次は 2 回目/);
      if (stop) {
        assert.equal((await call(out, ["allow", "--stop", stop, "--words", "数える", "--tokens", "5"])).code, 0);
        assert.match((await call(out, ["status"])).said, /失敗は 0 回。使った量は 5 トークン[^]*次は 2 回目/);
      }
      assert.deepEqual(reviewed, ["start-88"]);
    }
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

  test("a stop of the user is taken only as it stands, with the number that it needs", async () => {
    const out = folder();
    const { stage, reviewed } = stageOf({ more: ({ id }) => (id === "start-88" ? { outcome: "failed", reason: "timeout", tokens: null } : {}) });
    assert.equal((await call(out, RUN, { stage })).code, 1);
    const name = "tokens_unknown:start-88.1";
    assert.deepEqual(reviewed, ["start-88"]);
    for (const [argv, code] of [[["--stop", name], 2], [["--stop", name, "--words", "進める"], 2], [["--stop", "midpoint", "--words", "進める"], 1], [["--stop", name, "--words", "300 万と数える", "--tokens", "3000000"], 0]]) {
      assert.equal((await call(out, ["allow", ...argv])).code, code, argv.join(" "));
    }
    assert.match((await call(out, ["status"])).said, /使った量は 3,000,000 トークン[^]*PR #88（やり直し）/);
  });

  test("a trial that breaks or asks nothing of the model ends the run, and neither is lost", async () => {
    const broken = folder();
    const breaks = async () => ({ close: async () => true, review: async () => { throw new Error("壊れた"); } });
    assert.equal((await call(broken, RUN, { stage: breaks })).code, 1);
    assert.match((await call(broken, ["status"])).said, /失敗は 1 回[^]*tokens_unknown:start-88\.1/);
    const idle = folder();
    const { stage, reviewed } = stageOf({ more: () => ({ outcome: "not_started", reason: "check が通らない", tokens: 0 }) });
    assert.equal((await call(idle, RUN, { stage })).code, 1);
    assert.equal(reviewed.length, 1);
    assert.match((await call(idle, ["status"])).said, /レビューは 0 回[^]*モデルを呼ぶ前に止まった試行が 1 回[^]*次は 1 回目/);
    // Reviews of a fixed answer never stand beside those of the model.
    assert.equal((await call(idle, ["run", "--driver", "fixed"], { stage })).code, 2);
  });
});
