import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { withLock } from "../lib/lock.mjs";
import { readProjectChat } from "../lib/registry.mjs";

const lib = (name) => new URL(`../lib/${name}`, import.meta.url).href;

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

const deadPid = () => spawnSync(process.execPath, ["-e", ""]).pid;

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
    assert.deepEqual(await readdir(join(home, "locks")), []);
  });
});

test("releases the lock when the action throws", async () => {
  await scratch(async (home) => {
    await assert.rejects(withLock(home, "x", async () => { throw new Error("synthetic"); }), /synthetic/);
    assert.deepEqual(await withLock(home, "x", async () => "ran", { waitMs: 0 }), { busy: false, value: "ran" });
  });
});

test("takes over a lock that was left behind, but not one that is held", async () => {
  await scratch(async (home) => {
    await mkdir(join(home, "locks"));
    const path = join(home, "locks", "x.lock");
    const leftBehind = [
      { pid: deadPid(), token: "a", started_at: new Date().toISOString() },
      // Held by a live process id for longer than any run can take.
      { pid: process.pid, token: "b", started_at: new Date(Date.now() - 3 * 60 * 60_000).toISOString() },
      { pid: "not a number", token: "c", started_at: new Date().toISOString() },
    ];
    for (const holder of leftBehind) {
      await writeFile(path, JSON.stringify(holder));
      assert.deepEqual(await withLock(home, "x", async () => "ran", { waitMs: 0 }), { busy: false, value: "ran" }, holder.token);
    }
    await writeFile(path, "not json");
    assert.deepEqual(await withLock(home, "x", async () => "ran", { waitMs: 0 }), { busy: false, value: "ran" });

    const held = JSON.stringify({ pid: process.pid, token: "held", started_at: new Date().toISOString() });
    await writeFile(path, held);
    assert.deepEqual(await withLock(home, "x", async () => "ran", { waitMs: 0 }), { busy: true });
    assert.equal(await readFile(path, "utf8"), held);
  });
});

test("does not remove a lock that another run took over", async () => {
  await scratch(async (home) => {
    const path = join(home, "locks", "x.lock");
    const other = JSON.stringify({ pid: process.pid, token: "other", started_at: new Date().toISOString() });
    await withLock(home, "x", async () => {
      // As if this run had been judged gone and another run now holds the lock.
      await writeFile(path, other);
    });
    assert.equal(await readFile(path, "utf8"), other);
  });
});

test("processes that find a lock left behind never hold it together", async () => {
  await scratch(async (home) => {
    await mkdir(join(home, "locks"));
    await writeFile(join(home, "locks", "x.lock"), JSON.stringify({ pid: deadPid(), token: "gone", started_at: new Date().toISOString() }));
    const log = join(home, "log.txt");
    const source = `
      import { appendFileSync } from "node:fs";
      const [lockUrl, home, log] = process.argv.slice(-3);
      const { withLock } = await import(lockUrl);
      for (let round = 0; round < 5; round += 1) {
        const result = await withLock(home, "x", async () => {
          appendFileSync(log, "s");
          await new Promise((resolve) => setTimeout(resolve, 10));
          appendFileSync(log, "e");
        }, { pollMs: 5 });
        if (result.busy) process.exit(3);
      }
    `;
    await Promise.all(Array.from({ length: 6 }, () => runScript(source, [lib("lock.mjs"), home, log])));
    // Every start is followed by its own end before the next start.
    assert.equal(await readFile(log, "utf8"), "se".repeat(30));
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
    assert.deepEqual((await readdir(home)).sort(), ["locks", "project-chats.json"]);
  });
});
