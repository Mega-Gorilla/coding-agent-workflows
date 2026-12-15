// The version of the Skill text on disk, as `status` and `check` return it
// (Issue #69): a session that read an older text can tell from it.

import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { main, status } from "../../skills/dev-cycle/scripts/bridge.mjs";
import { parseRequest } from "../../skills/dev-cycle/scripts/lib/request.mjs";
import { readSkillVersion } from "../../skills/dev-cycle/scripts/lib/skill.mjs";
import { parseTarget, UsageError } from "../../skills/dev-cycle/scripts/lib/target.mjs";

const packageVersion = async () => (await readFile(new URL("../../VERSION", import.meta.url), "utf8")).trim();

// Runs `action` with a function that writes a file and returns its path.
async function withFile(action) {
  const folder = await mkdtemp(join(tmpdir(), "skill-version-"));
  try {
    await action(async (text) => {
      const file = join(folder, "SKILL.md");
      await writeFile(file, text);
      return file;
    });
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

// A stand-in for `gh` that knows one open Issue without comments.
async function issueOnly(args) {
  const [path] = args.at(-1).split("?");
  if (args[1] === "graphql") {
    return { code: 0, stdout: JSON.stringify({ data: { nodes: [] } }), stderr: "" };
  }
  const value = path.endsWith("/issues/45") ? { number: 45, state: "open", state_reason: null, title: "t", body: "b", html_url: "https://example.invalid/45", user: { login: "maintainer", type: "User" } } : [];
  return { code: 0, stdout: JSON.stringify(value), stderr: "" };
}

test("the Skill text carries the version of the package, near its top", async () => {
  const version = await packageVersion();
  const text = (await readFile(new URL("../../skills/dev-cycle/SKILL.md", import.meta.url), "utf8")).replace(/\r\n/g, "\n");
  assert.deepEqual(text.match(/^Skill version: .*$/gm), [`Skill version: ${version}`]);
  // Only the first part of a Skill is kept when a conversation is summarized.
  assert.ok(text.indexOf("Skill version: ") < 1000);
  assert.equal((await readSkillVersion()).version, version);
});

test("the version is read from the text, and one that cannot be read is null and stops nothing", async () => {
  await withFile(async (write) => {
    for (const [text, version] of [
      ["# Dev Cycle\n\nSkill version: 1.2.3\n", "1.2.3"],
      ["# Dev Cycle\r\n\r\nSkill version: 0.16.0\r\n\r\ntext", "0.16.0"],
      ["# Dev Cycle\n\nno version here\n", null],
      ["Skill version: next\n", null],
      ["Skill version: 1.2.3.4.5\n", null],
      ["The line `Skill version: 1.2.3` is named here\n", null],
    ]) {
      const found = await readSkillVersion(await write(text));
      assert.equal(found.version, version, text);
      assert.equal(found.note === null, version === null, text);
    }
  });
  assert.deepEqual(await readSkillVersion(join(tmpdir(), "no-such-folder", "SKILL.md")), { version: null, note: null });
});

test("the note explains itself to a session whose text has no version", async () => {
  const { version, note } = await readSkillVersion();
  for (const part of [`"Skill version: ${version}"`, "dev-cycle", "does not say", "the conversation was summarized", "read SKILL.md, and the references you use, again before you go on"]) {
    assert.ok(note.includes(part), part);
  }
});

test("status returns the version right after its schema, and the rest as before", async () => {
  const skill = { version: "9.9.9", note: "n" };
  const result = await status(issueOnly, { target: parseTarget("example/project#45"), repository: null }, { skillVersion: async () => skill });
  assert.deepEqual(Object.keys(result).slice(0, 3), ["schema", "skill", "target"]);
  assert.deepEqual(result.skill, skill);
  assert.equal(result.target.kind, "issue");
  // Without a version, the state is the same.
  const none = await status(issueOnly, { target: parseTarget("example/project#45"), repository: null }, { skillVersion: async () => ({ version: null, note: null }) });
  assert.deepEqual({ ...none, skill }, result);
});

test("check returns the version next to its result", async () => {
  const before = process.env.CODING_AGENT_BRIDGE_CODEX;
  process.env.CODING_AGENT_BRIDGE_CODEX = join(tmpdir(), "no-such-folder", "codex.mjs");
  try {
    let out = "";
    const code = await main(["check"], { gh: issueOnly, write: (text) => (out += text) });
    const result = JSON.parse(out);
    assert.equal(code, 0);
    assert.deepEqual([result.result, result.reason, result.skill.version], ["failed", "codex_not_found", await packageVersion()]);
  } finally {
    if (before === undefined) {
      delete process.env.CODING_AGENT_BRIDGE_CODEX;
    } else {
      process.env.CODING_AGENT_BRIDGE_CODEX = before;
    }
  }
});

test("a request of another form is told to read the Skill again", () => {
  const again = "if the Skill was updated after you read it, read SKILL.md and references/request.md again";
  for (const text of ["レビューしてください", "<!-- coding-agent-request:v1\nkind: code\nhead_sha: abc\n-->\n\ntext"]) {
    assert.throws(() => parseRequest(text), (error) => error instanceof UsageError && error.message.includes(again), text);
  }
});
