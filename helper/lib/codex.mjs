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
  const rules = ['":minimal"="read"'];
  for (const path of read) {
    rules.push(`${tomlString(path)}="read"`);
  }
  for (const path of write) {
    rules.push(`${tomlString(path)}="write"`);
  }
  const profile = `permissions.${PERMISSION_PROFILE}={filesystem={${rules.join(",")}},network={enabled=false}}`;
  return [...(platform === "win32" ? ["-c", "windows.sandbox=mxc"] : []), "-c", profile];
}

// Arguments for `codex sandbox`: run one command under the permission profile
// without using a model.
export function sandboxArguments({ read, write, cwd, command, platform = process.platform }) {
  return ["sandbox", ...permissionOptions({ read, write, platform }), "-P", PERMISSION_PROFILE, "-C", cwd, "--", ...command];
}

function stopTree(child, platform) {
  if (child.pid === undefined) {
    return;
  }
  if (platform === "win32") {
    // Children of the stopped process would otherwise keep running.
    spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" }).on("error", () => {});
  } else {
    child.kill("SIGKILL");
  }
}

// Starts a program and waits for it. Returns { code, stdout, stderr, timed_out }.
// A start failure is returned as code null with the reason in stderr.
export function runProcess(command, args, { env, cwd, input = "", timeoutMs, platform = process.platform } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(command, args, { env, cwd, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    } catch (error) {
      resolve({ code: null, stdout: "", stderr: error.message, timed_out: false });
      return;
    }
    const out = [];
    const err = [];
    let timedOut = false;
    const timer = timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          stopTree(child, platform);
        }, timeoutMs)
      : null;
    child.stdout.on("data", (chunk) => out.push(chunk));
    child.stderr.on("data", (chunk) => err.push(chunk));
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ code: null, stdout: "", stderr: error.message, timed_out: false });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({
        code,
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
        timed_out: timedOut,
      });
    });
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}

// Runs Codex with the reduced environment. `source` is the helper's own
// environment; only the listed variables are passed on.
export async function runCodex(args, { source = process.env, cwd, input, timeoutMs, platform = process.platform, run = runProcess } = {}) {
  const { command, prefix } = await resolveCodex({ env: source, platform });
  return run(command, [...prefix, ...args], { env: childEnvironment(source, platform), cwd, input, timeoutMs, platform });
}
