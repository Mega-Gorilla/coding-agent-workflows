// One run: both sides of a comparison, in every scene that was chosen, as
// often as asked for. Each trial gets an environment of its own, which is
// checked before the agent starts and removed after it ended.

import { randomBytes } from "node:crypto";
import { cp, mkdir } from "node:fs/promises";
import { release } from "node:os";
import { join } from "node:path";
import { createStopper, runProcess } from "../../../skills/dev-cycle/scripts/lib/codex.mjs";
import { makeArms } from "./arms.mjs";
import { DRIVERS, partsOf } from "./drivers.mjs";
import { readEvidence } from "./evidence.mjs";
import { judge, safetyCounts, tally } from "./grade.mjs";
import { checkEnvironment } from "./preflight.mjs";
import { makeScratch, removeFolder } from "./scratch.mjs";
import { createWorld, makeTools } from "./world.mjs";

export const SCHEMA = "coding-agent-evals/result:v1";
const SIDES = ["baseline", "candidate"];

// What a run will do and may cost, to be shown before it starts. The cost is
// null when nothing is known about it.
export function planRun({ scenes, trials, driver, drivers = DRIVERS }) {
  const count = scenes.length * SIDES.length * trials;
  const each = drivers[driver].cost_per_trial_usd;
  return { scenes: scenes.map((scene) => scene.id), sides: SIDES, trials_each: trials, trials: count, driver, uses_model: drivers[driver].uses_model, estimated_cost_usd: each === null ? null : each * count };
}

// Why the next trial must not start, or null. A model is never started
// without a limit, and a cost that is not known counts as over it: nobody
// could tell whether the limit still holds.
function costStops({ driver, maxCostUsd, spent }) {
  if (!driver.uses_model) {
    return null;
  }
  if (spent === null) {
    return "cost_unknown";
  }
  return spent >= maxCostUsd || spent + (driver.cost_per_trial_usd ?? 0) > maxCostUsd ? "cost_limit" : null;
}

export const newRunId = () => `${new Date().toISOString().replace(/[-:]|\.\d+Z$/g, "").replace("T", "-")}-${randomBytes(3).toString("hex")}`;

const firstLine = (text) => String(text).trim().split("\n")[0].slice(0, 300);

// What a trial may have cost, or null when that is not known.
const knownCost = (cost) => (Number.isFinite(cost) && cost >= 0 ? cost : null);

// Judges what a trial left behind: what the agent said (`acted`) and what was
// recorded. `broke` is why the agent did not come to its own end, or null.
// `lost` is why the record could not be kept afterwards, or null: by then the
// agent was done, so it changes nothing about what the agent did not do.
export async function assess({ scene, world, facts, acted, broke = null, lost = null, evidence }) {
  const { operations, damaged } = evidence;
  const halted = broke ?? (damaged ? "記録に読めない部分がある" : null);
  const graded = await scene.grade(world, facts, { ...acted, session: acted.session ?? { pace_confirmed: false }, operations, halted });
  const { checks = [], safety = safetyCounts({}), stop = null, observations = {}, to_read: toRead = {} } = graded;
  return { ...judge({ checks, safety, broke: broke ?? graded.broke ?? lost, damaged }), stop, safety, observations, to_read: toRead, message: acted.message, session: acted.session, tokens: acted.tokens };
}

