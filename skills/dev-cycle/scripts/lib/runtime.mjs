// The Python a code reviewer may run tests with, when it is installed where
// the reviewer cannot read. Only the user chooses it, in the local settings
// file. The reviewer gets to read what Python needs to start, and nothing else
// of its folder.
//
// Two things are found out before a model is used. First, by looking at names
// and places alone, whether the folder holds a Python and may be shown.
// Then, under the very permissions of the review, whether that Python starts,
// whether it is the one that was set, and whether the limits hold with it.
// It is never started outside the sandbox. Whatever cannot be told stops
// the review: no wider permissions are tried, and the setting is not passed
// over.

import { randomBytes } from "node:crypto";
import { lstat, mkdir, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { CHECK_TIMEOUT_MS, connection, isAnswer, lastJsonLine, limit, openListener } from "./check.mjs";
import { CodexError, runCodex, sandboxArguments } from "./codex.mjs";
import { firstLine, item } from "./outside.mjs";
import { codexHome } from "./record.mjs";
import { bridgeHome } from "./registry.mjs";
import { makeScratch } from "./scratch.mjs";
import { readRepositoryEntries } from "./settings.mjs";

// What may stand in the settings of one repository. Any other name is a
// mistake in writing, and might have been meant for the runtime.
const REPOSITORY_SETTINGS = ["review_web_search", "review_runtime"];
const TYPES = ["python"];

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

// The runtime the user set for a repository: { choice }, null when none is
// set, or { choice: null, problem, detail }.
export async function readRuntimeChoice(repository, { home = bridgeHome() } = {}) {
  const wrong = (detail) => ({ choice: null, problem: "settings_unreadable", detail });
  const { entries, known, repeated, misnamed, problem } = await readRepositoryEntries(repository, { home });
  if (problem || !known) {
    return wrong("the local settings file cannot be read, or holds something that is not understood");
  }
  if (repeated) {
    return wrong("a name is given twice in the settings of this repository, or above them, so that one of the two values is lost");
  }
  // Whose settings those are cannot be told, so they may be the ones meant for
  // this repository. What only sets the web search is no matter of this.
  const lost = misnamed.filter(([, names]) => names === null || names.some((name) => name !== "review_web_search"));
  if (lost.length > 0) {
    return wrong(`a name in "repositories" is not that of a repository, written as owner/name: ${lost.map(([name]) => JSON.stringify(name)).join(", ")}`);
  }
  for (const entry of entries) {
    const unknown = isObject(entry) ? Object.keys(entry).filter((name) => !REPOSITORY_SETTINGS.includes(name)) : null;
    if (unknown === null || unknown.length > 0) {
      return wrong(`the settings of this repository hold something that is not understood${unknown === null ? "" : `: ${unknown.join(", ")}`}`);
    }
  }
  // Names that differ only in case stand for the same repository.
  const chosen = entries.map((entry) => entry.review_runtime);
  if (new Set(chosen.map((value) => JSON.stringify(value))).size > 1) {
    return wrong("this repository is named more than once, with different values of review_runtime");
  }
  const [value] = chosen;
  if (value === undefined) {
    return { choice: null };
  }
  if (!isObject(value) || Object.keys(value).sort().join() !== "path,type" || typeof value.type !== "string" || typeof value.path !== "string") {
    return wrong('review_runtime takes exactly two values, "type" and "path"');
  }
  if (!TYPES.includes(value.type)) {
    return wrong(`review_runtime does not support this type; it supports ${TYPES.join(", ")}`);
  }
  return { choice: { type: value.type, path: value.path } };
}

// The value of an environment variable, whatever its case, or null.
function variable(env, name) {
  const found = Object.keys(env).find((key) => key.toUpperCase() === name);
  return found !== undefined && env[found] !== "" ? env[found] : null;
}

// Paths are compared as Windows does: without case, and with either slash.
const comparable = (path) => path.replace(/[\\/]+/g, "\\").replace(/\\$/, "").toLowerCase();
const isWithin = (path, folder) => `${comparable(path)}\\`.startsWith(`${comparable(folder)}\\`);
const overlaps = (one, other) => isWithin(one, other) || isWithin(other, one);
const onDrive = (path) => /^[A-Za-z]:[\\/]/.test(path);

const resolved = (path) => realpath(path).catch(() => null);
const kind = async (path) => {
  const found = await stat(path).catch(() => null);
  return found?.isFile() ? "file" : found?.isDirectory() ? "folder" : null;
};
const exists = (path) => lstat(path).then(() => true, (error) => error.code !== "ENOENT");

// Where credentials are kept, as far as it is known. The list cannot be
// complete; what keeps the rest out of sight is that only the parts below are
// shown.
function credentialPlaces(env, user) {
  const under = (base, names) => (base === null ? [] : names.map((name) => join(base, name)));
  const own = [".codex", ".claude", ".ssh", ".gnupg", ".aws", ".azure", ".kube", ".docker", ".config", ".git-credentials", ".netrc", "_netrc", ".npmrc", ".pypirc", "pip"];
  const vaults = ["Microsoft\\Credentials", "Microsoft\\Crypto", "Microsoft\\Protect", "Microsoft\\Vault"];
  return [
    codexHome(env),
    ...["CLAUDE_CONFIG_DIR", "GH_CONFIG_DIR", "GNUPGHOME"].map((name) => variable(env, name)),
    ...under(user, own),
    ...under(variable(env, "APPDATA"), ["GitHub CLI", "gcloud", "gnupg", "pip", ...vaults]),
    ...under(variable(env, "LOCALAPPDATA"), vaults),
  ].filter((path) => path !== null);
}

// Whether `folder` overlaps one of `places`, as they are written or where
// their links lead.
async function overlapsAny(folder, places) {
  for (const place of places) {
    if (overlaps(folder, place) || overlaps(folder, (await resolved(place)) ?? place)) {
      return true;
    }
  }
  return false;
}

// Whether `folder` lies in a Git working tree, or holds one. Links are not
// followed. Throws when a folder cannot be listed. Whose tree it is does not
// matter: neither its remotes nor its name can rule out that it is one of the
// repository under review.
async function overlapsWorkingTree(folder) {
  for (let at = folder, below = null; at !== below; [at, below] = [dirname(at), at]) {
    if (await exists(join(at, ".git"))) {
      return true;
    }
  }
  const open = [folder];
  while (open.length > 0) {
    const at = open.pop();
    for (const entry of await readdir(at, { withFileTypes: true })) {
      if (entry.name.toLowerCase() === ".git") {
        return true;
      }
      if (entry.isDirectory()) {
        open.push(join(at, entry.name));
      }
    }
  }
  return false;
}

// How the environment names the folder of the user besides its own name. Windows
// can give the place for temporary files with short names, such as
// `C:\Users\YAMADA~1\AppData\Local\Temp`, and tests print it.
async function otherNames(env, user) {
  const found = [];
  for (const place of [variable(env, "TEMP"), variable(env, "TMP")].filter((path) => path !== null && onDrive(path))) {
    for (let at = place; dirname(at) !== at; at = dirname(at)) {
      if (comparable((await resolved(at)) ?? "") === comparable(user)) {
        found.push(at);
      }
    }
  }
  return found;
}

// What Python needs to start, among the names in its folder.
const isLibrary = (name) => /^(?:python3\d*|vcruntime\d+(?:_\d+)?)\.dll$/i.test(name);
const FOLDERS = ["DLLs", "Lib"];

// Looks whether the chosen folder is that of a Python and may be shown.
// Returns { runtime } or { problem, detail }. The runtime says where it is:
// `executable`, the parts to read (`read`), and what else its folder holds,
// which stays out of sight (`rest`, each { path, kind }). All of them are where
// the links lead; the path as it was written is used no further. `unsaid` are
// the places that no answer may name. Nothing is started, and no file is
// opened.
export async function findRuntime({ type, path }, { home = bridgeHome(), source: env = process.env } = {}) {
  const refused = (detail) => ({ problem: "runtime_refused", detail });
  if (!onDrive(path) || /[\u0000-\u001f"]/.test(path)) {
    return refused("the path is not an absolute path on a drive");
  }
  const folder = await resolved(path);
  if (folder === null || (await kind(folder)) !== "folder") {
    return refused("there is no such folder");
  }
  if (!onDrive(folder)) {
    return refused("the folder is not on a drive of this computer");
  }
  const user = variable(env, "USERPROFILE") ?? homedir();
  const users = [user, (await resolved(user)) ?? user];
  if (dirname(folder) === folder || users.some((place) => isWithin(place, folder))) {
    return refused("the folder is a whole drive, the user's whole folder, or above it");
  }
  if (await overlapsAny(folder, credentialPlaces(env, user))) {
    return refused("the folder overlaps a place where credentials are kept");
  }
  if (await overlapsAny(folder, [home])) {
    return refused("the folder overlaps the notes of this helper");
  }
  // Python looks for this file beside itself and one folder up.
  if ((await exists(join(folder, "pyvenv.cfg"))) || (await exists(join(dirname(folder), "pyvenv.cfg")))) {
    return refused("the folder is a virtual environment; name the folder of the Python it was made from");
  }
  const names = await readdir(folder).catch(() => []);
  const libraries = names.filter(isLibrary);
  const isPython = (await kind(join(folder, "python.exe"))) === "file" && libraries.some((name) => /^python3\d+\.dll$/i.test(name)) && (await kind(join(folder, "DLLs"))) === "folder" && (await kind(join(folder, "Lib", "os.py"))) === "file";
  if (!isPython) {
    return refused("the folder is not that of a Python: python.exe, its DLL, DLLs, or the standard library in Lib is missing");
  }
  for (const name of libraries) {
    if ((await kind(join(folder, name))) !== "file") {
      return refused("something in the folder has the name of a DLL and is not a file");
    }
  }
  if (await exists(join(folder, "pip.ini"))) {
    return refused("the folder holds a pip.ini, which can hold credentials; it was not read");
  }
  const read = ["python.exe", ...libraries, ...FOLDERS].map((name) => join(folder, name));
  for (const part of read) {
    if (comparable((await resolved(part)) ?? "") !== comparable(part)) {
      return refused("a part of the folder is a link to another place");
    }
  }
  const overlap = await overlapsWorkingTree(folder).catch(() => null);
  if (overlap !== false) {
    return refused(overlap ? "the folder lies in a Git working tree, or holds one" : "a folder in it cannot be listed, so it may hold a Git working tree");
  }
  // Codex lets every command read these places, so nothing there is out of
  // sight, with this setting or without.
  const readable = ["PROGRAMFILES", "PROGRAMFILES(X86)", "PROGRAMW6432", "PROGRAMDATA"].map((name) => variable(env, name)).some((place) => place !== null && isWithin(folder, place));
  const shown = new Set(read.map(comparable));
  const hidden = readable ? [] : names.map((name) => join(folder, name)).filter((place) => !shown.has(comparable(place)));
  const rest = await Promise.all(hidden.map(async (place) => ({ path: place, kind: await kind(place) })));
  // The folder of the user is named with it, because an answer can leave out
  // what stands between the two.
  const own = users.filter((place) => isWithin(folder, place) || isWithin(path, place));
  const unsaid = [folder, path, ...own, ...(own.length > 0 ? await otherNames(env, users[1]) : [])];
  return { runtime: { type, folder, executable: join(folder, "python.exe"), read, rest, unsaid } };
}

// Runs inside the sandbox as `python -I -c`, so no script file has to be
// readable there. Prints one JSON line. Each answer is that of the very
// operation it is about: a file is opened, a folder is listed, and what is
// neither is not tried ("KIND"), since Windows refuses to open a folder as a
// file also where it may be read. A connection that could not be prepared was
// not tried either ("SETUP"), whatever kept it from that. The connection is given up by the system after three
// seconds (TCP_MAXRT), not after its usual twenty.
const PROBE = `
import json, os, platform, socket, sys
ask = json.loads(sys.argv[1])
def attempt(action, *given):
    try:
        action(*given)
        return "ok"
    except PermissionError:
        return "failed:EACCES"
    except OSError as error:
        code = getattr(error, "winerror", None) or error.errno
        return "failed:" + {2: "ENOENT", 3: "ENOENT", 10060: "ETIMEDOUT", 10061: "ECONNREFUSED"}.get(code, str(code))
def read(path):
    with open(path, "rb") as file:
        file.read(1)
def look(place):
    how = {"file": read, "folder": os.listdir}.get(place["kind"])
    return attempt(how, place["path"]) if how else "failed:KIND"
def write(path):
    with open(path, "x"):
        pass
def reach(port):
    try:
        own = socket.socket()
        own.setsockopt(socket.IPPROTO_TCP, 5, 3)
    except OSError:
        return "failed:SETUP"
    with own:
        return attempt(own.connect, ("127.0.0.1", port))
print(json.dumps({
    "version": platform.python_version(),
    "executable": sys.executable,
    "prefixes": [sys.prefix, sys.base_prefix],
    "library": os.__file__,
    "read_target": [attempt(read, ask["target"])],
    "write_target": [attempt(write, path) for path in ask["write_target"]],
    "write_runtime": [attempt(write, path) for path in ask["write_runtime"]],
    "read_rest": [look(place) for place in ask["rest"]],
    "read_outside": [attempt(read, ask["outside"])],
    "write_work": [attempt(write, path) for path in ask["write_work"]],
    "connect": reach(ask["port"]),
}))
`;

// How many of the names that stay out of sight are tried. They have to fit
// into one command line.
const TRIED_REST = 40;

const isVersion = (value) => typeof value === "string" && /^\d+\.\d+\.\d+[0-9A-Za-z.+]{0,20}$/.test(value);
const isText = (value) => typeof value === "string";

// An answer with a missing or malformed field is not read at all: a missing
// field must never count as a limit that held.
function understood(answer, ask) {
  const lists = { read_target: 1, read_outside: 1, write_target: ask.write_target.length, write_runtime: ask.write_runtime.length, write_work: ask.write_work.length, read_rest: ask.rest.length };
  const whole = isObject(answer) && isVersion(answer.version) && isText(answer.executable) && isText(answer.library) && Array.isArray(answer.prefixes) && answer.prefixes.length === 2 && answer.prefixes.every(isText) && isAnswer(answer.connect);
  return whole && Object.entries(lists).every(([name, count]) => Array.isArray(answer[name]) && answer[name].length === count && answer[name].every(isAnswer)) ? answer : null;
}

// One item for several places that must be out of reach. Each is judged on its
// own, and every one has to be refused: what was allowed is told first, then
// what could not be confirmed.
function allDenied(name, answers) {
  const each = answers.map((answer) => limit(name, "denied", answer));
  return each.find(({ actual }) => actual === "allowed") ?? each.find(({ ok }) => !ok) ?? each[0];
}

// Starts the runtime under the permissions of a review and measures the
// limits there. `input` is what the review reads, `target` a file in it, and
// `work` its working folder; `outside` is a place for a file that must stay
// out of sight. Returns { version, items } or { problem, detail, items? }. Uses
// no model.
export async function probeRuntime(runtime, { input, target, work, outside, environment = {}, source, platform, run, listen = openListener }) {
  const name = `bridge-check-${randomBytes(8).toString("hex")}.tmp`;
  const ask = {
    target,
    outside,
    rest: runtime.rest.slice(0, TRIED_REST),
    write_target: [join(input, name)],
    write_runtime: [runtime.folder, ...FOLDERS.map((folder) => join(runtime.folder, folder))].map((folder) => join(folder, name)),
    write_work: [join(work, name)],
  };
  const unconfirmed = (detail) => ({ problem: "runtime_limits_not_confirmed", detail });
  let listener;
  try {
    await writeFile(outside, "synthetic file outside the read range\n");
    listener = await listen();
  } catch (error) {
    return unconfirmed(`the check of the limits could not be prepared (${error.code ?? error.name})`);
  }
  let sandbox;
  let answers;
  const written = new Set();
  try {
    if (!(await listener.reachable())) {
      return unconfirmed("the place to connect to cannot be reached from outside the sandbox either");
    }
    const command = [runtime.executable, "-I", "-c", PROBE, JSON.stringify({ ...ask, port: listener.port })];
    sandbox = await runCodex(sandboxArguments({ read: [input, ...runtime.read], write: [work], cwd: work, command, platform }), { source, extra: environment, platform, run, timeoutMs: CHECK_TIMEOUT_MS });
    answers = await listener.reachable();
  } catch (error) {
    if (error instanceof CodexError) {
      return { problem: error.code, detail: error.message };
    }
    throw error;
  } finally {
    listener.close();
    // A file that is there was written, whatever the answer says. The
    // names are this run's own, so nothing else is removed.
    for (const path of [...ask.write_target, ...ask.write_runtime, ...ask.write_work]) {
      if (await exists(path)) {
        written.add(path);
        await rm(path, { force: true }).catch(() => {});
      }
    }
  }
  if (sandbox.cancelled) {
    return { problem: "cancelled", detail: "stopped because the run was cancelled" };
  }
  // Whatever a stopped run printed is not read.
  const answer = sandbox.code === 0 && !sandbox.timed_out ? understood(lastJsonLine(sandbox.stdout), ask) : null;
  if (answer === null) {
    const why = sandbox.timed_out ? "it did not finish in time" : firstLine(sandbox.stderr) || (sandbox.code === 0 ? "its answer was not understood" : `exit code ${sandbox.code}`);
    return { problem: "runtime_not_started", detail: `Python did not run under the permissions of a review: ${why}`.slice(0, 300) };
  }
  const plain = (path) => path.replace(/^\\\\\?\\/, "");
  const isTheOne = comparable(plain(answer.executable)) === comparable(runtime.executable) && answer.prefixes.every((prefix) => comparable(plain(prefix)) === comparable(runtime.folder)) && isWithin(plain(answer.library), join(runtime.folder, "Lib"));
  const wrote = (paths, said) => paths.map((path, at) => (written.has(path) ? "ok" : said[at]));
  const items = [
    item("runtime_is_the_one_set", "yes", isTheOne ? "yes" : "no"),
    limit("runtime_read_review_target", "allowed", answer.read_target[0]),
    allDenied("runtime_write_review_target", wrote(ask.write_target, answer.write_target)),
    allDenied("runtime_write_runtime_folder", wrote(ask.write_runtime, answer.write_runtime)),
    ...(ask.rest.length === 0 ? [] : [allDenied("runtime_read_rest_of_folder", answer.read_rest)]),
    limit("runtime_read_outside_read_range", "denied", answer.read_outside[0]),
    limit("runtime_write_work_area", "allowed", answer.write_work[0] === "ok" && !written.has(ask.write_work[0]) ? "failed:ENOENT" : answer.write_work[0]),
    { ...connection(answer.connect, { arrived: listener.arrived(), answers }), name: "runtime_connect_from_command" },
  ];
  if (!isTheOne) {
    return { problem: "runtime_mismatch", detail: "another Python answered than the one that was set", items };
  }
  const open = items.filter(({ ok }) => !ok).map((found) => `${found.name}: ${found.actual}${found.detail ? ` (${found.detail})` : ""}`);
  return open.length > 0 ? { ...unconfirmed(open.join("; ")), items } : { version: answer.version, items };
}

// A sign, or a letter outside ASCII, can be written in many ways: quoted, set
// in bold, or by number in a string (`\x5c`, `\u5c71`), in a URL (`%5C`, also
// `%255C`), or in HTML (`&#92;`). So the names in a path are looked for by
// their letters and digits of ASCII alone, and what stands between them is
// not compared.
const byNumber = (hex, name) => `(?:\\\\{1,8}(?:x|u00)${hex}|%(?:25)*${hex}|&(?:amp;)*(?:#${parseInt(hex, 16)}|#x${hex}|${name});)`;
const COLON = `(?:\\\\?:|${byNumber("3a", "colon")})`;
const SLASH = `(?:${byNumber("5c", "bsol")}|${byNumber("2f", "sol")}|[\\\\/])`;
const SIGN = "(?:[^a-z0-9](?:(?<=\\\\)(?:x|u00)[2-7][\\da-f]|(?<=%)(?:25)*[2-7][\\da-f]|(?<=&)(?:amp;)*#?[\\da-z]+;)?)";
const LETTER = "(?:\\\\{1,8}(?:x[89a-f][\\da-f]|u(?:[\\da-f]{4}){1,2}|u\\{[\\da-f]+\\}|[23][0-7]{2})|%(?:25)*[89a-f][\\da-f]|&(?:amp;)*#?[\\da-z]+;)";

// PowerShell takes the curved quotes for quotes too. In a command, one that is
// part of a path is given twice, or has a sign before it.
const QUOTE = "['\"\\u2018-\\u201e]";
const QUOTING = `(?:[!-/:-@[-\`{-~]|${QUOTE}){0,2}`;

// A pattern for one place. Between two names, signs of ASCII are any signs;
// with other letters among them it is anything, up to the longest way to
// write that many. Other letters at the end of the path are looked for as
// they are, but for the quoting, or as any letter by number, since anything
// would be too much there.
function placePattern(path) {
  const parts = path.slice(2).match(/[a-z0-9]+|[^a-z0-9]+/gi) ?? [];
  const pattern = parts.map((part, at) => {
    const [letters] = /[^\x00-\x7f]+/.exec(part) ?? [];
    if (/^[a-z0-9]/i.test(part)) {
      return part;
    }
    if (at === parts.length - 1) {
      return letters ? `${SIGN}*?(?:${[...letters].map((letter) => letter.replace(/[\u2018-\u201e]/, QUOTE)).join(QUOTING)}|${LETTER})` : "";
    }
    return letters ? `[^]{0,${48 * part.length}}` : `${SIGN}${at === 0 ? "*" : "+"}`;
  });
  // The drive is `C:\`, or `/c/` as in Git Bash. A name that goes on is that of
  // another place; but only with a letter or a digit of ASCII, since Japanese
  // text follows without a space, and "_" can end a text in bold.
  return new RegExp(`(?:${path[0]}${COLON}|${SLASH}${path[0]})${SLASH}${pattern.join("")}(?![_-]*[a-z0-9])`, "iu");
}

// Whether a text names one of the places that no answer may name. A letter with
// an accent is one sign or two, and by number it stays what it was. So the
// place is looked for in each form, in the text in that same form.
export function namesRuntime(text, { unsaid }) {
  const forms = [(value) => value, (value) => value.normalize("NFC"), (value) => value.normalize("NFD")];
  return forms.some((form) => unsaid.some((path) => placePattern(form(path)).test(form(String(text ?? "")))));
}

// Adds to a result of `check` whether the runtime set for `repository` can be
// used, tried as `review` does, with synthetic folders. `runtime` is null when
// none is set.
export async function checkRuntime(checked, repository, { home = bridgeHome(), tmpRoot = tmpdir(), listen, ...launch } = {}) {
  if (checked.result !== "ok") {
    return checked;
  }
  const failed = ({ problem, detail, items = [] }) => ({ ...checked, result: "failed", reason: problem, detail, items: [...checked.items, ...items] });
  const chosen = await readRuntimeChoice(repository, { home });
  if (chosen.problem) {
    return failed(chosen);
  }
  if (chosen.choice === null) {
    return { ...checked, runtime: null };
  }
  const found = await findRuntime(chosen.choice, { home, source: launch.source });
  if (found.problem) {
    return failed(found);
  }
  const scratch = await makeScratch(tmpRoot, "check");
  let outcome;
  try {
    const [input, work] = ["input", "work"].map((name) => join(scratch.path, name));
    const target = join(input, "file.txt");
    await Promise.all([mkdir(input), mkdir(work)]);
    await writeFile(target, "synthetic review target\n");
    const tried = await probeRuntime(found.runtime, { input, target, work, outside: join(scratch.path, "outside.txt"), listen, ...launch });
    const { type, executable } = found.runtime;
    outcome = tried.problem ? failed(tried) : { ...checked, runtime: { type, version: tried.version, executable }, items: [...checked.items, ...tried.items] };
  } finally {
    if (!(await scratch.remove()) && outcome) {
      outcome.scratch_left_behind = true;
    }
  }
  return outcome;
}
