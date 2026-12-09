// `cleanup`: removes the scratch folders that runs left behind because they
// were killed before they could tidy up.
//
// It stops no program. After the helper is killed, what can still be running
// is a command in Codex's sandbox, and by then the programs that started it
// are gone: nothing shows that the helper is where it came from. Its command
// line may name the folder, but so may that of an editor in which the user
// opened a file from there. So a program that names a folder is reported,
// and the folder is kept, until the program has ended by itself or the user
// has ended it. A later `cleanup` then finds the folder and removes it.
//
// A run that ends in the ordinary way, is stopped at its time limit, or is
// cancelled removes its own folder and stops what it started. This command
// is for the rest. It works on this computer only: it reads nothing from
// GitHub, starts no Codex, and does not touch chats, notes or run logs. It
// can be run at any time and any number of times; a folder that a run is
// still using is left alone.

import { lstat, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runProcess } from "./codex.mjs";
import { holdScratch, removeFolder, SCRATCH_NAME } from "./scratch.mjs";

export const CLEANUP_SCHEMA = "coding-agent-bridge/cleanup:v1";

const LIST_TIMEOUT_MS = 60_000;

// Every process with its parent and its command line, in UTF-8, so that a
// path with other than ASCII characters can be compared.
const LIST_COMMAND =
  "[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false; " +
  "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CommandLine | ConvertTo-Json -Compress";

// Returns the processes of this computer as a list of { pid, parent, name,
// commandLine }, or null when they could not be listed.
export async function listProcesses({ env = process.env, run = runProcess } = {}) {
  const root = env.SystemRoot ?? env.SYSTEMROOT ?? env.windir;
  if (!root) {
    return null;
  }
  const shell = join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const result = await run(shell, ["-NoProfile", "-NonInteractive", "-Command", LIST_COMMAND], { env, timeoutMs: LIST_TIMEOUT_MS });
  if (result.timed_out || result.code !== 0) {
    return null;
  }
  try {
    const parsed = JSON.parse(result.stdout);
    return (Array.isArray(parsed) ? parsed : [parsed])
      .filter((entry) => Number.isInteger(entry?.ProcessId))
      .map((entry) => ({ pid: entry.ProcessId, parent: entry.ParentProcessId, name: String(entry.Name ?? ""), commandLine: typeof entry.CommandLine === "string" ? entry.CommandLine : "" }));
  } catch {
    return null;
  }
}

// This process and the chain of processes that started it.
function ownLine(processes, pid) {
  const byPid = new Map(processes.map((entry) => [entry.pid, entry]));
  const line = new Set();
  for (let at = pid; at !== undefined && !line.has(at) && line.size < 64; at = byPid.get(at)?.parent) {
    line.add(at);
  }
  return line;
}

// Returns what was found and done:
//   result     `clean` (nothing was left behind), `cleaned`, or `partial`
//   reason     with `partial`: why something is left
//   folders    { removed: [names], kept: [names], not_removed: [names], in_use: n }
//              `kept`: a program may be using it; `not_removed`: it could
//              not be removed; `in_use`: a run is using it
//   programs   { listed, found: [{ pid, name, folder }] }
// Command lines are not returned: they can hold paths and other text that
// the helper has no reason to pass on.
export async function cleanup({ tmpRoot = tmpdir(), env = process.env, platform = process.platform, run = runProcess, list = listProcesses, pid = process.pid } = {}) {
  const folders = { removed: [], kept: [], not_removed: [], in_use: 0 };
  const programs = { listed: null, found: [] };
  const answer = (result, extra = {}) => ({ schema: CLEANUP_SCHEMA, result, ...extra, folders, programs });
  if (platform !== "win32") {
    return answer("unsupported", { reason: "windows_only" });
  }

  let names;
  try {
    names = (await readdir(tmpRoot)).filter((name) => SCRATCH_NAME.test(name)).sort();
  } catch {
    return answer("partial", { reason: "temporary_folder_unreadable" });
  }
  // A folder whose lock can be taken has no run any more. The locks are kept
  // until the end, so that nothing else takes these folders meanwhile.
  const left = [];
  try {
    for (const name of names) {
      const path = join(tmpRoot, name);
      let entry;
      try {
        entry = await lstat(path);
      } catch {
        continue;
      }
      if (!entry.isDirectory() || entry.isSymbolicLink()) {
        continue;
      }
      const release = await holdScratch(tmpRoot, name);
      if (release === null) {
        folders.in_use += 1;
      } else {
        left.push({ name, path, release });
      }
    }
    if (left.length === 0) {
      return answer("clean");
    }

    // The names are random, so a command line with one in it means that
    // folder. While that is unknown, or a program does name the folder, the
    // folder stays: it is what a later run finds the rest by.
    const all = await list({ env, run });
    programs.listed = all !== null;
    const own = ownLine(all ?? [], pid);
    for (const folder of left) {
      const users = (all ?? []).filter((entry) => !own.has(entry.pid) && entry.commandLine.toLowerCase().includes(folder.name));
      programs.found.push(...users.map((entry) => ({ pid: entry.pid, name: entry.name, folder: folder.name })));
      if (all === null || users.length > 0) {
        folders.kept.push(folder.name);
      } else {
        ((await removeFolder(folder.path)) ? folders.removed : folders.not_removed).push(folder.name);
      }
    }
  } finally {
    await Promise.all(left.map((folder) => folder.release()));
  }
  if (!programs.listed) {
    return answer("partial", { reason: "processes_not_listed" });
  }
  if (folders.kept.length > 0) {
    return answer("partial", { reason: "programs_running" });
  }
  return folders.not_removed.length > 0 ? answer("partial", { reason: "folders_not_removed" }) : answer("cleaned");
}
