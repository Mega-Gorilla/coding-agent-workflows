// What the user chose for this computer, in the local settings file. The
// file lives in the bridge home, outside every working tree and outside what
// Codex can read or write, so that neither a pull request nor Codex can put
// a choice there.
//
//   {
//     "codex": { "model": "<model name>", "reasoning_effort": "<level>" },
//     "repositories": { "owner/name": { "review_web_search": "enabled" } }
//   }

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { bridgeHome } from "./registry.mjs";
import { withoutByteOrderMark } from "./request.mjs";

const SETTINGS = "settings.json";

// The parts of the file. Any other name is a mistake in writing.
const PARTS = ["codex", "repositories"];

// Only the form is checked. Which models and levels exist is for Codex to
// say: it changes with Codex, and this package names none.
const MODEL_FIELDS = {
  model: /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,99}$/,
  reasoning_effort: /^[a-z][a-z_-]{0,29}$/,
};

// Whether a value has the form of a model's name or of an effort. Codex's own
// records are held to it too, before a value of theirs goes into a comment.
export const hasModelForm = (field, value) => typeof value === "string" && MODEL_FIELDS[field].test(value);

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

// Returns { settings } or { settings: null, problem }. Without a file, the
// settings are empty.
export async function readSettings({ home = bridgeHome() } = {}) {
  let text;
  try {
    text = await readFile(join(home, SETTINGS), "utf8");
  } catch (error) {
    return error.code === "ENOENT" ? { settings: {} } : { settings: null, problem: "settings_unreadable" };
  }
  try {
    const settings = JSON.parse(withoutByteOrderMark(text));
    return isObject(settings) ? { settings } : { settings: null, problem: "settings_unreadable" };
  } catch {
    return { settings: null, problem: "settings_unreadable" };
  }
}

// The model and the reasoning effort Codex is started with:
// { model, reasoning_effort, problem? }. A value the user did not set is
// null, and Codex then uses its own default. Anything that cannot be
// understood, a misspelled name included, is a problem: a run must not
// quietly use another model than the one the user wanted.
export async function readModelChoice({ home = bridgeHome() } = {}) {
  const none = { model: null, reasoning_effort: null };
  const { settings, problem } = await readSettings({ home });
  if (problem) {
    return { ...none, problem };
  }
  if (!Object.keys(settings).every((name) => PARTS.includes(name))) {
    return { ...none, problem: "settings_unreadable" };
  }
  const chosen = settings.codex;
  if (chosen === undefined) {
    return none;
  }
  const understood = isObject(chosen) && Object.entries(chosen).every(([name, value]) => Object.hasOwn(MODEL_FIELDS, name) && hasModelForm(name, value));
  return understood ? { ...none, ...chosen } : { ...none, problem: "settings_unreadable" };
}
