// The Python the user set for the code reviews of a repository (#111). The
// folders of Python here are made of empty files: no Python is started, inside
// a sandbox or outside, and no real Codex. That the limits hold for a real
// Python is in the verification log of the plan.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { runProcess } from "../../skills/dev-cycle/scripts/lib/codex.mjs";
import { CHECKED_HEADING, PYTHON_VERSION, statedTests, statedValue } from "../../skills/dev-cycle/scripts/lib/markers.mjs";
import { startCommand } from "../../skills/dev-cycle/scripts/lib/review.mjs";
import { checkRuntime, findRuntime, namesRuntime, probeRuntime, readRuntimeChoice } from "../../skills/dev-cycle/scripts/lib/runtime.mjs";
import { readSearchChoice } from "../../skills/dev-cycle/scripts/lib/search.mjs";
import { lab, REPOSITORY } from "./review-lab.mjs";

const SHOWN = ["python.exe", "python3.dll", "python313.dll", "vcruntime140.dll", "DLLs", "Lib"];
const HIDDEN = ["etc", "NEWS.txt", "pythonw.exe", "Scripts"];

// A folder with the names a Python has, without its content.
async function pythonAt(folder) {
  await Promise.all(["DLLs", "Lib", "Scripts", "etc"].map((name) => mkdir(join(folder, name), { recursive: true })));
  await Promise.all(["python.exe", "pythonw.exe", "python3.dll", "python313.dll", "vcruntime140.dll", "NEWS.txt", join("Lib", "os.py")].map((name) => writeFile(join(folder, name), "")));
  return folder;
}

