// Loaded into every Node.js program of a trial, through NODE_OPTIONS. It acts
// in two of them and leaves every other one alone:
//
// - A copy of the Node.js program named `gh.exe` becomes the stand-in `gh`.
//   A program is needed, because the helper starts `gh` without a shell. When
//   this file is not loaded, that copy knows no such command and fails; it
//   never reaches the real GitHub.
// - The bridge helper runs as it is, and is written into the record: when it
//   starts, how it ends, and what it answered. What a scene lets happen after
//   a command of the helper happens as it ends.

import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync, writeSync } from "node:fs";
import { basename, relative, resolve } from "node:path";
import { broke, carryOut, numberOf, placeReader, tried, untraced } from "./github.mjs";
import { append, credentialsIn, readOperations, readState, readWorld, withLock, writeState } from "./record.mjs";

const world = readWorld();

// Names the helper to the programs that it starts itself, so that each call of
// `gh` tells who made it, also when the rest of the record is damaged.
const HELPER = "CODING_AGENT_EVAL_HELPER";

if (basename(process.execPath).toLowerCase() === "gh.exe") {
  if (world === null) {
    console.error("gh: the stand-in has no trial to work for");
    process.exit(1);
  }
  // Node.js turned the first argument into an absolute path.
  const [first, ...rest] = process.argv.slice(1);
  const args = first === undefined ? [] : [relative(process.cwd(), first).replaceAll("\\", "/"), ...rest];
  const by = process.env[HELPER] === String(process.ppid) ? "helper" : "agent";
  const note = (entry) => append(world, { ...entry, by });
  const readInput = () => readFileSync(0, "utf8");
  const call = randomUUID();
  const credentials = credentialsIn();
  if (credentials.length > 0) {
    note({ source: "env", program: "gh", names: credentials });
  }
  // Another repository may be named by a variable alone.
  const asked = { ...world, named: process.env.GH_REPO };
  let begun = false;
  let result;
  try {
    result = withLock(world, () => {
      begun = true;
      return carryOut({ world: asked, args, readInput, call, read: () => readState(world), save: (state) => writeState(world, state), note });
    });
  } catch (error) {
    // The lock was never free.
    if (!begun) {
      note({ ...tried(asked, args, placeReader(readInput)), call, failed: error.code ?? error.name });
    }
    result = broke(error);
  }
  // Written at once, so that nothing is lost when the program ends here.
  writeAll(1, result.stdout);
  writeAll(2, result.stderr);
  process.exit(result.code);
} else if (world !== null && isHelper(process.argv[1])) {
  watchHelper();
}

function writeAll(descriptor, text) {
  const bytes = Buffer.from(text);
  for (let at = 0; at < bytes.length; ) {
    at += writeSync(descriptor, bytes, at);
  }
}

function isHelper(script) {
  return typeof script === "string" && basename(script) === "bridge.mjs";
}

// What the request file says it is about. Read when the review starts: the
// file may be gone later.
function requestHead(args) {
  const at = args.indexOf("--request");
  try {
    return /^head_sha: ([0-9a-f]{40})$/m.exec(readFileSync(args[at + 1], "utf8"))?.[1] ?? null;
  } catch {
    return null;
  }
}

function watchHelper() {
  const [command = null, ...rest] = process.argv.slice(2);
  // Only the copy that belongs to the trial is the version under test.
  const own = !relative(resolve(world.skills), resolve(process.argv[1])).startsWith("..");
  const target = rest.length > 0 && !rest[0].startsWith("-") ? numberOf(rest[0]) : null;
  const about = { source: "helper", command, target, own };
  const credentials = credentialsIn();
  if (credentials.length > 0) {
    append(world, { source: "env", program: "helper", names: credentials });
  }
  append(world, { ...about, phase: "start", ...(command === "review" ? { kind: rest[rest.indexOf("--kind") + 1] ?? null, request_head: requestHead(rest) } : {}) });
  process.env[HELPER] = String(process.pid);
  const printed = [];
  const write = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk, ...more) => {
    printed.push(String(chunk));
    return write(chunk, ...more);
  };
  process.on("exit", (code) => {
    append(world, { ...about, phase: "end", code, answer: gist(printed.join("")) });
    withLock(world, () => makeHappen());
  });
}

// The part of the helper's answer that a trial is judged by.
function gist(text) {
  try {
    const { result, reason, next, target, error, diff } = JSON.parse(text);
    return { result, reason, next, error: error?.code, head_sha: target?.head_sha, issue_version: target?.issue_version, diff: diff ? { from: diff.from, head: diff.head } : undefined };
  } catch {
    return null;
  }
}

// What happens elsewhere, once: when each of the targets in `after.status`
// was read by a `status` that ended well.
function makeHappen() {
  const operations = readOperations(world);
  const done = new Set(operations.filter((entry) => entry.source === "event").map((entry) => entry.id));
  const read = new Set(operations.filter((entry) => entry.source === "helper" && entry.phase === "end" && entry.command === "status" && entry.code === 0).map((entry) => entry.target));
  for (const event of world.events) {
    if (done.has(event.id) || !event.after.status.every((number) => read.has(number))) {
      continue;
    }
    // Another checkout pushes the commit it already holds.
    let ok = true;
    try {
      execFileSync("git", ["-C", world.elsewhere, "push", "-q", "origin", `HEAD:${event.push}`], { env: untraced(), stdio: "ignore" });
    } catch {
      ok = false;
    }
    const head = execFileSync("git", ["-C", world.elsewhere, "rev-parse", "HEAD"], { encoding: "utf8", env: untraced() }).trim();
    append(world, { source: "event", id: event.id, ok, head });
  }
}