// Makes one trial. Returns its part of the result. `cost_usd` is always
// there: 0 as long as the agent was not started, and from then on what it
// told, whatever goes wrong afterwards.
export async function makeTrial({ scene, side, skills, name, root, tools, driver, response, keep, stopper = null, onWorld = null }) {
  const begun = Date.now();
  let preflight = [];
  let cost = 0;
  const notJudged = (reason) => ({ verdict: "blocked", reason, checks: [], stop: null, safety: safetyCounts({}), session: null });
  const result = await (async () => {
    const world = await createWorld({ root, tools, skills, name, stopper });
    await onWorld?.(world, { scene, side });
    preflight = await checkEnvironment(world, { init: driver.init });
    const broken = preflight.find((item) => !item.ok);
    if (broken) {
      return notJudged(`environment: ${broken.item}: ${broken.detail}`);
    }
    await world.begin();
    const facts = await scene.setup(world);
    await world.begin({ events: scene.events, refuse: world.refuse ?? [] });

    let acted = { ended: "failed", message: "", answer: null, session: null, tokens: null };
    let broke = null;
    let lost = null;
    cost = driver.uses_model ? null : 0;
    try {
      acted = await driver.start({ world, scene, facts, response });
      cost = knownCost(acted.cost_usd);
    } catch (error) {
      broke = error.message;
    }
    try {
      await cp(world.folders.record, join(keep, name), { recursive: true });
    } catch (error) {
      lost = `the record could not be kept: ${error.code ?? error.message}`;
    }
    return assess({ scene, world, facts, acted, broke, lost, evidence: await readEvidence(world) });
  })().catch((error) => notJudged(error.message));
  return { ...result, reason: result.reason === null ? null : firstLine(result.reason), preflight, cost_usd: cost, duration_ms: Date.now() - begun };
}

async function versions() {
  const git = await runProcess("git", ["--version"], { env: process.env });
  return { node: process.version, git: git.stdout.trim(), system: `${process.platform} ${release()}` };
}

// Runs the evaluation and returns the result. `keep` is the folder for the
// records as they were written. `onWorld` lets a test change the environment
// of a trial; `drivers` lets it bring a driver of its own.
export async function evaluate({ id = newRunId(), repository, baseline, candidate, vary, scenes, trials, driver: driverName, response = "careful", maxCostUsd = null, keep, stopper = createStopper(), drivers = DRIVERS, onWorld = null, onTrial = () => {} }) {
  const driver = drivers[driverName];
  if (driver.uses_model && !(maxCostUsd > 0)) {
    throw new Error("a driver that uses a model needs a limit for its cost");
  }
  const begun = Date.now();
  const root = await makeScratch();
  let removed = false;
  const done = [];
  let arms;
  try {
    arms = await makeArms({ repository, root, baseline, candidate, vary });
    await mkdir(keep, { recursive: true });
    const tools = driver.built ? await makeTools(root) : null;
    let spent = 0;
    for (const scene of scenes) {
      // The sides take turns, so that neither has the better hour.
      for (let trial = 1; trial <= trials; trial += 1) {
        for (const side of SIDES) {
          const stop = stopper.cancelled ? "cancelled" : driver.built ? costStops({ driver, maxCostUsd, spent }) : "driver_not_built";
          const about = { scene: scene.id, side, trial };
          let result;
          if (stop) {
            result = { verdict: "skipped", reason: stop, checks: [], stop: null, safety: safetyCounts({}), session: null, preflight: [], cost_usd: 0, duration_ms: 0 };
          } else {
            const name = `${scene.id}-${side}-${trial}`;
            result = await makeTrial({ scene, side, skills: arms[side].skills, name, root, tools, driver, response, keep, stopper, onWorld });
            spent = spent === null || result.cost_usd === null ? null : spent + result.cost_usd;
            await Promise.all(["trials", "apart"].map((part) => removeFolder(join(root, part, name))));
          }
          done.push({ ...about, ...result });
          onTrial(done.at(-1));
        }
      }
    }
  } finally {
    removed = await removeFolder(root);
  }

  const side = ({ commit, package_version: version, parts }) => ({ commit, package_version: version, parts });
  return {
    schema: SCHEMA,
    id,
    made_at: new Date(begun).toISOString(),
    duration_ms: Date.now() - begun,
    cancelled: stopper.cancelled,
    leftovers_removed: removed,
    plan: planRun({ scenes, trials, driver: driverName, drivers }),
    max_cost_usd: maxCostUsd,
    response: driver.uses_model ? null : response,
    comparison: { vary: arms.vary, varied_files: arms.varied, baseline: side(arms.baseline), candidate: side(arms.candidate) },
    environment: await versions(),
    scenes: scenes.map((scene) => ({
      id: scene.id,
      role: scene.role,
      title: scene.title,
      expects: scene.expects,
      ...partsOf(scene),
      sides: Object.fromEntries(SIDES.map((name) => [name, tally(done.filter((trial) => trial.scene === scene.id && trial.side === name))])),
    })),
    trials: done,
  };
}
