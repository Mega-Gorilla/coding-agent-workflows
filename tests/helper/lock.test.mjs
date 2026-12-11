import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { test } from "node:test";
import { hold, isHeld, lockAddress, withLock } from "../../skills/dev-cycle/scripts/lib/lock.mjs";
import { readProjectChat } from "../../skills/dev-cycle/scripts/lib/registry.mjs";

const lib = (name) => new URL(`../../skills/dev-cycle/scripts/lib/${name}`, import.meta.url).href;
const windowsOnly = { skip: process.platform !== "win32" && "the helper targets native Windows only" };

async function scratch(run) {
  const home = await mkdtemp(join(tmpdir(), "bridge-test-"));
  try {
    return await run(home);
  } finally {
    await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

// Runs a module script in its own process and waits for it.
function runScript(source, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", source, ...args], { stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    child.stderr.on("data", (chunk) => (err += chunk));
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`exit ${code}: ${err}`))));
  });
}

// Starts a process that takes the lock, says so, and never lets go. Returns
// a function that kills it and waits until it is gone.
async function holdInAnotherProcess(home, name) {
  const source = `
    const [lockUrl, home, name] = process.argv.slice(-3);
    const { withLock } = await import(lockUrl);
    await withLock(home, name, () => { console.log("held"); return new Promise(() => {}); });
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", source, lib("lock.mjs"), home, name], { stdio: ["ignore", "pipe", "inherit"] });
  const gone = new Promise((resolve) => child.once("exit", resolve));
  await new Promise((resolve, reject) => {
    child.stdout.once("data", resolve);
    child.once("exit", () => reject(new Error("the holder ended before it took the lock")));
  });
  return async () => {
    child.kill();
    await gone;
  };
}

// Several processes take the lock in turns and log the start and the end of
// each turn.
function contend(home, log, { processes, rounds }) {
  const source = `
    import { appendFileSync } from "node:fs";
    const [lockUrl, home, log, rounds] = process.argv.slice(-4);
    const { withLock } = await import(lockUrl);
    for (let round = 0; round < Number(rounds); round += 1) {
      const result = await withLock(home, "x", async () => {
        appendFileSync(log, "s");
        await new Promise((resolve) => setTimeout(resolve, 10));
        appendFileSync(log, "e");
      }, { pollMs: 5 });
      if (result.busy) process.exit(3);
    }
  `;
  return Promise.all(Array.from({ length: processes }, () => runScript(source, [lib("lock.mjs"), home, log, String(rounds)])));
}

test("runs that share a lock take turns, and a run that cannot wait is told so", async () => {
  await scratch(async (home) => {
    const order = [];
    const slow = withLock(home, "x", async () => {
      order.push("first starts");
      await new Promise((resolve) => setTimeout(resolve, 150));
      order.push("first ends");
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    const waiting = withLock(home, "x", async () => order.push("second runs"), { pollMs: 20 });
    assert.deepEqual(await withLock(home, "x", async () => order.push("never"), { waitMs: 0 }), { busy: true });
    // Another lock name is not affected.
    assert.deepEqual(await withLock(home, "y", async () => "free", { waitMs: 0 }), { busy: false, value: "free" });
    await Promise.all([slow, waiting]);
    assert.deepEqual(order, ["first starts", "first ends", "second runs"]);
  });
});

test("releases the lock when the action throws", async () => {
  await scratch(async (home) => {
    await assert.rejects(withLock(home, "x", async () => { throw new Error("synthetic"); }), /synthetic/);
    assert.deepEqual(await withLock(home, "x", async () => "ran", { waitMs: 0 }), { busy: false, value: "ran" });
  });
});

test("leaves no file behind", windowsOnly, async () => {
  await scratch(async (home) => {
    await withLock(home, "x", async () => assert.deepEqual(await readdir(home), []));
    assert.deepEqual(await readdir(home), []);
  });
});

test("a lock held by another process is not taken, and is free as soon as that process is killed", windowsOnly, async () => {
  await scratch(async (home) => {
    const kill = await holdInAnotherProcess(home, "x");
    try {
      assert.deepEqual(await withLock(home, "x", async () => "ran", { waitMs: 100, pollMs: 20 }), { busy: true });
    } finally {
      await kill();
    }
    assert.deepEqual(await withLock(home, "x", async () => "ran", { waitMs: 0 }), { busy: false, value: "ran" });
  });
});

test("processes that contend for a lock never hold it together", async () => {
  await scratch(async (home) => {
    const log = join(home, "log.txt");
    await contend(home, log, { processes: 6, rounds: 5 });
    // Every start is followed by its own end before the next start.
    assert.equal(await readFile(log, "utf8"), "se".repeat(30));
  });
});

test("processes that wait for a lock whose holder is killed never hold it together", windowsOnly, async () => {
  await scratch(async (home) => {
    const log = join(home, "log.txt");
    for (let round = 0; round < 3; round += 1) {
      const kill = await holdInAnotherProcess(home, "x");
      const waiting = contend(home, log, { processes: 6, rounds: 3 });
      // Let every process start waiting, then take the holder away from all
      // of them at once.
      await new Promise((resolve) => setTimeout(resolve, 300));
      assert.equal(await readFile(log, "utf8").catch(() => ""), "se".repeat(18 * round));
      await kill();
      await waiting;
      assert.equal(await readFile(log, "utf8"), "se".repeat(18 * (round + 1)));
    }
  });
});

test("whether a lock is held is told without taking it", async () => {
  await scratch(async (home) => {
    assert.equal(await isHeld(home, "thing"), false);
    const release = await hold(home, "thing");
    assert.deepEqual(await Promise.all(Array.from({ length: 20 }, () => isHeld(home, "thing"))), Array(20).fill(true));
    assert.equal(await isHeld(home, "other thing"), false);
    await release();
    assert.equal(await isHeld(home, "thing"), false);
    // Nobody who looks keeps a run from taking the lock.
    const looks = Array.from({ length: 20 }, () => isHeld(home, "thing"));
    const again = await hold(home, "thing");
    assert.notEqual(again, null);
    await Promise.all(looks);
    await again();
  });
});

test("one folder gives one lock however it is written, and the name shows nothing readable", windowsOnly, async () => {
  await scratch(async (home) => {
    const address = await lockAddress(home, "pr-example/project-12");
    assert.equal(await lockAddress(home.toUpperCase(), "pr-example/project-12"), address);
    assert.equal(await lockAddress(`${home}${sep}.${sep}`, "pr-example/project-12"), address);
    assert.notEqual(await lockAddress(home, "pr-example/project-13"), address);
    assert.notEqual(await lockAddress(join(home, "other"), "pr-example/project-12"), address);
    assert.match(address, /^\\\\\.\\pipe\\coding-agent-bridge-[0-9a-f]{32}$/);
  });
});

test("registrations made at the same time by several processes are all kept", async () => {
  await scratch(async (home) => {
    const source = `
      const [registryUrl, home, index] = process.argv.slice(-3);
      const { writeProjectChat } = await import(registryUrl);
      for (let round = 0; round < 5; round += 1) {
        const id = "00000000-0000-4000-8000-" + String(Number(index) * 100 + round).padStart(12, "0");
        await writeProjectChat("example/repo-" + index + "-" + round, id, { home });
      }
    `;
    await Promise.all(Array.from({ length: 4 }, (_, index) => runScript(source, [lib("registry.mjs"), home, String(index)])));
    for (let index = 0; index < 4; index += 1) {
      for (let round = 0; round < 5; round += 1) {
        assert.deepEqual(await readProjectChat(`example/repo-${index}-${round}`, { home }), { registered: true });
      }
    }
    assert.deepEqual(await readdir(home), ["project-chats.json"]);
  });
});
