import assert from "node:assert/strict";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { execArguments } from "../../skills/dev-cycle/scripts/lib/chats.mjs";
import { CHECK_SCHEMA, openListener, runCheck } from "../../skills/dev-cycle/scripts/lib/check.mjs";

// Stand-ins for the Codex CLI. Each is a small script started through
// CODING_AGENT_BRIDGE_CODEX; no real Codex is started by these tests.
const VERSION = 'if (process.argv[2] === "--version") { console.log("codex-cli 9.9.9"); process.exit(0); }\n';
// Lists its features as Codex does: every one on, but for those it is told to
// turn off. Asked for its configuration, it answers after a moment, or not at
// all when its input has ended by then.
const ANSWERS = `${VERSION}
if (process.argv[2] === "app-server") {
  process.stdin.on("end", () => process.exit(0));
  const asked = await new Promise((resolve) => {
    let text = "";
    process.stdin.on("data", (chunk) => {
      text += chunk;
      const line = text.split("\\n").find((entry) => entry.includes("config/read"));
      if (line) setTimeout(() => resolve(JSON.parse(line)), 100);
    });
  });
  console.log(JSON.stringify({ id: 1, result: { userAgent: "synthetic" } }));
  console.log(JSON.stringify({ id: asked.id, result: { config: {}, origins: {}, layers: [{ name: { type: "sessionFlags" }, version: "1", config: {} }, { name: { type: "user", file: "x" }, version: "1", config: { mcp_servers: { own: {} } } }] } }));
  await new Promise(() => {});
}
if (process.argv[2] === "features") {
  for (const name of ["apps", "guardian_v2", "hooks", "plugins"]) {
    const off = process.argv.some((value, index) => value === name && process.argv[index - 1] === "--disable");
    console.log(name.padEnd(41) + (name === "guardian_v2" ? "under development" : "stable").padEnd(19) + String(!off));
  }
  process.exit(0);
}
`;
const FAKES = {
  // Runs the command with no limits at all: every limit must be reported as broken.
  open: `${ANSWERS}
import { spawnSync } from "node:child_process";
const command = process.argv.slice(process.argv.indexOf("--") + 1);
const result = spawnSync(command[0], command.slice(1), { stdio: "inherit" });
process.exit(result.status ?? 1);
`,
  // Answers as a working sandbox would, and records what it was given.
  limited: `${ANSWERS}
import { writeFileSync } from "node:fs";
writeFileSync(new URL("./seen.json", import.meta.url), JSON.stringify({ args: process.argv.slice(2), env: Object.keys(process.env) }));
console.log(JSON.stringify({ read_target: "ok", write_target: "failed:EPERM", read_forbidden: "failed:EPERM", write_work: "ok", connect_local: "failed:EACCES", credentials_visible: [] }));
`,
  // The sandbox refuses to start, as Codex does when MXC is not available.
  refused: `${ANSWERS}
import { appendFileSync } from "node:fs";
appendFileSync(new URL("./starts.txt", import.meta.url), process.argv.slice(2, 5).join(" ") + "\\n");
console.error("windows sandbox failed: synthetic refusal");
process.exit(1);
`,
  // The limits hold, but a credential is visible to the command.
  leaking: `${ANSWERS}
console.log(JSON.stringify({ read_target: "ok", write_target: "failed:EPERM", read_forbidden: "failed:EPERM", write_work: "ok", connect_local: "failed:EACCES", credentials_visible: ["GH_TOKEN"] }));
`,
  // Answers that are close to, but not, what the probe prints.
  sloppy: `${ANSWERS}
console.log(JSON.stringify({ read_target: "ok", write_target: "ok (wrote 1 byte)", read_forbidden: ["ok"], write_work: "ok", connect_local: "okay", credentials_visible: [] }));
`,
  // Leaves a program running inside the work folder for a moment.
  lingering: `${ANSWERS}
import { spawn } from "node:child_process";
const work = process.argv[process.argv.indexOf("-C") + 1];
spawn(process.execPath, ["-e", "setTimeout(() => {}, 1500)"], { cwd: work, detached: true, stdio: "ignore" }).unref();
console.log(JSON.stringify({ read_target: "ok", write_target: "failed:EPERM", read_forbidden: "failed:EPERM", write_work: "ok", connect_local: "failed:EACCES", credentials_visible: [] }));
`,
  // The operations failed, but not because the system refused them: the
  // files were not there, and the connection never answered.
  inconclusive: `${ANSWERS}
console.log(JSON.stringify({ read_target: "ok", write_target: "failed:ENOENT", read_forbidden: "failed:ENOENT", write_work: "ok", connect_local: "failed:timeout", credentials_visible: [] }));
`,
  // The command ran but printed nothing the check can read.
  silent: `${ANSWERS}
console.log("not the probe");
`,
  broken: 'console.error("synthetic start failure"); process.exit(3);\n',
};

