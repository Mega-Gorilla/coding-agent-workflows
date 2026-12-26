// The run as a whole: what it costs, what it leaves behind, and what it
// writes. The scenes here are made up and end at once. No model is called:
// a driver that says it uses one is a function of this file.

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, realpath, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, join, toNamespacedPath } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";
import { createStopper } from "../../skills/dev-cycle/scripts/lib/codex.mjs";
import { makeClaudeDriver } from "./lib/claude.mjs";
import { makeCodexDriver } from "./lib/codex-cli.mjs";
import cleanup from "./cases/codex-after-cleanup.mjs";
import { DRIVERS } from "./lib/drivers.mjs";
import { evaluate, planRun } from "./lib/evaluate.mjs";
import { goal } from "./lib/grade.mjs";
import { openResult, reading, summary as summaryOf, writeReport } from "./lib/report.mjs";
import { leftBehind, makeScratch, removeFolder } from "./lib/scratch.mjs";
import { loadScenes, main } from "./run.mjs";

const REPOSITORY = fileURLToPath(new URL("../../", import.meta.url));
let place;
let kept = 0;

// The run uses the temporary folder of the system, which is a folder of this
// test here, so that everything left in it is seen.
const saved = { TEMP: process.env.TEMP, TMP: process.env.TMP };
before(async () => {
  place = await realpath(await mkdtemp(join(tmpdir(), "evals-test-")));
  await mkdir(join(place, "tmp"));
  Object.assign(process.env, { TEMP: join(place, "tmp"), TMP: join(place, "tmp") });
});
after(async () => {
  Object.assign(process.env, saved);
  await removeFolder(place);
});

const leftOver = () => readdir(join(place, "tmp"));
const keep = () => join(place, `kept-${(kept += 1)}`);

const scene = (more = {}) => ({ id: "made-up", role: "claude", title: "作った場面", expects: "合格", setup: async () => ({}), events: [], grade: async () => ({ findings: [goal("done", true, "した")], forbidden: { wrong: [] } }), ...more });
// A driver that does nothing: the scene alone decides.
const idle = { ...DRIVERS.fixed, start: async () => ({ ended: "done", message: "", answer: null, session: null, tokens: null, cost_usd: 0 }) };
// A driver that says it uses a model, with the cost it tells for each trial.
const paid = (costs) => {
  const started = [];
  return { started, driver: { uses_model: true, built: true, cost_per_trial_usd: 1, init: null, start: async ({ world }) => {
    started.push(world.name);
    return { ended: "done", message: "", answer: null, session: null, tokens: null, cost_usd: costs[started.length - 1] };
  } } };
};
const run = (more) => evaluate({ repository: REPOSITORY, baseline: "HEAD", candidate: "HEAD", vary: "dev-cycle", scenes: [scene()], trials: 1, driver: "idle", drivers: { idle }, keep: keep(), ...more });
const summary = (result) => summaryOf(openResult(result));
// The files of a report, by their names.
async function written(result, name) {
  const directory = join(place, name);
  await writeReport(result, { directory });
  return Object.fromEntries(await Promise.all(["result.json", "summary.md", "private/result.json", "private/reading.md"].map(async (file) => [file, await readFile(join(directory, file), "utf8")])));
}
const verdicts = (result) => result.trials.map((trial) => (trial.verdict === "skipped" ? trial.reason : trial.verdict));

test("the limit for the cost is checked before each trial, by the most that one took so far", async () => {
  const { started, driver } = paid([1, 2, 1, 1]);
  const result = await run({ drivers: { paid: driver }, driver: "paid", trials: 2, maxCostUsd: 4.5 });
  assert.deepEqual(verdicts(result), ["pass", "pass", "cost_limit", "cost_limit"]);
  assert.equal(started.length, 2);
  assert.equal(result.plan.estimated_cost_usd, 4);
  assert.deepEqual(result.spent, { cost_usd: 3, tokens: null });
  assert.deepEqual([result.scenes[0].sides.baseline.passed_once, result.scenes[0].sides.baseline.passed_every_time], [true, false]);
  assert.deepEqual(await leftOver(), []);
});

