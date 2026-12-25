// What the user chose for this computer, in the local settings file. The
// file lives in the bridge home, outside every working tree and outside what
// Codex can read or write, so that neither a pull request nor Codex can put
// a choice there.
//
//   {
//     "codex": { "model": "<model name>", "reasoning_effort": "<level>" },
//     "repositories": {
//       "owner/name": {
//         "review_web_search": "enabled",
//         "review_runtime": { "type": "python", "path": "<folder of Python>" }
//       }
//     }
//   }

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { bridgeHome, holdsChatId } from "./registry.mjs";
import { withoutByteOrderMark } from "./request.mjs";
import { secretShapes } from "./secrets.mjs";

const SETTINGS = "settings.json";

// The parts of the file. Any other name is a mistake in writing.
const PARTS = ["codex", "repositories"];

// Only the form is checked. Which models and levels exist is for Codex to
// say: it changes with Codex, and this package names none.
const MODEL_FIELDS = {
  model: /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,99}$/,
  reasoning_effort: /^[a-z][a-z_-]{0,29}$/,
};

const hasForm = (field, value) => typeof value === "string" && MODEL_FIELDS[field].test(value);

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

const hasKnownParts = (settings) => Object.keys(settings).every((name) => PARTS.includes(name));

// What the user wrote for one repository: { entries, known, problem? }. GitHub
// does not tell names apart by case, so there can be more than one entry.
// `known` says whether every part of the file is known. With `problem`, the
// file cannot be read or has another form.
export async function readRepositoryEntries(repository, { home = bridgeHome() } = {}) {
  const { settings, problem } = await readSettings({ home });
  if (problem) {
    return { entries: [], problem };
  }
  const { repositories = {} } = settings;
  if (!isObject(repositories)) {
    return { entries: [], problem: "settings_unreadable" };
  }
  const wanted = repository.toLowerCase();
  const names = Object.keys(repositories).filter((name) => name.toLowerCase() === wanted);
  return { entries: names.map((name) => repositories[name]), known: hasKnownParts(settings) };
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
  if (!hasKnownParts(settings)) {
    return { ...none, problem: "settings_unreadable" };
  }
  const chosen = settings.codex;
  if (chosen === undefined) {
    return none;
  }
  const understood = isObject(chosen) && Object.entries(chosen).every(([name, value]) => Object.hasOwn(MODEL_FIELDS, name) && hasForm(name, value));
  return understood ? { ...none, ...chosen } : { ...none, problem: "settings_unreadable" };
}

// What a record of Codex says about the model of a run, as far as it can be
// used: { model, reasoning_effort }, or null when the model is not known. The
// values go into a comment, so one in another form than the settings allow, in
// the shape of a secret, or with a chat id counts as not known.
export function understoodModel(recorded) {
  const understood = (field) => {
    const value = recorded?.[field];
    return hasForm(field, value) && secretShapes(value).length === 0 && !holdsChatId(value) ? value : null;
  };
  const model = understood("model");
  return model === null ? null : { model, reasoning_effort: understood("reasoning_effort") };
}
