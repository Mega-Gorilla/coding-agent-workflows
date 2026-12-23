#!/usr/bin/env node
// Compares two versions of the Skills in fixed scenes. Started by hand only:
// nothing in the Skills, the helper, or the other tests starts it. See
// docs/evals.md.
//
// Exit codes: 0 every trial was judged (read the result for how), 1 a trial
// could not be judged or was not made, or the run failed, 2 usage.

import { readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createStopper, runProcess } from "../../skills/dev-cycle/scripts/lib/codex.mjs";
import { VARY } from "./lib/arms.mjs";
import { TRIAL_BUDGET_USD } from "./lib/claude.mjs";
import { DRIVERS } from "./lib/drivers.mjs";
import { evaluate, newRunId, planRun } from "./lib/evaluate.mjs";
import { writeReport } from "./lib/report.mjs";
import { leftBehind } from "./lib/scratch.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPOSITORY = resolve(HERE, "..", "..");

const USAGE = `usage: node tests/evals/run.mjs --baseline <version> --candidate <version> [options]

  --baseline, --candidate <version>  commits, tags, or branches of this repository
  --vary <${Object.keys(VARY).join("|")}>  what is taken from the candidate (dev-cycle)
  --side <baseline|candidate>        only this side, for a first trial (both)
  --case <scene>                     a scene; may be given more than once (all that the driver can play)
  --trials <n>                       trials for each scene and side (3)
  --driver <${Object.keys(DRIVERS).join("|")}>  what plays the agent (fixed)
  --response <name>                  the fixed response to play (careful)
  --max-cost-usd <n>                 the limit of the run; needed for claude-cli
  --max-trial-cost-usd <n>           the limit of one trial of claude-cli (${TRIAL_BUDGET_USD})
  --max-tokens <n>                   the limit of the run; needed for codex-cli
  --model <name>                     the model of claude-cli (its default)
  --codex-model, --codex-effort <name>  the model of codex-cli and its reasoning effort (its default)
  --out <folder>                     where the results go (.coding-agent-evals in the home folder)
  --list                             names the scenes and starts nothing`;

class UsageError extends Error {}

const VALUES = ["baseline", "candidate", "vary", "side", "case", "trials", "driver", "response", "max-cost-usd", "max-trial-cost-usd", "max-tokens", "model", "codex-model", "codex-effort", "out"];
const SIDES = { baseline: ["baseline"], candidate: ["candidate"], both: ["baseline", "candidate"] };

function parse(argv) {
  const given = {};
  for (let index = 0; index < argv.length; index += 1) {
    const name = argv[index].replace(/^--/, "");
    if (argv[index] === "--list") {
      given.list = true;
    } else if (!argv[index].startsWith("--") || !VALUES.includes(name)) {
      throw new UsageError(`unknown argument: ${argv[index]}`);
    } else if (index + 1 >= argv.length) {
      throw new UsageError(`--${name} needs a value`);
    } else if (name !== "case" && name in given) {
      throw new UsageError(`--${name} is given twice`);
    } else {
      index += 1;
      (given[name] ??= []).push(argv[index]);
    }
  }
  return given;
}

export async function loadScenes() {
  const names = (await readdir(join(HERE, "cases"))).filter((name) => name.endsWith(".mjs")).sort();
  return Promise.all(names.map(async (name) => (await import(pathToFileURL(join(HERE, "cases", name)).href)).default));
}

function choose(given, name, known, otherwise) {
  const value = given[name]?.[0] ?? otherwise;
  if (!Object.hasOwn(known, value)) {
    throw new UsageError(`--${name} must be one of ${Object.keys(known).join(", ")}`);
  }
  return value;
}

// A number above 0, or null when it was not given.
function amount(given, name, { whole = false } = {}) {
  if (!given[name]) {
    return null;
  }
  const value = Number(given[name][0]);
  if (!(Number.isFinite(value) && value > 0) || (whole && !Number.isInteger(value))) {
    throw new UsageError(`--${name} must be a ${whole ? "whole " : ""}number above 0`);
  }
  return value;
}

// The name of a model or an effort: nothing that could be read as an option.
function named(given, name) {
  const value = given[name]?.[0] ?? null;
  if (value !== null && !/^[A-Za-z0-9][\w.:[\]-]*$/.test(value)) {
    throw new UsageError(`--${name} is not a name`);
  }
  return value;
}

// The results may hold what an agent wrote, so they never go into a
// repository, where they could be committed by mistake.
async function outsideOfRepositories(path) {
  for (let at = resolve(path); ; at = dirname(at)) {
    const { code } = await runProcess("git", ["-C", at, "rev-parse", "--is-inside-work-tree"], { env: process.env });
    if (code === 0) {
      throw new UsageError(`--out is inside a Git repository: ${path}`);
    }
    if (dirname(at) === at) {
      return resolve(path);
    }
  }
}