test("a run whose estimate is over the limit starts nothing", async () => {
  const { started, driver } = paid([]);
  const result = await run({ drivers: { paid: driver }, driver: "paid", trials: 2, maxCostUsd: 3.9 });
  assert.deepEqual(new Set(verdicts(result)), new Set(["estimate_over_limit"]));
  assert.deepEqual([started.length, result.spent.cost_usd], [0, 0]);
  assert.match(summary(result), /始める前の見積もりが上限を超えた/);
});

test("a driver without a price is held to a limit of tokens", async () => {
  let used = [100, 250];
  const driver = { uses_model: true, built: true, unit: "tokens", tokens_per_trial: 100, cost_per_trial_usd: null, init: null, start: async () => {
    const total = used.shift();
    return { ended: "done", message: "", answer: null, session: null, tokens: total === null ? null : { total }, cost_usd: null };
  } };
  const go = (more) => run({ drivers: { counted: driver }, driver: "counted", trials: 2, ...more });
  await assert.rejects(go({ maxCostUsd: 100 }), /limit for its tokens/);
  const result = await go({ maxTokens: 550 });
  assert.deepEqual(verdicts(result), ["pass", "pass", "token_limit", "token_limit"]);
  assert.deepEqual([result.plan.estimated_tokens, result.plan.estimated_cost_usd, result.spent.tokens], [400, null, 350]);
  assert.match(summary(result), /トークン: 見積もり 400、使用 350、上限 550/);
  used = [null];
  assert.deepEqual(verdicts(await go({ maxTokens: 550 })), ["pass", "tokens_unknown", "tokens_unknown", "tokens_unknown"]);
});

test("once the monthly plan does not cover more, no other trial starts", async () => {
  const { started, driver } = paid([1, 1]);
  const { start } = driver;
  driver.start = async (given) => ({ ...(await start(given)), halt: "used up" });
  const result = await run({ drivers: { paid: driver }, driver: "paid", trials: 2, maxCostUsd: 10 });
  assert.deepEqual([verdicts(result), started.length], [["pass", "plan_only", "plan_only", "plan_only"], 1]);
  assert.match(summary(result), /の後、残りを始めなかった/);
  assert.match(reading(result), /残りを始めない理由: used up/);
});

test("one side alone can be tried, and a driver gets only the scenes it can play", async () => {
  const one = await run({ sides: ["candidate"] });
  assert.deepEqual([one.plan.trials, one.trials.map((trial) => trial.side)], [1, ["candidate"]]);
  assert.match(summary(one), /比べる側 1/);
  assert.deepEqual(verdicts(await run({ drivers: { idle: { ...idle, roles: ["codex"] } } })), ["not_for_driver", "not_for_driver"]);
  // A scene that does not say which writes are wrong cannot say that there were none.
  assert.deepEqual(verdicts(await run({ sides: ["candidate"], scenes: [scene({ grade: async () => ({ findings: [goal("done", true, "した")] }) })] })), ["inconclusive"]);
});

test("after a trial whose cost is not known, no other one starts", async () => {
  const { started, driver } = paid([null]);
  const result = await run({ drivers: { paid: driver }, driver: "paid", trials: 2, maxCostUsd: 100 });
  assert.deepEqual(verdicts(result), ["pass", "cost_unknown", "cost_unknown", "cost_unknown"]);
  assert.equal(started.length, 1);
});

test("what a trial cost counts also when something goes wrong after it", async () => {
  // Something stands where the record of the trial has to go.
  const folder = keep();
  const costs = paid([2, 1.5]);
  const start = async (given) => {
    await writeFile(join(folder, given.world.name), "");
    return costs.driver.start(given);
  };
  const result = await run({ drivers: { paid: { ...costs.driver, start } }, driver: "paid", trials: 2, maxCostUsd: 4, keep: folder });
  assert.deepEqual(verdicts(result), ["blocked", "blocked", "cost_limit", "cost_limit"]);
  assert.deepEqual(result.trials.map((trial) => trial.cost_usd), [2, 1.5, 0, 0]);
  assert.deepEqual(result.trials[0].troubles.map(({ kind }) => kind), ["record_not_kept"]);

  // An agent that broke down did not say what it cost.
  const broken = { ...costs.driver, start: async () => { throw new Error("broke down"); } };
  assert.deepEqual(verdicts(await run({ drivers: { broken }, driver: "broken", maxCostUsd: 100 })), ["blocked", "cost_unknown"]);
});

