// A scratch world for the `review` tests: the stand-in Codex, a bridge home,
// a small Git repository to fetch from, and a stand-in GitHub that keeps the
// comments it is sent. Nothing here talks to GitHub, starts the real Codex,
// or reads a real credential.

import { execFileSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { readProjectChat, writeProjectChat } from "../../skills/dev-cycle/scripts/lib/registry.mjs";
import { postedRequestId, requestId, requestIdLine } from "../../skills/dev-cycle/scripts/lib/request.mjs";
import { noteAttempt, noteVerified } from "../../skills/dev-cycle/scripts/lib/basis.mjs";
import { beginDelivery } from "../../skills/dev-cycle/scripts/lib/delivery.mjs";
import { readPullRequest } from "../../skills/dev-cycle/scripts/lib/read.mjs";
import { status as readStatus } from "../../skills/dev-cycle/scripts/bridge.mjs";
import { review } from "../../skills/dev-cycle/scripts/lib/review.mjs";
import { readSearchChoice } from "../../skills/dev-cycle/scripts/lib/search.mjs";
import { marker } from "./fixtures.mjs";

export const REPOSITORY = "example/project";
export const PROJECT_CHAT = "99999999-aaaa-4bbb-8ccc-dddddddddddd";
export const WORKFLOW = "11111111-1111-4111-8111-111111111111";

// The headings every answer has. A code review names the diff it read on its
// one line, and the whole diff its decision is for on another;
// `{diff_range}` and `{pr_range}` stand for the ranges the request gives.
export const sections = (type = "review") =>
  `### 確認した範囲\n\n${type === "review" ? "- 読んだ差分: {diff_range}\n- PR 全体の差分: {pr_range}" : "HEAD と base を確かめました。"}\n\n### 未確認事項\n\nなし\n\n### 検証\n\n読みました。\n\n`;
const API = "repos/example/project";

// A repository with a base branch and a feature branch of two commits.
// Returns { path, base, previous, head, commit(branch, file, text), git(...args) }.
async function repository(directory) {
  const path = join(directory, "origin");
  await mkdir(path);
  const config = join(directory, "gitconfig-for-tests");
  await writeFile(config, "");
  const env = { ...process.env, GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: "1" };
  const git = (...args) => execFileSync("git", ["-C", path, "-c", "user.name=test", "-c", "user.email=test@example.invalid", ...args], { encoding: "utf8", env }).trim();
  const commit = async (branch, file, text) => {
    git("checkout", "-q", branch);
    await writeFile(join(path, file), text);
    git("add", ".");
    git("commit", "-q", "-m", `change ${file}`);
    return git("rev-parse", "HEAD");
  };
  git("init", "-q", "-b", "main", "--template=");
  // Lets a commit be fetched by its SHA, as GitHub does.
  git("config", "uploadpack.allowAnySHA1InWant", "true");
  await writeFile(join(path, "app.js"), "export const one = 1;\n");
  git("add", ".");
  git("commit", "-q", "-m", "first");
  const base = git("rev-parse", "HEAD");
  git("branch", "feature");
  const previous = await commit("feature", "app.js", "export const one = 1;\nexport const two = 2;\n");
  const lines = Array.from({ length: 320 }, (_, index) => `export const value${index} = ${index}; // 行 ${index}`);
  const head = await commit("feature", "values.js", `${lines.join("\n")}\n`);
  return { path, base, previous, head, commit, git };
}

// A stand-in for `gh`. Comments that are posted are kept and returned by
// later reads, so a run can be followed by another.
function github(world) {
  const posted = [];
  const user = (login) => ({ login, type: "User" });
  const gh = async (args, { input } = {}) => {
    if (args[0] === "repo") {
      return { code: 0, stdout: `${REPOSITORY}\n`, stderr: "" };
    }
    if (args[1] === "graphql") {
      const { query, variables } = JSON.parse(input);
      if (query.includes("closingIssuesReferences")) {
        return { code: 0, stdout: JSON.stringify({ data: { repository: { pullRequest: { closingIssuesReferences: { totalCount: 0, nodes: [] } } } } }), stderr: "" };
      }
      const nodes = variables.ids.map((id) => ({ id, lastEditedAt: world.edited.has(id) ? "2026-01-02T00:00:00Z" : null }));
      return { code: 0, stdout: JSON.stringify({ data: { nodes } }), stderr: "" };
    }
    const ok = (value) => ({ code: 0, stdout: JSON.stringify(value), stderr: "" });
    if (args.includes("POST")) {
      if (world.postFails) {
        return { code: 1, stdout: "{}", stderr: "gh: Server Error (HTTP 502)" };
      }
      const path = args[args.indexOf("POST") + 1];
      if (path !== `${API}/issues/7/comments`) {
        return { code: 1, stdout: "{}", stderr: "gh: Not Found (HTTP 404)" };
      }
      world.beforePost?.();
      const added = world.comment(JSON.parse(input).body, { user: user(world.poster) });
      posted.push(added);
      world.onPost?.();
      return ok(added);
    }
    const [path, query = ""] = args.at(-1).split("?");
    const page = Number(/(?:^|&)page=(\d+)/.exec(query)?.[1] ?? 1);
    const list = (items) => ok(items.slice((page - 1) * 100, page * 100));
    world.reads += 1;
    const compared = /^repos\/example\/project\/compare\/([0-9a-f]{40})\.\.\.([0-9a-f]{40})$/.exec(path);
    if (compared) {
      // As GitHub does, from the commits it holds.
      const mergeBase = world.mergeBaseOf(compared[1], compared[2]);
      return mergeBase ? ok({ status: "diverged", merge_base_commit: { sha: mergeBase } }) : { code: 1, stdout: "{}", stderr: "gh: Not Found (HTTP 404)" };
    }
    switch (path) {
      case `${API}/issues/7`:
        return ok(world.isIssue ? { html_url: "https://github.com/example/project/issues/7", state: "open" } : { pull_request: {}, html_url: "https://github.com/example/project/pull/7", state: "open" });
      case `${API}/pulls/7`:
        return ok({
          html_url: "https://github.com/example/project/pull/7",
          state: world.state,
          merged: world.merged,
          draft: false,
          changed_files: 2,
          user: user(world.author),
          base: { ref: "main", repo: { full_name: REPOSITORY, clone_url: "https://github.com/example/project.git", visibility: world.visibility, private: world.visibility !== "public" } },
          head: { ref: "feature", sha: world.head, repo: { full_name: world.fork ? "outsider/project" : REPOSITORY } },
        });
      case `${API}/branches/main`:
        return ok({ commit: { sha: world.base } });
      case `${API}/pulls/7/files`:
        return list([{ filename: "app.js" }, { filename: "values.js" }]);
      case `${API}/issues/7/comments`:
        return list(world.comments);
      case `${API}/pulls/7/reviews`:
      case `${API}/pulls/7/comments`:
        return list([]);
      case `${API}/collaborators/maintainer/permission`:
        return ok({ permission: "admin", user: { permissions: { push: true } } });
      case `${API}/collaborators/outsider/permission`:
        return ok({ permission: "read", user: { permissions: { push: false } } });
      default:
        return { code: 1, stdout: "{}", stderr: "gh: Not Found (HTTP 404)" };
    }
  };
  gh.posted = posted;
  return gh;
}

// Runs `test` with a context that has everything a review run needs.
export async function lab(test) {
  const directory = await mkdtemp(join(tmpdir(), "bridge-review-test-"));
  try {
    const script = join(directory, "fake-codex.mjs");
    await copyFile(fileURLToPath(new URL("./fake-codex.mjs", import.meta.url)), script);
    const home = join(directory, "home");
    const tmpRoot = join(directory, "tmp");
    await Promise.all([mkdir(home), mkdir(tmpRoot)]);
    const origin = await repository(directory);
    const world = {
      head: origin.head,
      base: origin.base,
      state: "open",
      merged: false,
      author: "maintainer",
      visibility: "public",
      fork: false,
      isIssue: false,
      poster: "maintainer",
      postFails: false,
      comments: [],
      // The node ids of comments that were edited after they were posted.
      edited: new Set(),
      reads: 0,
      beforePost: null,
      onPost: null,
      nextId: 500,
      // The merge base of two commits, or null. A test whose commits are
      // elsewhere replaces it.
      mergeBaseOf(base, head) {
        try {
          return origin.git("merge-base", base, head);
        } catch {
          return null;
        }
      },
      // Adds a comment as GitHub would store it and returns it.
      comment(body, extra = {}) {
        world.nextId += 1;
        const at = `2026-01-01T00:${String(world.nextId % 60).padStart(2, "0")}:00Z`;
        const added = { id: world.nextId, node_id: `IC_${world.nextId}`, user: { login: "maintainer", type: "User" }, created_at: at, updated_at: at, html_url: `https://github.com/example/project/pull/7#issuecomment-${world.nextId}`, body, ...extra };
        world.comments.push(added);
        return added;
      },
    };
    const gh = github(world);
    // The stand-in Codex keeps its chat records here, and the helper reads
    // them from here: never from the real Codex folder.
    const codexHome = join(directory, "codex-home");
    await mkdir(codexHome);
    await writeFile(join(codexHome, "synthetic-codex-home"), "");
    // The project chat was started before the test, so its record is there.
    const records = join(codexHome, "sessions", "2026", "01", "01");
    await mkdir(records, { recursive: true });
    await writeFile(join(records, `rollout-2026-01-01T00-00-00-${PROJECT_CHAT}.jsonl`), `${JSON.stringify({ timestamp: "2026-01-01T00:00:00.000Z", type: "session_meta", payload: { id: PROJECT_CHAT } })}\n`);
    const source = { ...process.env, CODING_AGENT_BRIDGE_CODEX: script, CODEX_HOME: codexHome, GH_TOKEN: "synthetic", GITHUB_TOKEN: "synthetic" };
    await writeProjectChat(REPOSITORY, PROJECT_CHAT, { home });
    const state = async () => JSON.parse(await readFile(join(directory, "state.json"), "utf8").catch(() => '{"chats":[]}'));
    const setState = async (change) => writeFile(join(directory, "state.json"), JSON.stringify({ ...(await state()), ...change }));
    await setState({ chats: [PROJECT_CHAT] });
    const calls = async () =>
      (await readFile(join(directory, "calls.jsonl"), "utf8").catch(() => ""))
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line));
    // The newest decision there is now that the helper did not post.
    const outsideDecision = () => {
      const found = world.comments.findLast((item) => item.user.login === "maintainer" && /^<!-- coding-agent-(?:consistency-)?review:v1$/m.test(item.body) && postedRequestId(item.body) === null);
      return found ? `issue_comment:${found.id}` : "none";
    };
    // The newest review of a kind that someone who can push posted, edited
    // or not.
    const previousReview = (kind) => {
      const pattern = kind === "consistency" ? /^<!-- coding-agent-consistency-review:v1$/m : /^<!-- coding-agent-review:v1$/m;
      const found = world.comments.findLast((item) => item.user.login === "maintainer" && pattern.test(item.body));
      return found ? `issue_comment:${found.id}` : "none";
    };
    let files = 0;
    // Writes a request file. `fields` replaces header fields.
    const request = async (kind = "code", fields = {}, text = "この PR をレビューしてください。\n") => {
      if (!("review_basis" in fields) && world.comments.some(({ body }) => body.includes("<!-- coding-agent-followup:"))) {
        const { review_basis } = (await status()).request;
        if (review_basis) fields = { review_basis, ...fields };
      }
      const header = { kind, head_sha: world.head, ...(kind === "consistency" ? { base_sha: world.base } : { merge_base_sha: world.mergeBaseOf(world.base, world.head) }), previous_review: previousReview(kind), workflow_id: kind === "consistency" ? WORKFLOW : "new", responds_to: "none", outside_decision: outsideDecision(), ...fields };
      files += 1;
      const file = join(directory, `request-${files}.md`);
      const lines = Object.entries(header).map(([key, value]) => `${key}: ${value}`);
      await writeFile(file, `<!-- coding-agent-request:v1\n${lines.join("\n")}\n-->\n\n${text}`);
      return file;
    };
    // What the stand-in Codex answers: a review of the current head.
    const answers = (decision = "approved", fields = {}, type = "review") => {
      const record =
        type === "review"
          ? { workflow_id: WORKFLOW, origin_event_id: "none", decision, head_sha: world.head, finding_statuses: decision === "changes_requested" ? "F1=open" : "none", ...fields }
          : { workflow_id: WORKFLOW, decision, head_sha: world.head, base_sha: world.base, finding_statuses: "none", ...fields };
      return setState({ answer: `## レビュー結果\n\n本文です。\n\n${sections(type)}${marker(type, record)}\n` });
    };
    const run = (requestFile, kind = "code", { through = gh, ...extra } = {}) =>
      review(through, { target: { number: 7 }, repository: null, kind, requestFile }, { home, tmpRoot, source, fetchFrom: origin.path, lock: { pollMs: 50 }, ...extra });
    // What `status` says, with the notes and the settings of this bridge home.
    const status = () => readStatus(gh, { target: { number: 7 }, repository: null }, { home, projectChat: (name) => readProjectChat(name, { home }), searchChoice: (name) => readSearchChoice(name, { home }) });
    // Seed a confirmed review without a model turn. A hand-written approval
    // alone cannot establish that a consistency check may start.
    const approve = async (workflow_id = WORKFLOW, kind = "code") => {
      const input = await readPullRequest(gh, { owner: "example", repo: "project", number: 7 }, { home });
      const { target, request: fields } = input.status;
      const { repository, number, head_sha, merge_base_sha, base_sha } = target;
      const request = { repository, number, head_sha, kind, ...fields, ...fields[kind], ...(kind === "code" ? { merge_base_sha } : { base_sha }) };
      const id = requestId(request);
      const data = { workflow_id, head_sha: world.head, decision: "approved", finding_statuses: "none" };
      const answer = kind === "code" ? scope() + marker("review", { ...data, origin_event_id: "none" })
        : marker("consistency-review", { ...data, base_sha: world.base });
      const basis = request.review_basis;
      const body = answer + (basis ? "\n<!-- coding-agent-review-basis:v1 " + basis + " -->" : "") + "\n" + requestIdLine(id) + "\n";
      const sent = await beginDelivery(home, { ...input, request, id, body, now: () => new Date() });
      if (basis && !(await noteAttempt(home, input.snapshot, kind, body))) throw new Error("failed to save attempt");
      const post = world.comment(body);
      const back = await readPullRequest(gh, { owner: "example", repo: "project", number: 7 }, { home });
      const event = back.snapshot.events.find((item) => item.rest_id === post.id);
      await sent.readBack(event);
      if (basis && !(await noteVerified(home, back, event, kind, basis))) throw new Error("failed to save proof");
      return post;
    };
    const scope = () => `### 確認した範囲\n\n- PR 全体の差分: ${world.mergeBaseOf(world.base, world.head)}..${world.head}\n\n`;
    return await test({ directory, home, tmpRoot, codexHome, origin, world, gh, source, state, setState, calls, request, answers, run, status, scope, approve });
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}
