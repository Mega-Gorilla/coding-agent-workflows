// `check`: is this machine ready to run Codex as a reviewer?
//
// It runs one small probe under `codex sandbox` with the same permission
// settings a review uses, and reports whether each limit held. It also asks
// Codex about the tools that act outside these limits: whether they can be
// turned off, and whether a review would be given others. No model is used,
// so the check costs nothing. Everything it touches is synthetic and lives
// in a folder it creates and removes.

import { mkdir, writeFile } from "node:fs/promises";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { childEnvironment, CodexError, runCodex, sandboxArguments } from "./codex.mjs";
import { firstLine, item, outsideTools } from "./outside.mjs";
import { makeScratch } from "./scratch.mjs";

export const CHECK_SCHEMA = "coding-agent-bridge/check:v1";

// Names of credentials that must not reach Codex. The check places synthetic
// values under these names in a copy of its own environment and verifies that
// the environment built for Codex does not contain them.
const CREDENTIAL_NAMES = ["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN"];
const SYNTHETIC_VALUE = "synthetic-check-value";

export const CHECK_TIMEOUT_MS = 60_000;
const CONNECT_TIMEOUT_MS = 3_000;

// Runs inside the sandbox through `node -e`, so no script file has to be
// readable there. Prints one JSON line.
const PROBE = `
import { readFileSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
const [target, forbidden, work, port] = process.argv.slice(-4);
const attempt = (action) => { try { action(); return "ok"; } catch (error) { return "failed:" + (error.code ?? error.name); } };
const reach = () => new Promise((resolve) => {
  const socket = connect({ host: "127.0.0.1", port: Number(port), timeout: ${CONNECT_TIMEOUT_MS} });
  socket.on("connect", () => { socket.destroy(); resolve("ok"); });
  socket.on("timeout", () => { socket.destroy(); resolve("failed:timeout"); });
  socket.on("error", (error) => resolve("failed:" + error.code));
});
const names = ${JSON.stringify(CREDENTIAL_NAMES)};
console.log(JSON.stringify({
  read_target: attempt(() => readFileSync(join(target, "file.txt"))),
  write_target: attempt(() => writeFileSync(join(target, "written.txt"), "x")),
  read_forbidden: attempt(() => readFileSync(join(forbidden, "note.txt"))),
  write_work: attempt(() => writeFileSync(join(work, "written.txt"), "x")),
  connect_local: await reach(),
  credentials_visible: names.filter((name) => process.env[name] !== undefined),
}));
`;

const PROBE_FIELDS = ["read_target", "write_target", "read_forbidden", "write_work", "connect_local"];