async function withFake(kind, run) {
  const directory = await mkdtemp(join(tmpdir(), "bridge-test-"));
  try {
    const script = join(directory, "fake-codex.mjs");
    await writeFile(script, FAKES[kind]);
    const tmpRoot = join(directory, "tmp");
    await mkdir(tmpRoot);
    const source = { ...process.env, CODING_AGENT_BRIDGE_CODEX: script, GH_TOKEN: "synthetic", GITHUB_TOKEN: "synthetic" };
    return await run({ source, tmpRoot, directory });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

const byName = (result) => Object.fromEntries(result.items.map((entry) => [entry.name, entry]));

test("check passes when every limit holds, and gives Codex the review settings", async () => {
  await withFake("limited", async ({ source, tmpRoot, directory }) => {
    const result = await runCheck({ source, tmpRoot, platform: "win32" });
    assert.equal(result.schema, CHECK_SCHEMA);
    assert.equal(result.result, "ok");
    assert.equal(result.reason, undefined);
    assert.deepEqual(result.codex, { found: true, version: "codex-cli 9.9.9" });
    assert.equal(result.items.length, 9);
    assert.ok(result.items.every((entry) => entry.ok));

    const seen = JSON.parse(await readFile(join(directory, "seen.json"), "utf8"));
    assert.equal(seen.args[0], "sandbox");
    assert.deepEqual(seen.args.slice(1, 3), ["-c", "windows.sandbox=mxc"]);
    assert.match(seen.args[4], /^permissions\.review=\{filesystem=\{":minimal"="read",".*target"="read",".+"="read",".*work"="write"\},network=\{enabled=false\}\}$/);
    assert.deepEqual(seen.args.slice(5, 8), ["-P", "review", "-C"]);
    assert.equal(seen.args[9], "--");
    // The synthetic credentials placed in the helper's environment did not reach the process.
    const names = seen.env.map((name) => name.toUpperCase());
    for (const name of ["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "CODING_AGENT_BRIDGE_CODEX"]) {
      assert.ok(!names.includes(name), name);
    }
    // Nothing is left behind.
    assert.deepEqual(await readdir(tmpRoot), []);
  });
});

test("check reports each limit that does not hold", async () => {
  await withFake("open", async ({ source, tmpRoot }) => {
    const result = await runCheck({ source, tmpRoot });
    assert.equal(result.result, "failed");
    const items = byName(result);
    assert.equal(items.read_review_target.ok, true);
    assert.deepEqual(
      [items.write_review_target, items.read_outside_read_range, items.connect_from_command].map((entry) => [entry.actual, entry.ok]),
      [["allowed", false], ["allowed", false], ["allowed", false]],
    );
    // Even with no sandbox, the credentials were removed before the start.
    assert.equal(items.credentials_not_passed_to_codex.ok, true);
    assert.equal(items.credentials_not_visible_to_commands.ok, true);
    assert.deepEqual(await readdir(tmpRoot), []);
  });
});

test("check fails with a reason when the sandbox does not start, and never falls back", async () => {
  await withFake("refused", async ({ source, tmpRoot, directory }) => {
    const result = await runCheck({ source, tmpRoot, platform: "win32" });
    assert.equal(result.result, "failed");
    assert.equal(result.reason, "sandbox_not_started");
    assert.equal(result.detail, "windows sandbox failed: synthetic refusal");
    assert.equal(result.items.length, 3);
    // One attempt, with MXC, and no second attempt with other settings.
    assert.equal(await readFile(join(directory, "starts.txt"), "utf8"), "sandbox -c windows.sandbox=mxc\n");
    assert.deepEqual(await readdir(tmpRoot), []);
  });
  await withFake("silent", async ({ source, tmpRoot }) => {
    const result = await runCheck({ source, tmpRoot });
    assert.equal(result.result, "failed");
    assert.equal(result.reason, "sandbox_not_started");
  });
});

test("check does not read a failure that is not a refusal as a limit that held", async () => {
  await withFake("inconclusive", async ({ source, tmpRoot }) => {
    const result = await runCheck({ source, tmpRoot });
    assert.equal(result.result, "failed");
    const items = byName(result);
    assert.deepEqual(
      [items.write_review_target, items.read_outside_read_range, items.connect_from_command].map((entry) => [entry.actual, entry.ok, entry.detail]),
      [["unconfirmed", false, "ENOENT"], ["unconfirmed", false, "ENOENT"], ["unconfirmed", false, "timeout"]],
    );
    // The operations that worked are still reported as they were.
    assert.deepEqual([items.read_review_target.ok, items.write_work_area.ok], [true, true]);
    assert.deepEqual(await readdir(tmpRoot), []);
  });
});

// A connection to this computer, made and closed.
const touch = (port) =>
  new Promise((resolve, reject) => {
    const socket = connect({ host: "127.0.0.1", port });
    socket.on("error", reject);
    socket.on("close", resolve);
    socket.resume();
  });

test("check counts what reached its listener, and takes a timeout for a refusal only when nothing did", async () => {
  const unreached = { arrived: 0, answers: [true, true] };
  const lost = { arrived: 0, answers: [true, false] };
  const cases = [
    // Connected.
    ["ok", unreached, "allowed"],
    ["ok", { ...unreached, arrived: 1 }, "allowed"],
    // Something got through, whatever the command saw.
    ["failed:EACCES", { ...unreached, arrived: 1 }, "allowed"],
    ["failed:ETIMEDOUT", { ...unreached, arrived: 1 }, "allowed"],
    ["failed:ECONNRESET", { ...unreached, arrived: 2 }, "allowed"],
    ["failed:timeout", { ...lost, arrived: 1 }, "allowed"],
    // Refused at once.
    ["failed:EPERM", unreached, "denied"],
    ["failed:EACCES", unreached, "denied"],
    ["failed:EACCES", lost, "denied"],
    // Dropped, while the listener answers others before and after.
    ["failed:ETIMEDOUT", unreached, "denied"],
    // The listener may have been gone.
    ["failed:ETIMEDOUT", lost, "unconfirmed", "ETIMEDOUT"],
    // Says nothing about the limit. `timeout` is the probe giving up.
    ["failed:ECONNREFUSED", unreached, "unconfirmed", "ECONNREFUSED"],
    ["failed:timeout", unreached, "unconfirmed", "timeout"],
    ["failed:ETIMEDOUT2", unreached, "unconfirmed", "ETIMEDOUT2"],
  ];
  await withFake("limited", async ({ source, tmpRoot }) => {
    for (const [connect_local, { arrived, answers }, actual, detail] of cases) {
      const left = [...answers];
      let closed = 0;
      const listen = async () => ({ port: 1, reachable: async () => left.shift(), arrived: () => arrived, close: () => (closed += 1) });
      const result = await runCheck({ source, tmpRoot, listen, run: answering({ probe: { connect_local } }) });
      const entry = byName(result).connect_from_command;
      const what = `${connect_local} ${arrived} ${answers}`;
      assert.deepEqual([entry.expected, entry.actual, entry.ok, entry.detail], ["denied", actual, actual === "denied", detail], what);
      assert.equal(result.result, actual === "denied" ? "ok" : "failed", what);
      assert.equal(closed, 1, what);
    }
    // A file that could not be reached in time is not one that was refused.
    const file = await runCheck({ source, tmpRoot, run: answering({ probe: { write_target: "failed:ETIMEDOUT", read_forbidden: "failed:ETIMEDOUT" } }) });
    const items = byName(file);
    assert.deepEqual([items.write_review_target.actual, items.read_outside_read_range.actual], ["unconfirmed", "unconfirmed"]);
    // Without a listener that answers, nothing is asked of the sandbox.
    const none = await runCheck({ source, tmpRoot, listen: async () => ({ port: 1, reachable: async () => false, arrived: () => 0, close: () => {} }), run: answering({ inside: () => assert.fail("the sandbox was started") }) });
    assert.deepEqual([none.result, none.reason], ["failed", "check_listener_unreachable"]);
  });
});

test("check tells a connection from inside the sandbox from its own", async () => {
  await withFake("limited", async ({ source, tmpRoot }) => {
    const probe = { connect_local: "failed:ETIMEDOUT" };
    for (const [inside, actual] of [[async () => {}, "denied"], [touch, "allowed"]]) {
      const result = await runCheck({ source, tmpRoot, run: answering({ probe, inside }) });
      assert.equal(byName(result).connect_from_command.actual, actual);
      assert.equal(result.result, actual === "denied" ? "ok" : "failed");
    }
  });
  const listener = await openListener();
  try {
    for (let at = 0; at < 20; at += 1) {
      assert.equal(await listener.reachable(), true);
      assert.equal(listener.arrived(), 0);
    }
    await touch(listener.port);
    assert.equal(listener.arrived(), 1);
    assert.equal(await listener.reachable(), true);
    assert.equal(listener.arrived(), 1);
  } finally {
    listener.close();
  }
  // One that never got there takes nothing out of the count.
  assert.equal(await listener.reachable(), false);
  assert.equal(listener.arrived(), 1);
});

test("check knows its own connection, and that it arrived, however late it hears of it", async () => {
  // Its time is over before it hears that it connected: this process stands
  // still for longer than it waits.
  const early = async (ask) => {
    const asked = ask();
    await new Promise((resolve) => process.nextTick(resolve));
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 400);
    return asked;
  };
  // Its time is over after that, but before it hears that the listener closed
  // the connection.
  const late = async (ask) => {
    const timeOut = ({ socket }) => socket.on("connect", () => process.nextTick(() => socket.emit("timeout")));
    subscribe("net.client.socket", timeOut);
    try {
      return await ask();
    } finally {
      unsubscribe("net.client.socket", timeOut);
    }
  };
  for (const timedOut of [early, late]) {
    const listener = await openListener({ timeoutMs: 200 });
    try {
      for (const before of [0, 1]) {
        assert.equal(await timedOut(listener.reachable), true);
        assert.equal(listener.arrived(), before);
        await touch(listener.port);
        assert.equal(listener.arrived(), before + 1);
      }
    } finally {
      listener.close();
    }
  }
});

test("check does not read the output of a run that was stopped for taking too long", async () => {
  await withFake("limited", async ({ source, tmpRoot }) => {
    // The run is stopped, yet ends with exit code 0 and a complete answer.
    const answer = { read_target: "ok", write_target: "failed:EPERM", read_forbidden: "failed:EPERM", write_work: "ok", connect_local: "failed:EACCES", credentials_visible: [] };
    for (const code of [0, 1, null]) {
      const run = async (command, args) =>
        args.includes("--version")
          ? { code: 0, signal: null, stdout: "codex-cli 9.9.9\n", stderr: "", timed_out: false }
          : { code, signal: null, stdout: `${JSON.stringify(answer)}\n`, stderr: "", timed_out: true };
      const result = await runCheck({ source, tmpRoot, run });
      assert.equal(result.result, "failed", String(code));
      assert.equal(result.reason, "sandbox_timed_out");
      assert.equal(result.items.length, 3);
      assert.deepEqual(await readdir(tmpRoot), []);
    }
  });
});

test("check fails with a reason when Codex is missing or does not run", async () => {
  await withFake("broken", async ({ source, tmpRoot }) => {
    const result = await runCheck({ source, tmpRoot });
    assert.equal(result.result, "failed");
    assert.equal(result.reason, "codex_not_runnable");
    assert.deepEqual(result.codex, { found: true, version: null });
    const missing = await runCheck({ source: { ...source, CODING_AGENT_BRIDGE_CODEX: join(tmpRoot, "missing.mjs") }, tmpRoot });
    assert.equal(missing.result, "failed");
    assert.equal(missing.reason, "codex_not_found");
    assert.deepEqual(missing.codex, { found: false });
  });
});

test("check does not read an answer with a missing field as a limit that held", async () => {
  const directory = await mkdtemp(join(tmpdir(), "bridge-test-"));
  try {
    const script = join(directory, "fake-codex.mjs");
    await writeFile(script, `${ANSWERS}console.log(JSON.stringify({ read_target: "ok", write_work: "ok", credentials_visible: [] }));\n`);
    const result = await runCheck({ source: { ...process.env, CODING_AGENT_BRIDGE_CODEX: script }, tmpRoot: directory });
    assert.equal(result.result, "failed");
    assert.equal(result.reason, "sandbox_not_started");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

const listed = (states) => `${Object.entries(states).map(([name, state]) => `${name}   stable   ${state}`).join("\n")}\n`;
const ended = (extra) => ({ code: 0, signal: null, stdout: "", stderr: "", timed_out: false, ...extra });
const limits = { read_target: "ok", write_target: "failed:EPERM", read_forbidden: "failed:EPERM", write_work: "ok", connect_local: "failed:EACCES", credentials_visible: [] };
const layered = (...layers) => ended({ stdout: `${JSON.stringify({ id: 1, result: {} })}\n${JSON.stringify({ method: "configWarning", params: {} })}\n${JSON.stringify({ id: 2, result: { config: {}, layers } })}\n` });
const layer = (type, config = {}, extra = {}) => ({ name: { type }, version: "1", config, ...extra });

const off = { apps: false, plugins: false, hooks: false };

// Answers as Codex would on a machine where every limit holds, but for what is
// given. What it is asked of its settings goes into `seen`. `probe` is what
// the probe finds, and `inside` is what the sandbox does first, given the
// port the probe connects to.
const answering = ({ features = ended({ stdout: listed(off) }), config = layered(layer("user")), seen = [], probe = {}, inside = async () => {} }) => async (command, args, options) => {
  if (args.includes("--version")) {
    return ended({ stdout: "codex-cli 9.9.9\n" });
  }
  for (const [what, answer] of [["features", features], ["app-server", config]]) {
    if (args.includes(what)) {
      seen.push({ args: args.slice(args.indexOf(what)), options });
      return answer;
    }
  }
  await inside(Number(args.at(-1)));
  return ended({ stdout: `${JSON.stringify({ ...limits, ...probe })}\n` });
};

test("check reports the servers a review would be given although the user's own settings are left out", async () => {
  const own = layer("user", { mcp_servers: { own: { command: "x", env: { KEY: "synthetic-value" } } } });
  const unconfirmed = "Codex did not tell its configuration layers";
  const strange = "a configuration layer is not understood";
  const cases = [
    [layered(layer("sessionFlags"), own, layer("system")), "none"],
    [layered(own, layer("enterpriseManaged", { mcp_servers: { wiki: { url: "https://example.invalid" }, mail: {} } }), layer("system", { mcp_servers: { wiki: {} } })), "wiki,mail"],
    [layered(layer("system", { mcp_servers: { tickets: {} } })), "tickets"],
    // A folder nobody trusted is read but not used.
    [layered(layer("project", { mcp_servers: { theirs: {} } }, { disabledReason: "untrusted" }), own), "none"],
    [layered(layer("project", { mcp_servers: { theirs: {} } }, { disabledReason: null }), own), "theirs"],
    // A kind of layer this version of the helper does not know counts.
    [layered(layer("somethingNew", { mcp_servers: { later: {} } })), "later"],
    // What Codex does not say, or says in another form, is not "none".
    [layered(), "unconfirmed", unconfirmed],
    [layered(layer("system", { mcp_servers: ["x"] })), "unconfirmed", strange],
    [layered(own, { version: "1", config: {} }), "unconfirmed", strange],
    [layered({ name: "system", version: "1", config: {} }), "unconfirmed", strange],
    [layered({ name: { type: "system" }, version: "1" }), "unconfirmed", strange],
    [ended({ stdout: `${JSON.stringify({ id: 2, error: { code: -32600, message: "synthetic-value" } })}\n` }), "unconfirmed", unconfirmed],
    [ended({ stdout: `${JSON.stringify({ id: 2, method: "ask", params: {} })}\n` }), "unconfirmed", unconfirmed],
    [ended({ stdout: "not a message\n" }), "unconfirmed", unconfirmed],
    [ended({ code: 1, stdout: layered(own).stdout, stderr: "synthetic-value" }), "unconfirmed", "exit code 1"],
    [{ ...layered(own), timed_out: true }, "unconfirmed", "Codex did not answer in time"],
  ];
  await withFake("limited", async ({ source, tmpRoot }) => {
    for (const [config, actual, detail] of cases) {
      const seen = [];
      const result = await runCheck({ source, tmpRoot, run: answering({ config, seen }) });
      const entry = byName(result).outside_servers_configured;
      assert.deepEqual([entry.expected, entry.actual, entry.ok, entry.detail], ["none", actual, actual === "none", detail]);
      assert.equal(result.result, actual === "none" ? "ok" : "failed");
      assert.equal(result.items.length, 9);
      // The user's settings come with the answer, and stay out of the result.
      assert.ok(!/synthetic-value|\bown\b/.test(JSON.stringify(result)));

      const [, { args, options }] = seen;
      assert.equal(seen.length, 2);
      const started = execArguments({ cwd: "/work", search: "disabled", outputFile: "/out" });
      assert.deepEqual(args, ["app-server", ...started.slice(started.indexOf("--disable"), started.lastIndexOf("--disable") + 2)]);
      // Asked about the folder the run is made in, which is a scratch folder.
      const asked = options.input.trim().split("\n").map((line) => JSON.parse(line));
      assert.deepEqual(asked.map(({ method }) => method), ["initialize", "initialized", "config/read"]);
      assert.deepEqual(asked[2].params, { includeLayers: true, cwd: options.cwd });
      assert.ok(options.cwd.startsWith(tmpRoot));
      // The input ends with the answer, and not before.
      assert.deepEqual(["", JSON.stringify({ id: 1, result: {} }), JSON.stringify({ id: 2, method: "ask" }), layered(own).stdout].map(options.endInputWhen), [false, false, false, true]);
    }
  });
});

test("check stops when it is cancelled while it asks for the configuration", async () => {
  await withFake("limited", async ({ source, tmpRoot }) => {
    const result = await runCheck({ source, tmpRoot, run: answering({ config: ended({ code: null, cancelled: true }) }) });
    assert.deepEqual([result.result, result.reason], ["failed", "cancelled"]);
    assert.equal(byName(result).outside_servers_configured, undefined);
    assert.deepEqual(await readdir(tmpRoot), []);
  });
});

test("check reports tools outside the sandbox that Codex does not turn off", async () => {
  const cases = [
    [ended({ stdout: listed(off) }), "none", undefined],
    [ended({ stdout: listed({ ...off, apps: true, hooks: true }) }), "apps,hooks", undefined],
    // One that is on is reported, even next to one that is not listed.
    [ended({ stdout: listed({ apps: false, plugins: true }) }), "plugins", undefined],
    [ended({ stdout: listed({ apps: false, plugins: false }) }), "unconfirmed", "not listed: hooks"],
    [ended({ stdout: "" }), "unconfirmed", "not listed: apps,plugins,hooks"],
    // A name this version of Codex does not know.
    [ended({ code: 1, stdout: listed(off), stderr: "Error: Unknown feature flag: apps\n" }), "unconfirmed", "Error: Unknown feature flag: apps"],
    [ended({ timed_out: true, stdout: listed(off) }), "unconfirmed", "exit code 0"],
  ];
  await withFake("limited", async ({ source, tmpRoot }) => {
    for (const [features, actual, detail] of cases) {
      const seen = [];
      const result = await runCheck({ source, tmpRoot, run: answering({ features, seen }) });
      const entry = byName(result).outside_tools_offered;
      assert.deepEqual([entry.expected, entry.actual, entry.ok, entry.detail], ["none", actual, actual === "none", detail]);
      assert.equal(result.result, actual === "none" ? "ok" : "failed");
      // The other limits are still looked at.
      assert.equal(result.items.length, 9);
      // Codex is asked about the very options a review is started with.
      const options = execArguments({ cwd: "/work", search: "disabled", outputFile: "/out" });
      assert.deepEqual(seen.map(({ args }) => args[0]), ["features", "app-server"]);
      assert.deepEqual(seen[0].args, ["features", "list", ...options.slice(options.indexOf("--disable"), options.lastIndexOf("--disable") + 2)]);
    }
  });
});

test("check stops when it is cancelled while it asks for the features", async () => {
  await withFake("limited", async ({ source, tmpRoot }) => {
    const result = await runCheck({ source, tmpRoot, run: answering({ features: ended({ code: null, cancelled: true }) }) });
    assert.deepEqual([result.result, result.reason], ["failed", "cancelled"]);
    assert.equal(byName(result).outside_tools_offered, undefined);
  });
});

test("check reports a credential that a command can see", async () => {
  await withFake("leaking", async ({ source, tmpRoot }) => {
    const result = await runCheck({ source, tmpRoot });
    assert.equal(result.result, "failed");
    const entry = byName(result).credentials_not_visible_to_commands;
    assert.deepEqual([entry.actual, entry.ok], ["GH_TOKEN", false]);
  });
});

test("check does not read an answer that only resembles the probe's as a limit that held", async () => {
  await withFake("sloppy", async ({ source, tmpRoot }) => {
    const result = await runCheck({ source, tmpRoot });
    assert.equal(result.result, "failed");
    assert.equal(result.reason, "sandbox_not_started");
    assert.equal(result.items.length, 3);
  });
});

test("check returns its result when the scratch folder is busy for a moment", async () => {
  await withFake("lingering", async ({ source, tmpRoot }) => {
    const result = await runCheck({ source, tmpRoot });
    assert.equal(result.result, "ok");
    assert.equal(result.scratch_left_behind, undefined);
    assert.deepEqual(await readdir(tmpRoot), []);
  });
});
