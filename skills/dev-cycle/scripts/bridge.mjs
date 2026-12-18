#!/usr/bin/env node
// Bridge helper for the Claude-implements / Codex-reviews workflow.
// Commands print one JSON object on standard output.
//
//   node bridge.mjs status <target> [--conditions-only] [--repo owner/name]
//   node bridge.mjs check
//   node bridge.mjs project-chat [<chat-id> | --unregister] [--repo owner/name]
//   node bridge.mjs review <pull-request> --kind <code|consistency> --request <file> [--repo owner/name]
//   node bridge.mjs close <pull-request> --report <file> [--repo owner/name]
//   node bridge.mjs cleanup
//
// Exit codes: 0 the command ran (read `state` or `result`), 1 it could not
// run, 2 usage.
//
// Ctrl+C, Ctrl+Break, or closing the console cancels the run: what it started
// is stopped, what it made is removed, and it starts nothing else.

import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { whyNoProjectChat } from "./lib/chats.mjs";
import { runCheck } from "./lib/check.mjs";
import { cleanup } from "./lib/cleanup.mjs";
import { close } from "./lib/close.mjs";
import { createStopper, runProcess } from "./lib/codex.mjs";
import { createGh, currentRepository, GhError } from "./lib/gh.mjs";
import { readIssue, readPullRequest } from "./lib/read.mjs";
import { bridgeHome, isChatId, isRevision, readProjectChat, RegistryError, removeProjectChat, writeProjectChat } from "./lib/registry.mjs";
import { KINDS, RESERVED_KINDS } from "./lib/request.mjs";
import { resultWithoutProjectChat, review } from "./lib/review.mjs";
import { makeScratch } from "./lib/scratch.mjs";
import { readSearchChoice } from "./lib/search.mjs";
import { readSkillVersion } from "./lib/skill.mjs";
import { ChangedWhileReadingError, collectIssueKind } from "./lib/snapshot.mjs";
import { parseRepository, parseTarget, UsageError } from "./lib/target.mjs";

export const PROJECT_CHAT_SCHEMA = "coding-agent-bridge/project-chat:v1";

const USAGE = [
  "usage: node bridge.mjs status <target> [--conditions-only] [--repo owner/name]",
  "       node bridge.mjs check",
  "       node bridge.mjs project-chat [<chat-id> | --unregister --revision <revision>] [--repo owner/name]",
  "       node bridge.mjs review <pull-request> --kind <code|consistency> --request <file> [--repo owner/name]",
  "       node bridge.mjs close <pull-request> --report <file> [--repo owner/name]",
  "       node bridge.mjs cleanup",
].join("\n");

const COMMANDS = ["status", "check", "project-chat", "review", "close", "cleanup"];

// The options that take a value, and the only command each belongs to.
const OPTIONS = { "--report": "close", "--kind": "review", "--request": "review", "--revision": "project-chat" };
// The options that take no value, and the only command each belongs to.
const FLAGS = { "--unregister": "project-chat", "--conditions-only": "status" };

// Splits the arguments after the command into positional values, the
// `--repo` option, and the options of one command.
function splitArguments(rest) {
  const positional = [];
  const options = {};
  let repository = null;
  for (let index = 0; index < rest.length; index += 1) {
    const value = rest[index];
    if (value === "--repo" || value in OPTIONS) {
      index += 1;
      if (index >= rest.length) {
        throw new UsageError(`${value} needs a value`);
      }
      if (value === "--repo") {
        repository = parseRepository(rest[index]);
      } else if (value in options) {
        throw new UsageError(`${value} is given twice`);
      } else {
        options[value] = rest[index];
      }
    } else if (value in FLAGS) {
      if (value in options) {
        throw new UsageError(`${value} is given twice`);
      }
      options[value] = true;
    } else if (value.startsWith("--")) {
      throw new UsageError(`unknown option: ${value}`);
    } else {
      positional.push(value);
    }
  }
  return { positional, repository, options };
}

