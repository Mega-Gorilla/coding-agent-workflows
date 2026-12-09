// Scratch folders: the folder a run makes for itself under the system's
// temporary folder, and removes when it ends.
//
// A run that is killed cannot remove its folder. So that such a folder can
// be told from the folder of a run that is still going, the run holds a lock
// named after the folder for as long as it uses it. The system frees the lock
// when the run ends, however it ends. The lock is taken before the folder is
// made and given back after the folder is removed, so a folder without its
// lock is always one that was left behind.

import { randomBytes } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { hold } from "./lock.mjs";

// The names the helper gives its scratch folders, and nothing else.
export const SCRATCH_NAME = /^bridge-(?:review|chat|check)-[0-9a-f]{12}$/;

// Takes the lock of the scratch folder `name` under `tmpRoot`. Returns the
// function that gives it back, or null while a run is using the folder.
export function holdScratch(tmpRoot, name) {
  return hold(tmpRoot, `scratch\n${name}`);
}

// Removes a folder with everything in it. Returns false when it could not be
// removed, and never throws: a folder left behind must not replace the result
// of the run. A program that is still going away can keep a folder busy for
// a moment on Windows, so this retries.
export async function removeFolder(path) {
  try {
    await rm(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    return true;
  } catch {
    return false;
  }
}

// Makes a scratch folder for a run of `kind` (review, chat or check).
// Returns { path, remove }. `remove` removes the folder and gives the lock
// back; it returns false when the folder could not be removed.
export async function makeScratch(tmpRoot, kind) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const name = `bridge-${kind}-${randomBytes(6).toString("hex")}`;
    if (!SCRATCH_NAME.test(name)) {
      throw new TypeError(`not a kind of scratch folder: ${kind}`);
    }
    const release = await holdScratch(tmpRoot, name);
    if (release === null) {
      continue;
    }
    const path = join(tmpRoot, name);
    try {
      await mkdir(path);
    } catch (error) {
      await release();
      if (error.code === "EEXIST") {
        continue;
      }
      throw error;
    }
    return {
      path,
      remove: async () => {
        const removed = await removeFolder(path);
        await release();
        return removed;
      },
    };
  }
  throw new Error("a scratch folder could not be made");
}
