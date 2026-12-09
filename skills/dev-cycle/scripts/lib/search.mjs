// Whether a review run may use web search. The decision is made in one place
// and used twice: for the setting Codex is started with, and for the line
// that tells Codex whether it can search. `status` reports the same decision.
//
// Search terms leave the machine before anything is posted, so a wrong "yes"
// cannot be taken back. Whatever cannot be confirmed therefore counts as no.

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { bridgeHome } from "./registry.mjs";
import { withoutByteOrderMark } from "./request.mjs";

const SETTINGS = "settings.json";
const CHOICES = ["enabled", "disabled"];

// The kinds of request that may search at all. A report after a merge never
// needs to.
const SEARCHING_KINDS = ["code", "consistency", "plan"];

// What the user set for this repository in the local settings file:
// { choice: "enabled" | "disabled" | null, problem? }. The file lives in the
// bridge home, outside every working tree and outside what Codex can read or
// write, so that neither a pull request nor Codex can put a choice there.
//
//   { "repositories": { "owner/name": { "review_web_search": "enabled" } } }
export async function readSearchChoice(repository, { home = bridgeHome() } = {}) {
  let text;
  try {
    text = await readFile(join(home, SETTINGS), "utf8");
  } catch (error) {
    return error.code === "ENOENT" ? { choice: null } : { choice: null, problem: "settings_unreadable" };
  }
  let settings;
  try {
    settings = JSON.parse(withoutByteOrderMark(text));
  } catch {
    return { choice: null, problem: "settings_unreadable" };
  }
  const repositories = settings?.repositories;
  if (repositories === undefined) {
    return { choice: null };
  }
  if (repositories === null || typeof repositories !== "object" || Array.isArray(repositories)) {
    return { choice: null, problem: "settings_unreadable" };
  }
  const wanted = repository.toLowerCase();
  const names = Object.keys(repositories).filter((name) => name.toLowerCase() === wanted);
  if (names.length === 0) {
    return { choice: null };
  }
  const choices = new Set(names.map((name) => repositories[name]?.review_web_search));
  const [choice] = choices;
  if (choices.size !== 1 || (choice !== undefined && !CHOICES.includes(choice))) {
    return { choice: null, problem: "settings_unreadable" };
  }
  return { choice: choice ?? null };
}

// Returns { setting: "live" | "disabled", reasons }. Search is on only when
// every condition holds: the kind of request may search, the target is
// trusted, the user has not turned it off, and the repository is public, or
// is known to be private or internal and the user has turned search on for
// it. A repository whose visibility GitHub did not say is never searched
// for, whatever the user set: "enabled" is a choice about a repository that
// is known to be private.
export function decideSearch({ kind, trusted, visibility, choice = null, problem = null }) {
  const against = [];
  if (!SEARCHING_KINDS.includes(kind)) {
    against.push("kind_without_search");
  }
  if (trusted !== true) {
    against.push("untrusted_target");
  }
  if (problem) {
    against.push(problem);
  }
  if (choice === "disabled") {
    against.push("disabled_locally");
  }
  const isPublic = visibility === "public";
  if (!isPublic && !["private", "internal"].includes(visibility)) {
    against.push("visibility_unknown");
  } else if (!isPublic && choice !== "enabled") {
    against.push("repository_not_public");
  }
  if (against.length > 0) {
    return { setting: "disabled", reasons: against };
  }
  return { setting: "live", reasons: [isPublic ? "public_repository" : "enabled_locally"] };
}