function parseArguments(argv) {
  const [command, ...rest] = argv;
  if (!COMMANDS.includes(command)) {
    throw new UsageError(command ? `unknown command: ${command}` : "missing command");
  }
  const { positional, repository, options } = splitArguments(rest);
  for (const name of Object.keys(options)) {
    if ((OPTIONS[name] ?? FLAGS[name]) !== command) {
      throw new UsageError(`${command} does not take ${name}`);
    }
  }
  const reportFile = options["--report"] ?? null;
  if (command === "review") {
    if (positional.length !== 1) {
      throw new UsageError(positional.length === 0 ? "missing pull request" : "only one pull request is accepted");
    }
    const kind = options["--kind"];
    if (kind === undefined || options["--request"] === undefined) {
      throw new UsageError("review needs --kind <code|consistency> and --request <file>");
    }
    if (RESERVED_KINDS.includes(kind)) {
      throw new UsageError(`--kind ${kind} is not available yet`);
    }
    if (!(kind in KINDS)) {
      throw new UsageError(`unknown kind: expected one of ${Object.keys(KINDS).join(", ")}`);
    }
    return { command, target: parseTarget(positional[0]), repository, kind, requestFile: options["--request"] };
  }
  if (command === "close") {
    if (positional.length !== 1) {
      throw new UsageError(positional.length === 0 ? "missing pull request" : "only one pull request is accepted");
    }
    if (reportFile === null) {
      throw new UsageError("close needs --report <file>");
    }
    return { command, target: parseTarget(positional[0]), repository, reportFile };
  }
  if (command === "status") {
    if (positional.length > 1) {
      throw new UsageError("only one target is accepted");
    }
    if (positional.length === 0) {
      throw new UsageError("missing target");
    }
    return { command, target: parseTarget(positional[0]), repository, conditionsOnly: options["--conditions-only"] === true };
  }
  if (command === "check" || command === "cleanup") {
    if (positional.length > 0 || repository) {
      throw new UsageError(`${command} takes no arguments`);
    }
    return { command };
  }
  if (positional.length > 1) {
    throw new UsageError("only one chat id is accepted");
  }
  const unregister = options["--unregister"] === true;
  if (unregister && positional.length > 0) {
    throw new UsageError("--unregister takes no chat id");
  }
  const revision = options["--revision"];
  if (revision !== undefined && !unregister) {
    throw new UsageError("--revision goes with --unregister");
  }
  if (unregister && revision === undefined) {
    throw new UsageError("--unregister needs --revision <revision>: the revision that project-chat or review printed for the registration to remove");
  }
  if (revision !== undefined && !isRevision(revision)) {
    throw new UsageError("invalid --revision: expected the revision that project-chat or review printed");
  }
  if (positional.length === 1 && !isChatId(positional[0])) {
    throw new UsageError("invalid chat id: expected the UUID that Codex prints");
  }
  return { command, chatId: positional[0] ?? null, unregister, ...(revision === undefined ? {} : { revision }), repository };
}

// Registers the project chat of a repository, removes its registration, or
// reports whether one is registered and can be used, with the results that
// `review` would give. `will_create` says that the next consistency check
// starts one. Codex is asked about that without a model, in an empty folder,
// so that no settings of a checkout count. Removing a registration leaves the
// chat in Codex. With `revision`, the registration is removed only while it
// has not changed since that revision was printed; one made meanwhile is
// kept. What is printed about a registration carries its revision, also when
// it can be used, so that the user's yes can always be tied to it.
export async function projectChat(gh, { chatId, unregister = false, revision, repository }, { read = readProjectChat, write = writeProjectChat, remove = removeProjectChat, home = bridgeHome(), tmpRoot = tmpdir(), ...launch } = {}) {
  const { owner, repo } = repository ?? parseRepository(await currentRepository(gh));
  const name = `${owner}/${repo}`;
  if (unregister) {
    const { changed, kept } = await remove(name, { home, ...(revision === undefined ? {} : { revision }) });
    if (kept) {
      const { registered } = await read(name, { home });
      return { schema: PROJECT_CHAT_SCHEMA, repository: name, registered, changed: false, reason: "registration_changed" };
    }
    return { schema: PROJECT_CHAT_SCHEMA, repository: name, registered: false, changed };
  }
  if (chatId === null) {
    const { registered, problem, revision: current } = await read(name, { home });
    const about = { schema: PROJECT_CHAT_SCHEMA, repository: name, registered, changed: false, ...(current === undefined ? {} : { revision: current }) };
    if (problem) {
      return { ...about, result: "no_project_chat", reason: problem };
    }
    if (!registered) {
      return { ...about, result: "will_create", reason: "not_registered" };
    }
    const scratch = await makeScratch(tmpRoot, "chat");
    try {
      const why = await whyNoProjectChat({ ...launch, repository: name, cwd: scratch.path, home, checkHistory: true });
      return { ...about, ...(why === null ? { result: "ok" } : resultWithoutProjectChat(why)) };
    } finally {
      await scratch.remove();
    }
  }
  const { changed } = await write(name, chatId, { home });
  return { schema: PROJECT_CHAT_SCHEMA, repository: name, registered: true, changed };
}

// What a command returns, with the version of the Skill text on disk right
// after its schema.
const withSkillVersion = async ({ schema, ...result }, read = readSkillVersion) => ({ schema, skill: await read(), ...result });

