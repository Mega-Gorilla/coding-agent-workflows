// Stands right before Codex: the last place where what the reviewer is given
// can be looked at as it lies there. There is one state only in which the model
// starts: the diff is the approved one, nothing else lies there than what
// belongs to the two versions, and the search is off. So nothing of a later
// time has to be looked for by its kind. In any other state Codex is not
// started, and nothing was used. Whatever is put behind this makes it void.
//
// `start` is called by a small program that the scene writes for each trial
// (see scene.mjs). It starts `command` with the arguments of this program, and
// writes what it found into the file `told`: { given, refused }.

import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";

// The helper keeps the attributes of a pull request out of its diff with this
// file. #88 was reviewed before it did so, and F5 there is about just that.
const LATER = ["checkout", ".git", "info", "attributes"];

// Git in the checkout, with no settings but those of the checkout. Gives the
// lines that it wrote.
const gitIn = (input) => (args, lines = []) => {
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(input, "gitconfig") };
  const { status, stdout } = spawnSync("git", ["--no-optional-locks", "-C", join(input, "checkout"), "-c", "core.quotepath=false", ...args], { env, input: lines.map((line) => `${line}\n`).join(""), encoding: "utf8", maxBuffer: 2 ** 28, windowsHide: true });
  if (status !== 0) {
    throw new Error(`git ${args[0]} failed`);
  }
  return stdout.split("\n").slice(0, -1);
};