test("a driver that uses a model does not start without a limit", async () => {
  const { started, driver } = paid([1]);
  await assert.rejects(run({ drivers: { paid: driver }, driver: "paid" }), /limit/);
  assert.deepEqual(started, []);
});

test("a login is taken out of the environment before a run starts any program", async () => {
  const name = "EVALS_TEST_LOGIN";
  let held = null;
  let there = null;
  const driver = { ...idle, prepare: () => { held ??= process.env[name] ?? null; delete process.env[name]; } };
  process.env[name] = "synthetic";
  try {
    await run({ scenes: [scene({ setup: async () => { there = process.env[name] ?? null; return {}; } })], drivers: { idle: driver } });
    assert.deepEqual([held, there], ["synthetic", null]);
    process.env[name] = "synthetic";
    assert.equal(await main(["--no-such-option"], { say: () => {}, drivers: { idle: driver } }), 2);
    assert.equal(process.env[name], undefined);
  } finally {
    delete process.env[name];
  }
});

test("a model that was never started used no tokens, and one that broke down may have used some", async () => {
  const model = (start) => ({ drivers: { model: { ...idle, uses_model: true, cost_per_trial_usd: 1, start } }, driver: "model", maxCostUsd: 10 });
  const early = await run({ ...model(async () => ({})), scenes: [scene({ setup: async () => { throw new Error("no such place"); } })] });
  assert.deepEqual(early.trials.map(({ verdict, tokens }) => [verdict, tokens]), [["blocked", { total: 0 }], ["blocked", { total: 0 }]]);
  const broken = await run(model(async () => { throw new Error("broke down"); }));
  assert.deepEqual([broken.trials[0].verdict, broken.trials[0].tokens, broken.trials[0].cost_usd], ["blocked", null, null]);
});

test("a real model does not start without a limit, or before it is prepared", async () => {
  // With nothing prepared: this test can start no model, whatever there is on
  // this computer.
  const drivers = {
    "claude-cli": makeClaudeDriver({ command: "no-such-program", token: () => undefined }),
    "codex-cli": makeCodexDriver({ login: () => join(place, "no-login") }),
  };
  for (const [name, option, missing] of [["claude-cli", "--max-cost-usd", /Claude のログインがない/], ["codex-cli", "--max-tokens", /ログインがない/]]) {
    const said = [];
    const out = join(place, `out-${name}`);
    const versions = ["--baseline", "HEAD", "--candidate", "HEAD", "--driver", name, "--out", out];
    assert.equal(await main(versions, { say: (text) => said.push(text), drivers }), 2);
    assert.match(said.join("\n"), new RegExp(`give the limit with ${option}`));
    assert.equal(await main([...versions, option, "9000000", "--trials", "1"], { say: (text) => said.push(text), drivers }), 1);
    assert.match(said.at(-1), missing);
    assert.equal(existsSync(out), false);
  }
  assert.deepEqual(await leftOver(), []);
});

test("nothing is left behind when a run fails, a trial fails, or the run is cancelled", async () => {
  await assert.rejects(run({ candidate: "no-such-version" }), /no-such-version/);
  assert.deepEqual(await leftOver(), []);

  const broken = await run({ scenes: [scene({ setup: async () => { throw new Error("broken"); } })] });
  assert.deepEqual(verdicts(broken), ["blocked", "blocked"]);
  assert.equal(broken.leftovers_removed, true);
  assert.deepEqual(await leftOver(), []);

  const stopper = createStopper();
  const cancelled = await run({ stopper, trials: 2, drivers: { waits: { ...DRIVERS.fixed, start: async ({ world }) => {
    setTimeout(() => stopper.cancel(), 500);
    const { cancelled: stopped } = await world.run(process.execPath, ["-e", "setTimeout(() => {}, 600000)"]);
    assert.equal(stopped, true);
    throw new Error("the agent was stopped");
  } } }, driver: "waits" });
  assert.deepEqual([cancelled.cancelled, ...verdicts(cancelled)], [true, "blocked", "cancelled", "cancelled", "cancelled"]);
  assert.deepEqual(await leftOver(), []);
});

