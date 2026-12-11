// A lock, so that two helper runs do not change the same note or talk to the
// same chat at once. It only coordinates helper runs with each other; it is
// not a record, and it leaves nothing behind.
//
// The lock is a named pipe that the run listens on. The system lets only one
// program listen on a name, and frees the name when that program ends, even
// when it is killed. So a run never has to judge whether a lock was left
// behind by a run that stopped, and never takes over a lock. (Lock files
// need that judgment, and two runs that make it at the same time can both
// come away holding the lock.)

import { createHash } from "node:crypto";
import { mkdir, realpath } from "node:fs/promises";
import { connect, createServer } from "node:net";
import { join } from "node:path";

const WAIT_MS = 15 * 60_000;
const POLL_MS = 2_000;
const PIPE_PREFIX = String.raw`\\.\pipe\coding-agent-bridge-`;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Where the run listens for the lock `name` under `home`. Pipe names are
// shared by the whole machine and any program can list them, so the name
// carries a hash and nothing readable (a lock name can contain a chat ID).
export async function lockAddress(home, name, platform = process.platform) {
  await mkdir(home, { recursive: true });
  // One folder can be written in several ways; they must give one lock.
  const folder = await realpath(home);
  const key = `${platform === "win32" ? folder.toLowerCase() : folder}\n${name}`;
  const digest = createHash("sha256").update(key).digest("hex").slice(0, 32);
  if (platform === "win32") {
    return `${PIPE_PREFIX}${digest}`;
  }
  // Not verified, and not a target (see the plan). A socket file stays when
  // its program is killed, and then has to be removed by hand.
  await mkdir(join(folder, "locks"), { recursive: true });
  return join(folder, "locks", `${digest}.sock`);
}

// Starts listening. Returns the server, or null when another run holds the
// lock.
function take(address) {
  return new Promise((resolve, reject) => {
    const server = createServer((socket) => socket.destroy());
    server.once("error", (error) => (error.code === "EADDRINUSE" ? resolve(null) : reject(error)));
    server.listen(address, () => resolve(server));
  });
}

// Takes the lock `name` under `home` without waiting. Returns the function
// that gives it back, or null when another run holds it.
export async function hold(home, name) {
  const server = await take(await lockAddress(home, name));
  return server === null ? null : () => new Promise((resolve) => server.close(resolve));
}

// Whether a run holds the lock `name` under `home`. The lock is not taken to
// find out, not even for a moment.
export async function isHeld(home, name) {
  const socket = connect(await lockAddress(home, name));
  return new Promise((resolve) => {
    socket.once("connect", () => resolve(true));
    socket.once("error", () => resolve(false));
  }).finally(() => socket.destroy());
}

// Runs `action` while holding the lock `name` under `home`. Waits for another
// run to finish, up to `waitMs`. Returns { busy: false, value } with the
// action's result, or { busy: true } when the wait ran out.
export async function withLock(home, name, action, { waitMs = WAIT_MS, pollMs = POLL_MS } = {}) {
  const deadline = Date.now() + waitMs;
  let release = await hold(home, name);
  while (release === null) {
    if (Date.now() >= deadline) {
      return { busy: true };
    }
    await sleep(Math.min(pollMs, Math.max(deadline - Date.now(), 1)));
    release = await hold(home, name);
  }
  try {
    return { busy: false, value: await action() };
  } finally {
    await release();
  }
}
