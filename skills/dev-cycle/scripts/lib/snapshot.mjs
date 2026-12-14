// Reads everything `status` needs from GitHub into one plain object. Nothing
// is cached on disk: every call reads the current records again.

import { api, apiList, editInfo, GhError } from "./gh.mjs";

function login(user) {
  return user && typeof user.login === "string" ? user.login : null;
}

function event(kind, item, createdAt) {
  return {
    id: `${kind}:${item.id}`,
    kind,
    rest_id: item.id,
    node_id: item.node_id ?? null,
    author: login(item.user),
    author_type: item.user?.type ?? null,
    created_at: createdAt ?? null,
    updated_at: item.updated_at ?? null,
    body: item.body ?? "",
  };
}

// Whether the login can push, from the collaborator-permission endpoint.
// true, false, or null when it cannot be verified.
async function pushPermission(gh, repository, name) {
  try {
    const result = await api(gh, `repos/${repository}/collaborators/${encodeURIComponent(name)}/permission`);
    const push = result?.user?.permissions?.push;
    return typeof push === "boolean" ? push : null;
  } catch (error) {
    if (error instanceof GhError && error.status === 404) {
      return false;
    }
    if (error instanceof GhError && error.status !== null) {
      return null;
    }
    throw error;
  }
}

export async function collectIssueKind(gh, { owner, repo, number }) {
  const issue = await api(gh, `repos/${owner}/${repo}/issues/${number}`);
  return { is_pull_request: Boolean(issue.pull_request), url: issue.html_url ?? null, state: issue.state ?? null };
}

// Raised when the head or the base tip kept moving while the records were
// being read, so no answer could be tied to one pair of versions.
export class ChangedWhileReadingError extends Error {
  constructor(message) {
    super(message);
    this.name = "ChangedWhileReadingError";
    this.code = "changed_while_reading";
  }
}

// "public", "private", "internal", or null when GitHub does not say. A
// repository counts as public only when both fields agree.
function repositoryVisibility(repo) {
  if (repo?.visibility === "public") {
    return repo.private === false ? "public" : null;
  }
  return ["private", "internal"].includes(repo?.visibility) ? repo.visibility : null;
}

// The versions an answer depends on: the state and head of the pull request
// and the current tip of its base branch.
export async function collectVersion(gh, { owner, repo, number }) {
  const repository = `${owner}/${repo}`;
  const pull = await api(gh, `repos/${repository}/pulls/${number}`);
  const headRepository = pull.head?.repo?.full_name ?? null;
  const baseRepository = pull.base?.repo?.full_name ?? repository;
  const pr = {
    url: pull.html_url ?? null,
    state: pull.merged ? "merged" : pull.state,
    draft: Boolean(pull.draft),
    base_ref: pull.base.ref,
    head_ref: pull.head.ref,
    head_sha: pull.head.sha,
    is_cross_repository: headRepository === null || headRepository.toLowerCase() !== baseRepository.toLowerCase(),
    author: login(pull.user),
    author_type: pull.user?.type ?? null,
    // Where the commits of this pull request can be fetched from, and who
    // can see the repository. Both come from the repository the pull request
    // is against, not from a fork.
    clone_url: typeof pull.base?.repo?.clone_url === "string" ? pull.base.repo.clone_url : null,
    visibility: repositoryVisibility(pull.base?.repo),
  };

  // The current tip of the base branch. The pull request's own `base.sha` is
  // not used: it is the commit the pull request was last compared with and can
  // lag behind the branch.
  let baseSha = null;
  try {
    const branch = await api(gh, `repos/${repository}/branches/${encodeURIComponent(pr.base_ref)}`);
    baseSha = typeof branch?.commit?.sha === "string" ? branch.commit.sha : null;
  } catch (error) {
    if (!(error instanceof GhError)) {
      throw error;
    }
  }
  return { pull, pr, base_sha: baseSha };
}

// Whether two readings are of the same versions.
export function sameVersion(a, b) {
  return a.pr.state === b.pr.state && a.pr.head_sha === b.pr.head_sha && a.pr.base_ref === b.pr.base_ref && a.base_sha === b.base_sha;
}

