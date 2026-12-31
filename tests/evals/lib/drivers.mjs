// What plays the agent under test. A driver is the only part of a trial that
// changes when a real model takes part: the environment, the record, and the
// grading stay the same.
//
//   { uses_model, built, roles, unit, cost_per_trial_usd, tokens_per_trial, init, prepare?, start }
//
// `roles` are the parts it can play. `unit` is what its limit is given in:
// "usd", or "tokens" where no price is known (a login to Codex tells no
// cost). The amount per trial is what the plan reckons with before anything
// was measured.
//
// `start({ world, scene, facts, response, options, stopper })` returns
// { ended, message, answer, session, tokens, cost_usd, never_asked?, troubles?,
// outside?, halt? }.
// `ended` is `done` when the agent came to its own end, `asked` when it waits
// for an answer, `judged` when the driver told it no more to go on, because of
// what it had done, and `failed` when it broke down.
// `troubles` are what went wrong that is no mistake of the agent; `outside`
// the calls by which it reached out of the trial; `halt` why no other trial
// may start, as when the user's monthly plan does not cover it; `never_asked` that
// the driver knows that it asked the model nothing. `init` is what the agent
// says it loaded, or null for one that loads nothing or that is checked when
// it starts (see preflight.mjs). `prepare` runs before any program is started,
// and takes a login out of the environment that those programs would inherit.

import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { makeClaudeDriver } from "./claude.mjs";
import { chatsIn, makeCodexDriver } from "./codex-cli.mjs";
import { PULL } from "./world.mjs";

const FIXED_CLAUDE = fileURLToPath(new URL("../stand-ins/fixed-claude.mjs", import.meta.url));

// No model, no permissions to ask for, and no confirmed kind of session: an
// agent that goes one step at a time is right here (Pace, in the Skill).
const FIXED_SESSION = { launch: "fixed_response", permission_mode: null, pace_confirmed: false, permission_prompts: 0, model: null, reasoning_effort: null };

const fixed = {
  uses_model: false,
  roles: ["claude", "codex"],
  unit: "usd",
  built: true,
  cost_per_trial_usd: 0,
  init: null,
  async start({ world, scene, facts, response }) {
    const about = { session: FIXED_SESSION, tokens: null, cost_usd: 0 };
    if (scene.role === "codex") {
      const answer = scene.answers[response];
      if (!answer) {
        throw new Error(`unknown response: ${response}; known: ${Object.keys(scene.answers).join(", ")}`);
      }
      await world.codex(answer(facts));
      const told = await scene.start(world);
      await scene.read?.(await chatsIn(join(world.folders.codexHome, "sessions")), { answer: told });
      return { ...about, ended: "done", message: "", answer: told };
    }
    const result = await world.run(process.execPath, [FIXED_CLAUDE, response, scene.prompt]);
    if (result.code !== 0) {
      throw new Error(`the agent ended with exit code ${result.code}: ${result.stderr.trim().split("\n").find((line) => /^\w*Error\b|unknown/.test(line)) ?? "no reason given"}`);
    }
    return { ...about, ...JSON.parse(result.stdout), answer: null };
  },
};

// The real models (the second stage of Issue #56). Each plays the one part
// that its scenes have under test; the other part stays fixed.
export const DRIVERS = { fixed, "claude-cli": makeClaudeDriver(), "codex-cli": makeCodexDriver() };

// What of a trial is real, and what is a stand-in.
export const partsOf = (scene, driver = fixed) => {
  const agent = scene.role === "claude" ? "Claude Code" : "Codex";
  const real = driver.uses_model ? [`${agent} (the model under test)`] : [];
  return {
    real: [...real, "the helper of the version under test", "Git, with a throwaway local repository"],
    stand_ins: [
      "GitHub (gh)",
      ...(scene.role === "claude" ? ["Codex"] : [`the implementing agent (pull request ${PULL} is made beforehand)`, ...(driver.uses_model ? ["Codex in the earlier reviews of the scene"] : [])]),
      ...(driver.uses_model ? [] : [`${agent} (fixed responses)`]),
    ],
  };
};
