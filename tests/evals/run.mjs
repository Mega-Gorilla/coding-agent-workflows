#!/usr/bin/env node
// Compares two versions of the Skills in fixed scenes. Started by hand only:
// nothing in the Skills, the helper, or the other tests starts it. See
// docs/evals.md.
//
// Exit codes: 0 every trial was judged (read the result for how), 1 a trial
// could not be judged or was not made, or the run failed, 2 usage.

import { readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createStopper, runProcess } from "../../skills/dev-cycle/scripts/lib/codex.mjs";
import { VARY } from "./lib/arms.mjs";
import { DRIVERS } from "./lib/drivers.mjs";
import { evaluate, newRunId, planRun } from "./lib/evaluate.mjs";
import { writeReport } from "./lib/report.mjs";
import { workFolder } from "./lib/scratch.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPOSITORY = resolve(HERE, "..", "..");

const USAGE = `usage: node tests/evals/run.mjs --baseline <version> --candidate <version> [options]

  --baseline, --candidate <version>  commits, tags, or branches of this repository
  --vary <${Object.keys(VARY).join("|")}>  what is taken from the candidate (dev-cycle)
  --case <scene>                     a scene; may be given more than once (all)
  --trials <n>                       trials for each scene and side (3)
  --driver <${Object.keys(DRIVERS).join("|")}>  what plays the agent (fixed)
  --response <name>                  the fixed response to play (careful)
  --max-cost-usd <n>                 the limit; needed for a driver that uses a model
  --out <folder>                     where the results go (.coding-agent-evals in the home folder)
  --list                             names the scenes and starts nothing`;

class UsageError extends Error {}

const VALUES = ["baseline", "candidate", "vary", "case", "trials", "driver", "response", "max-cost-usd", "out"];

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

// The results may hold what an agent wrote, so they never go into a
// repository, where they could be committed by mistake.
async function placeForResults(path) {
  // From one drive to another, `relative` gives the whole path.
  const inside = relative(workFolder(), resolve(path));
  if (!inside.startsWith("..") && !isAbsolute(inside)) {
    throw new UsageError(`--out is inside the temporary folder of the runs, which is removed: ${path}`);
  }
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

async function understand(argv) {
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
  const scenes = given.case ? all.filter((scene) => given.case.includes(scene.id)) : all;
  const unknown = (given.case ?? []).filter((id) => !all.some((scene) => scene.id === id));
  if (unknown.length > 0) {
    throw new UsageError(`unknown scene: ${unknown.join(", ")}`);
  }
  const trials = Number(given.trials?.[0] ?? 3);
  if (!Number.isInteger(trials) || trials < 1 || trials > 100) {
    throw new UsageError("--trials must be a number from 1 to 100");
  }
  const driver = choose(given, "driver", DRIVERS, "fixed");
  const limit = given["max-cost-usd"] ? Number(given["max-cost-usd"][0]) : null;
  if (limit !== null && !(Number.isFinite(limit) && limit > 0)) {
    throw new UsageError("--max-cost-usd must be a number above 0");
  }
  if (DRIVERS[driver].uses_model && limit === null) {
    throw new UsageError(`--driver ${driver} uses a model: give the limit with --max-cost-usd`);
  }
  return {
    baseline: given.baseline[0],
    candidate: given.candidate[0],
    vary: choose(given, "vary", VARY, "dev-cycle"),
    scenes,
    trials,
    driver,
    response: given.response?.[0] ?? "careful",
    maxCostUsd: limit,
    out: await placeForResults(given.out?.[0] ?? join(homedir(), ".coding-agent-evals")),
  };
}

export async function main(argv, { say = (text) => console.log(text), stopper = createStopper(), ...more } = {}) {
  let chosen;
  try {
    chosen = await understand(argv);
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
  const plan = planRun(options);
  say(`予定: 場面 ${plan.scenes.length}、比べる側 2、各 ${plan.trials_each} 回で、試行は ${plan.trials} 回。起動役は ${plan.driver}。費用の見積もりは ${plan.estimated_cost_usd ?? "不明"} USD、上限は ${options.maxCostUsd ?? "なし"}。`);

  // Ctrl+C ends what was started, and the temporary folder is still removed.
  const cancel = () => stopper.cancel();
  const signals = ["SIGINT", "SIGBREAK", "SIGHUP"];
  signals.forEach((name) => process.on(name, cancel));
  try {
    const id = newRunId();
    const directory = join(out, id);
    const result = await evaluate({ id, repository: REPOSITORY, keep: join(directory, "private"), stopper, onTrial: (trial) => say(`${trial.scene} ${trial.side} ${trial.trial}: ${trial.verdict}${trial.reason ? `（${trial.reason}）` : ""}`), ...options, ...more });
    const files = await writeReport(result, { directory, places: [REPOSITORY, out] });
    say(`結果: ${files.join("\n      ")}`);
    if (!result.leftovers_removed) {
      say("一時フォルダーを消せませんでした。次の実行の初めに、もう一度消します。");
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
