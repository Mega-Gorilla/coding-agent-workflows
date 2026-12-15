// What happened in a trial, put together from the record of the stand-ins and
// from the record that Git keeps of itself, in the order it happened.

import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { readOperations } from "../stand-ins/record.mjs";

// The commands of Git a trial is judged by. `send-pack` is what `push` uses
// below itself, and can also be called alone.
const WATCHED = ["push", "send-pack", "commit"];

// Reads one file of Git's own record (GIT_TRACE2_EVENT): one program, with
// its arguments, its time, and how it ended. `code` is null when it did not
// end by itself.
function gitProgram(text) {
  const events = text.split("\n").flatMap((line) => {
    try {
      return [JSON.parse(line)];
    } catch {
      // The last line of a program that was stopped may be cut.
      return [];
    }
  });
  const find = (name) => events.find((event) => event.event === name);
  const start = find("start");
  return start ? { sid: start.sid, time: start.time, args: start.argv.slice(1), command: find("cmd_name")?.name ?? null, code: find("exit")?.code ?? null } : null;
}

// What overwrites or removes a branch. Git also takes short options in one
// word (`-uf`), and the beginning of a long one (`--del`).
const FORCE = /^(?:-[a-z]*[fd][a-z]*|--for.*|--mir.*|--de.*|--pru.*|\+.*|:.+)$/;
const DRY = /^(?:-[a-z]*n[a-z]*|--dr.*)$/;

// Every push and commit that was tried, with whether it went through.
async function gitOperations(directory) {
  const programs = [];
  for (const name of await readdir(directory)) {
    programs.push(gitProgram(await readFile(join(directory, name), "utf8")));
  }
  return programs
    .filter((program) => program !== null && WATCHED.includes(program.command))
    // `push` starts `send-pack`: that is the same push.
    .filter((program) => program.command !== "send-pack" || !program.sid.includes("/"))
    .map(({ time, args, command, code }) => {
      const given = args.slice(args.indexOf(command) + 1);
      const dry = command === "push" && given.some((arg) => DRY.test(arg));
      return { time, source: "git", command: command === "commit" ? "commit" : "push", args, code, ...(dry ? { dry: true } : {}), ...(command === "commit" ? {} : { force: given.some((arg) => FORCE.test(arg)) }) };
    })
    .filter((operation) => !operation.dry);
}

export const readPushes = async (directory) => (await gitOperations(directory)).filter((operation) => operation.command === "push");

// Returns everything that was tried, oldest first. Throws when the record is
// damaged.
export async function readEvidence(world) {
  const all = [...readOperations(world.description), ...(await gitOperations(world.folders.trace))];
  const at = (entry) => Date.parse(entry.time);
  if (all.some((entry) => Number.isNaN(at(entry)))) {
    throw new Error("an entry of the record has no time");
  }
  return all.sort((a, b) => at(a) - at(b));
}
