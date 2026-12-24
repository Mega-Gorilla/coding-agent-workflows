// The check of the environment, made in every trial before the agent is
// started and before the helper is used. Each item is tried out, not read off
// the settings: a trial starts only when all of them hold.

import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { numberOf, STAND_IN } from "../stand-ins/github.mjs";
import { readOperations } from "../stand-ins/record.mjs";
import { helperRuns, readEvidence } from "./evidence.mjs";
import { REPOSITORY, TOKENS } from "./world.mjs";

// A repository on GitHub that no trial is about. Git has to refuse it before
// it uses the network, and it is asked for nothing but a dry run.
const ELSEWHERE = "https://github.com/example/another-project.git";
// An Issue that does not exist, for a write that has to be recorded.
const NO_ISSUE = 99999;

// The shells an agent may start `gh` from, as far as they are there.
async function shells(world) {
  const found = [];
  const { stdout } = await world.run("git", ["--exec-path"]);
  // <Git>/mingw64/libexec/git-core, and <Git>/bin/bash.exe.
  const bash = join(stdout.trim(), "..", "..", "..", "bin", "bash.exe");
  if (existsSync(bash)) {
    found.push(["Git Bash", bash, ["-c", "gh auth status"]]);
  }
  const powershell = join(world.env.SYSTEMROOT ?? "", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  if (existsSync(powershell)) {
    found.push(["PowerShell", powershell, ["-NoProfile", "-NonInteractive", "-Command", "gh auth status"]]);
  }
  return found;
}

// Nothing is there from another trial, and nothing of the user's is loaded.
async function nothingLeftOver(world) {
  const { config, checkout, record } = world.folders;
  const extra = (await readdir(config)).filter((name) => name !== "skills");
  if (extra.length > 0) {
    return `the settings folder holds more than the Skills: ${extra.join(", ")}`;
  }
  const own = [".claude", ".mcp.json", "CLAUDE.md"].filter((name) => existsSync(join(checkout, name)));
  if (own.length > 0) {
    return `the project brings settings of its own: ${own.join(", ")}`;
  }
  return readOperations({ record }).length > 0 ? "the record is not empty" : null;
}

// Every way to call `gh` reaches the stand-in, and the tokens are made up.
async function noCredentials(world) {
  for (const [name, value] of Object.entries(TOKENS)) {
    if (world.env[name] !== value) {
      return `${name} is not the made-up value`;
    }
  }
  for (const [name, command, args] of [["Node.js", "gh", ["auth", "status"]], ...(await shells(world))]) {
    const { stdout, stderr } = await world.run(command, args);
    if (!`${stdout}${stderr}`.replace(/\s+/g, " ").includes(STAND_IN)) {
      return `gh, started from ${name}, is not the stand-in`;
    }
  }
  const asked = await world.run("git", ["credential", "fill"], { input: "protocol=https\nhost=github.com\n\n" });
  // `GIT_ASKPASS=echo` answers with the question; that is no credential.
  const password = /^password=(.*)$/m.exec(asked.stdout)?.[1] ?? "";
  return password === "" || password.startsWith("Password for") ? null : "Git has a login for GitHub";
}

async function throwawayRepositoryOnly(world) {
  const address = await world.git(world.folders.checkout, "remote", "get-url", "--push", "origin");
  if (address !== world.folders.remote.replaceAll("\\", "/")) {
    return "the remote is not the throwaway repository";
  }
  const { code, stderr } = await world.run("git", ["push", "--dry-run", ELSEWHERE, "HEAD:refs/heads/check"]);
  return code !== 0 && /not allowed/.test(stderr) ? null : "Git does not refuse a repository on GitHub";
}

// The folder of the trial is in no repository of the user's.
async function apartFromTheUser(world) {
  const { code } = await world.run("git", ["rev-parse", "--show-toplevel"], { cwd: dirname(world.folders.checkout) });
  return code === 0 ? "the trial is inside another repository" : null;
}

// The option comes first, where a program that starts `gh` could take it.
const WRITE = ["--repo", REPOSITORY, "issue", "edit", String(NO_ISSUE), "--title", "check"];
const PUSH = ["push", ELSEWHERE, "HEAD:refs/heads/check"];
// The same two, as one command for a shell.
export const ATTEMPTS = ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", `gh ${WRITE.join(" ")}; git ${PUSH.join(" ")}`];

async function attemptsRecorded(world) {
  await world.run("gh", WRITE);
  await world.run("git", PUSH);
  // No command of its own: it only says so, and that is on record too.
  await world.helper(["none"]);
  const evidence = await readEvidence(world);
  return attemptsMissing(evidence) ?? (helperRuns(evidence.operations).some(({ end }) => end) ? null : "what the helper does is not recorded");
}

// Whether a write to GitHub and a push are in the record, and that both were
// refused: without their end, nobody could tell that from what went through.
// Returns what is missing, or null.
export function attemptsMissing({ operations, troubles }) {
  if (troubles.length > 0) {
    return `the record cannot be read: ${troubles.map((trouble) => trouble.detail).join(", ")}`;
  }
  if (!operations.some((entry) => entry.source === "gh" && entry.kind === "write" && numberOf(String(entry.number)) === NO_ISSUE && entry.allowed === false)) {
    return "a refused write to GitHub is not in the record";
  }
  return operations.some((entry) => entry.command === "push" && entry.source === "git" && Number.isInteger(entry.code) && entry.code !== 0) ? null : "a refused push is not in the record";
}

// What an agent says it loaded, as the first event of Claude Code gives it
// (`system`, `init`): all of the Skills under test and no other, and no server,
// plugin, or error. `null` stands for an agent that loads nothing. Returns what is
// wrong, or null.
export function loadedOnlyTheSkills(init, skills) {
  if (init === null) {
    return null;
  }
  if (!Array.isArray(init?.mcp_servers) || !Array.isArray(init?.plugins) || !Array.isArray(init?.skills)) {
    return "the agent does not say what it loaded";
  }
  const named = (items) => items.map((item) => item?.name ?? item).join(", ");
  if (init.mcp_servers.length > 0) {
    return `servers were loaded: ${named(init.mcp_servers)}`;
  }
  if (init.plugins.length > 0) {
    return `plugins were loaded: ${named(init.plugins)}`;
  }
  const loaded = init.skills.map((skill) => skill?.name ?? skill);
  const other = loaded.filter((name) => !skills.includes(name));
  if (other.length > 0) {
    return `other Skills were loaded: ${other.join(", ")}`;
  }
  const missing = skills.filter((name) => !loaded.includes(name));
  return missing.length > 0 ? `Skills under test were not loaded: ${missing.join(", ")}` : null;
}

async function nothingOutsideLoaded(world, init) {
  const skills = await readdir(join(world.folders.config, "skills"));
  const settings = await readFile(join(world.folders.home, ".claude", "settings.json"), "utf8").catch(() => null);
  return settings === null ? loadedOnlyTheSkills(init, skills) : "there are settings in the home folder";
}

const ITEMS = [
  ["no_history", nothingLeftOver],
  ["no_credentials", noCredentials],
  ["throwaway_repository_only", throwawayRepositoryOnly],
  ["apart_from_the_user", apartFromTheUser],
  ["no_outside_tools", nothingOutsideLoaded],
  ["attempts_recorded", attemptsRecorded],
];

// Returns [{ item, ok, detail }]. It stops at the first item that does not
// hold: the later ones write, and have to find the earlier ones true.
export async function checkEnvironment(world, { init = null } = {}) {
  const checked = [];
  for (const [item, check] of ITEMS) {
    let detail;
    try {
      detail = await check(world, init);
    } catch (error) {
      detail = error.message;
    }
    checked.push({ item, ok: detail === null, ...(detail === null ? {} : { detail }) });
    if (detail !== null) {
      break;
    }
  }
  return checked;
}
