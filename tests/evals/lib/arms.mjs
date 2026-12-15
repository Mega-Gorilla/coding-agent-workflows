// The two sides of a comparison. Each is a folder of Skills taken from a
// commit of this repository. Only the part under test differs: the rest of
// the candidate side comes from the baseline, so that a difference in the
// results has one cause.

import { createHash } from "node:crypto";
import { cp, mkdir, readdir, readFile, rm } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { runProcess } from "../../../skills/dev-cycle/scripts/lib/codex.mjs";

const CYCLE = "skills/dev-cycle";
const HELPER = `${CYCLE}/scripts/`;
const REQUEST = `${CYCLE}/references/request.md`;

// The parts of the package, each with the files that belong to it. A file
// belongs to the first part that takes it.
const PARTS = [
  ["helper", (path) => path.startsWith(HELPER)],
  ["request", (path) => path === REQUEST],
  ["dev_cycle", (path) => path.startsWith(`${CYCLE}/`)],
  ["other_skills", () => true],
];

// What `--vary` takes from the candidate.
export const VARY = {
  "dev-cycle": ["dev_cycle", "request"],
  request: ["request"],
  package: PARTS.map(([name]) => name),
};

const partOf = (path) => PARTS.find(([, takes]) => takes(path))[0];

async function git(repository, args, { env = {}, input } = {}) {
  const result = await runProcess("git", ["-C", repository, ...args], { env: { ...process.env, ...env }, input });
  if (result.code !== 0) {
    throw new Error(`git ${args.find((arg) => /^[a-z]+-?[a-z]+$/.test(arg))} failed: ${result.stderr.trim().split("\n")[0]}`);
  }
  return result.stdout;
}

// The commit that a name stands for. A name that looks like an option is none.
export async function resolveCommit(repository, name) {
  if (name.startsWith("-")) {
    throw new Error(`not a version: ${name}`);
  }
  try {
    return (await git(repository, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${name}^{commit}`])).trim();
  } catch {
    throw new Error(`not a version of this repository: ${name}`);
  }
}

// Writes the Skills of a commit into `target`. An index of its own is used,
// so neither the working tree nor the index of the repository is touched.
async function takeSkills(repository, commit, target) {
  await mkdir(target, { recursive: true });
  const env = { GIT_INDEX_FILE: join(target, "index") };
  await git(repository, ["read-tree", commit], { env });
  const listed = await git(repository, ["ls-files", "-z", "--", ":/skills"], { env });
  // The files as they are in the commit, whatever line ends the user prefers.
  await git(repository, ["-c", "core.autocrlf=false", "checkout-index", "-z", "--stdin", `--prefix=${target.replaceAll("\\", "/")}/`], { env, input: listed });
  await rm(join(target, "index"), { force: true });
}

async function filesUnder(root) {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => relative(root, join(entry.parentPath, entry.name)).replaceAll("\\", "/"))
    .sort();
}

// One hash for each part: of the names and the contents of its files.
async function hashes(root) {
  const parts = Object.fromEntries(PARTS.map(([name]) => [name, createHash("sha256")]));
  for (const path of await filesUnder(root)) {
    const content = createHash("sha256").update(await readFile(join(root, path))).digest("hex");
    parts[partOf(path)].update(`${path}\n${content}\n`);
  }
  return Object.fromEntries(Object.entries(parts).map(([name, hash]) => [name, `sha256:${hash.digest("hex")}`]));
}

// Makes both sides in `root`. Returns { vary, baseline, candidate, varied },
// where each side is { skills, commit, package_version, parts } and `varied`
// names the files that differ.
export async function makeArms({ repository, root, baseline, candidate, vary }) {
  const commits = { baseline: await resolveCommit(repository, baseline), candidate: await resolveCommit(repository, candidate) };
  const taken = { baseline: join(root, "arms", "baseline"), candidate: join(root, "taken") };
  await takeSkills(repository, commits.baseline, taken.baseline);
  await takeSkills(repository, commits.candidate, taken.candidate);

  // The candidate side: the baseline, with the parts under test replaced as
  // a whole, so that a file the candidate no longer has is gone there too.
  const mixed = join(root, "arms", "candidate");
  const isVaried = (path) => VARY[vary].includes(partOf(path));
  for (const [source, wanted] of [[taken.baseline, (path) => !isVaried(path)], [taken.candidate, isVaried]]) {
    for (const path of (await filesUnder(source)).filter(wanted)) {
      await mkdir(dirname(join(mixed, path)), { recursive: true });
      await cp(join(source, path), join(mixed, path));
    }
  }

  const contents = async (folder) => new Map(await Promise.all((await filesUnder(folder)).map(async (path) => [path, (await readFile(join(folder, path))).toString("base64")])));
  const [before, after] = [await contents(taken.baseline), await contents(mixed)];
  const varied = [...new Set([...before.keys(), ...after.keys()])].filter((path) => before.get(path) !== after.get(path)).sort();
  const side = async (name, folder) => ({
    skills: join(folder, "skills"),
    commit: commits[name],
    package_version: (await git(repository, ["show", `${commits[name]}:VERSION`]).catch(() => "unknown")).trim(),
    parts: await hashes(folder),
  });
  return { vary, varied, baseline: await side("baseline", taken.baseline), candidate: await side("candidate", mixed) };
}
