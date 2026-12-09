import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { cancelOnSignals, CANCEL_SIGNALS, main } from "../../skills/dev-cycle/scripts/bridge.mjs";
import { cleanup, listProcesses } from "../../skills/dev-cycle/scripts/lib/cleanup.mjs";
import { createStopper, runProcess } from "../../skills/dev-cycle/scripts/lib/codex.mjs";
import { createGh } from "../../skills/dev-cycle/scripts/lib/gh.mjs";
import { holdScratch, makeScratch, SCRATCH_NAME } from "../../skills/dev-cycle/scripts/lib/scratch.mjs";

const lib = (name) => new URL(`../../skills/dev-cycle/scripts/lib/${name}`, import.meta.url).href;
const windowsOnly = { skip: process.platform !== "win32" && "the helper targets native Windows only" };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function until(condition, what, limitMs = 10_000) {
  const deadline = Date.now() + limitMs;
  while (!(await condition())) {
    assert.ok(Date.now() < deadline, `timed out waiting for ${what}`);
    await sleep(50);
  }
}

// A folder that stands in for the system's temporary folder.
async function withTmpRoot(action) {
  const tmpRoot = await mkdtemp(join(tmpdir(), "bridge-cleanup-test-"));
  const started = [];
  try {
    return await action(tmpRoot, started);
  } finally {
    for (const pid of started) {
      try {
        process.kill(pid);
      } catch {
        // already gone
      }
    }
    await rm(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}

// A run in its own process: it makes a scratch folder as the helper does,
// starts a command behind a program of another kind (as Codex starts the
// commands of a review), writes down what it started, and then does not end.
const RUN = `
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
const [scratchModule, tmpRoot, note] = process.argv.slice(1);
const { makeScratch } = await import(scratchModule);
const scratch = await makeScratch(tmpRoot, "review");
const command = '""' + process.execPath + '" -e "setInterval(Date, 1000)" "' + join(scratch.path, "work") + '""';
const middle = spawn(process.env.ComSpec, ["/d", "/s", "/c", command], { stdio: "ignore", windowsHide: true, windowsVerbatimArguments: true });
writeFileSync(note, JSON.stringify({ path: scratch.path, run: process.pid, middle: middle.pid }));
setInterval(() => {}, 1000);
`;

async function startRun(tmpRoot, started) {
  const note = join(tmpRoot, `note-${started.length}.json`);
  const child = spawn(process.execPath, ["--input-type=module", "-e", RUN, lib("scratch.mjs"), tmpRoot, note], { stdio: "ignore", windowsHide: true });
  started.push(child.pid);
  let noted;
  await until(async () => {
    try {
      noted = JSON.parse(await readFile(note, "utf8"));
      return true;
    } catch {
      return false;
    }
  }, "the run to start");
  const all = await listProcesses();
  // The middle program also has a console host; the command is the one that names the folder.
  const command = all.find((entry) => entry.parent === noted.middle && entry.commandLine.includes(noted.path));
  assert.ok(command, "the command behind the middle program is running");
  started.push(noted.middle, command.pid);
  return { ...noted, child, command: command.pid, name: noted.path.split(/[\\/]/).at(-1) };
}

test("a scratch folder is locked for as long as its run uses it", windowsOnly, async () => {
  await withTmpRoot(async (tmpRoot) => {
    const scratch = await makeScratch(tmpRoot, "review");
    const name = (await readdir(tmpRoot))[0];
    assert.match(name, SCRATCH_NAME);
    assert.equal(scratch.path, join(tmpRoot, name));
    assert.equal(await holdScratch(tmpRoot, name), null);
    await writeFile(join(scratch.path, "file.txt"), "x");
    assert.equal(await scratch.remove(), true);
    assert.deepEqual(await readdir(tmpRoot), []);
    const release = await holdScratch(tmpRoot, name);
    assert.equal(typeof release, "function");
    await release();
    await assert.rejects(makeScratch(tmpRoot, "other"), TypeError);
  });
});

test("cleanup finds nothing to do when no run was cut short", windowsOnly, async () => {
  await withTmpRoot(async (tmpRoot) => {
    // Neither a folder of another program nor the folder of a run that is
    // still going is touched, and the processes are not even listed.
    await mkdir(join(tmpRoot, "bridge-review-of-someone-else"));
    await mkdir(join(tmpRoot, "other-folder"));
    await writeFile(join(tmpRoot, "bridge-review-0123456789ab"), "a file, not a folder");
    const scratch = await makeScratch(tmpRoot, "chat");
    const list = async () => assert.fail("the processes are listed only when a folder was left behind");
    assert.deepEqual(await cleanup({ tmpRoot, list }), {
      schema: "coding-agent-bridge/cleanup:v1",
      result: "clean",
      folders: { removed: [], kept: [], not_removed: [], in_use: 1 },
      programs: { listed: null, found: [] },
    });
    assert.equal((await readdir(tmpRoot)).length, 4);
    await scratch.remove();
  });
});

test("after a run is killed, cleanup reports what still runs, stops nothing, and removes the folder once it can", windowsOnly, async () => {
  await withTmpRoot(async (tmpRoot, started) => {
    const killed = await startRun(tmpRoot, started);
    const going = await startRun(tmpRoot, started);
    assert.deepEqual(await cleanup({ tmpRoot }), {
      schema: "coding-agent-bridge/cleanup:v1",
      result: "clean",
      folders: { removed: [], kept: [], not_removed: [], in_use: 2 },
      programs: { listed: null, found: [] },
    });

    // The run is ended from outside: it gets no chance to tidy up.
    killed.child.kill();
    await until(() => !alive(killed.run) && !alive(killed.middle), "the run and what it started directly to end");
    // What Windows does not end: the command behind the middle program, and
    // the folder. Nothing tells that command from a program of the user's
    // that names the folder, so it is left alone, and so is the folder.
    assert.equal(alive(killed.command), true);
    for (const attempt of ["first", "second"]) {
      const result = await cleanup({ tmpRoot });
      assert.deepEqual([result.result, result.reason], ["partial", "programs_running"], attempt);
      assert.deepEqual(result.folders, { removed: [], kept: [killed.name], not_removed: [], in_use: 1 });
      assert.deepEqual(result.programs.listed, true);
      assert.deepEqual(result.programs.found.map(({ pid, folder }) => [pid, folder]), [[killed.command, killed.name]]);
      assert.ok(!JSON.stringify(result).includes(JSON.stringify(tmpRoot).slice(1, -1)), "paths and command lines are not returned");
      assert.equal(alive(killed.command), true);
    }

    // Once the program has ended, the same command removes the folder.
    process.kill(killed.command);
    await until(() => !alive(killed.command), "the command to end");
    const result = await cleanup({ tmpRoot });
    assert.deepEqual([result.result, result.folders], ["cleaned", { removed: [killed.name], kept: [], not_removed: [], in_use: 1 }]);
    assert.deepEqual(result.programs, { listed: true, found: [] });

    // The run that is still going was left alone.
    assert.deepEqual([alive(going.run), alive(going.middle), alive(going.command)], [true, true, true]);
    assert.deepEqual((await readdir(tmpRoot)).filter((name) => SCRATCH_NAME.test(name)), [going.name]);
    assert.equal((await cleanup({ tmpRoot })).result, "clean");
  });
});

test("a folder is kept, for a later cleanup to find, while it is not known to be free", windowsOnly, async () => {
  await withTmpRoot(async (tmpRoot) => {
    const name = "bridge-check-0123456789ab";
    const other = "bridge-review-ba9876543210";
    await mkdir(join(tmpRoot, name, "work"), { recursive: true });
    await mkdir(join(tmpRoot, other));
    const started = [];
    const run = async (command) => {
      started.push(command);
      return { code: 0, signal: null, stdout: "", stderr: "", timed_out: false };
    };
    // The processes cannot be listed: nothing is removed, however often it
    // is tried, and it is never reported as clean.
    for (const attempt of ["first", "second"]) {
      const unlisted = await cleanup({ tmpRoot, run, list: async () => null });
      assert.deepEqual([unlisted.result, unlisted.reason], ["partial", "processes_not_listed"], attempt);
      assert.deepEqual(unlisted.folders, { removed: [], kept: [name, other], not_removed: [], in_use: 0 });
    }
    // An editor that has nothing to do with the helper names one folder. It
    // is reported and not stopped; the other folder is removed. This
    // process and the ones that started it do not count.
    const list = async () => [
      { pid: 4242, parent: 1, name: "editor.exe", commandLine: `editor.exe "${join(tmpRoot, name).toUpperCase()}\\work\\note.txt"` },
      { pid: process.pid, parent: 99, name: "node.exe", commandLine: `node ${other}` },
      { pid: 99, parent: 1, name: "shell.exe", commandLine: `shell ${other}` },
      { pid: 7, parent: 1, name: "hidden.exe", commandLine: "" },
    ];
    const result = await cleanup({ tmpRoot, run, list });
    assert.deepEqual([result.result, result.reason], ["partial", "programs_running"]);
    assert.deepEqual(result.folders, { removed: [other], kept: [name], not_removed: [], in_use: 0 });
    assert.deepEqual(result.programs, { listed: true, found: [{ pid: 4242, name: "editor.exe", folder: name }] });
    assert.deepEqual(started, [], "cleanup starts nothing that could stop a program");
    assert.deepEqual(await readdir(tmpRoot), [name]);
    // The editor is closed.
    assert.equal((await cleanup({ tmpRoot, run, list: async () => [] })).result, "cleaned");
    assert.deepEqual(await readdir(tmpRoot), []);
  });
});

test("a cancelled run stops what it started, starts nothing else, and says so", windowsOnly, async () => {
  const stopper = createStopper();
  assert.equal(stopper.cancelled, false);
  const run = (command, args, options) => runProcess(command, args, { ...options, stopper });
  // A program with another one behind it that keeps the output open.
  const source = 'require("node:child_process").spawn(process.execPath, ["-e", "setInterval(Date, 1000)"], { stdio: "inherit" }); console.log(process.pid); setInterval(Date, 1000);';
  const going = run(process.execPath, ["-e", source], { env: process.env });
  await sleep(1000);
  const started = Date.now();
  stopper.cancel();
  const result = await going;
  assert.equal(result.cancelled, true);
  assert.notEqual(result.code, 0);
  assert.ok(Date.now() - started < 8000);
  await until(() => !alive(Number(result.stdout.trim())), "the program to end");
  assert.equal(stopper.cancelled, true);

  // Nothing is started after that.
  const refused = await run(process.execPath, ["-e", "console.log('started')"], { env: process.env });
  assert.deepEqual([refused.code, refused.stdout, refused.cancelled], [null, "", true]);
  const gh = createGh({ command: process.execPath, stopper });
  await assert.rejects(gh(["-e", "console.log('started')"]), (error) => error.code === "cancelled");
  // A run without a stopper is not affected.
  assert.equal((await runProcess(process.execPath, ["-e", "1"], { env: process.env })).cancelled, undefined);
});

test("a call to GitHub that is going when the run is cancelled is stopped", windowsOnly, async () => {
  const stopper = createStopper();
  const gh = createGh({ command: process.execPath, stopper });
  const going = gh(["-e", "setInterval(Date, 1000)"]);
  await sleep(500);
  stopper.cancel();
  await assert.rejects(going, (error) => error.code === "cancelled");
});

test("Ctrl+C, Ctrl+Break and a closed console cancel the run; a second one ends the helper at once", async () => {
  assert.deepEqual(CANCEL_SIGNALS, ["SIGINT", "SIGBREAK", "SIGHUP"]);
  for (const name of CANCEL_SIGNALS) {
    const source = new EventEmitter();
    const stopper = createStopper();
    const exits = [];
    const forget = cancelOnSignals(stopper, { source, exit: (code) => exits.push(code) });
    assert.equal(stopper.cancelled, false);
    source.emit(name);
    assert.deepEqual([stopper.cancelled, exits], [true, []]);
    source.emit("SIGINT");
    assert.deepEqual(exits, [1]);
    forget();
    assert.equal(CANCEL_SIGNALS.reduce((count, signal) => count + source.listenerCount(signal), 0), 0);
  }

  // A cancelled run that does not wind down in time is ended; one that does
  // is left to end by itself.
  for (const windsDown of [false, true]) {
    const source = new EventEmitter();
    const exits = [];
    const forget = cancelOnSignals(createStopper(), { source, exit: (code) => exits.push(code), windDownMs: 50 });
    source.emit("SIGINT");
    if (windsDown) {
      forget();
    }
    await sleep(200);
    assert.deepEqual(exits, windsDown ? [] : [1]);
    forget();
  }
});

test("the command line runs cleanup, and stops listening for signals when it ends", windowsOnly, async () => {
  const printed = [];
  const write = (text) => printed.push(JSON.parse(text));
  const signals = new EventEmitter();
  assert.equal(await main(["cleanup", "7"], { write, signals }), 2);
  assert.equal(printed.at(-1).error.code, "usage");
  assert.equal(await main(["cleanup", "--repo", "example/project"], { write, signals }), 2);
  assert.equal(signals.listenerCount("SIGINT"), 0);

  // A run that was cancelled before it began reads nothing from GitHub.
  const stopper = createStopper();
  stopper.cancel();
  assert.equal(await main(["status", "example/project#7"], { write, signals, stopper }), 1);
  assert.deepEqual(printed.at(-1), { error: { code: "cancelled", message: "the run was cancelled" } });
});
