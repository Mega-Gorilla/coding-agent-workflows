// The temporary folder of one run. Everything a run needs but does not keep
// is in it, the copy of Node.js that stands in for `gh` included (about
// 85 MB), so removing this one folder is all the tidying there is.

import { mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const PREFIX = "coding-agent-evals-";
const OWNER = "owner.json";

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
    if (!name.startsWith(PREFIX)) {
      continue;
    }
    const path = join(parent, name);
    let pid;
    try {
      ({ pid } = JSON.parse(await readFile(join(path, OWNER), "utf8")));
    } catch {
      continue;
    }
    if (Number.isInteger(pid) && !runs(pid) && (await removeFolder(path))) {
      removed.push(name);
    }
  }
  return removed;
}

export async function makeScratch(parent = tmpdir()) {
  // The full name of the folder: the short form that Windows may give for
  // the temporary folder is another text for the same place.
  const path = await realpath(await mkdtemp(join(parent, PREFIX)));
  await writeFile(join(path, OWNER), JSON.stringify({ pid: process.pid }));
  return path;
}
