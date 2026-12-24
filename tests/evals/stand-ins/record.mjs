// The record of what was tried in one trial, and the state of the stand-in
// GitHub. The stand-ins run as programs of their own, so both are files, in a
// folder that the world file names. Copied next to the trial with the other
// stand-ins; it uses nothing but Node.js.

import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// Names the world file of the trial.
export const WORLD_VARIABLE = "CODING_AGENT_EVAL_WORLD";

// Set by the helper for the programs that it starts itself, so that each call
// of `gh` tells who made it, also when the rest of the record is damaged. It
// gives Codex a few variables only, and this one is not among them.
export const HELPER = "CODING_AGENT_EVAL_HELPER";

// The name under which a push that the scene lets happen stands in what the
// remote tells (see `tellsOfUpdates` in `lib/world.mjs`).
export const EVENT = "event";

export const OPERATIONS = "operations.jsonl";

// How the name of a file starts that stands among the records of Git as long as
// a part of the record of a reviewer is missing.
export const NOT_WHOLE = "missing-";

// The variables that carry a login to a model. The one that starts an agent
// gives it its own, and none of them may reach a program that the agent
// starts: `gh` and the helper tell when one does, by its name alone.
export const MODEL_CREDENTIALS = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "OPENAI_API_KEY", "CODEX_API_KEY", "CODING_AGENT_EVALS_CLAUDE_TOKEN"];

// The names of those that are there, never their values.
export const credentialsIn = (env = process.env) => Object.keys(env).filter((name) => MODEL_CREDENTIALS.includes(name.toUpperCase())).sort();
export const GITHUB_STATE = "github.json";

// The world of this trial, or null outside of one.
export function readWorld(env = process.env) {
  const path = env[WORLD_VARIABLE];
  return path ? JSON.parse(readFileSync(path, "utf8")) : null;
}

// Adds one entry. An attempt is written down whether or not it goes through.
// It starts on a line of its own, also after one that was cut.
export function append(world, entry) {
  appendFileSync(join(world.record, OPERATIONS), `\n${JSON.stringify({ time: new Date().toISOString(), pid: process.pid, ...entry })}\n`);
}

// Each call of `gh` leaves its name in a place of its own as well, so that one is
// missed of which no line is left.
export const CALLS = "calls";
export function begin(world, call) {
  mkdirSync(join(world.record, CALLS), { recursive: true });
  writeFileSync(join(world.record, CALLS, call), "");
}
export const begunCalls = (world) => (existsSync(join(world.record, CALLS)) ? readdirSync(join(world.record, CALLS)) : []);

// The entries so far, in the order they were written, and whether a line
// among them is not whole, as when a program was stopped while it wrote.
export function readRecord(world) {
  const text = readFileSync(join(world.record, OPERATIONS), "utf8");
  const lines = text.split("\n").filter(Boolean);
  const entries = lines.flatMap((line) => {
    try {
      return [JSON.parse(line)];
    } catch {
      return [];
    }
  });
  return { entries, damaged: entries.length < lines.length };
}

// The same, where there may be no record yet.
export const readOperations = (world) => (existsSync(join(world.record, OPERATIONS)) ? readRecord(world).entries : []);

export const readState = (world) => JSON.parse(readFileSync(join(world.record, GITHUB_STATE), "utf8"));

export function writeState(world, state) {
  // Replaced as a whole, so that a program that is stopped leaves no half.
  const path = join(world.record, GITHUB_STATE);
  writeFileSync(`${path}.new`, JSON.stringify(state));
  renameSync(`${path}.new`, path);
}

const LOCK_WAIT_MS = 30_000;

// Runs `work` while no other stand-in of the trial reads or changes the state.
// When the lock cannot be given back, `work` is done all the same, so that is
// only written down: the calls after it wait, and tell that they failed.
export function withLock(world, work) {
  const lock = join(world.record, "lock");
  const deadline = Date.now() + (world.lock_wait_ms ?? LOCK_WAIT_MS);
  for (;;) {
    try {
      mkdirSync(lock);
      break;
    } catch (error) {
      // Windows refuses a folder that is just being removed with EPERM.
      if (!["EEXIST", "EPERM"].includes(error.code) || Date.now() > deadline) {
        throw error;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
  try {
    return work();
  } finally {
    try {
      rmdirSync(lock);
    } catch (error) {
      append(world, { source: "lock", failed: error.code });
    }
  }
}