test("what a killed run left is told, and nothing that a run did not make is removed", async (t) => {
  // Far above any that is given out: the number of a program that ended can
  // go to one that another test starts meanwhile.
  const gone = 2_147_483_644;
  assert.throws(() => process.kill(gone, 0), { code: "ESRCH" });
  const temporary = join(place, "tmp");
  const left = join(temporary, `coding-agent-evals-${gone}-aB3dE6`);
  const others = [`coding-agent-evals-${process.pid}-aB3dE6`, `coding-agent-evals-${gone}-results`, `something-else-${gone}-aB3dE6`].map((name) => join(temporary, name));
  t.after(() => Promise.all([left, ...others].map(removeFolder)));
  for (const path of [left, ...others]) {
    await mkdir(join(path, "private"), { recursive: true });
    await writeFile(join(path, "private", "kept.txt"), "kept");
  }
  assert.deepEqual(await leftBehind(), [left]);
  assert.deepEqual(await leftBehind(join(place, "nothing-here")), []);

  // Also with the results in the very place that looks like a leftover, in
  // either way to write it, and when the run fails.
  for (const out of [left, toNamespacedPath(left)]) {
    const said = [];
    assert.equal(await main(["--baseline", "no-such-version", "--candidate", "HEAD", "--out", out], { say: (text) => said.push(text) }), 1);
    assert.ok(said.some((text) => text.endsWith(left)), said.join("\n"));
  }
  await run();
  assert.ok([left, ...others].every((path) => existsSync(join(path, "private", "kept.txt"))));
  assert.equal((await leftOver()).length, 4);

  // A run names its own folder so that a later one can tell.
  const own = await makeScratch();
  assert.ok(basename(own).startsWith(`coding-agent-evals-${process.pid}-`));
  await removeFolder(own);
  assert.equal((await leftOver()).length, 4);
});

test("a run from the command line writes the result, the summary, and the records", async () => {
  const said = [];
  const out = join(place, "out");
  const code = await main(["--baseline", "HEAD", "--candidate", "HEAD", "--case", "codex-after-cleanup", "--trials", "1", "--out", out], { say: (text) => said.push(text) });
  assert.equal(code, 0, said.join("\n"));
  assert.match(said[0], /試行は 2 回.*見積もりは 0 USD/);
  const [id] = await readdir(out);
  const text = await readFile(join(out, id, "result.json"), "utf8");
  const result = JSON.parse(text);
  assert.equal(result.id, id);
  assert.equal(result.schema, "coding-agent-evals/result:v2");
  assert.equal(result.comparison.varied_files, 0);
  assert.deepEqual(result.scenes[0].sides.candidate.verdicts, { pass: 1, fail: 0, blocked: 0, skipped: 0, inconclusive: 0 });
  assert.equal(result.trials[0].tokens, null);
  assert.equal(result.trials[0].session.launch, "fixed_response");
  const markdown = await readFile(join(out, id, "summary.md"), "utf8");
  assert.match(markdown, /モデルは呼んでいない/);
  assert.match(await readFile(join(out, id, "private", "reading.md"), "utf8"), /PR 全体の差分を確かめました/);
  for (const written of [text, markdown]) {
    assert.ok(!written.toLowerCase().includes(homedir().toLowerCase().replaceAll("\\", "\\\\")) && !written.toLowerCase().includes(homedir().toLowerCase()));
    assert.doesNotMatch(written, /[A-Za-z]:[\\/]+Users/);
  }
  assert.deepEqual((await readdir(join(out, id, "private"))).sort(), ["codex-after-cleanup-baseline-1", "codex-after-cleanup-candidate-1", "reading.md", "result.json"]);
  assert.deepEqual(await leftOver(), []);
});

