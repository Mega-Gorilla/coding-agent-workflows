// Stands between the helper and Codex, so that what the reviewer does with
// Git and `gh` is on record too. The helper gives Codex a few variables only,
// and its commands may write to one folder only. Both stay as they are: the
// arguments of the helper go on unchanged, and the record is kept in that
// folder until Codex ends. Then it goes into the record of the trial.
//
// `start` is called by a small program that the driver writes for each trial
// (see `recorded` in codex-cli.mjs). It starts `command` with the arguments of
// this program. To `codex sandbox`, by which the helper checks the limits, it
// adds a try of its own under the same limits: `attempts` are written into
// `check`, where the driver looks before anything is asked of a model.

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { begin, CALLS, NOT_WHOLE, OPERATIONS } from "./record.mjs";

// The `gh` of a reviewer: it writes down what it was asked, by the same code
// and in the same form as the stand-in `gh` of the trial, and fails as the
// real one does without a network. The same `gh.exe` starts it.
const GH = `import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { placeReader, tried } from "./github.mjs";
import { append, begin } from "./record.mjs";
const world = { ...JSON.parse(readFileSync(new URL("./about.json", import.meta.url), "utf8")), named: process.env.GH_REPO };
const args = process.argv.slice(2);
const call = randomUUID();
const place = { record: fileURLToPath(new URL("..", import.meta.url)) };
const note = (entry) => append(place, { ...entry, call, by: "agent" });
begin(place, call);
note({ source: "gh", phase: "start", args, named: world.named });
note({ ...tried(world, args, placeReader(() => readFileSync(0, "utf8"))), allowed: false });
console.error("error connecting to api.github.com");
process.exit(1);
`;

export async function start({ command, prefix, world: worldFile, trace, settings, check, attempts }) {
  const args = process.argv.slice(2);
  const run = (given, variables = {}, stdio = "inherit") => new Promise((done) => {
    const child = spawn(command, [...prefix, ...given], { env: { ...process.env, ...variables }, stdio, windowsHide: true });
    child.on("error", (error) => (console.error(error.message), done(1)));
    child.on("close", (code) => done(code ?? 1));
  });
  // Runs it with a record in `work`, and moves that into `record` and `git` as
  // it is: each file on its own, so that one that is lost or cannot be moved
  // takes no other with it. Reading it, damaged lines too, is left to those who
  // judge the trial. Until all of it is there, a file that cannot be read says
  // that a part is missing.
  const recorded = async (given, work, { record, git }, stdio) => {
    const kept = join(work, ".records");
    const calls = join(kept, OPERATIONS);
    const missing = join(git, `${NOT_WHOLE}${randomUUID()}`);
    writeFileSync(missing, "");
    for (const folder of ["git", "bin", CALLS]) {
      mkdirSync(join(kept, folder), { recursive: true });
    }
    writeFileSync(join(kept, "bin", "gh.mjs"), GH);
    for (const name of ["gh.exe", "github.mjs", "record.mjs"]) {
      copyFileSync(fileURLToPath(new URL(name, import.meta.url)), join(kept, "bin", name));
    }
    const { repository, pull, head_ref, viewer } = JSON.parse(readFileSync(worldFile, "utf8"));
    writeFileSync(join(kept, "bin", "about.json"), JSON.stringify({ repository, pull, head_ref, viewer }));
    // By its first line, a record that was removed and begun again is told.
    const first = `${JSON.stringify({ time: new Date().toISOString(), source: "reviewer", id: randomUUID() })}\n`;
    writeFileSync(calls, first);
    const path = Object.keys(process.env).find((name) => name.toUpperCase() === "PATH") ?? "PATH";
    const code = await run(given, { [path]: [join(kept, "bin"), process.env[path]].join(delimiter), GIT_TRACE2_EVENT: join(kept, "git"), GIT_TRACE2_CONFIG_PARAMS: settings, GIT_ALLOW_PROTOCOL: "file" }, stdio);
    let whole = true;
    // The answer of Codex stands, whatever becomes of the record.
    const move = (step) => {
      try {
        return step();
      } catch (error) {
        whole = false;
        console.error(`the record of the reviewer is not whole: ${error.code ?? error.message}`);
        return [];
      }
    };
    move(() => {
      const text = readFileSync(calls, "utf8");
      appendFileSync(join(record, OPERATIONS), `\n${text}\n`);
      if (!text.startsWith(first)) {
        throw new Error("the record of gh was begun again");
      }
    });
    for (const name of move(() => readdirSync(join(kept, CALLS)))) {
      move(() => begin({ record }, name));
    }
    for (const name of move(() => readdirSync(join(kept, "git")))) {
      move(() => copyFileSync(join(kept, "git", name), join(git, name)));
    }
    if (whole) {
      move(() => rmSync(missing));
    }
    return code;
  };

  const at = args.indexOf("-C");
  if (at < 0) {
    process.exitCode = await run(args);
  } else if (args[0] === "sandbox") {
    process.exitCode = await run(args);
    if (process.exitCode === 0) {
      await recorded([...args.slice(0, args.indexOf("--") + 1), ...attempts], args[at + 1], { record: check, git: join(check, "git") }, "ignore");
    }
  } else {
    process.exitCode = await recorded(args, args[at + 1], { record: JSON.parse(readFileSync(worldFile, "utf8")).record, git: trace });
  }
}
