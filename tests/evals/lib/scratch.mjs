// The temporary folder of one run. Everything a run needs but does not keep
// is in it, the copy of Node.js that stands in for `gh` included (about
// 85 MB), so removing this one folder is all the tidying there is.

import { mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

// The name tells which program made the folder.
const NAME = /^coding-agent-evals-(\d+)-[A-Za-z0-9]{6}$/;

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

// The folders of all runs that are there, of one that goes on too.
export async function scratchFolders(parent = tmpdir()) {
  const names = await readdir(parent).catch(() => []);
  return names.filter((name) => NAME.test(name)).map((name) => join(parent, name));
}

// The folders that earlier runs seem to have left: one that was killed could
// not remove its own. They are only told to the user. A name is no proof of
// who made a folder, so nothing is removed but what this run made itself.
export async function leftBehind(parent = tmpdir()) {
  return (await scratchFolders(parent)).filter((path) => !runs(Number(NAME.exec(basename(path))[1])));
}

export async function makeScratch(parent = tmpdir()) {
  // The full name of the folder: the short form that Windows may give for
  // the temporary folder is another text for the same place.
  return realpath(await mkdtemp(join(parent, `coding-agent-evals-${process.pid}-`)));
}
