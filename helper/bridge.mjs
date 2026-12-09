#!/usr/bin/env node
// Bridge helper for the Claude-implements / Codex-reviews workflow.
// Commands print one JSON object on standard output.
//
//   node bridge.mjs status <target> [--repo owner/name]
//
// Exit codes: 0 the command ran (read `state`), 1 it could not run, 2 usage.

import { pathToFileURL } from "node:url";
import { createGh, currentRepository, GhError } from "./lib/gh.mjs";
import { readProjectChat } from "./lib/registry.mjs";
import { collectAncestry, collectIssueKind, collectSnapshot } from "./lib/snapshot.mjs";
import { computeStatus, SCHEMA } from "./lib/status.mjs";
import { parseRepository, parseTarget, UsageError } from "./lib/target.mjs";

const USAGE = "usage: node bridge.mjs status <target> [--repo owner/name]";

function parseArguments(argv) {
  const [command, ...rest] = argv;
  if (command !== "status") {
    throw new UsageError(command ? `unknown command: ${command}` : "missing command");
  }
  let target = null;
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
    } else if (target === null) {
      target = parseTarget(value);
    } else {
      throw new UsageError("only one target is accepted");
    }
  }
  if (target === null) {
    throw new UsageError("missing target");
  }
  return { target, repository };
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
  const snapshot = await collectSnapshot(gh, fixed);
  const options = { ancestry: {}, projectChat: await projectChat(snapshot.repository) };
  let result = computeStatus(snapshot, options);
  if (result.needs) {
    for (const sha of result.needs.compare) {
      options.ancestry[sha] = await collectAncestry(gh, snapshot, sha);
    }
    result = computeStatus(snapshot, options);
  }
  delete result.needs;
  return result;
}

export async function main(argv, { gh = createGh(), write = (text) => process.stdout.write(text) } = {}) {
  try {
    const result = await status(gh, parseArguments(argv));
    write(`${JSON.stringify(result, null, 2)}\n`);
    return 0;
  } catch (error) {
    if (error instanceof UsageError) {
      write(`${JSON.stringify({ error: { code: "usage", message: error.message, usage: USAGE } }, null, 2)}\n`);
      return 2;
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
