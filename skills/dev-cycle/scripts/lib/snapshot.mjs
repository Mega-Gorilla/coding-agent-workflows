// Reads everything `status` needs from GitHub into one plain object. Nothing
// is cached on disk: every call reads the current records again.

import { isDeepStrictEqual } from "node:util";
import { api, apiList, closingIssueReferences, editInfo, GhError, PER_PAGE } from "./gh.mjs";
import { parseMarkers } from "./markers.mjs";

function login(user) {
  return user && typeof user.login === "string" ? user.login : null;
}

function event(kind, item) {
  const review = kind === "pull_review";
  return {
    id: `${kind}:${item.id}`,
    kind,
    rest_id: item.id,
    node_id: item.node_id ?? null,
    author: login(item.user),
    author_type: item.user?.type ?? null,
    created_at: (review ? item.submitted_at : item.created_at) ?? null,
    updated_at: item.updated_at ?? null,
    body: item.body ?? "",
    ...(review ? { review_state: item.state ?? null, commit_id: item.commit_id ?? null } : {}),
  };
}

// A deletion can shift a record to a page already read. An addition can
// hide the gap even from a count check. Once a second page was needed
// (even if empty), require two consecutive reads of the same events in the
// same order. A capped list is already reported as incomplete.
async function eventList(gh, path, kind) {
  const attempts = 3;
  let previous;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const { items, truncated } = await apiList(gh, path);
    if (items.some((item) => !Number.isSafeInteger(item?.id))) {
      throw new GhError(`GET ${path} returned an event without a usable id`);
    }
    const events = items.map((item) => event(kind, item));
    const distinct = new Set(events.map((item) => item.id)).size === events.length;
    const singlePage = attempt === 1 && events.length < PER_PAGE;
    if (truncated || (distinct && (singlePage || isDeepStrictEqual(events, previous)))) {
      return { events, truncated };
    }
    previous = events;
  }
  throw new ChangedWhileReadingError(`GET ${path} did not give a stable event list in ${attempts} reads; run the command again`);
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

// Known bot posts remain visible for delivery checks and diagnostics, but
// never supply a decision. Pull request authors are checked independently.
async function collectPermissions(gh, repository, events, pullAuthors) {
  const candidates = events.filter((item) => item.author_type !== "Bot");
  const logins = new Set([...candidates.map((item) => item.author), ...pullAuthors].filter(Boolean));
  const permissions = {};
  for (const name of logins) {
    permissions[name] = await pushPermission(gh, repository, name);
  }
  return { permissions, candidates };
}

export async function collectIssueKind(gh, { owner, repo, number }) {
  const issue = await api(gh, `repos/${owner}/${repo}/issues/${number}`);
  return { is_pull_request: Boolean(issue.pull_request), url: issue.html_url ?? null, state: issue.state ?? null };
}

// The parts of an Issue that its state and version are computed from,
// besides its comments: when they differ between two readings, the Issue
// changed while it was read.
export function issueFields(issue) {
  return {
    state: issue?.state ?? null,
    state_reason: issue?.state_reason ?? null,
    title: String(issue?.title ?? ""),
    body: String(issue?.body ?? ""),
  };
}