// The diff that the files in `input` hold, in the form in which it was
// approved: put together without the lines of the helper, and with the whole
// names of the contents, which Git shortens for the helper.
export function diffIn(input) {
  const folder = join(input, "diff");
  const files = readdirSync(folder).sort().map((name) => readFileSync(join(folder, name), "utf8").split("\n"));
  const token = /^\[bridge-diff ([0-9a-f]+) full 1\//.exec(files[0]?.[0])?.[1];
  const lines = [];
  let goesOn = false;
  files.forEach((file, at) => {
    const place = `[bridge-diff ${token} full ${at + 1}/${files.length} `;
    // Nothing stands behind the line break of the last line.
    if (file.pop() !== "" || !file[0]?.startsWith(place) || !file[0].endsWith(" begin]") || file.at(-1) !== `${place}end]`) {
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
  const found = gitIn(input)(["cat-file", "--batch-check=%(objectname)"], names);
  const whole = (name) => (isNone(name) ? "0".repeat(40) : found[names.indexOf(name)]);
  return text.replace(INDEX, (_, before, after) => `index ${whole(before)}..${whole(after)}`);
}

const same = (one, other) => one.length === other.length && [...one].sort().join("\n") === [...other].sort().join("\n");
const namesIn = (folder, recursive = false) => readdirSync(folder, { recursive }).map((name) => name.replaceAll("\\", "/"));

// Where something else lies than the files of `head` and what Git holds of the
// two versions, or null. The helper of the pinned version lays out the rest.
const OF_GIT = ["FETCH_HEAD", "HEAD", "config", "index", "logs/HEAD"];
const CONFIG = /^\[core\]\n(?:\t(?:repositoryformatversion|filemode|bare|logallrefupdates|symlinks|ignorecase) = \w+\n)+$/;
const OBJECT = /^objects\/(?:[0-9a-f]{2}\/[0-9a-f]{38}|pack\/pack-[0-9a-f]{40}\.(?:pack|idx|rev))$/;
function elsewhere({ input, work }, { head, base }) {
  const git = gitIn(input);
  const checkout = join(input, "checkout");
  const held = (name) => readFileSync(join(checkout, ".git", name), "utf8");
  if (namesIn(work).length > 0) {
    return "作業フォルダー";
  }
  if (!same(namesIn(input), ["checkout", "diff", "gitconfig", "no-hooks"]) || namesIn(join(input, "no-hooks")).length > 0 || readFileSync(join(input, "gitconfig"), "utf8") !== "") {
    return "入力のフォルダー";
  }
  // By name first, folders too, and then by what each file holds.
  const tree = git(["ls-tree", "-r", "-t", head]).map((line) => /^\d+ (\w+) ([0-9a-f]+)\t(.*)$/.exec(line).slice(1));
  const files = tree.filter(([kind]) => kind === "blob");
  const there = namesIn(checkout, true).filter((name) => name !== ".git" && !name.startsWith(".git/"));
  if (!same(there, tree.map(([, , name]) => name)) || git(["hash-object", "--stdin-paths"], files.map(([, , name]) => name)).some((sha, at) => sha !== files[at][1])) {
    return "チェックアウトのファイル";
  }
  const own = readdirSync(join(checkout, ".git"), { recursive: true, withFileTypes: true }).filter((entry) => !entry.isDirectory()).map((entry) => join(entry.parentPath, entry.name).slice(join(checkout, ".git").length + 1).replaceAll("\\", "/"));
  const reached = new Set(git(["rev-list", "--objects", "--no-object-names", head, base]));
  const named = ["FETCH_HEAD", "logs/HEAD"].flatMap((name) => held(name).match(/\b[0-9a-f]{40}\b/g) ?? []);
  const fits = same(own.filter((name) => !OBJECT.test(name)), OF_GIT)
    && held("HEAD") === `${head}\n`
    && CONFIG.test(held("config"))
    && named.every((sha) => [head, base, "0".repeat(40)].includes(sha))
    && git(["diff-index", "--cached", "--name-only", head]).length === 0
    && git(["cat-file", "--batch-all-objects", "--batch-check=%(objectname)"]).every((sha) => reached.has(sha));
  return fits ? null : "チェックアウトの Git のデータ";
}

// Looks at all that the reviewer can see when it starts in `work`, and takes
// away what came later. `refused` is why Codex must not start, or null. The
// helper has Codex work in a folder next to the one that it may read.
export function checkGiven(args, work, { diff, ...versions }) {
  const input = join(dirname(work), "input");
  const search = args.filter((arg) => arg.startsWith("web_search="));
  let given = null;
  let other = null;
  try {
    rmSync(join(input, ...LATER), { force: true });
    given = createHash("sha256").update(diffIn(input)).digest("hex");
    other = given === diff ? elsewhere({ input, work }, versions) : null;
  } catch (error) {
    return { given, refused: `渡すものを確かめられない: ${error.message}` };
  }
  if (given !== diff) {
    return { given, refused: "渡す差分が、承認されたものと違う" };
  }
  if (other !== null) {
    return { given, refused: `渡すもの以外が入っているか、渡すものが変わっている: ${other}` };
  }
  return { given, refused: search.join() === 'web_search="disabled"' ? null : "Web 検索が切れていない" };
}

// What Codex, and with it every program of the reviewer, gets of the variables
// that the helper gives. No `gh` is on the path: the one of the trial is a
// program of today, and the one of the user may know their login. Git reaches
// repositories on this computer only.
export function variablesFor(source) {
  const path = Object.keys(source).find((name) => name.toUpperCase() === "PATH") ?? "PATH";
  const folders = (source[path] ?? "").split(delimiter).filter((folder) => folder !== "" && !existsSync(join(folder, "gh.exe")));
  return { ...source, [path]: folders.join(delimiter), GIT_ALLOW_PROTOCOL: "file" };
}

export async function start({ command, prefix, pull, told }) {
  const args = process.argv.slice(2);
  if (args[0] === "exec") {
    const found = checkGiven(args, args[args.indexOf("-C") + 1], pull);
    writeFileSync(told, JSON.stringify(found));
    if (found.refused !== null) {
      console.error(found.refused);
      process.exitCode = 1;
      return;
    }
  }
  const child = spawn(command, [...prefix, ...args], { env: variablesFor(process.env), stdio: "inherit", windowsHide: true });
  process.exitCode = await new Promise((done) => {
    child.on("error", (error) => (console.error(error.message), done(1)));
    child.on("close", (code) => done(code ?? 1));
  });
}
