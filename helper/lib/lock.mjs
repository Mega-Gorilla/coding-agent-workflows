// A lock file, so that two helper runs do not change the same note or talk
// to the same chat at once. It only coordinates helper runs with each other;
// it is not a record and losing it changes no decision.
//
// Every change to a lock file (taking it, taking over one that was left
// behind, releasing it) is made while holding a second, short-lived file
// beside it, the gate. Without the gate, two waiting runs could both decide
// that the same lock was left behind, and the second would remove the lock
// the first had just taken.

import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";

const WAIT_MS = 15 * 60_000;
const POLL_MS = 2_000;
// No single thing the helper does under a lock takes this long, so an older
// lock belongs to a run that stopped, or to a process id that was given to
// another program. A run that outlives this (a machine that slept) can
// overlap with the next one; that is accepted.
const MAX_AGE_MS = 2 * 60 * 60_000;
// The gate is held for a few file operations only.
const GATE_STALE_MS = 30_000;
const GATE_WAIT_MS = 10_000;
const GATE_POLL_MS = 20;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // No permission to signal it means it exists.
    return error.code === "EPERM";
  }
}

// Runs `action` while holding the gate of `path`.
async function gated(path, action) {
  const gate = `${path}.gate`;
  const deadline = Date.now() + GATE_WAIT_MS;
  for (;;) {
    let handle;
    try {
      handle = await open(gate, "wx", 0o600);
    } catch (error) {
      // On Windows a file that is being removed answers EPERM for a moment.
      if (error.code !== "EEXIST" && error.code !== "EPERM") {
        throw error;
      }
      const written = await stat(gate).then((info) => info.mtimeMs, () => null);
      if (written !== null && Date.now() - written > GATE_STALE_MS) {
        await rm(gate, { force: true });
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error("the lock gate stayed busy");
      }
      await sleep(GATE_POLL_MS);
      continue;
    }
    await handle.close();
    try {
      return await action();
    } finally {
      await rm(gate, { force: true, maxRetries: 5, retryDelay: 20 });
    }
  }
}

async function readHolder(path) {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    return error.code === "ENOENT" ? null : {};
  }
}

// Takes the lock when it is free or was left behind. Returns the token of
// the new lock, or null when another run holds it.
function take(path) {
  return gated(path, async () => {
    const holder = await readHolder(path);
    if (holder !== null) {
      const held = Number.isInteger(holder.pid) && alive(holder.pid) && Date.now() - Date.parse(holder.started_at) <= MAX_AGE_MS;
      if (held) {
        return null;
      }
      await rm(path, { force: true, maxRetries: 5, retryDelay: 20 });
    }
    const token = randomUUID();
    const handle = await open(path, "wx", 0o600);
    try {
      await handle.writeFile(JSON.stringify({ pid: process.pid, token, started_at: new Date().toISOString() }));
    } finally {
      await handle.close();
    }
    return token;
  });
}

// Removes the lock only while it is still this run's own.
function release(path, token) {
  return gated(path, async () => {
    if ((await readHolder(path))?.token === token) {
      await rm(path, { force: true, maxRetries: 5, retryDelay: 20 });
    }
  });
}

// Runs `action` while holding the lock `name` under `home`. Waits for another
// run to finish, up to `waitMs`. Returns { busy: false, value } with the
// action's result, or { busy: true } when the wait ran out.
export async function withLock(home, name, action, { waitMs = WAIT_MS, pollMs = POLL_MS } = {}) {
  const directory = join(home, "locks");
  await mkdir(directory, { recursive: true });
  const path = join(directory, `${name}.lock`);
  const deadline = Date.now() + waitMs;
  let token = await take(path);
  while (token === null) {
    if (Date.now() >= deadline) {
      return { busy: true };
    }
    await sleep(Math.min(pollMs, Math.max(deadline - Date.now(), 1)));
    token = await take(path);
  }
  try {
    return { busy: false, value: await action() };
  } finally {
    await release(path, token).catch(() => {});
  }
}