const SHA = /^[0-9a-f]{40}$/;

// Where the whole diff of the pull request starts: the merge base of its head
// and the current tip of the base branch, as GitHub computes it. When the
// base branch changes, the same head can have another diff, so a code review
// counts only for the merge base it was about. A failed read is an error,
// like that of the posts.
async function collectMergeBase(gh, repository, baseSha, headSha) {
  const path = `repos/${repository}/compare/${baseSha}...${headSha}`;
  const compared = await api(gh, path);
  const sha = compared?.merge_base_commit?.sha;
  if (typeof sha !== "string" || !SHA.test(sha)) {
    throw new GhError(`GET ${path} returned no merge base`);
  }
  return sha;
}

export async function collectSnapshot(gh, { owner, repo, number }) {
  const repository = `${owner}/${repo}`;
  const { pull, pr, base_sha: baseSha } = await collectVersion(gh, { owner, repo, number });
  // Unknown while the tip of the base branch is.
  const mergeBase = baseSha ? await collectMergeBase(gh, repository, baseSha, pr.head_sha) : null;

  const files = await apiList(gh, `repos/${repository}/pulls/${number}/files`);
  const comments = await apiList(gh, `repos/${repository}/issues/${number}/comments`);
  const reviews = await apiList(gh, `repos/${repository}/pulls/${number}/reviews`);
  const inline = await apiList(gh, `repos/${repository}/pulls/${number}/comments`);

  const events = [
    ...comments.items.map((item) => event("issue_comment", item, item.created_at)),
    ...reviews.items.map((item) => ({
      ...event("pull_review", item, item.submitted_at),
      review_state: item.state ?? null,
      commit_id: item.commit_id ?? null,
    })),
    ...inline.items.map((item) => event("review_comment", item, item.created_at)),
  ];

  const permissions = {};
  const logins = new Set(events.map((item) => item.author).filter(Boolean));
  if (pr.author) {
    logins.add(pr.author);
  }
  for (const name of logins) {
    permissions[name] = await pushPermission(gh, repository, name);
  }

  // Edit status: GraphQL `lastEditedAt` when available, otherwise the REST
  // timestamps. `null` means unknown, which is treated as not trusted.
  let edited = new Map();
  let editSource = "graphql";
  try {
    edited = await editInfo(gh, events.map((item) => item.node_id).filter(Boolean));
  } catch (error) {
    if (!(error instanceof GhError)) {
      throw error;
    }
    editSource = "rest";
  }
  for (const item of events) {
    const info = item.node_id ? edited.get(item.node_id) : undefined;
    if (info) {
      item.edited = info.lastEditedAt !== null;
    } else if (item.created_at && item.updated_at) {
      item.edited = item.created_at !== item.updated_at;
    } else {
      item.edited = null;
    }
  }

  return {
    repository,
    number,
    pr,
    base_sha: baseSha,
    merge_base_sha: mergeBase,
    files: {
      paths: files.items.flatMap((item) => [item.filename, item.previous_filename].filter(Boolean)),
      // GitHub lists at most 3,000 files of a pull request, so reaching the
      // last page does not prove that the list is whole. It is complete only
      // when it has as many entries as the pull request says it changed.
      complete: !files.truncated && Number.isInteger(pull.changed_files) && files.items.length === pull.changed_files,
    },
    events,
    events_truncated: comments.truncated || reviews.truncated || inline.truncated,
    permissions,
    edit_source: editSource,
  };
}

// How `sha` relates to the current head: "identical", "ahead" (the head
// contains it), "behind", "diverged", or "unknown".
export async function collectAncestry(gh, snapshot, sha) {
  if (sha === snapshot.pr.head_sha) {
    return "identical";
  }
  try {
    const result = await api(gh, `repos/${snapshot.repository}/compare/${sha}...${snapshot.pr.head_sha}`);
    return ["identical", "ahead", "behind", "diverged"].includes(result?.status) ? result.status : "unknown";
  } catch (error) {
    if (error instanceof GhError) {
      return "unknown";
    }
    throw error;
  }
}
