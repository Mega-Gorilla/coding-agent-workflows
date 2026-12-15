// The temporary folder of one run. Everything a run needs but does not keep
// is in it, the copy of Node.js that stands in for `gh` included (about
// 85 MB), so removing this one folder is all the tidying there is.

import { mkdir, mkdtemp, readdir, realpath, rm, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

// The folders of all runs are in one that nothing else is put into, so that
// the tidying never meets a folder of someone else, whatever its name.
export const workFolder = (parent = tmpdir()) => join(parent, "coding-agent-evals-work");

// The name tells which program the folder belongs to. A file in it could be
// gone when the removal was stopped halfway, and then nobody would know.
const NAME = /^run-(\d+)-[A-Za-z0-9]{6}$/;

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
  const work = workFolder(parent);
  for (const name of await readdir(work).catch(() => [])) {
    const pid = Number(NAME.exec(name)?.[1]);
    if (pid > 0 && !runs(pid) && (await removeFolder(join(work, name)))) {
      removed.push(name);
    }
  }
  return removed;
}

export async function makeScratch(parent = tmpdir()) {
  // The full name of the folder: the short form that Windows may give for
  // the temporary folder is another text for the same place.
  const work = workFolder(parent);
  await mkdir(work, { recursive: true });
  return realpath(await mkdtemp(join(work, `run-${process.pid}-`)));
}

// Removes the folder of a run, and the one around it when no other run uses
// it. Returns whether the first one is gone.
export async function removeScratch(path) {
  const gone = await removeFolder(path);
  await rmdir(dirname(path)).catch(() => {});
  return gone;
}