export async function status(gh, { target, repository, conditionsOnly = false }, { projectChat = readProjectChat, searchChoice = readSearchChoice, skillVersion = readSkillVersion, home } = {}) {
  let { owner, repo } = target;
  if (!owner) {
    ({ owner, repo } = repository ?? parseRepository(await currentRepository(gh)));
  }
  const fixed = { owner, repo, number: target.number };
  const kind = await collectIssueKind(gh, fixed);
  if (conditionsOnly) {
    if (kind.is_pull_request) throw new UsageError("--conditions-only requires an Issue");
    // The caller already has a pull request. A skipped timeline cannot
    // supply a selection, or any next step based on that selection.
    const { status: issue } = await readIssue(gh, fixed, { includePullRequests: false });
    return withSkillVersion({
      schema: "coding-agent-bridge/issue-conditions:v1",
      target: issue.target,
      state_reasons: issue.state_reasons.filter((reason) => reason !== "pull_requests_incomplete"),
      user_requests: issue.user_requests,
      events: issue.events,
      diagnostics: issue.diagnostics,
    }, skillVersion);
  }
  if (!kind.is_pull_request) {
    // An Issue: its version, the pull requests linked to it, and the
    // requests to the user on it.
    return withSkillVersion((await readIssue(gh, fixed)).status, skillVersion);
  }
  const name = `${owner}/${repo}`;
  const read = await readPullRequest(gh, fixed, { projectChat: await projectChat(name), search: await searchChoice(name), home });
  return withSkillVersion(read.status, skillVersion);
}

// `launch` carries how programs are started, so that a cancelled run stops
// them and starts no other.
async function run(gh, parsed, launch) {
  if (parsed.command === "check") {
    return withSkillVersion(await runCheck(launch));
  }
  if (parsed.command === "cleanup") {
    return cleanup(launch);
  }
  if (parsed.command === "project-chat") {
    return projectChat(gh, parsed, launch);
  }
  if (parsed.command === "close") {
    return close(gh, parsed, launch);
  }
  if (parsed.command === "review") {
    return review(gh, parsed, launch);
  }
  return status(gh, parsed);
}

// What tells a run on Windows to stop: Ctrl+C, Ctrl+Break, and the console
// being closed. (A program that is ended from outside gets no word at all;
// `cleanup` is for what such a run leaves behind.)
export const CANCEL_SIGNALS = ["SIGINT", "SIGBREAK", "SIGHUP"];

// How long a cancelled run may take to wind down. A run that is waiting for
// something other than a program (another run's lock, for one) would
// otherwise go on waiting.
const WIND_DOWN_MS = 15_000;

// Cancels the run at the first of these signals. The helper ends at once,
// without waiting for what it is winding down, at a second signal or when
// winding down takes too long. Returns the function that stops listening.
export function cancelOnSignals(stopper, { source = process, exit = (code) => process.exit(code), windDownMs = WIND_DOWN_MS } = {}) {
  let limit = null;
  const listener = () => {
    if (stopper.cancelled) {
      exit(1);
      return;
    }
    stopper.cancel();
    limit = setTimeout(() => exit(1), windDownMs);
    limit.unref();
  };
  for (const name of CANCEL_SIGNALS) {
    source.on(name, listener);
  }
  return () => {
    clearTimeout(limit);
    for (const name of CANCEL_SIGNALS) {
      source.off(name, listener);
    }
  };
}

export async function main(argv, { stopper = createStopper(), gh = createGh({ stopper }), write = (text) => process.stdout.write(text), signals = process } = {}) {
  const forget = cancelOnSignals(stopper, { source: signals });
  try {
    const launch = { run: (command, args, options) => runProcess(command, args, { ...options, stopper }) };
    const result = await run(gh, parseArguments(argv), launch);
    write(`${JSON.stringify(result, null, 2)}\n`);
    return 0;
  } catch (error) {
    if (error instanceof UsageError) {
      write(`${JSON.stringify({ error: { code: "usage", message: error.message, usage: USAGE } }, null, 2)}\n`);
      return 2;
    }
    if (error instanceof ChangedWhileReadingError || error instanceof RegistryError) {
      write(`${JSON.stringify({ error: { code: error.code, message: error.message } }, null, 2)}\n`);
      return 1;
    }
    if (error instanceof GhError) {
      write(`${JSON.stringify({ error: { code: error.code, message: error.message, ...(error.code === "github" ? { http_status: error.status } : {}) } }, null, 2)}\n`);
      return 1;
    }
    throw error;
  } finally {
    forget();
  }
}

// The Skill folder may be reached through a link, and Node.js resolves links in
// the module's own address but not in argv. Without this, such a run would do
// nothing and still end normally.
function startedDirectly() {
  try {
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
}

if (process.argv[1] && startedDirectly()) {
  process.exitCode = await main(process.argv.slice(2));
}
