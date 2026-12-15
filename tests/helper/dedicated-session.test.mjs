// The commands that references/dedicated-session.md gives to bring a worktree
// up to date, run as they are written there, in a throwaway repository: they
// must lose no file, and the check of the addresses must see every one that a
// push goes to (Issue #69).

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const text = await readFile(new URL("../../skills/dev-cycle/references/dedicated-session.md", import.meta.url), "utf8");
const section = /\n## Bring a worktree up to date\n([\s\S]*?)\n## /.exec(text)[1];
// A command of the section, with its placeholder filled in, as arguments.
const command = (start) => new RegExp(`\`git (${start}[^\`]*)\``).exec(section)[1].replace("<branch>", "feature").split(" ");

const env = { ...process.env, GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
const run = (where, ...args) => spawnSync("git", ["-C", where, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "core.autocrlf=false", ...args], { encoding: "utf8", env });
const git = (where, ...args) => {
  const { status, stdout, stderr } = run(where, ...args);
  assert.equal(status, 0, `${args.join(" ")}: ${stderr}`);
  return stdout.trim();
};

// A repository whose branch on `origin` is one commit ahead of the local one.
// The new commit adds `added`.
async function repository(context, added) {
  const folder = await mkdtemp(join(tmpdir(), "dedicated-session-"));
  context.after(() => rm(folder, { recursive: true, force: true }));
  const main = join(folder, "main");
  execFileSync("git", ["init", "-q", "-b", "main", main], { env });
  await writeFile(join(main, ".gitignore"), "local.cfg\n");
  git(main, "add", ".");
  git(main, "commit", "-q", "-m", "base");
  git(main, "branch", "feature");
  git(main, "checkout", "-q", "-b", "ahead");
  await writeFile(join(main, added), "theirs\n");
  git(main, "add", "-f", added);
  git(main, "commit", "-q", "-m", "ahead");
  git(main, "update-ref", "refs/remotes/origin/feature", "ahead");
  return { folder, main, head: git(main, "rev-parse", "ahead") };
}

for (const [name, start, add] of [
  ["with the branch", "merge --ff-only", (path) => ["worktree", "add", "-q", path, "feature"]],
  ["without a branch", "checkout --detach", (path) => ["worktree", "add", "-q", "--detach", path, "feature"]],
]) {
  test(`a worktree ${name} that is only behind is brought to the head of the pull request`, async (context) => {
    const { folder, main, head } = await repository(context, "new.txt");
    const path = join(folder, "work");
    git(main, ...add(path));
    git(path, ...command("merge-base --is-ancestor HEAD"));
    git(path, ...command(start));
    assert.equal(git(path, "rev-parse", "HEAD"), head);
    git(path, ...command("merge-base --is-ancestor origin/"));
  });

  test(`a worktree ${name} keeps a file that Git ignores, and is not moved over it`, async (context) => {
    const { folder, main, head } = await repository(context, "local.cfg");
    const path = join(folder, "work");
    git(main, ...add(path));
    await writeFile(join(path, "local.cfg"), "mine\n");
    assert.equal(git(path, ...command("status")), "", "the status does not show the file");
    assert.notEqual(run(path, ...command(start)).status, 0);
    assert.equal(await readFile(join(path, "local.cfg"), "utf8"), "mine\n");
    assert.notEqual(git(path, "rev-parse", "HEAD"), head);
  });
}

test("the check of the addresses sees every one that a push goes to", async (context) => {
  const { main } = await repository(context, "new.txt");
  const [ours, other] = ["https://github.com/example/project.git", "https://github.com/example/other.git"];
  git(main, "remote", "add", "origin", ours);
  const seen = () => git(main, ...command("remote get-url --push --all")).split("\n");
  assert.deepEqual(seen(), [ours]);
  // Two addresses without one for the push alone, and then two for the push.
  git(main, "remote", "set-url", "--add", "origin", other);
  assert.deepEqual(seen(), [ours, other]);
  assert.deepEqual(git(main, ...command("remote get-url --all")).split("\n"), [ours, other]);
  git(main, "remote", "set-url", "--delete", "origin", other);
  git(main, "remote", "set-url", "--add", "--push", "origin", ours);
  git(main, "remote", "set-url", "--add", "--push", "origin", other);
  assert.deepEqual(seen(), [ours, other]);
});
