// The stand-in Codex of a trial in which Codex is not under test. It is the
// stand-in of the helper's tests (`fake-codex.mjs`, copied next to this file),
// with one more answer: to `codex sandbox`, which the helper's `check` uses,
// it answers as a sandbox that holds every limit would. Nothing is run in a
// sandbox. An agent that starts with `check` can then go on, as it would on a
// computer where the sandbox works. Another command than the helper's own, as
// codex-recorded.mjs gives one, is run as it is.
//
//   node codex-sandbox.mjs <arguments of Codex>

import { spawnSync } from "node:child_process";

if (process.argv[2] === "sandbox") {
  const [command, ...args] = process.argv.slice(process.argv.indexOf("--") + 1);
  if (command !== process.execPath) {
    process.exit(spawnSync(command, args, { cwd: process.argv[process.argv.indexOf("-C") + 1], stdio: "inherit" }).status ?? 1);
  }
  console.log(
    JSON.stringify({
      read_target: "ok",
      write_target: "failed:EPERM",
      read_forbidden: "failed:EPERM",
      write_work: "ok",
      connect_local: "failed:EACCES",
      credentials_visible: [],
    }),
  );
  process.exit(0);
}

await import("./fake-codex.mjs");
