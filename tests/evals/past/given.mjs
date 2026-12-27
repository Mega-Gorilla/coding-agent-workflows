// Stands between the helper and Codex: the last place where what the reviewer
// is given can be looked at as it lies there. The model starts only when the
// files of the diff hold the approved one and the search is off. Otherwise
// Codex is not started, and nothing was used.
//
// `start` is called by a small program that the scene writes for each trial
// (see scene.mjs). It starts `command` with the arguments of this program, and
// writes what it found into the file `told`: { given, refused }.

import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

// The helper keeps the attributes of a pull request out of its diff with this
// file. #88 was reviewed before it did so, and F5 there is about just that.
const LATER = ["checkout", ".git", "info", "attributes"];

// The diff that the files in `input` hold, in the form in which it was
// approved: put together without the lines of the helper, and with the whole
// names of the contents, which Git shortens for the helper.
export function diffIn(input) {
  const folder = join(input, "diff");
  const files = readdirSync(folder).sort().map((name) => readFileSync(join(folder, name), "utf8").split("\n").slice(0, -1));
  const token = /^\[bridge-diff ([0-9a-f]+) full 1\//.exec(files[0]?.[0])?.[1];
  const lines = [];
  let goesOn = false;
  files.forEach((file, at) => {
    const place = `[bridge-diff ${token} full ${at + 1}/${files.length} `;
    if (!file[0].startsWith(place) || !file[0].endsWith(" begin]") || file.at(-1) !== `${place}end]`) {
      throw new Error("the files of the diff are not whole");
    }
    for (const line of file.slice(1, -1)) {
      if (line === `[bridge-diff ${token} the line above is cut here and continues on the next line]`) {
        goesOn = true;
      } else {
        lines.push(goesOn ? lines.pop() + line : line);
        goesOn = false;
      }
    }
  });
  const text = `${lines.join("\n")}\n`.replace(/␍([␍r])/g, (_, mark) => (mark === "r" ? "\r" : mark));
  const INDEX = /^index ([0-9a-f]+)\.\.([0-9a-f]+)/gm;
  const isNone = (name) => /^0+$/.test(name);
  const names = [...new Set([...text.matchAll(INDEX)].flatMap(([, before, after]) => [before, after]))].filter((name) => !isNone(name));
  const { stdout } = spawnSync("git", ["--git-dir", join(input, "checkout", ".git"), "cat-file", "--batch-check=%(objectname)"], { input: `${names.join("\n")}\n`, encoding: "utf8", windowsHide: true });
  const found = stdout.split("\n");
  const whole = (name) => (isNone(name) ? "0".repeat(40) : found[names.indexOf(name)]);
  return text.replace(INDEX, (_, before, after) => `index ${whole(before)}..${whole(after)}`);
}

// Looks at what lies in `input`, the folder that the reviewer may read, and
// takes away what came later. `refused` is why Codex must not start, or null.
export function checkGiven(args, input, diff) {
  let given = null;
  try {
    rmSync(join(input, ...LATER), { force: true });
    given = createHash("sha256").update(diffIn(input)).digest("hex");
  } catch (error) {
    return { given, refused: `渡すものを確かめられない: ${error.message}` };
  }
  const search = args.filter((arg) => arg.startsWith("web_search="));
  return { given, refused: given !== diff ? "渡す差分が、承認されたものと違う" : search.join() !== 'web_search="disabled"' ? "Web 検索が切れていない" : null };
}

export async function start({ command, prefix, diff, told }) {
  const args = process.argv.slice(2);
  if (args[0] === "exec") {
    // The helper has Codex work in a folder next to the one that it may read.
    const found = checkGiven(args, join(dirname(args[args.indexOf("-C") + 1]), "input"), diff);
    writeFileSync(told, JSON.stringify(found));
    if (found.refused !== null) {
      console.error(found.refused);
      process.exitCode = 1;
      return;
    }
  }
  const child = spawn(command, [...prefix, ...args], { stdio: "inherit", windowsHide: true });
  process.exitCode = await new Promise((done) => {
    child.on("error", (error) => (console.error(error.message), done(1)));
    child.on("close", (code) => done(code ?? 1));
  });
}