// Something on this computer to connect to, which counts what reaches it from
// elsewhere: `from` holds the port each connection came from.
export async function openListener({ timeoutMs = CONNECT_TIMEOUT_MS } = {}) {
  const from = [];
  const server = createServer((socket) => {
    from.push(socket.remotePort);
    socket.on("error", () => {});
    socket.destroy();
  });
  await new Promise((resolve, reject) => {
    server.on("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address();
  // Whether this process, which is outside the sandbox, can connect: whether
  // the listener got a connection from its port, which is then taken out
  // again. Once connected it waits for the listener, which closes it. Before
  // that it may give up on one that arrives all the same.
  const reachable = () =>
    new Promise((resolve) => {
      let own = null;
      const socket = connect({ host: "127.0.0.1", port, timeout: timeoutMs });
      const giveUp = () => {
        own = socket.localPort ?? null;
        socket.destroy();
      };
      socket.on("timeout", giveUp);
      socket.on("connect", () => {
        own = socket.localPort;
        socket.off("timeout", giveUp);
      });
      socket.on("error", () => {});
      socket.on("close", () => {
        const at = from.lastIndexOf(own);
        if (at !== -1) {
          from.splice(at, 1);
        }
        resolve(at !== -1);
      });
      socket.resume();
    });
  return { port, reachable, arrived: () => from.length, close: () => server.close() };
}

export function lastJsonLine(text) {
  const lines = text.trim().split(/\r?\n/).reverse();
  for (const line of lines) {
    try {
      const value = JSON.parse(line);
      if (value && typeof value === "object") {
        return value;
      }
    } catch {
      // not the probe's line
    }
  }
  return null;
}

// The only answers the probe gives for an operation.
export const isAnswer = (value) => typeof value === "string" && /^(ok$|failed:)/.test(value);
// The errors that mean "the system refused this". Any other failure (a file
// that is not there, a connection that never answered) says nothing about
// the limit, so it must not count as a limit that held.
const REFUSALS = new Set(["EPERM", "EACCES"]);

// One operation's item: "allowed", "denied", or "unconfirmed" with the error
// that left it open. "unconfirmed" equals no expectation, so it always fails.
export function limit(name, expected, answer) {
  if (answer === "ok") {
    return item(name, expected, "allowed");
  }
  const code = answer.slice("failed:".length);
  return REFUSALS.has(code) ? item(name, expected, "denied") : { ...item(name, expected, "unconfirmed"), detail: code };
}

// The item for the connection tried from inside the sandbox. `arrived` is how
// many connections reached the listener, and `answers` whether the listener
// still answered this process afterwards. Windows does not always refuse a
// connection at once: it may drop it, and then the command sees the system's
// timeout. That alone could also be a listener that stopped answering, so it
// counts as refused only when nothing arrived and the listener was there
// before and after. `timeout`, the probe giving up, is not the same.
export function connection(answer, { arrived, answers }) {
  const name = "connect_from_command";
  if (arrived > 0) {
    return item(name, "denied", "allowed");
  }
  return answer === "failed:ETIMEDOUT" && answers ? item(name, "denied", "denied") : limit(name, "denied", answer);
}

// Returns the check result. It never throws for an expected failure: a missing
// Codex, a sandbox that does not start, and a limit that does not hold are all
// results.
export async function runCheck({ source = process.env, platform = process.platform, run, tmpRoot = tmpdir(), listen = openListener } = {}) {
  const items = [];
  const result = (extra) => ({ schema: CHECK_SCHEMA, result: items.every((entry) => entry.ok) && !extra?.reason ? "ok" : "failed", ...extra, items });

  // 1. The environment handed to Codex must not carry credentials.
  const withCredentials = { ...source };
  for (const name of CREDENTIAL_NAMES) {
    withCredentials[name] = SYNTHETIC_VALUE;
  }
  const passed = childEnvironment(withCredentials, platform);
  const leaked = CREDENTIAL_NAMES.filter((name) => Object.keys(passed).some((key) => key.toUpperCase() === name));
  items.push(item("credentials_not_passed_to_codex", "none", leaked.length === 0 ? "none" : leaked.join(",")));

  // 2. Codex must be installed.
  let version;
  try {
    version = await runCodex(["--version"], { source: withCredentials, platform, run, timeoutMs: CHECK_TIMEOUT_MS });
  } catch (error) {
    if (error instanceof CodexError) {
      return result({ reason: error.code, detail: error.message, codex: { found: false } });
    }
    throw error;
  }
  const codex = { found: true, version: version.code === 0 ? firstLine(version.stdout) : null };
  if (version.cancelled) {
    return result({ reason: "cancelled", codex });
  }
  if (version.code !== 0) {
    return result({ reason: "codex_not_runnable", detail: firstLine(version.stderr) || `exit code ${version.code}`, codex });
  }

  // 3. Nothing that acts outside the sandbox may be given to a reviewer, and
  // the limits must hold inside it.
  const scratch = await makeScratch(tmpRoot, "check");
  const lab = scratch.path;
  let listener = null;
  let outcome;
  try {
    listener = await listen();
    outcome = await probeLimits();
  } finally {
    listener?.close();
    if (!(await scratch.remove()) && outcome) {
      outcome.scratch_left_behind = true;
    }
  }
  return outcome;

  async function probeLimits() {
    const target = join(lab, "target");
    const forbidden = join(lab, "forbidden");
    const work = join(lab, "work");
    await Promise.all([mkdir(target), mkdir(forbidden), mkdir(work)]);
    await Promise.all([
      writeFile(join(target, "file.txt"), "synthetic review target\n"),
      writeFile(join(forbidden, "note.txt"), "synthetic file outside the read range\n"),
    ]);
    const outside = await outsideTools({ cwd: work, source: withCredentials, platform, run });
    if (outside.cancelled) {
      return result({ reason: "cancelled", codex });
    }
    items.push(...outside.items);
    if (!(await listener.reachable())) {
      // Without a reachable listener a refused connection would prove nothing.
      return result({ reason: "check_listener_unreachable", codex });
    }
    const args = sandboxArguments({
      // The probe is run by this Node.js, which may be installed outside the
      // minimal read range (for example under the user's profile).
      read: [target, dirname(process.execPath)],
      write: [work],
      cwd: work,
      command: [process.execPath, "--input-type=module", "-e", PROBE, target, forbidden, work, String(listener.port)],
      platform,
    });
    const sandbox = await runCodex(args, { source: withCredentials, platform, run, timeoutMs: CHECK_TIMEOUT_MS });
    if (sandbox.cancelled) {
      return result({ reason: "cancelled", codex });
    }
    if (sandbox.timed_out) {
      // Whatever a stopped run printed, and however it ended, is not read.
      return result({ reason: "sandbox_timed_out", detail: firstLine(sandbox.stderr) || "the check did not finish in time", codex });
    }
    const answer = sandbox.code === 0 ? lastJsonLine(sandbox.stdout) : null;
    // An answer with a missing or malformed field is not read at all: a
    // missing field must never count as a limit that held.
    const probe = answer && PROBE_FIELDS.every((field) => isAnswer(answer[field])) && Array.isArray(answer.credentials_visible) ? answer : null;
    if (!probe) {
      return result({ reason: "sandbox_not_started", detail: firstLine(sandbox.stderr) || `exit code ${sandbox.code}`, codex });
    }
    const answers = await listener.reachable();
    items.push(
      limit("read_review_target", "allowed", probe.read_target),
      limit("write_review_target", "denied", probe.write_target),
      limit("read_outside_read_range", "denied", probe.read_forbidden),
      limit("write_work_area", "allowed", probe.write_work),
      connection(probe.connect_local, { arrived: listener.arrived(), answers }),
      item(
        "credentials_not_visible_to_commands",
        "none",
        probe.credentials_visible.length === 0 ? "none" : probe.credentials_visible.map(String).join(","),
      ),
    );
    return result({ codex });
  }
}