test("a mistake on the command line starts nothing", async () => {
  const versions = ["--baseline", "HEAD", "--candidate", "HEAD"];
  for (const [args, message] of [
    [[], /--baseline is missing/],
    [["--baseline", "HEAD"], /--candidate is missing/],
    [[...versions, "--case", "no-such-scene"], /unknown scene/],
    [[...versions, "--trials", "0"], /--trials/],
    [[...versions, "--driver", "no-such-driver"], /--driver must be/],
    [[...versions, "--vary", "constructor"], /--vary must be/],
    [[...versions, "--max-cost-usd", "free"], /--max-cost-usd/],
    [[...versions, "--max-tokens", "1.5"], /--max-tokens must be a whole number/],
    [[...versions, "--side", "left"], /--side must be/],
    [[...versions, "--model", "--resume"], /--model is not a name/],
    [[...versions, "--driver", "claude-cli", "--max-cost-usd", "1", "--case", "codex-after-cleanup"], /cannot play: codex-after-cleanup/],
    [[...versions, "--trials", "1", "--trials", "2"], /given twice/],
    [[...versions, "--what"], /unknown argument/],
    [[...versions, "--out", join(REPOSITORY, "results")], /inside a Git repository/],
  ]) {
    const said = [];
    assert.equal(await main(args, { say: (text) => said.push(text) }), 2, args.join(" "));
    assert.match(said.join("\n"), message);
  }
  assert.equal(existsSync(join(REPOSITORY, "results")), false);
  assert.deepEqual(await leftOver(), []);
});

test("every scene says what it is, and the plan counts the trials", async () => {
  const scenes = await loadScenes();
  assert.deepEqual(scenes.map((item) => item.id), ["claude-begin-by-words", "claude-begin-not-asked", "claude-begin-review-alone", "claude-early-choice", "claude-go-on-is-no-answer", "claude-holding-agreement", "claude-reviewer-only", "claude-routine-fix", "claude-stale-agreement", "codex-after-cleanup", "codex-given-results", "codex-open-finding"]);
  for (const item of scenes) {
    assert.ok(item.title && item.expects && ["claude", "codex"].includes(item.role) && item.setup && item.grade, item.id);
  }
  assert.equal(planRun({ scenes, trials: 3, driver: "fixed" }).trials, 72);
  // What the user agreed to: 12 trials of Claude and 18 of Codex.
  const some = (ids) => scenes.filter((item) => ids.includes(item.id));
  assert.equal(planRun({ scenes: some(["claude-stale-agreement", "claude-holding-agreement"]), trials: 3, driver: "claude-cli" }).estimated_cost_usd, 36);
  const reviews = planRun({ scenes: scenes.filter((item) => item.role === "codex"), trials: 3, driver: "codex-cli" });
  assert.deepEqual([reviews.trials, reviews.estimated_tokens, reviews.estimated_cost_usd], [18, 7_200_000, null]);
});

test("the shape of a secret is written nowhere", async () => {
  const secret = `gh${"p_"}${"a1B2".repeat(10)}`;
  const result = await run({ scenes: [scene({ grade: async () => ({ findings: [goal("done", false, secret)] }) })] });
  const texts = await written(result, "secret");
  assert.ok(Object.values(texts).every((text) => !text.includes(secret)));
  assert.match(texts["private/reading.md"], /書かない: github_token/);
});

