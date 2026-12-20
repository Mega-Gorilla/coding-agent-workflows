// Reads a pull request from GitHub and decides its state, as one answer tied
// to one pair of versions. `status` prints the answer; `review` acts on it.
// An Issue is read the same way, tied to the Issue and its comments.

import { api, apiList } from "./gh.mjs";
import { checkLinkedIssues } from "./basis.mjs";
import { checkDeliveries, deliveryHistory } from "./delivery.mjs";
import { bridgeHome } from "./registry.mjs";
import { ChangedWhileReadingError, collectAncestry, collectIssueSnapshot, collectSnapshot, collectVersion, issueFields, sameVersion } from "./snapshot.mjs";
import { computeIssueStatus, computeStatus, parsePosts, readRecords } from "./status.mjs";

// How many times the records are read again when the head, the base tip, or
// the title or the body of the pull request changed during a read.
const READ_ATTEMPTS = 3;

// Returns { snapshot, status }. `fixed` is { owner, repo, number }.
export async function readPullRequest(gh, fixed, { projectChat = { registered: false }, search = {}, home = bridgeHome() } = {}) {
  for (let attempt = 1; attempt <= READ_ATTEMPTS; attempt += 1) {
    const snapshot = await collectSnapshot(gh, fixed);
    const posts = parsePosts(snapshot);
    await checkDeliveries(home, snapshot, posts);
    const { compare } = readRecords(snapshot, posts).cleanup;
    const ancestry = {};
    if (snapshot.pr.state === "open" && compare) {
      ancestry[compare] = await collectAncestry(gh, snapshot, compare);
    }
    const status = computeStatus(snapshot, { ancestry, projectChat, search });
    const read = { snapshot, status };
    if (snapshot.pr.state === "open") {
      read.deliveries = await deliveryHistory(home, snapshot, posts, status.target.issue_links.length > 0);
    }
    // The pull request is already fixed. Its linked Issues supply the
    // requirements and decisions, so no candidate lookup is needed.
    await checkLinkedIssues(read, (number) => readIssue(gh, { ...fixed, number }, { includePullRequests: false }), home);
    const pending = read.deliveries?.pending;
    if (pending?.length) {
      status.pending_deliveries = pending;
      if (status.state === "stopped" || pending.some(({ kind }) => status.next === (kind === "code" ? "review" : "consistency"))) {
        if (status.state !== "stopped") {
          status.state_without_stop = status.state;
          status.state_reasons = [];
        }
        status.state_reasons.push("post_not_verified");
        status.state = "stopped";
        status.next = "user";
      }
    }
    // The head, the base tip, the title, and the body were read first and
    // everything else after. Read them once more: an answer is returned only
    // when it was computed for the versions that are still current at the
    // end of the read, and for the link records and the keywords there are.
    if (sameVersion(snapshot, await collectVersion(gh, fixed))) {
      return read;
    }
  }
  throw new ChangedWhileReadingError(`the head, the base branch, or the title or the body of the pull request changed during each of ${READ_ATTEMPTS} reads; run the command again`);
}

// Returns { snapshot, status } for an Issue. The Issue was read first and
// its comments after it. An answer is returned only when, read once more at
// the end, the Issue is still in the same state with the same title and
// body, and its comments are the same ones, none of them edited: the state
// and the version it gives are those of the records it read.
export async function readIssue(gh, fixed, options) {
  const path = `repos/${fixed.owner}/${fixed.repo}/issues/${fixed.number}`;
  const same = (a, b) => Object.keys(a).every((key) => a[key] === b[key]);
  const comments = (items) => items.map((item) => `${item.rest_id ?? item.id} ${item.updated_at}`).join("\n");
  for (let attempt = 1; attempt <= READ_ATTEMPTS; attempt += 1) {
    const snapshot = await collectIssueSnapshot(gh, fixed, options);
    const status = computeIssueStatus(snapshot);
    const { url: _url, ...read } = snapshot.issue;
    if (same(read, issueFields(await api(gh, path)))) {
      const now = await apiList(gh, `${path}/comments`);
      if (now.truncated === snapshot.events_truncated && comments(now.items) === comments(snapshot.events)) {
        return { snapshot, status };
      }
    }
  }
  throw new ChangedWhileReadingError(`the Issue or its comments changed during each of ${READ_ATTEMPTS} reads; run the command again`);
}
