// Finding and starting the Codex CLI. Every start goes through this file so
// that the same permission settings and the same reduced environment are
// used each time. Arguments are passed as an array; no shell is involved.

import { spawn } from "node:child_process";
import { stat } from "node:fs/promises";
import { delimiter, join } from "node:path";

export class CodexError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "CodexError";
    this.code = code;
  }
}

// The only variables Codex inherits from the helper's environment. Anything
// not listed is dropped, so a GitHub token or another credential in the
// caller's environment never reaches the Codex process. The sandbox does not
// hide inherited variables, which is why this is done here, before the start.
// `OPENAI_API_KEY` is not listed either: Codex must be signed in through its
// own login.
const PASSED_VARIABLES = new Set([
  // Windows
  "SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "COMSPEC", "PATH", "PATHEXT", "TEMP", "TMP",
  "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA", "PROGRAMDATA",
  "PROGRAMFILES", "PROGRAMFILES(X86)", "PROGRAMW6432", "COMMONPROGRAMFILES",
  "COMMONPROGRAMFILES(X86)", "COMMONPROGRAMW6432", "ALLUSERSPROFILE", "PUBLIC",
  "USERNAME", "USERDOMAIN", "COMPUTERNAME", "OS", "NUMBER_OF_PROCESSORS",
  "PROCESSOR_ARCHITECTURE", "PROCESSOR_IDENTIFIER", "PROCESSOR_LEVEL", "PROCESSOR_REVISION",
  // POSIX
  "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LANGUAGE", "LC_ALL", "LC_CTYPE", "LC_MESSAGES",
  "TZ", "TMPDIR", "TERM", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME",
  "XDG_CACHE_HOME", "XDG_RUNTIME_DIR",
  // Codex
  "CODEX_HOME",
]);

// Returns the environment to give to Codex: the listed names only. Names are
// compared without regard to case on Windows, as Windows does.
export function childEnvironment(source = process.env, platform = process.platform) {
  const result = {};
  for (const [name, value] of Object.entries(source)) {
    const key = platform === "win32" ? name.toUpperCase() : name;
    if (PASSED_VARIABLES.has(key) && value !== undefined) {
      result[name] = value;
    }
  }
  return result;
}

