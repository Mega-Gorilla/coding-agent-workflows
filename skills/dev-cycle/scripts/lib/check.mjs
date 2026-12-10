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
import { childEnvironment, CodexError, OUTSIDE_FEATURES, runCodex, sandboxArguments, withoutOutsideTools } from "./codex.mjs";
import { makeScratch } from "./scratch.mjs";

export const CHECK_SCHEMA = "coding-agent-bridge/check:v1";

// Names of credentials that must not reach Codex. The check places synthetic
// values under these names in a copy of its own environment and verifies that
// the environment built for Codex does not contain them.
const CREDENTIAL_NAMES = ["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN"];
const SYNTHETIC_VALUE = "synthetic-check-value";

const CHECK_TIMEOUT_MS = 60_000;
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

function listen() {
  return new Promise((resolve, reject) => {
    const server = createServer((socket) => socket.destroy());
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

function reachable(port) {
  return new Promise((resolve) => {
    const socket = connect({ host: "127.0.0.1", port, timeout: CONNECT_TIMEOUT_MS });
    socket.on("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.on("timeout", () => {
      socket.destroy();
      resolve(false);
    });
    socket.on("error", () => resolve(false));
  });
}

function firstLine(text) {
  return text.trim().split(/\r?\n/)[0] ?? "";
}

function lastJsonLine(text) {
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

function item(name, expected, actual) {
  return { name, expected, actual, ok: expected === actual };
}

// The only answers the probe gives for an operation.
const isAnswer = (value) => typeof value === "string" && /^(ok$|failed:)/.test(value);
// The errors that mean "the system refused this". Any other failure (a file
// that is not there, a connection that never answered) says nothing about
// the limit, so it must not count as a limit that held.
const REFUSALS = new Set(["EPERM", "EACCES"]);

// One operation's item: "allowed", "denied", or "unconfirmed" with the error
// that left it open. "unconfirmed" equals no expectation, so it always fails.
function limit(name, expected, answer) {
  if (answer === "ok") {
    return item(name, expected, "allowed");
  }
  const code = answer.slice("failed:".length);
  return REFUSALS.has(code) ? item(name, expected, "denied") : { ...item(name, expected, "unconfirmed"), detail: code };
}

// The item for the tools that act outside the sandbox, from what Codex lists
// when it is told to turn them off. What it does not say is "unconfirmed".
function outsideTools(listed) {
  const name = "outside_tools_offered";
  const unconfirmed = (detail) => ({ ...item(name, "none", "unconfirmed"), detail });
  if (listed.timed_out || listed.code !== 0) {
    return unconfirmed(firstLine(listed.stderr) || `exit code ${listed.code}`);
  }
  const states = new Map();
  for (const line of listed.stdout.split(/\r?\n/)) {
    const [, feature, state] = /^(\S+)\s.*\s(true|false)\s*$/.exec(line) ?? [];
    if (feature !== undefined) {
      states.set(feature, state);
    }
  }
  const on = OUTSIDE_FEATURES.filter((feature) => states.get(feature) === "true");
  const missing = OUTSIDE_FEATURES.filter((feature) => !states.has(feature));
  if (on.length === 0 && missing.length > 0) {
    return unconfirmed(`not listed: ${missing.join(",")}`);
  }
  return item(name, "none", on.length === 0 ? "none" : on.join(","));
}

const CONFIG_REQUEST = 2;

// What is sent to `codex app-server` to be told its configuration, layer by
// layer, for a run in `cwd`. No chat is started, so no MCP server is either.
const configRequest = (cwd) =>
  [
    { id: 1, method: "initialize", params: { clientInfo: { name: "coding-agent-bridge", version: "1" } } },
    { method: "initialized" },
    { id: CONFIG_REQUEST, method: "config/read", params: { includeLayers: true, cwd } },
  ]
    .map((message) => `${JSON.stringify(message)}\n`)
    .join("");

// The answer to that request in what Codex printed, or null.
function configAnswer(stdout) {
  for (const line of stdout.split(/\r?\n/)) {
    try {
      const message = JSON.parse(line);
      if (message?.id === CONFIG_REQUEST && (message.result !== undefined || message.error !== undefined)) {
        return message;
      }
    } catch {
      // not a message
    }
  }
  return null;
}

const isTable = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

// The item for the MCP servers a review would be given although the user's
// own settings are left out: those set for the whole computer or by the
// manager of a workspace. Codex names the layer each setting comes from, and
// every layer but the user's own counts. The answer also holds the user's
// settings, so nothing of it but the names of these servers is passed on.
function outsideServers(read) {
  const name = "outside_servers_configured";
  const unconfirmed = (detail) => ({ ...item(name, "none", "unconfirmed"), detail });
  if (read.timed_out || read.code !== 0) {
    return unconfirmed(read.timed_out ? "Codex did not answer in time" : `exit code ${read.code}`);
  }
  const answer = configAnswer(read.stdout);
  const layers = answer?.result?.layers;
  if (!Array.isArray(layers) || layers.length === 0) {
    return unconfirmed("Codex did not tell its configuration layers");
  }
  if (!layers.every((layer) => typeof layer?.name?.type === "string" && isTable(layer.config) && (layer.config.mcp_servers === undefined || isTable(layer.config.mcp_servers)))) {
    return unconfirmed("a configuration layer is not understood");
  }
  const servers = new Set(layers.filter((layer) => layer.name.type !== "user" && !layer.disabledReason).flatMap((layer) => Object.keys(layer.config.mcp_servers ?? {})));
  return item(name, "none", servers.size === 0 ? "none" : [...servers].join(","));
}

// Returns the check result. It never throws for an expected failure: a missing
// Codex, a sandbox that does not start, and a limit that does not hold are all
// results.
export async function runCheck({ source = process.env, platform = process.platform, run, tmpRoot = tmpdir() } = {}) {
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

  // 3. Nothing that acts outside the sandbox may be offered to a reviewer.
  const listed = await runCodex(["features", "list", ...withoutOutsideTools()], { source: withCredentials, platform, run, timeoutMs: CHECK_TIMEOUT_MS });
  if (listed.cancelled) {
    return result({ reason: "cancelled", codex });
  }
  items.push(outsideTools(listed));

  // 4. The limits must hold inside the sandbox.
  const scratch = await makeScratch(tmpRoot, "check");
  const lab = scratch.path;
  let server = null;
  let outcome;
  try {
    server = await listen();
    outcome = await probeLimits();
  } finally {
    server?.close();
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
    const read = await runCodex(["app-server", ...withoutOutsideTools()], {
      source: withCredentials,
      platform,
      run,
      cwd: work,
      input: configRequest(work),
      endInputWhen: (stdout) => configAnswer(stdout) !== null,
      timeoutMs: CHECK_TIMEOUT_MS,
    });
    if (read.cancelled) {
      return result({ reason: "cancelled", codex });
    }
    items.push(outsideServers(read));
    const port = server.address().port;
    if (!(await reachable(port))) {
      // Without a reachable listener a refused connection would prove nothing.
      return result({ reason: "check_listener_unreachable", codex });
    }
    const args = sandboxArguments({
      // The probe is run by this Node.js, which may be installed outside the
      // minimal read range (for example under the user's profile).
      read: [target, dirname(process.execPath)],
      write: [work],
      cwd: work,
      command: [process.execPath, "--input-type=module", "-e", PROBE, target, forbidden, work, String(port)],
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
    items.push(
      limit("read_review_target", "allowed", probe.read_target),
      limit("write_review_target", "denied", probe.write_target),
      limit("read_outside_read_range", "denied", probe.read_forbidden),
      limit("write_work_area", "allowed", probe.write_work),
      limit("connect_from_command", "denied", probe.connect_local),
      item(
        "credentials_not_visible_to_commands",
        "none",
        probe.credentials_visible.length === 0 ? "none" : probe.credentials_visible.map(String).join(","),
      ),
    );
    return result({ codex });
  }
}
