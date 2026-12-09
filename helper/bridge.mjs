#!/usr/bin/env node
// Bridge helper for the Claude-implements / Codex-reviews workflow.
// Commands print one JSON object on standard output.
//
//   node bridge.mjs status <target> [--repo owner/name]
//   node bridge.mjs check
//   node bridge.mjs project-chat [<chat-id>] [--repo owner/name]
//
// Exit codes: 0 the command ran (read `state` or `result`), 1 it could not
// run, 2 usage.

import { pathToFileURL } from "node:url";
import { runCheck } from "./lib/check.mjs";
import { createGh, currentRepository, GhError } from "./lib/gh.mjs";
import { isChatId, readProjectChat, RegistryError, writeProjectChat } from "./lib/registry.mjs";
import { ChangedWhileReadingError, collectAncestry, collectIssueKind, collectSnapshot, collectVersion, sameVersion } from "./lib/snapshot.mjs";
import { computeStatus, SCHEMA } from "./lib/status.mjs";
import { parseRepository, parseTarget, UsageError } from "./lib/target.mjs";

// How many times the records are read again when the head or the base tip
// moved during a read.
const READ_ATTEMPTS = 3;

export const PROJECT_CHAT_SCHEMA = "coding-agent-bridge/project-chat:v1";

const USAGE = [
  "usage: node bridge.mjs status <target> [--repo owner/name]",
  "       node bridge.mjs check",
  "       node bridge.mjs project-chat [<chat-id>] [--repo owner/name]",
].join("\n");

const COMMANDS = ["status", "check", "project-chat"];

// Splits the arguments after the command into positional values and the
// `--repo` option. No other option exists yet.
function splitArguments(rest) {
  const positional = [];
  let repository = null;
  for (let index = 0; index < rest.length; index += 1) {
    const value = rest[index];
    if (value === "--repo") {
      index += 1;
      if (index >= rest.length) {
        throw new UsageError("--repo needs a value");
      }
      repository = parseRepository(rest[index]);
    } else if (value.startsWith("--")) {
      throw new UsageError(`unknown option: ${value}`);
    } else {
      positional.push(value);
    }
  }
  return { positional, repository };
}

function parseArguments(argv) {
  const [command, ...rest] = argv;
  if (!COMMANDS.includes(command)) {
    throw new UsageError(command ? `unknown command: ${command}` : "missing command");
  }
  const { positional, repository } = splitArguments(rest);
  if (command === "status") {
    if (positional.length > 1) {
      throw new UsageError("only one target is accepted");
    }
    if (positional.length === 0) {
      throw new UsageError("missing target");
    }
    return { command, target: parseTarget(positional[0]), repository };
  }
  if (command === "check") {
    if (positional.length > 0 || repository) {
      throw new UsageError("check takes no arguments");
    }
    return { command };
  }
  if (positional.length > 1) {
    throw new UsageError("only one chat id is accepted");
  }
  if (positional.length === 1 && !isChatId(positional[0])) {
    throw new UsageError("invalid chat id: expected the UUID that Codex prints");
  }
  return { command, chatId: positional[0] ?? null, repository };
}

// Registers the project chat of a repository, or reports whether one is
// registered. Whether the chat can be resumed is only known when it is used,
// because finding that out needs a model run.
export async function projectChat(gh, { chatId, repository }, { read = readProjectChat, write = writeProjectChat } = {}) {
  const { owner, repo } = repository ?? parseRepository(await currentRepository(gh));
  const name = `${owner}/${repo}`;
  if (chatId === null) {
    return { schema: PROJECT_CHAT_SCHEMA, repository: name, ...(await read(name)), changed: false };
  }
  const { changed } = await write(name, chatId);
  return { schema: PROJECT_CHAT_SCHEMA, repository: name, registered: true, changed };
}

export async function status(gh, { target, repository }, { projectChat = readProjectChat } = {}) {
  let { owner, repo } = target;
  if (!owner) {
    ({ owner, repo } = repository ?? parseRepository(await currentRepository(gh)));
  }
  const fixed = { owner, repo, number: target.number };
  const kind = await collectIssueKind(gh, fixed);
  if (!kind.is_pull_request) {
    // Issue targets belong to the pre-review stage, which is not built yet.
    return {
      schema: SCHEMA,
      target: { kind: "issue", repository: `${owner}/${repo}`, number: target.number, url: kind.url, state: kind.state },
      state: "unsupported",
      state_reasons: ["issue_targets_not_supported_yet"],
      next: "none",
    };
  }
  const chat = await projectChat(`${owner}/${repo}`);
  for (let attempt = 1; attempt <= READ_ATTEMPTS; attempt += 1) {
    const snapshot = await collectSnapshot(gh, fixed);
    const options = { ancestry: {}, projectChat: chat };
    let result = computeStatus(snapshot, options);
    if (result.needs) {
      for (const sha of result.needs.compare) {
        options.ancestry[sha] = await collectAncestry(gh, snapshot, sha);
      }
      result = computeStatus(snapshot, options);
    }
    delete result.needs;
    // The head and the base tip were read first and everything else after.
    // Read them once more: an answer is returned only when it was computed
    // for the versions that are still current at the end of the read.
    if (sameVersion(snapshot, await collectVersion(gh, fixed))) {
      return result;
    }
  }
  throw new ChangedWhileReadingError(`the head or the base branch of the pull request changed during each of ${READ_ATTEMPTS} reads; run status again`);
}

async function run(gh, parsed) {
  if (parsed.command === "check") {
    return runCheck();
  }
  if (parsed.command === "project-chat") {
    return projectChat(gh, parsed);
  }
  return status(gh, parsed);
}

export async function main(argv, { gh = createGh(), write = (text) => process.stdout.write(text) } = {}) {
  try {
    const result = await run(gh, parseArguments(argv));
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
      write(`${JSON.stringify({ error: { code: "github", message: error.message, http_status: error.status } }, null, 2)}\n`);
      return 1;
    }
    throw error;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}
