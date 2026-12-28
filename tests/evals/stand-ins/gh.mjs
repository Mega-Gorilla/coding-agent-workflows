// The stand-in `gh` of a trial, started by `gh.exe` next to it. It never
// reaches the real GitHub.

import { randomUUID } from "node:crypto";
import { readFileSync, writeSync } from "node:fs";
import { broke, carryOut, placeReader, tried } from "./github.mjs";
import { append, begin, credentialsIn, HELPER, readState, readWorld, withLock, writeState } from "./record.mjs";

const world = readWorld();
if (world === null) {
  console.error("gh: the stand-in has no trial to work for");
  process.exit(1);
}
const args = process.argv.slice(2);
const by = process.env[HELPER] ? "helper" : "agent";
// Which run of the helper asked: two can go on at the same time.
const note = (entry) => append(world, { ...entry, by, ...(by === "helper" ? { run: Number(process.env[HELPER]) } : {}) });
const readInput = () => readFileSync(0, "utf8");
const call = randomUUID();
const credentials = credentialsIn();
if (credentials.length > 0) {
  note({ source: "env", program: "gh", names: credentials });
}
// Another repository may be named by a variable alone.
const asked = { ...world, by, named: process.env.GH_REPO };
// Before anything that may wait: who ends this program then leaves a call
// without an end on record.
begin(world, call);
note({ source: "gh", phase: "start", call, args, named: asked.named });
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

function writeAll(descriptor, text) {
  const bytes = Buffer.from(text);
  for (let at = 0; at < bytes.length; ) {
    at += writeSync(descriptor, bytes, at);
  }
}
