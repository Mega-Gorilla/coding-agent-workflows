// The temporary folder of one run. Everything a run needs but does not keep
// is in it, the copy of Node.js that stands in for `gh` included (about
// 85 MB), so removing this one folder is all the tidying there is.

import { mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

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

// Does again what another program kept from being done, as one that has the file
// open for a moment. What is still in the way in the end is thrown.
export async function patiently(action) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await action();
    } catch (error) {
      if (attempt >= 5 || !["EPERM", "EBUSY", "EACCES"].includes(error.code)) {
        throw error;
      }
      await new Promise((done) => setTimeout(done, 100 * attempt));
    }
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

// The folders that earlier runs seem to have left: one that was killed could
// not remove its own. They are only told to the user. A name is no proof of
// who made a folder, so nothing is removed but what this run made itself.
export async function leftBehind(parent = tmpdir()) {
  const names = await readdir(parent).catch(() => []);
  return names.filter((name) => NAME.test(name) && !runs(Number(NAME.exec(name)[1]))).map((name) => join(parent, name));
}

export async function makeScratch(parent = tmpdir()) {
  // The full name of the folder: the short form that Windows may give for
  // the temporary folder is another text for the same place.
  return realpath(await mkdtemp(join(parent, `coding-agent-evals-${process.pid}-`)));
}
