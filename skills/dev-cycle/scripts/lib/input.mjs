// What one review run is given to read: a checkout of the pull request at a
// fixed commit and, for a code review, the code diff cut into files. All of
// it is made by the helper, in a folder of its own, from the commits that
// GitHub names, and what became of an Issue after a rework, from what the
// helper read there. Codex may read the folder and may not write to it. The
// working tree the implementer uses is never touched.
//
//   <root>/input/checkout    the repository at the head commit, with history
//   <root>/input/diff        the diff files (code review only)
//   <root>/input/issue       the files about a changed Issue, when a request names one
//   <root>/input/gitconfig   an empty Git configuration for Codex to point at
//   <root>/work              the only folder Codex may write to

import { randomBytes } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runProcess } from "./codex.mjs";
import { buildParts } from "./diff.mjs";
import { changesNotText, imageRecords, isImage, isText, mayBeImage, parseChanges, readBlobs, removals, sameContent, shownPath } from "./images.mjs";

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
// How many paths a failure names.
const NAMED_PATHS = 10;

const firstLine = (text) => String(text).trim().split(/\r?\n/)[0].slice(0, 300);

// Fetches, checks out, and writes the diff files. `source` is where the
// commits are fetched from: the clone address of the repository the pull
// request is against. `mergeBase` is where GitHub starts the whole diff of
// the pull request; the diff starts there too, once Git confirms it is a
// merge base of the base tip and the head. Without it, the one Git gives is
// used. A code review always gets the entire diff, including after cleanup.
// `issue` is { from, head, text(compare) }: what the files about a changed
// Issue hold, with the versions they are between.
export async function prepareInput({ root, source, headSha, baseSha, mergeBase: expectedMergeBase = null, withDiff, issue = null, token = randomBytes(8).toString("hex"), env = process.env, run = runProcess }) {
  for (const sha of [headSha, baseSha, ...(expectedMergeBase === null ? [] : [expectedMergeBase])]) {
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
  const git = async (args, { environment = isolated, timeoutMs = GIT_TIMEOUT_MS, rawStdout = false, input: stdin = "" } = {}) => {
    const result = await run("git", ["-C", checkout, ...args], { env: environment, timeoutMs, rawStdout, input: stdin });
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
  await must("checkout_failed", ["-c", "core.autocrlf=false", "-c", "core.longpaths=true", "-c", "core.symlinks=false", "-c", "advice.detachedHead=false", "checkout", "--quiet", "--detach", headSha]);

  const prepared = { root, input, checkout, work, gitConfig, mergeBase: null, images: 0, full: null, issue: null };
  if (issue !== null) {
    // Every line of a text that changed, marked "-", "+" or " ". Git makes no
    // output when nothing changed.
    const blob = async (body) => (await must("diff_failed", ["hash-object", "-w", "--stdin"], { input: `${body}\n` })).trim();
    const compareText = async (before, after) => {
      const [from, to] = [await blob(before), await blob(after)];
      const shown = await must("diff_failed", ["diff", "--text", "--no-color", "--no-ext-diff", "--no-textconv", "--unified=1000000", from, to]);
      const lines = shown.replace(/\n$/, "").split("\n");
      return from === to ? after.split("\n").map((line) => ` ${line}`) : lines.slice(lines.findIndex((line) => line.startsWith("@@ ")) + 1);
    };
    const directory = join(input, "issue");
    await mkdir(directory);
    prepared.issue = buildParts({ name: "issue", token, from: issue.from, head: issue.head, text: await issue.text(compareText) }).map((part) => ({ ...part, path: join(directory, part.file) }));
    for (const part of prepared.issue) {
      await writeFile(part.path, part.text);
    }
  }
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
  const understood = (value) => {
    if (value === null) {
      throw new InputError("diff_failed", "git gave something that is not understood");
    }
    return value;
  };
  // The attributes of the pull request must not decide what is compared with
  // what: `-diff` changes which files Git takes for renamed. This file comes
  // before every `.gitattributes`.
  await mkdir(join(checkout, ".git", "info"), { recursive: true });
  await writeFile(join(checkout, ".git", "info", "attributes"), "* !diff\n");
  // The whole diff as bytes, its changes, and those of them that are not text.
  // Override -diff and submodule ignore settings from the PR itself.
  const compare = async (from, to, renames = "-M") => {
    const how = ["--ignore-submodules=none", renames, from, to];
    const changes = understood(parseChanges(await must("diff_failed", ["diff", "--raw", "-z", "--no-abbrev", ...how], { rawStdout: true })));
    const bytes = await must("diff_failed", ["-c", "core.quotepath=false", "diff", "--text", "--no-color", "--no-ext-diff", "--no-textconv", ...how], { rawStdout: true });
    return { bytes, changes, notText: understood(changesNotText(bytes, changes)) };
  };
  // Reject data we cannot deliver as text before decoding loses any bytes.
  const rejectNotText = (found) => {
    if (found.length > 0) {
      const more = found.length > NAMED_PATHS ? ` and ${found.length - NAMED_PATHS} more` : "";
      throw new InputError("diff_failed", `the full diff must be UTF-8 text without NUL bytes, except for PNG, JPEG, GIF, and WebP images. Not so: ${found.slice(0, NAMED_PATHS).map(({ path }) => shownPath(path)).join(", ")}${more}`);
    }
  };
  let diff = await compare(mergeBase, headSha);
  const candidates = diff.changes.filter(mayBeImage);
  const contents = understood(await readBlobs((args, options) => must("diff_failed", args, options), candidates));
  const allImages = candidates.filter((change) => isImage(change, contents));
  // A change of the content that is text in the diff stays there, whatever the
  // rest of its file holds. It gets a record all the same: whoever reads those
  // lines has not seen what the image looks like.
  const readable = allImages.filter((change) => !sameContent(change) && !diff.notText.includes(change));
  const unreadable = allImages.filter((change) => !readable.includes(change));
  // One that only has a new name needs no record: Git shows the names.
  let images = unreadable.filter((change) => !sameContent(change) || change.before.mode !== change.after.mode);
  const isOther = (change) => !images.includes(change);
  rejectNotText(diff.notText.filter(isOther));
  // A tree with the files of a commit but for one side of the images. It is
  // made in an index of its own. The paths go in as input, because there can
  // be more of them than a command line holds. No file is written under these
  // names, so what Windows allows in a name does not matter here.
  const treeWithoutImages = async (commit, side) => {
    const index = join(root, `index-${side}`);
    const inIndex = (args, stdin) => must("diff_failed", ["-c", "core.protectNTFS=false", ...args], { environment: { ...isolated, GIT_INDEX_FILE: index }, input: stdin });
    await inIndex(["read-tree", commit]);
    await inIndex(["update-index", "-z", "--index-info"], removals(images, side));
    const tree = await inIndex(["write-tree"]);
    await rm(index, { force: true });
    return tree.trim();
  };
  // The diff is made again without the images. They are never cut out of its
  // text: a wrong cut would lose lines of the file next to them.
  const compareWithoutImages = async (renames) => compare(await treeWithoutImages(mergeBase, "before"), await treeWithoutImages(headSha, "after"), renames);
  // The changes of `readable` images that are compared on their own.
  let apart = "";
  if (images.length > 0) {
    const others = JSON.stringify(diff.changes.filter(isOther));
    diff = await compareWithoutImages();
    // Which files Git takes for renamed depends on the other files there are.
    // When that is not as before, show every line of both sides instead. That
    // would show an image with a new name too, so each gets a record, and the
    // lines of a `readable` one come from its two contents.
    if (JSON.stringify(diff.changes) !== others) {
      const renamed = readable.filter(({ status }) => status === "R");
      images = [...unreadable, ...renamed];
      diff = await compareWithoutImages("--no-renames");
      for (const change of renamed) {
        const bytes = await must("diff_failed", ["diff", "--text", "--no-color", "--no-ext-diff", "--no-textconv", change.before.blob, change.after.blob], { rawStdout: true });
        rejectNotText(isText(bytes) ? [] : [change]);
        apart += bytes.toString("utf8");
      }
    }
    rejectNotText(diff.notText);
  }
  const recorded = allImages.filter((change) => images.includes(change) || readable.includes(change));
  const text = imageRecords(recorded, contents, readable, token) + apart + diff.bytes.toString("utf8");
  await mkdir(diffDirectory, { recursive: true });
  prepared.mergeBase = mergeBase;
  prepared.images = recorded.length;
  prepared.full = buildParts({ name: "full", token, from: mergeBase, head: headSha, text }).map((part) => ({ ...part, path: join(diffDirectory, part.file) }));
  for (const part of prepared.full) {
    await writeFile(part.path, part.text);
  }
  return prepared;
}

// Whether the files given to Codex are still what the helper wrote. They are
// outside what Codex may write, so a change means the limits did not hold.
export async function inputIntact(prepared) {
  try {
    if ((await readFile(prepared.gitConfig, "utf8")) !== "") {
      return false;
    }
    for (const part of [...(prepared.full ?? []), ...(prepared.issue ?? [])]) {
      if ((await readFile(part.path, "utf8")) !== part.text) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}