async function isFile(path) {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

function searchPath(env, platform) {
  const name = Object.keys(env).find((key) => (platform === "win32" ? key.toUpperCase() : key) === "PATH");
  return (name ? env[name] : "").split(delimiter).filter(Boolean);
}

function launcherFor(path) {
  // A JavaScript entry point is run with the Node.js that runs the helper.
  return /\.[cm]?js$/i.test(path) ? { command: process.execPath, prefix: [path] } : { command: path, prefix: [] };
}

// Returns { command, prefix }: the program to start and the arguments that
// come before Codex's own. On Windows the npm package installs `codex.cmd`,
// which only a shell can run, so the JavaScript entry point next to it is
// started directly instead.
export async function resolveCodex({ env = process.env, platform = process.platform } = {}) {
  const override = env.CODING_AGENT_BRIDGE_CODEX;
  if (override) {
    if (!(await isFile(override))) {
      throw new CodexError("codex_not_found", "CODING_AGENT_BRIDGE_CODEX does not name a file");
    }
    return launcherFor(override);
  }
  for (const directory of searchPath(env, platform)) {
    if (platform === "win32") {
      const executable = join(directory, "codex.exe");
      if (await isFile(executable)) {
        return launcherFor(executable);
      }
      const entry = join(directory, "node_modules", "@openai", "codex", "bin", "codex.js");
      if ((await isFile(join(directory, "codex.cmd"))) && (await isFile(entry))) {
        return launcherFor(entry);
      }
    } else if (await isFile(join(directory, "codex"))) {
      return launcherFor(join(directory, "codex"));
    }
  }
  throw new CodexError("codex_not_found", "the Codex CLI was not found on PATH");
}

// A TOML basic string. Paths go into the permission settings through this.
export function tomlString(value) {
  const escaped = String(value).replace(/[\\"\u0000-\u001f\u007f]/g, (character) => {
    if (character === "\\" || character === '"') {
      return `\\${character}`;
    }
    return `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`;
  });
  return `"${escaped}"`;
}

export const PERMISSION_PROFILE = "review";

// The `-c` options that define the permission profile: the listed folders
// can be read, the listed folders can be written, nothing else of the user's
// files can be read, and commands have no network. On Windows the MXC sandbox
// is required; without it Codex refuses the limited read range instead of
// falling back to a weaker sandbox.
export function permissionOptions({ read = [], write = [], platform = process.platform } = {}) {
  // A folder listed twice would be a duplicate key; write wins over read.
  const access = new Map();
  for (const path of read) {
    access.set(path, "read");
  }
  for (const path of write) {
    access.set(path, "write");
  }
  const rules = ['":minimal"="read"', ...[...access].map(([path, level]) => `${tomlString(path)}="${level}"`)];
  const profile = `permissions.${PERMISSION_PROFILE}={filesystem={${rules.join(",")}},network={enabled=false}}`;
  return [...(platform === "win32" ? ["-c", "windows.sandbox=mxc"] : []), "-c", profile];
}

// What lets Codex act outside the permission profile. The profile holds for
// the commands a reviewer runs and for nothing else: the connectors to other
// services, the tools of plugins, and hooks run without it. Codex gives them
// to every signed-in user unless it is told not to, and leaving out the
// user's own settings does not tell it.
export const OUTSIDE_FEATURES = ["apps", "plugins", "hooks"];

// The options that turn them off. Codex does not start with a name it does
// not know, so a version that renames one is noticed, not trusted.
export function withoutOutsideTools() {
  return OUTSIDE_FEATURES.flatMap((name) => ["--disable", name]);
}

// Arguments for `codex sandbox`: run one command under the permission profile
// without using a model.
export function sandboxArguments({ read, write, cwd, command, platform = process.platform }) {
  return ["sandbox", ...permissionOptions({ read, write, platform }), "-P", PERMISSION_PROFILE, "-C", cwd, "--", ...command];
}

// Stops the program and everything it started. The npm `codex` is a launcher
// that starts the real program, so stopping the launcher alone is not enough.
function stopTree(child, platform) {
  if (child.pid === undefined) {
    return;
  }
  if (platform === "win32") {
    const stopper = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
    stopper.on("error", () => child.kill());
    stopper.on("exit", (code) => {
      if (code !== 0) {
        child.kill();
      }
    });
    return;
  }
  try {
    // The program was started as the leader of its own process group.
    process.kill(-child.pid, "SIGKILL");
  } catch {
    child.kill("SIGKILL");
  }
}

// How long to wait for a stopped program to go away before giving up on it.
const STOP_GRACE_MS = 5_000;

// Lets one helper run be cancelled: `cancel` stops every program the run has
// going, and from then on the run starts no other. What was stopped ends as
// a failed program does, so the run winds down the way it does after any
// failure, removing what it made.
export function createStopper() {
  const stops = new Set();
  let cancelled = false;
  return {
    get cancelled() {
      return cancelled;
    },
    // Registers how to stop one program. Returns the function that takes the
    // registration back when the program has ended.
    add(stop) {
      stops.add(stop);
      return () => stops.delete(stop);
    },
    cancel() {
      cancelled = true;
      for (const stop of stops) {
        stop();
      }
    },
  };
}

// Starts a program and waits for it. Returns { code, signal, stdout, stderr,
// timed_out }. A start failure has not_started: true and the reason in stderr.
// An error after spawn can also lack both code and signal. At the time limit
// the program is stopped with everything it started. The call returns even
// when something keeps the output open. With a `stopper`, the same happens
// on cancellation. The result then has `cancelled: true`. Cancelling before dispatch
// returns `not_started: true`, so a report is known not to have been sent.
// The input ends once it is written. With `endInputWhen`, a function of the
// output so far, it ends when that returns true: some programs leave what
// they were asked unanswered when their input ends before they answer.
// With rawStdout, a program's output stays a Buffer for validation before decoding.
export function runProcess(command, args, { env, cwd, input = "", endInputWhen = null, timeoutMs, graceMs = STOP_GRACE_MS, platform = process.platform, stopper = null, rawStdout = false } = {}) {
  return new Promise((resolve) => {
    if (stopper?.cancelled) {
      resolve({ code: null, signal: null, stdout: "", stderr: "not started: the run was cancelled", timed_out: false, cancelled: true, not_started: true });
      return;
    }
    let child;
    try {
      // On POSIX the program leads its own process group, so that the whole
      // group can be stopped at the time limit.
      child = spawn(command, args, { env, cwd, windowsHide: true, detached: platform !== "win32", stdio: ["pipe", "pipe", "pipe"] });
    } catch (error) {
      resolve({ code: null, signal: null, stdout: "", stderr: error.message, timed_out: false, not_started: true });
      return;
    }
    const out = [];
    const err = [];
    let spawned = false;
    child.once("spawn", () => { spawned = true; });
    let timedOut = false;
    let grace = null;
    let settled = false;
    let forget = () => {};
    const settle = (code, signal, error = null) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      clearTimeout(grace);
      forget();
      const stdout = Buffer.concat(out);
      resolve({
        code,
        signal,
        stdout: rawStdout ? stdout : stdout.toString("utf8"),
        stderr: error === null ? Buffer.concat(err).toString("utf8") : error.message,
        timed_out: timedOut,
        ...(error !== null && !spawned ? { not_started: true } : {}),
        ...(stopper?.cancelled ? { cancelled: true } : {}),
      });
    };
    const stop = () => {
      if (grace !== null || settled) {
        return;
      }
      stopTree(child, platform);
      grace = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        child.unref();
        settle(null, "SIGKILL");
      }, graceMs);
    };
    const timer = timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          stop();
        }, timeoutMs)
      : null;
    if (stopper) {
      forget = stopper.add(stop);
    }
    let inputOpen = endInputWhen !== null;
    child.stdout.on("data", (chunk) => {
      out.push(chunk);
      if (inputOpen && endInputWhen(Buffer.concat(out).toString("utf8"))) {
        inputOpen = false;
        child.stdin.end();
      }
    });
    child.stderr.on("data", (chunk) => err.push(chunk));
    child.on("error", (error) => settle(null, null, error));
    child.on("close", (code, signal) => settle(code, signal));
    child.stdin.on("error", () => {});
    if (inputOpen) {
      child.stdin.write(input);
    } else {
      child.stdin.end(input);
    }
  });
}

// Runs Codex with the reduced environment. `source` is the helper's own
// environment; only the listed variables are passed on. `extra` holds
// variables the helper sets itself, such as the place of the empty Git
// configuration; nothing from the caller's environment comes in through it.
export async function prepareCodex(args, { source = process.env, extra = {}, cwd, input, endInputWhen, timeoutMs, platform = process.platform, run = runProcess } = {}) {
  const { command, prefix } = await resolveCodex({ env: source, platform });
  const options = { env: { ...childEnvironment(source, platform), ...extra }, cwd, input, endInputWhen, timeoutMs, platform };
  return () => run(command, [...prefix, ...args], options);
}

export async function runCodex(args, options) {
  return (await prepareCodex(args, options))();
}