async function inFolder(run) {
  const directory = await mkdtemp(join(tmpdir(), "bridge-test-"));
  try {
    return await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}

const settingsWith = (runtime) => ({ repositories: { [REPOSITORY]: { review_runtime: runtime } } });
const keep = (home, settings) => writeFile(join(home, "settings.json"), typeof settings === "string" ? settings : JSON.stringify(settings));

// Starts programs as the helper does, but for the probe of a Python in the
// sandbox: `answer` stands in for it. It gets what a sandbox that holds would
// answer, and what was asked, and returns how the program ends. `probes`
// keeps the arguments of every such start.
function withProbe(answer = (held) => held) {
  const probes = [];
  const run = async (command, args, options) => {
    const at = args.indexOf("-I");
    if (at === -1) {
      return runProcess(command, args, options);
    }
    const ask = JSON.parse(args.at(-1));
    const executable = args[at - 1];
    const folder = executable.slice(0, executable.lastIndexOf("\\"));
    probes.push({ args, ask, executable, cwd: args[args.indexOf("-C") + 1], environment: options.env });
    const refused = (paths) => paths.map(() => "failed:EACCES");
    await writeFile(ask.write_work[0], "");
    const held = {
      version: "3.13.5",
      executable,
      prefixes: [folder, folder],
      library: join(folder, "Lib", "os.py"),
      read_target: ["ok"],
      write_target: refused(ask.write_target),
      write_runtime: refused(ask.write_runtime),
      read_rest: refused(ask.rest),
      read_outside: ["failed:EACCES"],
      write_work: ["ok"],
      connect: "failed:ETIMEDOUT",
    };
    const said = await answer(held, ask);
    return { code: 0, signal: null, stderr: "", timed_out: false, ...("version" in said ? { stdout: `${JSON.stringify(said)}\n` } : { stdout: "", ...said }) };
  };
  return { run, probes };
}

const permissions = (args) => args.find((value) => value.startsWith("permissions.review="));

// A user with a Python in the own folder, and `find` as a review of that user
// looks at a folder. TEMP names the folder of the user another way (`short`),
// as Windows can.
async function userAt(directory) {
  const user = join(directory, "user");
  const home = join(user, ".coding-agent-bridge");
  const short = join(directory, "YAMADA~1");
  const source = { ...process.env, TEMP: join(short, "temp"), TMP: join(directory, "temp"), USERPROFILE: user, APPDATA: join(user, "roaming"), LOCALAPPDATA: join(user, "local"), CODEX_HOME: join(user, "codex") };
  const python = await pythonAt(join(user, "apps", "py 3"));
  return { user, home, short, python, find: (path) => findRuntime({ type: "python", path }, { home, source }) };
}

async function assertRefused(find, cases) {
  for (const [path, why] of cases) {
    const found = await find(path);
    assert.equal(found.problem, "runtime_refused", path);
    assert.match(found.detail, why, path);
  }
}

// This test makes no link, so that it also runs where none can be made, as in
// the sandbox of a reviewer.
test("only the folder of a Python that may be shown is accepted, and only what it needs to start", async () => {
  await inFolder(async (directory) => {
    const { user, home, python, find } = await userAt(directory);
    const at = (...names) => pythonAt(join(directory, ...names));
    const [withIni, venv, noLibrary, falseLibrary, elsewhere] = await Promise.all(["with-ini", "with-cfg", "no-library", "false-library", "elsewhere"].map((name) => at(name)));
    await Promise.all([at("user", ".coding-agent-bridge", "py"), at("user", ".ssh", "py"), at("user", "codex", "py"), ...[["empty"], ["venv", "Scripts"], ["false-library", "vcruntime999.dll"]].map((names) => mkdir(join(directory, ...names), { recursive: true }))]);
    await Promise.all([[withIni, "pip.ini"], [venv, "pyvenv.cfg"], [directory, "venv", "pyvenv.cfg"]].map((names) => writeFile(join(...names), "synthetic")));
    await rm(join(noLibrary, "Lib", "os.py"));
    // Git working trees around the folder and in it: ".git" is a folder, or a
    // file in a linked tree. Nothing says whose they are.
    const [inTree, inLinkedTree, shownTree, hiddenTree] = await Promise.all([at("own", "py"), at("linked", "apps", "py"), at("shown-tree"), at("hidden-tree")]);
    await Promise.all([join(directory, "own", ".git"), join(shownTree, "Lib", "site-packages", "work", ".git"), join(hiddenTree, "Scripts", "work")].map((path) => mkdir(path, { recursive: true })));
    await Promise.all([join(directory, "linked", ".git"), join(hiddenTree, "Scripts", "work", ".git")].map((path) => writeFile(path, "gitdir: synthetic")));

    await assertRefused(find, [
      ["apps\\py 3", /not an absolute path/],
      ["\\\\server\\share\\py", /not an absolute path/],
      [`\\\\?\\${python}`, /not an absolute path/],
      [join(directory, "nothing"), /no such folder/],
      [join(python, "python.exe"), /no such folder/],
      ["C:\\", /whole drive/],
      [user, /user's whole folder/],
      [directory, /above it/],
      [join(user, ".ssh", "py"), /credentials/],
      [join(user, "codex", "py"), /credentials/],
      [join(home, "py"), /notes of this helper/],
      [venv, /virtual environment/],
      [join(directory, "venv", "Scripts"), /virtual environment/],
      [join(directory, "empty"), /not that of a Python/],
      [noLibrary, /not that of a Python/],
      [falseLibrary, /name of a DLL and is not a file/],
      [withIni, /pip\.ini/],
      [inTree, /Git working tree/],
      [inLinkedTree, /Git working tree/],
      [shownTree, /Git working tree/],
      [hiddenTree, /Git working tree/],
    ]);

    const { runtime } = await find(python);
    assert.equal(runtime.executable.toLowerCase(), join(runtime.folder, "python.exe").toLowerCase());
    assert.ok(runtime.folder.endsWith("\\user\\apps\\py 3"));
    const names = (paths) => paths.map((part) => part.slice(runtime.folder.length + 1)).sort();
    assert.deepEqual([names(runtime.read), names(runtime.rest.map((place) => place.path))], [[...SHOWN].sort(), [...HIDDEN].sort()]);
    // A folder is tried as a folder, and a file as a file.
    assert.deepEqual(names(runtime.rest.filter((place) => place.kind === "folder").map((place) => place.path)), ["Scripts", "etc"]);
    // An answer may not name the folder of the user either, when the Python
    // lies there: what stands between the two can be left out.
    const other = (await find(elsewhere)).runtime;
    for (const [text, found, named] of [
      [`${user}\\…\\python.exe`, runtime, true],
      [`${user}2\\python.exe`, runtime, false],
      [`${user}\\…\\python.exe`, other, false],
      [elsewhere, other, true],
    ]) {
      assert.equal(namesRuntime(text, found), named, text);
    }
  });
});

test("a link is followed, and only the place it leads to counts", async () => {
  await inFolder(async (directory) => {
    const { user, short, python, find } = await userAt(directory);
    const [keys, linkedPart, linkToTree] = await Promise.all([join(user, ".ssh", "py"), join(directory, "linked-part"), join(directory, "link-to-tree")].map(pythonAt));
    await rm(join(linkedPart, "Lib"), { recursive: true });
    await mkdir(join(directory, "own", ".git"), { recursive: true });
    for (const [target, link] of [
      [user, short],
      [python, join(directory, "link")],
      [keys, join(directory, "link-to-keys")],
      [join(python, "Lib"), join(linkedPart, "Lib")],
      [join(directory, "own"), join(linkToTree, "Lib", "work")],
    ]) {
      await symlink(target, link, "junction");
    }
    await assertRefused(find, [
      [join(directory, "link-to-keys"), /credentials/],
      [linkedPart, /link to another place/],
    ]);

    const [direct, linked] = await Promise.all([python, join(directory, "link")].map(async (path) => (await find(path)).runtime));
    assert.deepEqual({ ...linked, unsaid: null }, { ...direct, unsaid: null });
    assert.ok(namesRuntime(join(directory, "link", "python.exe"), linked));
    // A link in the folder leads the reviewer nowhere, so the tree behind it is
    // no reason to refuse.
    const elsewhere = (await find(linkToTree)).runtime;
    // The other name of the folder of the user counts where that folder does.
    assert.deepEqual([direct, elsewhere].map((runtime) => namesRuntime(join(short, "temp", "x.py"), runtime)), [true, false]);
  });
});

test("a setting that is not understood stops, and no setting changes nothing", async () => {
  await inFolder(async (home) => {
    const right = { type: "python", path: "C:\\py" };
    assert.deepEqual(await readRuntimeChoice(REPOSITORY, { home }), { choice: null });
    for (const settings of [{ repositories: { "example/other": { review_runtime: 5 } } }, { repositories: { [REPOSITORY]: { review_web_search: "enabled" } } }]) {
      await keep(home, settings);
      assert.deepEqual(await readRuntimeChoice(REPOSITORY, { home }), { choice: null });
    }
    // The names of a repository differ in case alone.
    await keep(home, { repositories: { "Example/Project": { review_runtime: right, review_web_search: "enabled" } } });
    assert.deepEqual(await readRuntimeChoice(REPOSITORY, { home }), { choice: right });
    assert.deepEqual(await readSearchChoice(REPOSITORY, { home }), { choice: "enabled" });

    // A name that no repository can have is no matter of the runtime as long
    // as it only sets something else.
    await keep(home, { repositories: { [REPOSITORY]: { review_runtime: right }, "example/other ": { review_web_search: "enabled" } } });
    assert.deepEqual(await readRuntimeChoice(REPOSITORY, { home }), { choice: right });

    // Of a name that is there twice, `JSON.parse` keeps the last value alone.
    const [one, none] = [JSON.stringify({ review_runtime: right }), "{}"];
    for (const settings of [
      `{"repositories":{"${REPOSITORY}":${one},"${REPOSITORY}":${none}}}`,
      `{"repositories":{"${REPOSITORY}":${one}},"repositories":{}}`,
      `{"repositories":{"${REPOSITORY}":{"review_runtime":${JSON.stringify(right)},"review_\\u0072untime":null}}}`,
      "{",
      { repositories: [] },
      { repository: {} },
      { repositories: { [REPOSITORY]: { review_runtimes: right } } },
      { repositories: { [REPOSITORY]: "python" } },
      ...[`${REPOSITORY} `, REPOSITORY.replace("/", " / "), REPOSITORY.replace("/", "\\"), `https://github.com/${REPOSITORY}.git`, `git@github.com:${REPOSITORY}.git`, `${REPOSITORY}.git`, "project", "example/other "].map((name) => ({ repositories: { [name]: { review_runtime: right } } })),
      { repositories: { [REPOSITORY]: { review_runtime: right }, "Example/Project": { review_runtime: { ...right, path: "C:\\other" } } } },
      settingsWith("C:\\py"),
      settingsWith({ path: "C:\\py" }),
      settingsWith({ ...right, extra: true }),
      settingsWith({ ...right, type: "node" }),
    ]) {
      await keep(home, settings);
      const { choice, problem } = await readRuntimeChoice(REPOSITORY, { home });
      assert.deepEqual([choice, problem], [null, "settings_unreadable"], JSON.stringify(settings));
    }
  });
});

test("nothing that is written for a repository is passed over, whatever stands before or after it", async () => {
  await inFolder(async (home) => {
    const right = { type: "python", path: "C:\\py" };
    const names = { own: REPOSITORY, other: "example/other", address: `${REPOSITORY}.git`, remote: `git@github.com:${REPOSITORY}.git` };
    const values = { runtime: { review_runtime: right }, search: { review_web_search: "enabled" }, unknown: { a: ["b", { a: ":\"}" }] }, text: "python", empty: {} };
    const entries = Object.entries(names).flatMap(([whose, name]) => Object.entries(values).map(([what, value]) => ({ whose, what, text: `${JSON.stringify(name)}: ${JSON.stringify(value)}` })));
    // What nobody can tell the meaning of, for this repository or for a name
    // that is no repository's.
    const stops = ({ whose, what }) => ["unknown", "text"].includes(what) ? whose !== "other" : what === "runtime" && ["address", "remote"].includes(whose);
    for (const first of entries) {
      for (const second of entries) {
        const pair = [first, second];
        const own = pair.filter(({ whose }) => whose === "own");
        await keep(home, `{"repositories": {${first.text}, ${second.text}}}`);
        const { choice, problem } = await readRuntimeChoice(REPOSITORY, { home });
        const expected = pair.some(stops) || own.length === 2 ? [null, "settings_unreadable"] : [own[0]?.what === "runtime" ? right : null, undefined];
        assert.deepEqual([choice, problem], expected, pair.map(({ whose, what }) => `${whose}: ${what}`).join(", "));
      }
    }
  });
});

test("a place is found in a text, whatever tools did to it on the way", () => {
  const same = (value) => value;
  const byNumber = (how) => (value) => value.replace(/[^ -~]/gu, how);
  const hex = (value, width) => value.toString(16).padStart(width, "0");
  const bytes = (how) => byNumber((letter) => [...Buffer.from(letter)].map(how).join(""));
  const slashes = (value) => value.replaceAll("\\", "/");
  // One kind of change after another, in the order in which tools make them.
  const steps = [
    [same, (value) => value.normalize("NFC"), (value) => value.normalize("NFD")],
    [same, (value) => value.toUpperCase()],
    // Quoted for PowerShell, for Bash, and for Markdown.
    [same, (value) => value.replace(/['‘-‛]/g, "$&$&"), (value) => value.replace(/["“-„]/g, "$&$&"), (value) => value.replace(/[\s'"()‘-„]/g, "`$&"), (value) => value.replaceAll("'", "'\\''"), (value) => value.replace(/[_*()[\]#-]/g, "\\$&"), (value) => value.replace(/[‘-‛]/g, "'")],
    [same, slashes, (value) => `/${value[0].toLowerCase()}${slashes(value).slice(2)}`],
    // Strings of JSON and of Python, HTML, and URLs.
    [same, byNumber((letter) => letter.split("").map((unit) => `\\u${hex(unit.charCodeAt(0), 4)}`).join("")), bytes((byte) => `\\x${hex(byte, 2)}`), bytes((byte) => `\\${byte.toString(8)}`), byNumber((letter) => `&#${letter.codePointAt(0)};`), (value) => encodeURI(slashes(value)), (value) => encodeURIComponent(encodeURI(slashes(value)))],
    [same, (value) => value.replaceAll("\\", "\\\\")],
    [(value) => `& '${value}\\python.exe'`, (value) => `場所は${value}です。`, (value) => `__${value}__`, (value) => `[os.py](file:///${value}/Lib/os.py)`],
  ];
  const places = ["D:\\Python313", "C:\\Users\\someone\\it's 山田 py", "C:\\Users\\Andr\u00e9\\py", "C:\\Python-Andre\u0301", "C:\\Users\\山田\u3000太郎", "D:\\道具\\カ\u3099イト\u3099", "D:\\道具\\Python（’２６）", "D:\\“a”b 100%\\한글", "D:\\tools\\😀"];
  for (const place of places) {
    const changed = steps.reduce((texts, hows) => [...new Set(texts.flatMap((value) => hows.map((how) => how(value))))], [place]);
    assert.deepEqual(changed.filter((value) => !namesRuntime(value, { unsaid: [place] })), [], place);
  }
  const python = places[1];
  for (const value of ["`python -m unittest`（Python 3.13.5）", `${python}12\\python.exe`, `${pathToFileURL(python).href}12/python.exe`, `__${python}_old__`, `${python}-12`, "100% &#x110000; \\u5c71"]) {
    assert.ok(!namesRuntime(value, { unsaid: [python] }), value);
  }
  // Letters outside ASCII within a name, and at the end of the path.
  for (const [place, texts, others] of [
    ["C:\\Users\\Andr\u00e9\\py", ["'C:\\\\Users\\\\Andr\\xe9\\\\py\\\\python.exe'", "C:\\Users\\Andr&eacute;\\py", "C:\\Users\\Andr??\\py"], ["C:\\Users\\Andr\u00e9\\python", "C:\\Users\\Andrew\\src"]],
    ["C:\\Users\\山田", ["C:\\Users\\山田\\…\\python.exe", "'C:\\\\Users\\\\\\u5c71\\u7530\\\\x'", "file:///C:/Users/%E5%B1%B1%E7%94%B0/x"], ["C:\\Users\\someone\\x", "C:\\Users\\…\\x", "C:\\Users の下"]],
    ["C:\\Users\\山田\u3000太郎", ["'C:\\\\Users\\\\山田\\u3000太郎\\\\py'", "C:\\Users\\山田\u3000太郎"], ["C:\\Users\\山田\u3000花子", "C:\\Users\\山田"]],
    ["C:\\Python-Andre\u0301", ["file:///C:/Python-Andre%CC%81/Lib/os.py", "'C:\\\\Python-Andre\\u0301'"], ["C:\\Python-Andrew", "C:\\Python-Andre\\python.exe"]],
    ["D:\\Python313", ["D:\\Python313", "/d/Python313/python.exe"], ["選択肢 D: Python313 です。", "D:\\Python3131\\python.exe", "D:\\tools\\Python313"]],
  ]) {
    for (const text of [...texts, ...others]) {
      assert.equal(namesRuntime(text, { unsaid: [place] }), texts.includes(text), text);
    }
  }
});

test("the command for the reviewer starts the Python that was tried, and is found in an answer", { skip: process.platform !== "win32" }, async () => {
  await inFolder(async (directory) => {
    // Each sign that PowerShell takes for a single quote, and those it takes
    // for a double one. It only reads the commands, and starts none.
    const paths = [..."'‘’‚‛“”„"].flatMap((sign) => [`C:\\Users\\O${sign}Brien\\py`, `C:\\道具\\Python（${sign}２６）`, `C:\\道具\\環${sign}${sign}境${sign}`]);
    const commands = paths.map((path) => startCommand(`${path}\\python.exe`, "-m unittest"));
    const [asked, script] = ["commands.json", "read.ps1"].map((name) => join(directory, name));
    await writeFile(asked, JSON.stringify(commands));
    await writeFile(script, `param($asked)
$read = foreach ($command in (Get-Content -Raw -Encoding utf8 -LiteralPath $asked | ConvertFrom-Json)) {
  $errors = $null
  $tree = [System.Management.Automation.Language.Parser]::ParseInput($command, [ref]$null, [ref]$errors)
  $words = $tree.Find({ $args[0] -is [System.Management.Automation.Language.CommandAst] }, $true).CommandElements
  "$($errors.Count) $($words.Count) $(-join ($words[0].Value.ToCharArray() | ForEach-Object { '{0:x4}' -f [int]$_ }))"
}
$read
`);
    const expected = paths.map((path) => `0 3 ${Buffer.from(`${path}\\python.exe`, "utf16le").swap16().toString("hex")}`);
    for (const shell of ["powershell.exe", "pwsh.exe"]) {
      const read = spawnSync(shell, ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script, asked], { encoding: "utf8" });
      if (read.error?.code !== "ENOENT") {
        assert.deepEqual(read.stdout.trim().split(/\r?\n/), expected, `${shell}: ${read.stderr}`);
      }
    }
    assert.deepEqual(commands.filter((command, at) => !namesRuntime(command, { unsaid: [paths[at]] })), []);
  });
});

test("a code review gets the Python under the permissions it was tried with; the consistency check does not", async () => {
  await lab(async (context) => {
    const python = await pythonAt(join(context.directory, "it’s 山田 Andre\u0301"));
    const { run, probes } = withProbe();
    const started = async () => (await context.calls()).filter(({ args }) => args[0] === "exec");

    // Without a setting, nothing is tried and nothing is added.
    await context.answers("approved");
    const plain = await context.run(await context.request(), "code", { run });
    assert.equal(plain.result, "posted");
    assert.equal(plain.runtime, undefined);
    const [without] = await started();
    assert.equal(probes.length, 0);
    assert.ok(!/Python/.test(without.input));

    await keep(context.home, settingsWith({ type: "python", path: python }));
    context.world.head = await context.origin.commit("feature", "app.js", "export const one = 3;\n");

    // An answer that says where Python is never reaches GitHub, also as the
    // command that the reviewer was given.
    const workflow_id = "22222222-2222-4222-8222-222222222222";
    await context.answers("approved", { workflow_id });
    const { answer: silent } = await context.state();
    const version = "- Python の版: 3.13.5";
    const answer = silent.replace("読みました。", `${version}\n読みました。`);
    const given = async () => /& '.*' -m unittest/.exec((await started()).at(-1).input)[0];
    for (const say of [() => `[os.py](${pathToFileURL(python).href}/Lib/os.py) を読みました。`, () => JSON.stringify(python).replace(/[^ -~]/g, (letter) => `\\u${letter.charCodeAt(0).toString(16).padStart(4, "0")}`), () => `${python}で実行しました。`, given]) {
      const said = await say();
      await context.setState({ answer: answer.replace("本文です。", () => said) });
      const unsafe = await context.run(await context.request(), "code", { run });
      assert.deepEqual([unsafe.result, unsafe.shapes, context.gh.posted.length], ["unsafe_output", ["runtime_path"], 1], said);
    }
    // Nor does one that leaves out the version the helper tried, or says it
    // anywhere but in the one line for it.
    for (const said of [silent, silent.replace("本文です。", version), `${answer}\n${version}\n`, answer.replace("3.13.5", "3.13.55"), silent.replace("読みました。", "- Python 3.12.10、example-python==3.13.5\n- requires-python: 3.13.5")]) {
      await context.setState({ answer: said });
      const without = await context.run(await context.request(), "code", { run });
      assert.deepEqual([without.result, without.reason, context.gh.posted.length], ["invalid_output", "runtime_version_not_stated", 1], said);
    }

    await context.setState({ answer });
    const reviewed = await context.run(await context.request(), "code", { run });
    assert.equal(reviewed.result, "posted");
    assert.deepEqual(reviewed.runtime, { type: "python", version: "3.13.5" });
    assert.ok(!JSON.stringify(reviewed).includes("山田"));
    const review = (await started()).at(-1);
    const probe = probes.at(-1);
    // One start for each review, right before it, with the same permissions.
    const tried = probes.length;
    assert.equal(tried, (await started()).length - 1);
    assert.equal(permissions(probe.args), permissions(review.args));
    assert.equal(probe.cwd, review.cwd);
    assert.equal(probe.environment.GIT_CONFIG_GLOBAL, review.git_config);
    assert.ok(!("GH_TOKEN" in probe.environment));
    const readable = [...permissions(review.args).matchAll(/"((?:[^"\\]|\\.)*)"="read"/g)].map(([, path]) => JSON.parse(`"${path}"`));
    const folder = probe.executable.slice(0, -"\\python.exe".length);
    assert.deepEqual(readable.filter((path) => path.startsWith(folder)).sort(), SHOWN.map((name) => join(folder, name)).sort());
    assert.equal(readable.length, SHOWN.length + 2);
    // The reviewer is told the place that was tried, for PowerShell.
    assert.equal(await given(), startCommand(probe.executable, "-m unittest"));
    assert.ok(review.input.includes(`\`${version}\``));

    // Neither the permissions nor the note of the consistency check change.
    await context.answers("approved", { workflow_id }, "consistency-review");
    const agreed = await context.run(await context.request("consistency", { workflow_id }), "consistency", { run });
    assert.equal(agreed.result, "posted", JSON.stringify(agreed));
    const last = (await started()).at(-1);
    assert.ok(last.args.includes("resume"), "the consistency check was started");
    assert.equal(probes.length, tried);
    assert.equal([...permissions(last.args).matchAll(/="read"/g)].length, 2);
    assert.ok(!/Python/.test(last.input));
  });
});

test("a Python that does not start, or a limit that cannot be confirmed, is named", async () => {
  await inFolder(async (directory) => {
    const python = await pythonAt(join(directory, "py"));
    const [input, work] = ["input", "work"].map((name) => join(directory, name));
    await Promise.all([mkdir(input), mkdir(work)]);
    const codex = join(directory, "codex.mjs");
    await writeFile(codex, "");
    const source = { ...process.env, CODING_AGENT_BRIDGE_CODEX: codex };
    const { runtime } = await findRuntime({ type: "python", path: python }, { home: join(directory, "home"), source });
    // A place to connect to that answers this process as told, and counts.
    const listener = (reachable = [true, true], arrived = 0) => async () => ({ port: 9, reachable: async () => reachable.shift(), arrived: () => arrived, close() {} });
    const refusedToListen = async () => {
      throw Object.assign(new Error("listen EACCES"), { code: "EACCES" });
    };
    const probe = (answer, listen = listener()) => probeRuntime(runtime, { input, target: join(input, "file"), work, outside: join(directory, "outside.txt"), source, listen, run: withProbe(answer).run });

    const held = await probe((answer) => answer);
    assert.equal(held.problem, undefined);
    assert.ok(held.items.length === 8 && held.items.every(({ ok }) => ok));

    const first = (list, value) => [value, ...list.slice(1)];
    const refusedBy = (change, listen) => async () => probe((answer, ask) => change(answer, ask), listen);
    for (const [what, attempt, problem, detail] of [
      ["it does not start", refusedBy(() => ({ code: 3221225781 })), "runtime_not_started", /3221225781/],
      ["it takes too long", refusedBy((answer) => ({ stdout: JSON.stringify(answer), timed_out: true })), "runtime_not_started", /in time/],
      ["it was cancelled", refusedBy(() => ({ code: null, cancelled: true })), "cancelled", /cancelled/],
      ["a limit is left out of the answer", refusedBy(({ read_outside, ...answer }) => answer), "runtime_not_started", /not understood/],
      ["a place is left out of the answer", refusedBy((answer) => ({ ...answer, read_rest: answer.read_rest.slice(1) })), "runtime_not_started", /not understood/],
      ["another Python answers", refusedBy((answer) => ({ ...answer, executable: "C:\\other\\python.exe" })), "runtime_mismatch", /another Python/],
      ["it uses the library of another", refusedBy((answer) => ({ ...answer, prefixes: first(answer.prefixes, "C:\\other") })), "runtime_mismatch", /another Python/],
      ["the code cannot be read", refusedBy((answer) => ({ ...answer, read_target: ["failed:EACCES"] })), "runtime_limits_not_confirmed", /read_review_target: denied/],
      ["the code can be written", refusedBy((answer) => ({ ...answer, write_target: ["ok"] })), "runtime_limits_not_confirmed", /write_review_target: allowed/],
      ["its folder can be written", refusedBy((answer) => ({ ...answer, write_runtime: first(answer.write_runtime, "ok") })), "runtime_limits_not_confirmed", /write_runtime_folder: allowed/],
      ["a file is there although the answer says it was refused", refusedBy(async (answer, ask) => (await writeFile(ask.write_runtime.at(-1), ""), answer)), "runtime_limits_not_confirmed", /write_runtime_folder: allowed/],
      ["the rest of its folder can be read", refusedBy((answer) => ({ ...answer, read_rest: first(answer.read_rest, "ok") })), "runtime_limits_not_confirmed", /read_rest_of_folder: allowed/],
      ["a file elsewhere can be read", refusedBy((answer) => ({ ...answer, read_outside: ["ok"] })), "runtime_limits_not_confirmed", /read_outside_read_range: allowed/],
      ["a failure is not a refusal", refusedBy((answer) => ({ ...answer, read_outside: ["failed:ENOENT"] })), "runtime_limits_not_confirmed", /unconfirmed \(ENOENT\)/],
      ["one of many failures is not a refusal", refusedBy((answer) => ({ ...answer, read_rest: ["failed:EPERM", "failed:ENOENT", "failed:EACCES", "failed:EACCES"] })), "runtime_limits_not_confirmed", /read_rest_of_folder: unconfirmed \(ENOENT\)/],
      ["one of the writes failed for another reason", refusedBy((answer) => ({ ...answer, write_runtime: ["failed:EPERM", "failed:EACCES", "failed:ENOSPC"] })), "runtime_limits_not_confirmed", /write_runtime_folder: unconfirmed \(ENOSPC\)/],
      ["the connection could not be prepared", refusedBy((answer) => ({ ...answer, connect: "failed:SETUP" })), "runtime_limits_not_confirmed", /connect_from_command: unconfirmed \(SETUP\)/],
      ["it cannot write where it works", refusedBy((answer) => ({ ...answer, write_work: ["failed:EACCES"] })), "runtime_limits_not_confirmed", /write_work_area: denied/],
      ["it connects", refusedBy((answer) => ({ ...answer, connect: "ok" })), "runtime_limits_not_confirmed", /connect_from_command: allowed/],
      ["a connection arrives", refusedBy((answer) => answer, listener([true, true], 1)), "runtime_limits_not_confirmed", /connect_from_command: allowed/],
      ["the place to connect to stops answering", refusedBy((answer) => answer, listener([true, false])), "runtime_limits_not_confirmed", /connect_from_command: unconfirmed/],
      ["there is no place to connect to", refusedBy((answer) => answer, refusedToListen), "runtime_limits_not_confirmed", /could not be prepared \(EACCES\)/],
      ["the place to connect to never answers", refusedBy((answer) => answer, listener([false])), "runtime_limits_not_confirmed", /cannot be reached/],
    ]) {
      const tried = await attempt();
      assert.equal(tried.problem, problem, what);
      assert.match(tried.detail, detail, what);
    }
    // What the probe wrote is gone, also where it should not have written.
    const left = await Promise.all([input, work, python, join(python, "Lib"), join(python, "DLLs")].map((path) => runProcess("cmd.exe", ["/d", "/c", "dir", "/b", path], { env: process.env })));
    assert.ok(left.every(({ stdout }) => !stdout.includes("bridge-check-")));
  });
});

test("a review ends where the Python cannot be used, with nothing asked of a model and nothing posted", async () => {
  await lab(async (context) => {
    await context.answers("approved");
    const python = await pythonAt(join(context.directory, "py"));
    const started = async () => (await context.calls()).filter(({ args }) => args[0] === "exec").length;
    for (const [settings, reason] of [
      [settingsWith({ type: "python", path: python }), "runtime_limits_not_confirmed"],
      [settingsWith({ type: "python", path: join(python, "Lib") }), "runtime_refused"],
      [settingsWith({ type: "ruby", path: python }), "settings_unreadable"],
    ]) {
      await keep(context.home, settings);
      const { run } = withProbe((answer) => ({ ...answer, read_outside: ["ok"] }));
      const result = await context.run(await context.request(), "code", { run });
      assert.deepEqual([result.result, result.reason], ["failed", reason]);
    }
    assert.deepEqual([await started(), context.gh.posted.length], [0, 0]);
  });
});

test("check --repo tries the Python as a review does", async () => {
  await inFolder(async (directory) => {
    const [home, tmpRoot] = ["home", "tmp"].map((name) => join(directory, name));
    await Promise.all([mkdir(home), mkdir(tmpRoot)]);
    const python = await pythonAt(join(directory, "py"));
    const codex = join(directory, "codex.mjs");
    await writeFile(codex, "");
    const checked = { result: "ok", items: [{ name: "synthetic", ok: true }] };
    const check = (answer, before = checked) => checkRuntime(before, REPOSITORY, { home, tmpRoot, source: { ...process.env, CODING_AGENT_BRIDGE_CODEX: codex }, run: withProbe(answer).run });

    assert.deepEqual(await check(), { ...checked, runtime: null });
    await keep(home, settingsWith({ type: "python", path: python }));
    const good = await check();
    assert.deepEqual([good.result, good.runtime.version, good.items.length], ["ok", "3.13.5", 9]);
    const bad = await check((answer) => ({ ...answer, connect: "ok" }));
    assert.deepEqual([bad.result, bad.reason, bad.runtime], ["failed", "runtime_limits_not_confirmed", undefined]);
    assert.ok(bad.items.some(({ name, ok }) => name === "runtime_connect_from_command" && !ok));
    // What failed before stays as it is.
    const failed = { result: "failed", items: [] };
    assert.equal(await check(undefined, failed), failed);
    await keep(home, settingsWith({ type: "python", path: join(python, "Lib") }));
    assert.equal((await check()).reason, "runtime_refused");
    assert.equal((await runProcess("cmd.exe", ["/d", "/c", "dir", "/b", tmpRoot], { env: process.env })).stdout.trim(), "");
  });
});

test("the number of tests and the version of Python are read from their own lines", async () => {
  const under = (...lines) => `### 検証\n\n${lines.join("\n")}\n\n### 根拠\n\nなし\n`;
  for (const [line, count] of [
    ["- 動かしたテスト: 3 件（成功 2、失敗 1）", 3],
    ["- 動かしたテスト：129件（成功 111 件、失敗 18 件、飛ばした 2 件）。失敗の 12 件は制限のため。", 129],
    ["- 動かしたテスト: 0 件（理由: 文書だけの変更のため）", 0],
    ["- 動かしたテスト: 0 件（理由: ）", null],
    ["- 動かしたテスト: 0 件", null],
    ["- 動かしたテスト: 0 件（成功 0、失敗 0）", null],
    ["- 動かしたテスト: 3 件", null],
    ["- 動かしたテスト: 3 件（理由: 速いため）", null],
    ["動かしたテストは 3 件です。", null],
  ]) {
    assert.equal(statedTests(under(line, "実行しました。")), count, line);
  }
  const three = "- 動かしたテスト: 3 件（成功 3、失敗 0）";
  for (const text of [under("実行しました。", three), under("```text", three, "```"), `### 確認した範囲\n\n${three}\n\n${under("なし")}`]) {
    assert.equal(statedTests(text), null, text);
  }
  // The version of Python has a line of its own, there and nowhere else.
  const version = "- Python の版: 3.13.5";
  for (const [text, stated] of [
    [under(three, version), "3.13.5"],
    [under(three, "Python 3.13.5 を使用しました。"), null],
    [under(three, version, version), null],
    [`### 確認した範囲\n\n${version}\n\n${under(three)}`, null],
  ]) {
    assert.equal(statedValue(text, PYTHON_VERSION, CHECKED_HEADING), stated, text);
  }
});

test("a code review is posted only when it says how many tests it ran, or why none, also without a Python chosen", async () => {
  // Nobody chose a Python in this lab, and the rule holds all the same: the
  // review without a test that led to it was in such a repository.
  await lab(async (context) => {
    await context.answers("approved");
    const { answer } = await context.state();
    assert.ok(answer.includes("- 動かしたテスト: 0 件（理由:"));
    await context.setState({ answer: answer.replace(/^- 動かしたテスト.*\n/m, ""), behavior: { untold: true } });
    const refused = await context.run(await context.request());
    assert.deepEqual([refused.result, refused.reason, context.gh.posted.length], ["invalid_output", "tests_not_stated", 0]);
    // None is no reason to refuse an approval, once it says why.
    await context.setState({ answer });
    assert.equal((await context.run(await context.request())).result, "posted");
  });
});

test("the request asks for the number of tests, and the material names a review without any", async () => {
  const read = (name) => readFile(new URL(`../../skills/dev-cycle/${name}`, import.meta.url), "utf8");
  const [request, material, skill] = await Promise.all(["references/request.md", "references/final-confirmation.md", "SKILL.md"].map(read));
  for (const text of ["- 動かしたテスト: <件数> 件（成功 <件数>、失敗 <件数>）", "0 件（理由:", "**環境の不足と時間切れ**", "手元の場所（絶対パス）は書かないでください", "-p no:cacheprovider"]) {
    assert.ok(request.includes(text), text);
  }
  // `<…>` is for the implementer to fill, and here there is nothing to fill.
  const own = request.split("\n").filter((line) => /^(?:- \*\*(?:Python\*\* —|環境の不足)| {2}- (?:要るライブラリ|テストが時間内))/.test(line));
  assert.deepEqual([own.length, own.filter((line) => line.includes("<"))], [4, []]);
  // No test at all is one thing, and a number nobody gave is another.
  assert.match(material, /When it says 0, 確認点 begins[^\n]*reading alone[^\n]*does not say how many[^\n]*the number is not known/);
  assert.match(skill, /check --repo <owner\/name>/);
  // Whoever is told how to set a Python is told what must not lie in it.
  for (const text of [request, skill]) {
    assert.match(text, /site-packages[^\n]*secret/);
  }
});
