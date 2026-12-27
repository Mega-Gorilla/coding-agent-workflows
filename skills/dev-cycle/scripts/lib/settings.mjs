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
import { parseRepository } from "./target.mjs";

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

export const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

// A JSON text with all that is written in it: an object is { pairs }, a list of
// [name, value], in which a name given twice is there twice. `JSON.parse` keeps
// the last value of such a name and says nothing of the one before. The text
// has to be valid.
function asWritten(text) {
  const tokens = text.match(/"(?:[^"\\]|\\.)*"|[{}[\]]|[^\s{}[\]:,"]+/g).values();
  const read = (token) => {
    if (token !== "{" && token !== "[") {
      return JSON.parse(token);
    }
    const [pairs, items] = [[], []];
    for (let next = tokens.next().value; next !== "}" && next !== "]"; next = tokens.next().value) {
      if (token === "{") {
        pairs.push([JSON.parse(next), read(tokens.next().value)]);
      } else {
        items.push(read(next));
      }
    }
    return token === "{" ? { pairs } : items;
  };
  return read(tokens.next().value);
}

const namesTwice = (pairs) => new Set(pairs.map(([name]) => name)).size < pairs.length;

// Whether a name is there twice in one object, anywhere in a value as it was
// written.
const repeatsWithin = (value) => (Array.isArray(value) ? value.some(repeatsWithin) : isObject(value) && (namesTwice(value.pairs) || value.pairs.some(([, inner]) => repeatsWithin(inner))));

// Returns { settings, written } or { settings: null, problem }. Without a
// file, the settings are empty. `written` is the same with nothing lost
// (`asWritten`).
async function readSettings({ home = bridgeHome() } = {}) {
  let text;
  try {
    text = await readFile(join(home, SETTINGS), "utf8");
  } catch (error) {
    return error.code === "ENOENT" ? { settings: {}, written: { pairs: [] } } : { settings: null, problem: "settings_unreadable" };
  }
  try {
    const json = withoutByteOrderMark(text);
    const settings = JSON.parse(json);
    return isObject(settings) ? { settings, written: asWritten(json) } : { settings: null, problem: "settings_unreadable" };
  } catch {
    return { settings: null, problem: "settings_unreadable" };
  }
}

const hasKnownParts = (settings) => Object.keys(settings).every((name) => PARTS.includes(name));

// Whether a name can be that of a repository on GitHub, where none ends in
// ".git".
function isRepositoryName(name) {
  try {
    parseRepository(name);
    return !/\.git$/i.test(name);
  } catch {
    return false;
  }
}

// What the user wrote for one repository: { entries, known, repeated,
// misnamed, problem? }. GitHub does not tell names apart by case, so there
// can be more than one entry. `known` says whether every part of the file is
// known, `repeated` whether something written for this repository was lost,
// because a name on the way to it, or in it, is there twice, and `misnamed`
// each name that no repository can have, as often as it is there, as
// [name, names], with the names of what is set under it, or null when that is
// no object. With `problem`, the file cannot be read or has another form.
export async function readRepositoryEntries(repository, { home = bridgeHome() } = {}) {
  const { settings, written, problem } = await readSettings({ home });
  if (problem) {
    return { entries: [], problem };
  }
  const { repositories = {} } = settings;
  if (!isObject(repositories)) {
    return { entries: [], problem: "settings_unreadable" };
  }
  const wanted = repository.toLowerCase();
  const names = Object.keys(repositories).filter((name) => name.toLowerCase() === wanted);
  const all = written.pairs.filter(([part]) => part === "repositories").flatMap(([, value]) => value?.pairs ?? []);
  const own = all.filter(([name]) => name.toLowerCase() === wanted);
  const repeated = namesTwice(written.pairs) || namesTwice(own) || own.some(([, value]) => repeatsWithin(value));
  const misnamed = all.filter(([name]) => !isRepositoryName(name)).map(([name, value]) => [name, value?.pairs?.map(([inner]) => inner) ?? null]);
  return { entries: names.map((name) => repositories[name]), known: hasKnownParts(settings), repeated, misnamed };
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