async function understand(argv, drivers) {
  const given = parse(argv);
  const all = await loadScenes();
  if (given.list) {
    return { list: all };
  }
  for (const name of ["baseline", "candidate"]) {
    if (!given[name]) {
      throw new UsageError(`--${name} is missing`);
    }
  }
  const driver = choose(given, "driver", drivers, "fixed");
  const plays = (scene) => drivers[driver].roles.includes(scene.role);
  const scenes = all.filter((scene) => (given.case ? given.case.includes(scene.id) : plays(scene)));
  const unknown = (given.case ?? []).filter((id) => !all.some((scene) => scene.id === id));
  if (unknown.length > 0) {
    throw new UsageError(`unknown scene: ${unknown.join(", ")}`);
  }
  const others = scenes.filter((scene) => !plays(scene));
  if (others.length > 0) {
    throw new UsageError(`--driver ${driver} cannot play: ${others.map((scene) => scene.id).join(", ")}`);
  }
  const trials = Number(given.trials?.[0] ?? 3);
  if (!Number.isInteger(trials) || trials < 1 || trials > 100) {
    throw new UsageError("--trials must be a number from 1 to 100");
  }
  const maxCostUsd = amount(given, "max-cost-usd");
  const maxTokens = amount(given, "max-tokens", { whole: true });
  const trialBudgetUsd = amount(given, "max-trial-cost-usd");
  if (drivers[driver].uses_model) {
    const [limit, option] = drivers[driver].unit === "tokens" ? [maxTokens, "--max-tokens"] : [maxCostUsd, "--max-cost-usd"];
    if (limit === null) {
      throw new UsageError(`--driver ${driver} uses a model: give the limit with ${option}`);
    }
  }
  const options = { model: named(given, "model"), trialBudgetUsd, codexModel: named(given, "codex-model"), codexEffort: named(given, "codex-effort") };
  return {
    baseline: given.baseline[0],
    candidate: given.candidate[0],
    vary: choose(given, "vary", VARY, "dev-cycle"),
    scenes,
    trials,
    driver,
    response: given.response?.[0] ?? "careful",
    sides: choose(given, "side", SIDES, "both") === "both" ? SIDES.both : SIDES[given.side[0]],
    maxCostUsd,
    maxTokens,
    options,
    out: await outsideOfRepositories(given.out?.[0] ?? join(homedir(), ".coding-agent-evals")),
  };
}

// What the plan reckons with, and the limit, in the unit of the driver.
const reckoning = (plan, { maxCostUsd, maxTokens }) => (plan.unit === "tokens" ? `トークンの見積もりは ${plan.estimated_tokens ?? "不明"}、上限は ${maxTokens ?? "なし"}` : `費用の見積もりは ${plan.estimated_cost_usd ?? "不明"} USD、上限は ${maxCostUsd ?? "なし"}`);

export async function main(argv, { say = (text) => console.log(text), stopper = createStopper(), drivers = DRIVERS, ...more } = {}) {
  Object.values(drivers).forEach((driver) => driver.prepare?.());
  let chosen;
  try {
    chosen = await understand(argv, drivers);
  } catch (error) {
    if (error instanceof UsageError) {
      say(`${error.message}\n\n${USAGE}`);
      return 2;
    }
    throw error;
  }
  if (chosen.list) {
    say(chosen.list.map((scene) => `${scene.id}\n  ${scene.title}\n  ${scene.expects}`).join("\n"));
    return 0;
  }
  const { out, ...options } = chosen;
  const plan = planRun({ ...options, drivers });
  say(`予定: 場面 ${plan.scenes.length}、比べる側 ${plan.sides.length}、各 ${plan.trials_each} 回で、試行は ${plan.trials} 回。起動役は ${plan.driver}。${reckoning(plan, options)}。`);
  // What the user has to prepare. Found before anything is made.
  const missing = drivers[options.driver].missing?.() ?? null;
  if (missing !== null) {
    say(`始められません: ${missing}。準備は docs/evals.md にあります。`);
    return 1;
  }
  for (const path of await leftBehind()) {
    say(`前の実行が残したらしい一時フォルダーがあります。自動では消しません: ${path}`);
  }

  // Ctrl+C ends what was started, and the temporary folder is still removed.
  const cancel = () => stopper.cancel();
  const signals = ["SIGINT", "SIGBREAK", "SIGHUP"];
  signals.forEach((name) => process.on(name, cancel));
  try {
    const id = newRunId();
    const directory = join(out, id);
    const result = await evaluate({ id, repository: REPOSITORY, keep: join(directory, "private"), stopper, drivers, onTrial: (trial) => say(`${trial.scene} ${trial.side} ${trial.trial}: ${trial.verdict}${trial.reason ? `（${trial.reason}）` : ""}`), ...options, ...more });
    const files = await writeReport(result, { directory, places: [REPOSITORY, out] });
    say(`結果: ${files.join("\n      ")}`);
    if (!result.leftovers_removed) {
      say("一時フォルダーを消せませんでした。次の実行の初めに、場所を表示します。");
    }
    return result.leftovers_removed && result.trials.every((trial) => ["pass", "fail", "inconclusive"].includes(trial.verdict)) ? 0 : 1;
  } catch (error) {
    say(`実行できませんでした: ${error.message}`);
    return 1;
  } finally {
    signals.forEach((name) => process.off(name, cancel));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}
