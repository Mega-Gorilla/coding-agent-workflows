// What one review run is given to read: a checkout of the pull request at a
// fixed commit and, for a code review, the code diff cut into files. All of
// it is made by the helper, in a folder of its own, from the commits that
// GitHub names. Codex may read the folder and may not write to it. The
// working tree the implementer uses is never touched.
//
//   <root>/input/checkout    the repository at the head commit, with history
//   <root>/input/diff        the diff files (code review only)
//   <root>/input/gitconfig   an empty Git configuration for Codex to point at
//   <root>/work              the only folder Codex may write to

import { randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runProcess } from "./codex.mjs";
import { buildParts } from "./diff.mjs";

export class InputError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "InputError";
    this.code = code;
  }
}

const FETCH_TIMEOUT_MS = 10 * 60_000;
const GIT_TIMEOUT_MS = 5 * 60_000;
const SHA = /^[0-9a-f]{40}$/;

const firstLine = (text) => String(text).trim().split(/\r?\n/)[0].slice(0, 300);

// Fetches, checks out, and writes the diff files. `source` is where the
// commits are fetched from: the clone address of the repository the pull
// request is against. `mergeBase` is where GitHub starts the whole diff of
// the pull request; the diff starts there too, once Git confirms it is a
// merge base of the base tip and the head. Without it, the one Git gives is
// used. `previousSha` is the head of the latest earlier review, when there is
// one, and `previousMergeBase` the merge base that review names; a diff from
// that head is added when that commit can be had, comes before the head in
// its history, and the merge base is still the same. Otherwise the step since
// then would not make up the whole diff.
// Returns { root, input, checkout, work, gitConfig, mergeBase, full, since,
// previousSha, sinceUnavailable } where `full` and `since` are lists of diff
// files (`since` is null when there is no earlier version to compare with).
// `sinceUnavailable` says why an earlier version that was given is not
// compared with: `earlier_head_not_fetched`, `earlier_head_not_ancestor`,
// `earlier_head_unverified`, `earlier_scope_unknown` (the earlier review
// names no merge base), or `merge_base_changed`.
export async function prepareInput({ root, source, headSha, baseSha, mergeBase: expectedMergeBase = null, previousSha = null, previousMergeBase = null, withDiff, token = randomBytes(8).toString("hex"), env = process.env, run = runProcess }) {
  for (const sha of [headSha, baseSha, ...(previousSha === null ? [] : [previousSha]), ...(expectedMergeBase === null ? [] : [expectedMergeBase])]) {
    if (!SHA.test(sha)) {
      throw new InputError("invalid_commit", "a commit must be named by its complete SHA");
    }
  }
  if (typeof source !== "string" || source === "" || source.startsWith("-")) {
    throw new InputError("invalid_source", "the address to fetch from is not usable");
  }
  const input = join(root, "input");
  const checkout = join(input, "checkout");
  const diffDirectory = join(input, "diff");
  const noHooks = join(input, "no-hooks");
  const gitConfig = join(input, "gitconfig");
  const work = join(root, "work");
  await Promise.all([mkdir(checkout, { recursive: true }), mkdir(noHooks, { recursive: true }), mkdir(work, { recursive: true })]);
  await writeFile(gitConfig, "");

  // Git runs with the user's configuration only for the fetch, which needs
  // their credentials and network settings. Everything that touches the
  // fetched content runs with an empty configuration, so that no filter,
  // hook, or alias of the user is applied to files a pull request controls.
  const quiet = { GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never", GIT_ASKPASS: "echo", SSH_ASKPASS: "echo", GIT_LFS_SKIP_SMUDGE: "1" };
  const isolated = { ...env, ...quiet, GIT_CONFIG_GLOBAL: gitConfig, GIT_CONFIG_NOSYSTEM: "1" };
  const git = async (args, { environment = isolated, timeoutMs = GIT_TIMEOUT_MS } = {}) => {
    const result = await run("git", ["-C", checkout, ...args], { env: environment, timeoutMs });
    if (result.cancelled) {
      throw new InputError("cancelled", "git was stopped because the run was cancelled");
    }
    if (result.code === null && !result.signal && !result.timed_out) {
      throw new InputError("git_not_found", `git could not be started: ${firstLine(result.stderr)}`);
    }
    return result;
  };
  const must = async (what, args, options) => {
    const result = await git(args, options);
    if (result.timed_out || result.code !== 0) {
      throw new InputError(what, result.timed_out ? "git was stopped for taking too long" : firstLine(result.stderr) || `git ended with code ${result.code}`);
    }
    return result.stdout;
  };
  const fetch = (shas) =>
    git(
      ["-c", `core.hooksPath=${noHooks}`, "-c", "credential.helper=!gh auth git-credential", "fetch", "--quiet", "--no-tags", "--no-recurse-submodules", source, ...shas],
      { environment: { ...env, ...quiet }, timeoutMs: FETCH_TIMEOUT_MS },
    );
  const has = async (sha) => (await git(["cat-file", "-e", `${sha}^{commit}`])).code === 0;

  await must("checkout_failed", ["init", "--quiet", "--template="]);
  const fetched = await fetch([headSha, baseSha]);
  if (fetched.timed_out || fetched.code !== 0 || !(await has(headSha)) || !(await has(baseSha))) {
    throw new InputError("fetch_failed", fetched.timed_out ? "the fetch was stopped for taking too long" : firstLine(fetched.stderr) || "the commits could not be fetched");
  }
  let previous = previousSha !== null && previousSha !== headSha ? previousSha : null;
  let sinceUnavailable = null;
  if (previous !== null && !(await has(previous))) {
    // An earlier head can be gone after the branch was rewritten. The review
    // then reads the whole diff instead.
    await fetch([previous]);
    if (!(await has(previous))) {
      previous = null;
      sinceUnavailable = "earlier_head_not_fetched";
    }
  }
  if (previous !== null) {
    // After a rewrite, the earlier head is not in the history of this one. A
    // diff between them would show what the rewrite brought in, not what was
    // changed since that review, so the whole diff is read instead. Git says
    // "no" with the code 1; any other end, or none in time, tells nothing,
    // and the whole diff is read then too, without calling it a rewrite.
    const ancestry = await git(["merge-base", "--is-ancestor", previous, headSha]);
    if (ancestry.timed_out || ancestry.code !== 0) {
      previous = null;
      sinceUnavailable = !ancestry.timed_out && ancestry.code === 1 ? "earlier_head_not_ancestor" : "earlier_head_unverified";
    }
  }
  await must("checkout_failed", ["-c", "core.autocrlf=false", "-c", "core.longpaths=true", "-c", "core.symlinks=false", "-c", "advice.detachedHead=false", "checkout", "--quiet", "--detach", headSha]);

  const prepared = { root, input, checkout, work, gitConfig, mergeBase: null, full: null, since: null, previousSha: previous, sinceUnavailable };
  if (!withDiff) {
    return prepared;
  }
  // After criss-cross merges there can be more than one merge base, and Git
  // and GitHub need not pick the same. The diff starts where GitHub starts
  // it, because that is the merge base `status` compares with.
  const mergeBases = (await must("no_merge_base", ["merge-base", "--all", baseSha, headSha])).split("\n").map((line) => line.trim()).filter(Boolean);
  if (mergeBases.length === 0 || !mergeBases.every((sha) => SHA.test(sha))) {
    throw new InputError("no_merge_base", "the base branch and the head have no common commit");
  }
  const mergeBase = expectedMergeBase ?? mergeBases[0];
  if (!mergeBases.includes(mergeBase)) {
    throw new InputError("merge_base_mismatch", `GitHub starts the diff at ${mergeBase}, which Git does not find to be a merge base of the base branch and the head`);
  }
  if (previous !== null && previousMergeBase !== mergeBase) {
    previous = null;
    prepared.previousSha = null;
    prepared.sinceUnavailable = previousMergeBase === null ? "earlier_scope_unknown" : "merge_base_changed";
  }
  // Git ending normally is what says the diff is whole: a diff that was cut
  // short comes with a failure.
  const diff = (from) => must("diff_failed", ["-c", "core.quotepath=false", "diff", "--no-color", "--no-ext-diff", "--no-textconv", "-M", from, headSha]);
  await mkdir(diffDirectory, { recursive: true });
  const write = async (name, from) => {
    const parts = buildParts({ name, token, from, head: headSha, text: await diff(from) }).map((part) => ({ ...part, path: join(diffDirectory, part.file) }));
    for (const part of parts) {
      await writeFile(part.path, part.text);
    }
    return parts;
  };
  prepared.mergeBase = mergeBase;
  prepared.full = await write("full", mergeBase);
  prepared.since = previous === null ? null : await write("since", previous);
  return prepared;
}

// Whether the files given to Codex are still what the helper wrote. They are
// outside what Codex may write, so a change means the limits did not hold.
export async function inputIntact(prepared) {
  try {
    if ((await readFile(prepared.gitConfig, "utf8")) !== "") {
      return false;
    }
    for (const part of [...(prepared.full ?? []), ...(prepared.since ?? [])]) {
      if ((await readFile(part.path, "utf8")) !== part.text) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}
