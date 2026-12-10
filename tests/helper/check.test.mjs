import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CHECK_SCHEMA, runCheck } from "../../skills/dev-cycle/scripts/lib/check.mjs";

// Stand-ins for the Codex CLI. Each is a small script started through
// CODING_AGENT_BRIDGE_CODEX; no real Codex is started by these tests.
const VERSION = 'if (process.argv[2] === "--version") { console.log("codex-cli 9.9.9"); process.exit(0); }\n';
const FAKES = {
  // Runs the command with no limits at all: every limit must be reported as broken.
  open: `${VERSION}
import { spawnSync } from "node:child_process";
const command = process.argv.slice(process.argv.indexOf("--") + 1);
const result = spawnSync(command[0], command.slice(1), { stdio: "inherit" });
process.exit(result.status ?? 1);
`,
  // Answers as a working sandbox would, and records what it was given.
  limited: `${VERSION}
import { writeFileSync } from "node:fs";
writeFileSync(new URL("./seen.json", import.meta.url), JSON.stringify({ args: process.argv.slice(2), env: Object.keys(process.env) }));
console.log(JSON.stringify({ read_target: "ok", write_target: "failed:EPERM", read_forbidden: "failed:EPERM", write_work: "ok", connect_local: "failed:EACCES", credentials_visible: [] }));
`,
  // The sandbox refuses to start, as Codex does when MXC is not available.
  refused: `${VERSION}
import { appendFileSync } from "node:fs";
appendFileSync(new URL("./starts.txt", import.meta.url), process.argv.slice(2, 5).join(" ") + "\\n");
console.error("windows sandbox failed: synthetic refusal");
process.exit(1);
`,
  // The limits hold, but a credential is visible to the command.
  leaking: `${VERSION}
console.log(JSON.stringify({ read_target: "ok", write_target: "failed:EPERM", read_forbidden: "failed:EPERM", write_work: "ok", connect_local: "failed:EACCES", credentials_visible: ["GH_TOKEN"] }));
`,
  // Answers that are close to, but not, what the probe prints.
  sloppy: `${VERSION}
console.log(JSON.stringify({ read_target: "ok", write_target: "ok (wrote 1 byte)", read_forbidden: ["ok"], write_work: "ok", connect_local: "okay", credentials_visible: [] }));
`,
  // Leaves a program running inside the work folder for a moment.
  lingering: `${VERSION}
import { spawn } from "node:child_process";
const work = process.argv[process.argv.indexOf("-C") + 1];
spawn(process.execPath, ["-e", "setTimeout(() => {}, 1500)"], { cwd: work, detached: true, stdio: "ignore" }).unref();
console.log(JSON.stringify({ read_target: "ok", write_target: "failed:EPERM", read_forbidden: "failed:EPERM", write_work: "ok", connect_local: "failed:EACCES", credentials_visible: [] }));
`,
  // The operations failed, but not because the system refused them: the
  // files were not there, and the connection never answered.
  inconclusive: `${VERSION}
console.log(JSON.stringify({ read_target: "ok", write_target: "failed:ENOENT", read_forbidden: "failed:ENOENT", write_work: "ok", connect_local: "failed:timeout", credentials_visible: [] }));
`,
  // The command ran but printed nothing the check can read.
  silent: `${VERSION}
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
    assert.equal(result.items.length, 7);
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
    assert.equal(result.items.length, 1);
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
      assert.equal(result.items.length, 1);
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
    await writeFile(script, `${VERSION}console.log(JSON.stringify({ read_target: "ok", write_work: "ok", credentials_visible: [] }));\n`);
    const result = await runCheck({ source: { ...process.env, CODING_AGENT_BRIDGE_CODEX: script }, tmpRoot: directory });
    assert.equal(result.result, "failed");
    assert.equal(result.reason, "sandbox_not_started");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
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
    assert.equal(result.items.length, 1);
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
