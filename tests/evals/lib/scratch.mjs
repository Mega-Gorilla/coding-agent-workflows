// The temporary folder of one run. Everything a run needs but does not keep
// is in it, the copy of Node.js that stands in for `gh` included (about
// 85 MB), so removing this one folder is all the tidying there is.

import { mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The name tells which program the folder belongs to. A file in it could be
// gone when the removal was stopped halfway, and then nobody would know.
const PREFIX = "coding-agent-evals-";
const NAME = /^coding-agent-evals-(\d+)-\w+$/;

// Windows holds on to a program for a moment after it ended.
export async function removeFolder(path) {
  try {
    await rm(path, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
    return true;
  } catch {
    return false;
  }
}

function runs(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

// Removes the folders of earlier runs that were killed, and so could not
// remove their own. One whose program still runs, or that does not say whose
// it is, stays.
export async function sweep(parent = tmpdir()) {
  const removed = [];
  for (const name of await readdir(parent)) {
    const pid = Number(NAME.exec(name)?.[1]);
    if (pid > 0 && !runs(pid) && (await removeFolder(join(parent, name)))) {
      removed.push(name);
    }
  }
  return removed;
}

export async function makeScratch(parent = tmpdir()) {
  // The full name of the folder: the short form that Windows may give for
  // the temporary folder is another text for the same place.
  return realpath(await mkdtemp(join(parent, `${PREFIX}${process.pid}-`)));
}
