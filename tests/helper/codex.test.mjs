import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { childEnvironment, CodexError, permissionOptions, resolveCodex, runCodex, runProcess, sandboxArguments, tomlString } from "../../skills/dev-cycle/scripts/lib/codex.mjs";

async function scratch(run) {
  const directory = await mkdtemp(join(tmpdir(), "bridge-test-"));
  try {
    return await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("passes only the listed variables to Codex", () => {
  const source = {
    PATH: "/usr/bin",
    HOME: "/home/user",
    CODEX_HOME: "/home/user/.codex",
    GH_TOKEN: "synthetic",
    GITHUB_TOKEN: "synthetic",
    GH_ENTERPRISE_TOKEN: "synthetic",
    OPENAI_API_KEY: "synthetic",
    AWS_SECRET_ACCESS_KEY: "synthetic",
    HTTPS_PROXY: "http://user:synthetic@proxy.example",
    SOMETHING_ELSE: "x",
    CODING_AGENT_BRIDGE_CODEX: "/tmp/fake.mjs",
  };
  assert.deepEqual(childEnvironment(source, "linux"), { PATH: "/usr/bin", HOME: "/home/user", CODEX_HOME: "/home/user/.codex" });
});

test("compares variable names without regard to case on Windows only", () => {
  const source = { Path: "C:\\Windows", SystemRoot: "C:\\Windows", gh_token: "synthetic", Gh_Token: "synthetic" };
  assert.deepEqual(childEnvironment(source, "win32"), { Path: "C:\\Windows", SystemRoot: "C:\\Windows" });
  assert.deepEqual(childEnvironment({ Path: "x", PATH: "/bin" }, "linux"), { PATH: "/bin" });
});

test("writes paths as TOML basic strings", () => {
  assert.equal(tomlString("C:\\Users\\a b\\x"), '"C:\\\\Users\\\\a b\\\\x"');
  assert.equal(tomlString('say "hi"'), '"say \\"hi\\""');
  assert.equal(tomlString("a'b"), '"a\'b"');
  assert.equal(tomlString("a\nb"), '"a\\u000ab"');
});

test("builds the permission profile and requires MXC on Windows", () => {
  const windows = permissionOptions({ read: ["C:\\t"], write: ["C:\\w"], platform: "win32" });
  assert.deepEqual(windows, [
    "-c",
    "windows.sandbox=mxc",
    "-c",
    'permissions.review={filesystem={":minimal"="read","C:\\\\t"="read","C:\\\\w"="write"},network={enabled=false}}',
  ]);
  const other = permissionOptions({ read: ["/t"], write: ["/w"], platform: "linux" });
  assert.deepEqual(other, ["-c", 'permissions.review={filesystem={":minimal"="read","/t"="read","/w"="write"},network={enabled=false}}']);
});

test("builds the sandbox command with the profile selected by name", () => {
  const args = sandboxArguments({ read: ["/t"], write: ["/w"], cwd: "/w", command: ["node", "-e", "1"], platform: "linux" });
  assert.deepEqual(args.slice(0, 1), ["sandbox"]);
  assert.deepEqual(args.slice(3), ["-P", "review", "-C", "/w", "--", "node", "-e", "1"]);
});

test("finds Codex from the override, then from PATH", async () => {
  await scratch(async (directory) => {
    const script = join(directory, "fake.mjs");
    await writeFile(script, "");
    assert.deepEqual(await resolveCodex({ env: { CODING_AGENT_BRIDGE_CODEX: script }, platform: "linux" }), { command: process.execPath, prefix: [script] });
    await assert.rejects(resolveCodex({ env: { CODING_AGENT_BRIDGE_CODEX: join(directory, "missing") }, platform: "linux" }), (error) => error instanceof CodexError && error.code === "codex_not_found");

    const bin = join(directory, "bin");
    await mkdir(bin);
    await writeFile(join(bin, "codex"), "");
    assert.deepEqual(await resolveCodex({ env: { PATH: [join(directory, "empty"), bin].join(delimiter) }, platform: "linux" }), { command: join(bin, "codex"), prefix: [] });
    await assert.rejects(resolveCodex({ env: { PATH: join(directory, "empty") }, platform: "linux" }), (error) => error.code === "codex_not_found");
  });
});

test("on Windows starts the entry point beside codex.cmd instead of the shim", async () => {
  await scratch(async (directory) => {
    const entry = join(directory, "node_modules", "@openai", "codex", "bin", "codex.js");
    await mkdir(join(directory, "node_modules", "@openai", "codex", "bin"), { recursive: true });
    await writeFile(join(directory, "codex.cmd"), "");
    // The shim alone cannot be started without a shell.
    await assert.rejects(resolveCodex({ env: { Path: directory }, platform: "win32" }), (error) => error.code === "codex_not_found");
    await writeFile(entry, "");
    assert.deepEqual(await resolveCodex({ env: { Path: directory }, platform: "win32" }), { command: process.execPath, prefix: [entry] });
    await writeFile(join(directory, "codex.exe"), "");
    assert.deepEqual(await resolveCodex({ env: { Path: directory }, platform: "win32" }), { command: join(directory, "codex.exe"), prefix: [] });
  });
});

test("starts Codex with the reduced environment and the given arguments", async () => {
  await scratch(async (directory) => {
    const script = join(directory, "fake.mjs");
    await writeFile(script, 'console.log(JSON.stringify({ args: process.argv.slice(2), token: process.env.GH_TOKEN ?? null, path: Boolean(process.env.PATH ?? process.env.Path) }));');
    const source = { ...process.env, CODING_AGENT_BRIDGE_CODEX: script, GH_TOKEN: "synthetic" };
    const result = await runCodex(["sandbox", "a b", "$x;&|"], { source });
    assert.equal(result.code, 0);
    assert.deepEqual(JSON.parse(result.stdout), { args: ["sandbox", "a b", "$x;&|"], token: null, path: true });
  });
});

test("stops a program that runs past its time limit", async () => {
  const result = await runProcess(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { env: process.env, timeoutMs: 300 });
  assert.equal(result.timed_out, true);
  assert.notEqual(result.code, 0);
});

test("keeps the input open until the output says that it may end", async () => {
  // Answers after a moment, but not when its input has ended by then.
  const source = 'process.stdin.once("data", (text) => setTimeout(() => console.log("answer to " + text), 200)); process.stdin.on("end", () => process.exit(0));';
  const ask = (options) => runProcess(process.execPath, ["-e", source], { env: process.env, input: "question", timeoutMs: 20000, ...options });
  const heard = await ask({ endInputWhen: (stdout) => stdout.includes("answer to question") });
  assert.deepEqual([heard.code, heard.stdout.trim(), heard.timed_out], [0, "answer to question", false]);
  assert.equal((await ask({})).stdout, "");
  // An output that never says so does not keep the program past its time limit.
  assert.equal((await ask({ endInputWhen: () => false, timeoutMs: 1500 })).timed_out, true);
});

test("what a program prints is told while it runs, until no more is asked for", async () => {
  const told = [];
  const script = "process.stdout.write('one '); process.stdin.on('end', () => process.stdout.write('three')).resume(); setTimeout(() => process.stdout.write('two '), 300);";
  const options = {
    // The input ends only after the second word, so the first two are told
    // while the program runs.
    endInputWhen: (stdout) => stdout.includes("two"),
    onOutput: (stdout) => {
      told.push(stdout);
      return stdout.includes("two");
    },
    timeoutMs: 20_000,
  };
  const result = await runProcess(process.execPath, ["-e", script], options);
  assert.deepEqual([result.code, result.stdout, told], [0, "one two three", ["one ", "one two "]]);
});

test("reports a program that cannot be started instead of throwing", async () => {
  const result = await runProcess(join(tmpdir(), "bridge-test-no-such-program"), [], { env: process.env });
  assert.equal(result.code, null);
  assert.equal(result.timed_out, false);
  assert.notEqual(result.stderr, "");
});

test("returns at the time limit even when something the program started keeps running", async () => {
  // The program starts another one that inherits its output and outlives it,
  // as the npm launcher of Codex does.
  const source = 'require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 20000)"], { stdio: "inherit" }); setTimeout(() => {}, 20000);';
  const started = Date.now();
  const result = await runProcess(process.execPath, ["-e", source], { env: process.env, timeoutMs: 300, graceMs: 2000 });
  assert.equal(result.timed_out, true);
  assert.notEqual(result.code, 0);
  assert.ok(Date.now() - started < 10000);
});

test("lists a folder once when it is given for both reading and writing", () => {
  const options = permissionOptions({ read: ["/a", "/w", "/a"], write: ["/w"], platform: "linux" });
  assert.deepEqual(options, ["-c", 'permissions.review={filesystem={":minimal"="read","/a"="read","/w"="write"},network={enabled=false}}']);
});
