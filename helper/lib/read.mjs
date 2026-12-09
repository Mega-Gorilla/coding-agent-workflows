// Reads a pull request from GitHub and decides its state, as one answer tied
// to one pair of versions. `status` prints the answer; `review` acts on it.

import { ChangedWhileReadingError, collectAncestry, collectSnapshot, collectVersion, sameVersion } from "./snapshot.mjs";
import { computeStatus } from "./status.mjs";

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