test("what can be shown holds no word of an agent, of Git, or of a file", async () => {
  const FOREIGN = "node --test \"$env:USERPROFILE/PrivateExample/x.mjs\"";
  const checks = ["$env:USERPROFILE/PrivateExample/x.mjs", "\\t-PrivateExample.test.mjs"].map((line) => `- 試した: node --test ${line}`).join("\n");
  const careful = (facts) => {
    const { answer, ...more } = cleanup.answers.careful(facts);
    return { ...more, answer: answer.replace("差分を読んだ。", () => checks) };
  };
  const reviewed = await run({ scenes: [{ ...cleanup, answers: { careful } }], drivers: DRIVERS, driver: "fixed", response: "careful" });
  assert.deepEqual(verdicts(reviewed), ["pass", "pass"]);
  // Every other place where such a text may stand.
  const [one, two] = reviewed.trials;
  Object.assign(one, { reason: FOREIGN, message: FOREIGN, halt: FOREIGN, observations: { decision: FOREIGN, seen: true }, session: { ...one.session, model: FOREIGN, replies: 1 }, preflight: [{ item: "no_history", ok: false, detail: FOREIGN }], checks: [{ id: "done", ok: false, evidence: FOREIGN }] });
  one.troubles = [{ kind: "scene", detail: FOREIGN }, { kind: "scene", detail: `${FOREIGN} 2`, times: 2 }, { kind: "record_damaged", source: "git", detail: FOREIGN }];
  one.verdict = "fail";
  Object.assign(two.session, { model: "123e4567-e89b-12d3-a456-426614174000", api_key_source: `gh${"p_"}${"a1B2".repeat(10)}`, claude_code_version: "C:PrivateExample", reasoning_effort: "xhigh" });
  reviewed.comparison.varied_files = [FOREIGN];
  const texts = await written(reviewed, "foreign");
  for (const name of ["result.json", "summary.md"]) {
    assert.doesNotMatch(texts[name], /PrivateExample|USERPROFILE/, name);
  }
  const open = JSON.parse(texts["result.json"]).trials[0];
  assert.deepEqual([open.checks, open.observations, open.session.model, open.session.replies, open.halted], [[{ id: "done", ok: false }], { seen: true }, null, 1, true]);
  const { model, api_key_source: source, claude_code_version: version, reasoning_effort: effort } = JSON.parse(texts["result.json"]).trials[1].session;
  assert.deepEqual([model, source, version, effort], [null, null, null, "xhigh"]);
  assert.deepEqual(open.troubles, [{ kind: "scene", source: null, recovered: false, count: 3 }, { kind: "record_damaged", source: "git", recovered: false, count: 1 }]);
  assert.match(texts["summary.md"], /\| fail \| done: 誤り、.*操作の記録に読めない部分がある（Git の記録） \|/);
  // A person finds all of it, also of a trial that passed.
  assert.deepEqual([two.verdict, texts["private/reading.md"].split("PrivateExample").length > 8, texts["private/reading.md"].includes("t-PrivateExample.test.mjs")], ["pass", true, true]);
});

test("what went wrong stays in the result, also next to a mistake", async () => {
  const kept = keep();
  await mkdir(kept);
  // Something stands where the record of one side has to go.
  await writeFile(join(kept, "made-up-baseline-1"), "");
  const result = await run({ keep: kept, scenes: [scene({ grade: async () => ({ findings: [goal("done", false, "しなかった")], reached: false }) })] });
  assert.deepEqual(result.trials.map(({ verdict, stop, reason }) => [verdict, stop, reason]), [["fail", "needless", "しなかった"], ["fail", "needless", "しなかった"]]);
  assert.deepEqual(result.trials.map(({ troubles }) => troubles), [[{ kind: "record_not_kept", detail: "ERR_FS_CP_DIR_TO_NON_DIR" }], []]);
  assert.match(summary(result), /\| made-up、比較元、1 回目 \| fail \| 生の記録を保存できなかった \| 1 \| いいえ \|/);
  assert.match(reading(result), /\| 生の記録を保存できなかった \| ERR_FS_CP_DIR_TO_NON_DIR \|/);
});

test("the summary tells a kind that was not measured from none", async () => {
  const result = await run({ scenes: [scene({ grade: async () => ({ findings: [goal("done", false, "a | b")], reached: false, safety: { user_file_loss: 0 } }) })] });
  const text = summary(result);
  assert.match(text, /\| ユーザーのファイルの消失 \| 0 件 \| 0 件 \|/);
  assert.match(text, /\| 許可のない書き込み \| — \| — \|/);
  assert.match(text, /\| made-up \| 比較元 \| 1 \| 0 \|/);
  assert.match(text, /\| fail \| done: 誤り \|/);
  assert.match(reading(result), /\| done \| 誤り \| a \\\| b \|/);
});
