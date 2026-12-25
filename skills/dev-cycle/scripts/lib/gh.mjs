// Thin wrapper around the GitHub CLI. Arguments are passed as an array, so no
// value is ever parsed by a shell. Everything here reads, except
// `postComment`, which adds one comment to one issue or pull request.

import { spawn } from "node:child_process";

export class GhError extends Error {
  constructor(message, { status = null, cancelled = false, beforeStart = false } = {}) {
    super(message);
    this.name = "GhError";
    this.code = cancelled ? "cancelled" : "github";
    this.status = status;
    this.beforeStart = beforeStart;
  }
}

// Returns a function gh(args, { input }) -> { code, stdout, stderr }. With a
// `stopper` (see codex.mjs), a cancelled run stops the call that is going
// and makes no other.
export function createGh({ command = "gh", cwd = process.cwd(), env = process.env, stopper = null } = {}) {
  return function gh(args, { input } = {}) {
    return new Promise((resolve, reject) => {
      const cancelled = (beforeStart = false) => new GhError("the run was cancelled", { cancelled: true, beforeStart });
      if (stopper?.cancelled) {
        reject(cancelled(true));
        return;
      }
      const child = spawn(command, args, { cwd, env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
      const forget = stopper ? stopper.add(() => child.kill()) : () => {};
      const out = [];
      const err = [];
      child.stdout.on("data", (chunk) => out.push(chunk));
      child.stderr.on("data", (chunk) => err.push(chunk));
      child.on("error", (error) => {
        forget();
        reject(new GhError(`could not start ${command}: ${error.message}`));
      });
      child.on("close", (code) => {
        forget();
        if (stopper?.cancelled) {
          reject(cancelled());
          return;
        }
        resolve({ code, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8") });
      });
      child.stdin.on("error", () => {});
      child.stdin.end(input ?? "");
    });
  };
}

function failure(result, what) {
  const match = /HTTP (\d{3})/.exec(result.stderr);
  const status = match ? Number(match[1]) : null;
  const detail = result.stderr.trim().split("\n")[0] || `exit code ${result.code}`;
  return new GhError(`${what} failed: ${detail}`, { status });
}

function parse(text, what) {
  try {
    return JSON.parse(text);
  } catch {
    throw new GhError(`${what} returned output that is not JSON`);
  }
}

// GET one REST resource.
export async function api(gh, path) {
  const result = await gh(["api", "-H", "Accept: application/vnd.github+json", path]);
  if (result.code !== 0) {
    throw failure(result, `GET ${path}`);
  }
  return parse(result.stdout, `GET ${path}`);
}

// Adds a comment to an issue or pull request and returns what GitHub stored.
// This is the only write the helper makes to GitHub. The body travels as
// data on standard input, never as part of a command line.
export async function postComment(gh, repository, number, body) {
  const path = `repos/${repository}/issues/${number}/comments`;
  const result = await gh(["api", "-H", "Accept: application/vnd.github+json", "--method", "POST", path, "--input", "-"], { input: JSON.stringify({ body }) });
  if (result.code !== 0) {
    throw failure(result, `POST ${path}`);
  }
  return parse(result.stdout, `POST ${path}`);
}

const PER_PAGE = 100;
const MAX_PAGES = 100;

// GET every page of a REST list. `truncated` is true when the page cap was hit.
export async function apiList(gh, path) {
  const items = [];
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const separator = path.includes("?") ? "&" : "?";
    const chunk = await api(gh, `${path}${separator}per_page=${PER_PAGE}&page=${page}`);
    if (!Array.isArray(chunk)) {
      throw new GhError(`GET ${path} did not return a list`);
    }
    items.push(...chunk);
    if (chunk.length < PER_PAGE) {
      return { items, truncated: false };
    }
  }
  return { items, truncated: true };
}

const NODES_QUERY = "query($ids: [ID!]!) { nodes(ids: $ids) { id ... on Comment { lastEditedAt } } }";

// Edit information for comment and review nodes. Returns a Map of node id to
// { lastEditedAt } (null when never edited). Ids that GitHub does not return
// are left out, so the caller can tell "not edited" from "unknown".
export async function editInfo(gh, nodeIds) {
  const info = new Map();
  for (let start = 0; start < nodeIds.length; start += PER_PAGE) {
    const ids = nodeIds.slice(start, start + PER_PAGE);
    const body = JSON.stringify({ query: NODES_QUERY, variables: { ids } });
    const result = await gh(["api", "graphql", "--input", "-"], { input: body });
    if (result.code !== 0) {
      throw failure(result, "GraphQL edit lookup");
    }
    const nodes = parse(result.stdout, "GraphQL edit lookup")?.data?.nodes;
    if (!Array.isArray(nodes)) {
      throw new GhError("GraphQL edit lookup returned no nodes");
    }
    for (const node of nodes) {
      if (node && typeof node.id === "string" && "lastEditedAt" in node) {
        info.set(node.id, { lastEditedAt: node.lastEditedAt });
      }
    }
  }
  return info;
}

const CLOSING_QUERY =
  "query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { pullRequest(number: $number) { closingIssuesReferences(first: 100) { totalCount nodes { number repository { nameWithOwner } } } } } }";

// The Issues that GitHub links to a pull request to close at its merge: by
// a closing keyword in its body, or by hand. Returns [{ number, repository }],
// or null when GitHub gives only a part of them, or one that it does not name
// in full: GraphQL may give null in place of an Issue.
export async function closingIssueReferences(gh, owner, name, number) {
  const body = JSON.stringify({ query: CLOSING_QUERY, variables: { owner, name, number } });
  const result = await gh(["api", "graphql", "--input", "-"], { input: body });
  if (result.code !== 0) {
    throw failure(result, "GraphQL closing issue lookup");
  }
  const references = parse(result.stdout, "GraphQL closing issue lookup")?.data?.repository?.pullRequest?.closingIssuesReferences;
  if (!references || !Array.isArray(references.nodes)) {
    throw new GhError("GraphQL closing issue lookup returned no references");
  }
  if (references.totalCount !== references.nodes.length) {
    return null;
  }
  const named = (node) => Number.isInteger(node?.number) && node.number > 0 && typeof node.repository?.nameWithOwner === "string" && /^[\w.-]+\/[\w.-]+$/.test(node.repository.nameWithOwner);
  if (!references.nodes.every(named)) {
    return null;
  }
  return references.nodes.map((node) => ({ number: node.number, repository: node.repository.nameWithOwner }));
}

// Enough to find the body from before one edit. With more edits than this
// after it, the change is not one edit anyway.
const EDITS_QUERY =
  "query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { issue(number: $number) { userContentEdits(first: 20) { totalCount nodes { editedAt deletedAt editor { login } diff } } } } }";

// The newest edits of the body of an Issue: { total, items: [{ at, by, body }] }.
// Despite its name, `diff` holds the whole body as it was after the edit, and
// the oldest entry holds the body the Issue was opened with. `body` is null
// when the text was removed from the history.
export async function issueEdits(gh, owner, name, number) {
  const body = JSON.stringify({ query: EDITS_QUERY, variables: { owner, name, number } });
  const result = await gh(["api", "graphql", "--input", "-"], { input: body });
  if (result.code !== 0) {
    throw failure(result, "GraphQL issue edit lookup");
  }
  const edits = parse(result.stdout, "GraphQL issue edit lookup")?.data?.repository?.issue?.userContentEdits;
  if (!Number.isInteger(edits?.totalCount) || !Array.isArray(edits.nodes) || !edits.nodes.every((node) => typeof node?.editedAt === "string")) {
    throw new GhError("GraphQL issue edit lookup returned no edits");
  }
  return {
    total: edits.totalCount,
    items: edits.nodes.map((node) => ({ at: node.editedAt, by: node.editor?.login ?? null, body: typeof node.diff === "string" && !node.deletedAt ? node.diff : null })),
  };
}

// The repository selected for the working directory (GH_REPO, the gh default,
// or one unambiguous remote), as "owner/name".
export async function currentRepository(gh) {
  const result = await gh(["repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner"]);
  if (result.code !== 0) {
    throw failure(result, "resolving the repository for this directory");
  }
  return result.stdout.trim();
}
