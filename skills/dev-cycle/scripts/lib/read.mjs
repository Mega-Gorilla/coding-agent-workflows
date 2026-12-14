// Reads a pull request from GitHub and decides its state, as one answer tied
// to one pair of versions. `status` prints the answer; `review` acts on it.
// An Issue is read the same way, tied to its title and body.

import { api } from "./gh.mjs";
import { ChangedWhileReadingError, collectAncestry, collectIssueSnapshot, collectSnapshot, collectVersion, issueText, sameVersion } from "./snapshot.mjs";
import { computeIssueStatus, computeStatus } from "./status.mjs";

// How many times the records are read again when the head or the base tip
// moved during a read.
const READ_ATTEMPTS = 3;

// Returns { snapshot, status }. `fixed` is { owner, repo, number }.
export async function readPullRequest(gh, fixed, { projectChat = { registered: false }, search = {} } = {}) {
  for (let attempt = 1; attempt <= READ_ATTEMPTS; attempt += 1) {
    const snapshot = await collectSnapshot(gh, fixed);
    const options = { ancestry: {}, projectChat, search };
    let status = computeStatus(snapshot, options);
    if (status.needs) {
      for (const sha of status.needs.compare) {
        options.ancestry[sha] = await collectAncestry(gh, snapshot, sha);
      }
      status = computeStatus(snapshot, options);
    }
    delete status.needs;
    // The head and the base tip were read first and everything else after.
    // Read them once more: an answer is returned only when it was computed
    // for the versions that are still current at the end of the read.
    if (sameVersion(snapshot, await collectVersion(gh, fixed))) {
      return { snapshot, status };
    }
  }
  throw new ChangedWhileReadingError(`the head or the base branch of the pull request changed during each of ${READ_ATTEMPTS} reads; run the command again`);
}

// Returns { snapshot, status } for an Issue. The title and the body were read
// first; an answer is returned only when they are still the same at the end,
// so that the version it gives is the one of the records it read.
export async function readIssue(gh, fixed) {
  const path = `repos/${fixed.owner}/${fixed.repo}/issues/${fixed.number}`;
  for (let attempt = 1; attempt <= READ_ATTEMPTS; attempt += 1) {
    const snapshot = await collectIssueSnapshot(gh, fixed);
    const status = computeIssueStatus(snapshot);
    const now = issueText(await api(gh, path));
    if (now.title === snapshot.issue.title && now.body === snapshot.issue.body) {
      return { snapshot, status };
    }
  }
  throw new ChangedWhileReadingError(`the title or the body of the Issue changed during each of ${READ_ATTEMPTS} reads; run the command again`);
}