// Edit status of the events: GraphQL `lastEditedAt` when available,
// otherwise the REST timestamps. `null` means unknown, which is treated as
// not trusted. Returns where it came from. For the pull requests in
// `pulls`, it sets whether their body was edited: GraphQL only, because
// every push updates the REST timestamp of a pull request.
async function markEdits(gh, events, pulls = []) {
  let edited = new Map();
  let source = "graphql";
  try {
    edited = await editInfo(gh, [...events, ...pulls].map((item) => item.node_id).filter(Boolean));
  } catch (error) {
    if (!(error instanceof GhError)) {
      throw error;
    }
    source = "rest";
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
  for (const pull of pulls) {
    const info = pull.node_id ? edited.get(pull.node_id) : undefined;
    pull.body_edited = info ? info.lastEditedAt !== null : null;
  }
  return source;
}

// Reads everything `status` needs about an Issue: the Issue, its comments,
// and the pull requests of the same repository that mention it, from its
// timeline. A pull request whose body names this Issue in a link record is
// read in full, because the timeline does not say where its head comes from.
export async function collectIssueSnapshot(gh, { owner, repo, number }, { includePullRequests = true } = {}) {
  const repository = `${owner}/${repo}`;
  const issue = await api(gh, `repos/${repository}/issues/${number}`);
  if (issue.pull_request) {
    throw new GhError(`${repository}#${number} is a pull request, expected an Issue`);
  }
  const comments = await eventList(gh, `repos/${repository}/issues/${number}/comments`, "issue_comment");
  // A skipped timeline cannot establish that there are no candidates.
  const timeline = includePullRequests
    ? await apiList(gh, `repos/${repository}/issues/${number}/timeline`)
    : { items: [], truncated: true };
  const events = comments.events;

  const sources = new Map();
  for (const entry of timeline.items) {
    const source = entry?.event === "cross-referenced" ? entry.source?.issue : null;
    const from = source?.repository?.full_name;
    if (source?.pull_request && Number.isInteger(source.number) && typeof from === "string" && from.toLowerCase() === repository.toLowerCase()) {
      sources.set(source.number, source);
    }
  }
  const mentions = [];
  for (const [mentioning, source] of sources) {
    const names = parseMarkers(source.body ?? "").some((marker) => marker.type === "issue-link" && marker.data.issue === String(number));
    let pull = null;
    if (names) {
      const read = await api(gh, `repos/${repository}/pulls/${mentioning}`);
      const headRepository = read.head?.repo?.full_name ?? null;
      const baseRepository = read.base?.repo?.full_name ?? repository;
      pull = {
        url: read.html_url ?? null,
        node_id: read.node_id ?? null,
        state: read.merged ? "merged" : read.state,
        draft: Boolean(read.draft),
        head_ref: read.head?.ref ?? null,
        is_cross_repository: headRepository === null || headRepository.toLowerCase() !== baseRepository.toLowerCase(),
        author: login(read.user),
        author_type: read.user?.type ?? null,
        body: read.body ?? "",
      };
    }
    mentions.push({
      number: mentioning,
      url: source.html_url ?? null,
      state: source.pull_request.merged_at ? "merged" : source.state ?? null,
      pull,
    });
  }

  const { permissions, candidates } = await collectPermissions(gh, repository, events, mentions.map((item) => item.pull?.author));
  // Whether the author of a record can push decides whether the record
  // counts, and with it the state and the version. When that cannot be
  // checked, neither is known: a request to the user would drop out, and a
  // plan would change the version.
  const unchecked = new Set(candidates.filter((item) => item.author && permissions[item.author] === null && parseMarkers(item.body).length > 0).map((item) => item.author));
  if (unchecked.size > 0) {
    throw new GhError(`could not check whether ${[...unchecked].join(", ")} can push to ${repository}`);
  }
  const editSource = await markEdits(
    gh,
    events,
    mentions.map((item) => item.pull).filter(Boolean),
  );
  return {
    repository,
    number,
    issue: {
      url: issue.html_url ?? null,
      ...issueFields(issue),
    },
    events,
    events_truncated: comments.truncated,
    mentions,
    mentions_truncated: timeline.truncated,
    permissions,
    edit_source: editSource,
  };
}

// Raised when the versions or the records kept changing during a read.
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
    // The title and the body may close Issues at the merge, and the body
    // holds the link records that name the Issues it implements.
    title: pull.title ?? "",
    body: pull.body ?? "",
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
// Whether two reads of a pull request saw the same version of it. The title
// and the body count too: the body holds the link records, and both may
// hold keywords that close Issues at the merge.
export function sameVersion(a, b) {
  return a.pr.state === b.pr.state && a.pr.head_sha === b.pr.head_sha && a.pr.base_ref === b.pr.base_ref && a.base_sha === b.base_sha
    && a.pr.title === b.pr.title && a.pr.body === b.pr.body;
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
  const comments = await eventList(gh, `repos/${repository}/issues/${number}/comments`, "issue_comment");
  const reviews = await eventList(gh, `repos/${repository}/pulls/${number}/reviews`, "pull_review");
  const inline = await eventList(gh, `repos/${repository}/pulls/${number}/comments`, "review_comment");
  const events = [...comments.events, ...reviews.events, ...inline.events];

  const { permissions } = await collectPermissions(gh, repository, events, [pr.author]);

  const editSource = await markEdits(gh, events);
  const closing = await collectClosing(gh, { owner, repo, number }, pull);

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
    closing,
  };
}

// What may close Issues when the pull request is merged, besides its title
// and body: the messages of its commits, and the Issues that GitHub links to
// it for closing. Either is null when it could not be read in full. GitHub
// lists at most 250 commits of a pull request, so the list is whole only
// when it has as many as the pull request says it holds.
async function collectClosing(gh, { owner, repo, number }, pull) {
  let commits = null;
  try {
    const list = await apiList(gh, `repos/${owner}/${repo}/pulls/${number}/commits`);
    if (!list.truncated && Number.isInteger(pull.commits) && list.items.length === pull.commits) {
      commits = list.items.map((item) => String(item?.commit?.message ?? ""));
    }
  } catch (error) {
    if (!(error instanceof GhError)) {
      throw error;
    }
  }
  let linked = null;
  try {
    linked = await closingIssueReferences(gh, owner, repo, number);
  } catch (error) {
    if (!(error instanceof GhError)) {
      throw error;
    }
  }
  return { commits, linked };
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
