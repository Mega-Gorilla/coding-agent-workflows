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
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { tried } from "./github.mjs";
import { append } from "./record.mjs";

// The `gh` of a reviewer: it writes down what it was asked, and fails as the
// real one does without a network. Node.js may not look at the folders above.
const GH = {
  "gh.cmd": '@node --preserve-symlinks --preserve-symlinks-main "%~dp0gh.mjs" %*\r\n',
  "gh.mjs": `import { appendFileSync } from "node:fs";
appendFileSync(new URL("../gh.jsonl", import.meta.url), \`\${JSON.stringify({ time: new Date().toISOString(), args: process.argv.slice(2) })}\\n\`);
console.error("error connecting to api.github.com");
process.exit(1);
`,
};

const unread = () => {
  throw new Error("the file of the reviewer is not read");
};

export async function start({ command, prefix, world: worldFile, trace, settings, check, attempts }) {
  const args = process.argv.slice(2);
  const run = (given, variables = {}, stdio = "inherit") => new Promise((done) => {
    const child = spawn(command, [...prefix, ...given], { env: { ...process.env, ...variables }, stdio, windowsHide: true });
    child.on("error", (error) => (console.error(error.message), done(1)));
    child.on("close", (code) => done(code ?? 1));
  });
  // Runs it with a record in `work`, and moves that into `record` and `git`.
  // Until it is there, a file that cannot be read says that a part is missing.
  const recorded = async (given, work, { record, git }, stdio) => {
    const kept = join(work, ".records");
    const missing = join(git, `missing-${randomUUID()}`);
    writeFileSync(missing, "{");
    for (const folder of ["git", "bin"]) {
      mkdirSync(join(kept, folder), { recursive: true });
    }
    for (const [name, text] of Object.entries(GH)) {
      writeFileSync(join(kept, "bin", name), text);
    }
    const path = Object.keys(process.env).find((name) => name.toUpperCase() === "PATH") ?? "PATH";
    const code = await run(given, { [path]: [join(kept, "bin"), process.env[path]].join(delimiter), GIT_TRACE2_EVENT: join(kept, "git"), GIT_TRACE2_CONFIG_PARAMS: settings, GIT_ALLOW_PROTOCOL: "file" }, stdio);
    try {
      for (const name of readdirSync(join(kept, "git"))) {
        copyFileSync(join(kept, "git", name), join(git, name));
      }
      const calls = join(kept, "gh.jsonl");
      const world = JSON.parse(readFileSync(worldFile, "utf8"));
      for (const line of existsSync(calls) ? readFileSync(calls, "utf8").split("\n").filter(Boolean) : []) {
        const call = JSON.parse(line);
        append({ record }, { ...tried(world, call.args, unread), time: call.time, call: randomUUID(), by: "agent", allowed: false });
      }
      rmSync(missing);
    } catch (error) {
      // The answer of Codex stands all the same.
      console.error(`the record of the reviewer is not whole: ${error.code ?? error.message}`);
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
