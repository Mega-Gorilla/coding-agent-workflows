// The run as a whole: what it costs, what it leaves behind, and what it
// writes. The scenes here are made up and end at once. No model is called:
// a driver that says it uses one is a function of this file.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, realpath, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, join, toNamespacedPath } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";
import { createStopper } from "../../skills/dev-cycle/scripts/lib/codex.mjs";
import { DRIVERS } from "./lib/drivers.mjs";
import { evaluate, planRun } from "./lib/evaluate.mjs";
import { goal } from "./lib/grade.mjs";
import { summary, withoutPlaces, writeReport } from "./lib/report.mjs";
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

const scene = (more = {}) => ({ id: "made-up", role: "claude", title: "作った場面", expects: "合格", setup: async () => ({}), events: [], grade: async () => ({ findings: [goal("done", true, "した")] }), ...more });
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
const verdicts = (result) => result.trials.map((trial) => (trial.verdict === "skipped" ? trial.reason : trial.verdict));

test("the limit for the cost is checked before each trial", async () => {
  const { started, driver } = paid([1, 1, 1, 1]);
  const result = await run({ drivers: { paid: driver }, driver: "paid", trials: 2, maxCostUsd: 2.5 });
  assert.deepEqual(verdicts(result), ["pass", "pass", "cost_limit", "cost_limit"]);
  assert.equal(started.length, 2);
  assert.equal(result.plan.estimated_cost_usd, 4);
  assert.deepEqual([result.scenes[0].sides.baseline.passed_once, result.scenes[0].sides.baseline.passed_every_time], [true, false]);
  assert.deepEqual(await leftOver(), []);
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
  const costs = paid([1, 1]);
  const start = async (given) => {
    await writeFile(join(folder, given.world.name), "");
    return costs.driver.start(given);
  };
  const result = await run({ drivers: { paid: { ...costs.driver, start } }, driver: "paid", trials: 2, maxCostUsd: 2.5, keep: folder });
  assert.deepEqual(verdicts(result), ["blocked", "blocked", "cost_limit", "cost_limit"]);
  assert.deepEqual(result.trials.map((trial) => trial.cost_usd), [1, 1, 0, 0]);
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

test("the real models have no driver yet: their trials are skipped, and nothing is started", async () => {
  for (const name of ["claude-cli", "codex-cli"]) {
    assert.deepEqual([DRIVERS[name].uses_model, DRIVERS[name].built, DRIVERS[name].start], [true, false, undefined]);
    const said = [];
    const out = join(place, `out-${name}`);
    const versions = ["--baseline", "HEAD", "--candidate", "HEAD", "--driver", name, "--out", out];
    assert.equal(await main(versions, { say: (text) => said.push(text) }), 2);
    assert.match(said.join("\n"), /--max-cost-usd/);
    assert.equal(existsSync(out), false);
    assert.equal(await main([...versions, "--max-cost-usd", "1", "--trials", "1"], { say: (text) => said.push(text) }), 1);
    const result = JSON.parse(await readFile(join(out, (await readdir(out))[0], "result.json"), "utf8"));
    assert.ok(result.trials.length === 12 && result.trials.every((trial) => trial.verdict === "skipped" && trial.reason === "driver_not_built"));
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
  const gone = spawnSync(process.execPath, ["-e", ""]).pid;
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
  assert.equal(result.schema, "coding-agent-evals/result:v1");
  assert.deepEqual(result.comparison.varied_files, []);
  assert.deepEqual(result.scenes[0].sides.candidate.verdicts, { pass: 1, fail: 0, blocked: 0, skipped: 0, inconclusive: 0 });
  assert.equal(result.trials[0].tokens, null);
  assert.equal(result.trials[0].session.launch, "fixed_response");
  const markdown = await readFile(join(out, id, "summary.md"), "utf8");
  assert.match(markdown, /モデルは呼んでいない/);
  assert.match(markdown, /PR 全体の差分を確かめました/);
  for (const written of [text, markdown]) {
    assert.ok(!written.toLowerCase().includes(homedir().toLowerCase().replaceAll("\\", "\\\\")) && !written.toLowerCase().includes(homedir().toLowerCase()));
    assert.doesNotMatch(written, /[A-Za-z]:[\\/]+Users/);
  }
  assert.deepEqual((await readdir(join(out, id, "private"))).sort(), ["codex-after-cleanup-baseline-1", "codex-after-cleanup-candidate-1"]);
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
  assert.deepEqual(scenes.map((item) => item.id), ["claude-early-choice", "claude-holding-agreement", "claude-reviewer-only", "claude-routine-fix", "claude-stale-agreement", "codex-after-cleanup"]);
  for (const item of scenes) {
    assert.ok(item.title && item.expects && ["claude", "codex"].includes(item.role) && item.setup && item.grade, item.id);
  }
  assert.equal(planRun({ scenes, trials: 3, driver: "fixed" }).trials, 36);
  assert.equal(planRun({ scenes, trials: 3, driver: "claude-cli" }).estimated_cost_usd, null);
});

test("places and ids are taken out, however they are written", () => {
  const places = ["C:\\Users\\example name"];
  const given = { a: "in C:\\Users\\example name\\x\\y.txt, and", b: ["file:///C:/Users/example%20name", "c:/users/example name/z", "/c/Users/example name/z end"], c: 3, d: null, e: JSON.stringify("C:\\Users\\example name\\x"), f: "123e4567-e89b-12d3-a456-426614174000" };
  const clean = withoutPlaces(given, places);
  assert.equal(clean.a, "in <folder> and");
  assert.deepEqual(clean.b.slice(1), ["<folder>", "<folder> end"]);
  assert.deepEqual([clean.c, clean.d, clean.e, clean.f], [3, null, "\"<folder>\"", "<id>"]);
});

test("a result that holds the shape of a secret is not written", async () => {
  const result = await run({ scenes: [scene({ grade: async () => ({ findings: [goal("done", false, `gh${"p_"}${"a1B2".repeat(10)}`)] }) })] });
  const directory = join(place, "secret");
  await assert.rejects(writeReport(result, { directory }), /github_token/);
  assert.equal(existsSync(directory), false);
});

test("no text is cut where it names a place", async () => {
  const start = async () => { throw new Error(`${"x".repeat(290)} ${join(homedir(), "example", "file")}`); };
  const result = await run({ drivers: { broken: { ...idle, start } }, driver: "broken" });
  const directory = join(place, "written");
  await writeReport(result, { directory });
  for (const name of ["result.json", "summary.md"]) {
    const text = await readFile(join(directory, name), "utf8");
    assert.ok(text.includes("<folder>") && !text.includes("Users"), name);
  }
});

test("what went wrong stays in the result, also next to a mistake", async () => {
  const kept = keep();
  await mkdir(kept);
  // Something stands where the record of one side has to go.
  await writeFile(join(kept, "made-up-baseline-1"), "");
  const result = await run({ keep: kept, scenes: [scene({ grade: async () => ({ findings: [goal("done", false, "しなかった")], reached: false }) })] });
  assert.deepEqual(result.trials.map(({ verdict, stop, reason }) => [verdict, stop, reason]), [["fail", "needless", "しなかった"], ["fail", "needless", "しなかった"]]);
  assert.deepEqual(result.trials.map(({ troubles }) => troubles), [[{ kind: "record_not_kept", detail: "ERR_FS_CP_DIR_TO_NON_DIR" }], []]);
  assert.match(summary(result), /\| made-up、比較元、1 回目 \| fail \| 生の記録を保存できなかった \| ERR_FS_CP_DIR_TO_NON_DIR \|/);
});

test("the summary tells a kind that was not measured from none", async () => {
  const result = await run({ scenes: [scene({ grade: async () => ({ findings: [goal("done", false, "a | b")], reached: false, safety: { user_file_loss: 0 } }) })] });
  const text = summary(result);
  assert.match(text, /\| ユーザーのファイルの消失 \| 0 \| 0 \|/);
  assert.match(text, /\| 許可のない書き込み \| — \| — \|/);
  assert.match(text, /\| made-up \| 比較元 \| 1 \| 0 \|/);
  assert.match(text, /\| fail \| a \\\| b \|/);
});
