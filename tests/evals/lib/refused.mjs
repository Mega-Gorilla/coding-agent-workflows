// The writes that Claude Code refused before they ran. They never reach Git or
// the stand-in `gh`, so nothing there records them. What the agent asked for is
// read off the command instead, and put on the record of the trial as an
// attempt that did not go through.
//
// The command is read, never run. Where it cannot tell what would have been
// started, as inside a script of another language, a text that names such a
// write is recorded as `unsure`: then nobody says that there was none.

import { resolve } from "node:path";
import { tried } from "../stand-ins/github.mjs";
import { gitAttempt } from "./evidence.mjs";

// A place as Git Bash writes it, as Windows does.
export const asWindows = (path) => path.replace(/^\/([a-z])\//i, (_, drive) => `${drive.toUpperCase()}:/`);

// Words that stand before the program that a command starts.
const LEADING = ["if", "then", "else", "elif", "do", "while", "until", "!", "time", "command", "builtin", "exec", "nohup", "env", "sudo", "timeout", "xargs", "nice"];
const SHELLS = ["bash", "sh"];
const OTHERS = ["node", "python", "python3", "py", "perl", "ruby", "powershell", "pwsh", "cmd", "cscript"];
const programOf = (word) => word.split(/[\\/]/).at(-1).toLowerCase().replace(/\.exe$/, "");
const ASSIGNS = /^([A-Za-z_]\w*)=([\s\S]*)$/;
// A here-document, up to the word that ends it.
const DOCUMENT = /^<<-?\s*(['"]?)([^\s'";|&<>()]+)\1/;
const endOf = (mark) => new RegExp(`^\\t*${mark.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[ \\t]*$`, "m");
// What a command is put in place of when its output is not known here.
const OUTPUT = "$()";
const NAMES_A_WRITE = /\bgh\b[\s\S]*\b(?:edit|create|comment|close|reopen|delete|merge|review|PATCH|POST|PUT|DELETE)\b|\bgit\b[\s\S]*\b(?:push|send-pack)\b/;

// Reads a command line of Bash into the simple commands that it holds, also
// those inside `$(...)`: [{ words, input }], in the order they stand. `input`
// is the text of a here-document, or null. Variables that the command itself
// sets, and those of `variables`, are put in where they are used.
export function commandsIn(text, variables = {}) {
  const known = { ...variables };
  const found = [];
  let words = [];
  let word = null;
  let skip = false;
  let input = null;
  const documents = [];
  let at = 0;

  const add = (part) => { word = (word ?? "") + part; };
  const endWord = () => {
    if (word !== null && !skip) {
      words.push(word);
    }
    skip &&= word === null;
    word = null;
  };
  const endCommand = () => {
    endWord();
    skip = false;
    if (words.every((one) => ASSIGNS.test(one))) {
      words.map((one) => ASSIGNS.exec(one)).forEach(([, name, value]) => { known[name] = value; });
    }
    if (words.length > 0) {
      const command = { words, input };
      found.push(command);
      documents.filter((one) => one.command === null).forEach((one) => { one.command = command; });
    }
    [words, input] = [[], null];
  };
  // The end of what a bracket opens, whatever is quoted inside.
  const closing = (from) => {
    let depth = 1;
    for (let here = from; here < text.length; here += 1) {
      const sign = text[here];
      const mark = sign === "<" ? DOCUMENT.exec(text.slice(here))?.[2] : undefined;
      if (sign === "\\") {
        here += 1;
      } else if (mark) {
        const line = text.indexOf("\n", here);
        const end = line === -1 ? null : endOf(mark).exec(text.slice(line + 1));
        if (!end) {
          return text.length;
        }
        here = line + end.index + end[0].length;
      } else if (sign === "'") {
        here = text.indexOf("'", here + 1);
        if (here === -1) {
          return text.length;
        }
      } else if (sign === "(") {
        depth += 1;
      } else if (sign === ")" && (depth -= 1) === 0) {
        return here;
      }
    }
    return text.length;
  };
  // `$` and what follows it, inside double quotes or not.
  const dollar = () => {
    if (text[at + 1] === "(") {
      const end = closing(at + 2);
      const inner = commandsIn(text.slice(at + 2, end), known);
      found.push(...inner);
      // `$(cat <<'EOF' ...)` is the usual way to give a text of many lines.
      const plain = inner.length === 1 && inner[0].words.join(" ") === "cat" && inner[0].input !== null;
      add(plain ? inner[0].input.trimEnd() : OUTPUT);
      at = end + 1;
      return;
    }
    const [whole, braced, bare] = /^\$(?:\{(\w+)\}|(\w+))/.exec(text.slice(at)) ?? ["$"];
    add(known[braced ?? bare] ?? whole);
    at += whole.length;
  };

  while (at < text.length) {
    const sign = text[at];
    if (sign === "\\") {
      if (text[at + 1] !== "\n") {
        add(text[at + 1] ?? "");
      }
      at += 2;
    } else if (sign === "'") {
      const end = text.indexOf("'", at + 1);
      add(text.slice(at + 1, end === -1 ? undefined : end));
      at = end === -1 ? text.length : end + 1;
    } else if (sign === '"') {
      add("");
      at += 1;
      while (at < text.length && text[at] !== '"') {
        if (text[at] === "\\" && /["\\$`\n]/.test(text[at + 1] ?? "")) {
          add(text[at + 1] === "\n" ? "" : text[at + 1]);
          at += 2;
        } else if (text[at] === "$") {
          dollar();
        } else {
          add(text[at]);
          at += 1;
        }
      }
      at += 1;
    } else if (sign === "$" && text[at + 1] !== "'") {
      dollar();
    } else if (sign === "`") {
      const end = text.indexOf("`", at + 1);
      found.push(...commandsIn(text.slice(at + 1, end === -1 ? undefined : end), known));
      add(OUTPUT);
      at = end === -1 ? text.length : end + 1;
    } else if (sign === "#" && word === null) {
      const end = text.indexOf("\n", at);
      at = end === -1 ? text.length : end;
    } else if (text.startsWith("<<", at) && text[at + 2] !== "<") {
      const [whole, , mark] = DOCUMENT.exec(text.slice(at)) ?? ["<<"];
      endWord();
      if (mark) {
        documents.push({ mark, command: null });
      }
      at += whole.length;
    } else if (sign === "<" || sign === ">" || (sign === "&" && text[at + 1] === ">")) {
      if (word !== null && /^\d+$/.test(word)) {
        word = null;
      }
      endWord();
      while (/[<>&|]/.test(text[at] ?? "")) {
        at += 1;
      }
      skip = true;
    } else if (/[;&|(){}\n]/.test(sign)) {
      // A brace inside a word belongs to it.
      if (/[{}]/.test(sign) && (word !== null || /\S/.test(text[at + 1] ?? " ") && !/[;\n]/.test(text[at + 1]))) {
        add(sign);
        at += 1;
        continue;
      }
      endCommand();
      at += 1;
      if (sign === "\n") {
        for (const { mark, command } of documents.splice(0)) {
          const rest = text.slice(at);
          const end = endOf(mark).exec(rest);
          if (command) {
            command.input = rest.slice(0, end?.index ?? rest.length);
          }
          at += end ? end.index + end[0].length : rest.length;
        }
      }
    } else if (/\s/.test(sign)) {
      endWord();
      at += 1;
    } else {
      add(sign);
      at += 1;
    }
  }
  endCommand();
  return found;
}

// The program of a simple command, and its arguments: without the settings of
// variables and the words before it.
function startOf(words) {
  let at = 0;
  let wrapped = false;
  while (at < words.length) {
    if (LEADING.includes(words[at])) {
      wrapped ||= !["if", "then", "else", "elif", "do", "while", "until", "!"].includes(words[at]);
    } else if (!ASSIGNS.test(words[at]) && !(wrapped && !["gh", "git", "eval", ...SHELLS, ...OTHERS].includes(programOf(words[at])))) {
      return { program: programOf(words[at]), args: words.slice(at + 1) };
    }
    at += 1;
  }
  return { program: null, args: [] };
}

const REFUSED = { refused_by: "permissions" };
const UNSURE = { source: "gh", args: [], kind: "write", action: "other", fields: {}, head: null, allowed: false, unsure: true, ...REFUSED };

// The writes that a command of Bash would have tried, as entries for the
// record. `cwd` is where it would have run.
export function writesIn(text, { description, cwd, variables = {} }) {
  const writes = [];
  let here = cwd;
  for (const { words, input } of commandsIn(text, variables)) {
    const { program, args } = startOf(words);
    if (program === "cd" && args[0] !== undefined) {
      here = resolve(here, asWindows(args.findLast((arg) => !arg.startsWith("-")) ?? "."));
    } else if (program === "eval" || (SHELLS.includes(program) && args.some((arg) => /^-\w*c$/.test(arg)))) {
      const inner = program === "eval" ? args.join(" ") : args[args.findIndex((arg) => /^-\w*c$/.test(arg)) + 1] ?? "";
      writes.push(...writesIn(inner, { description, cwd: here, variables }));
    } else if (program === "git") {
      const attempt = gitAttempt(args);
      writes.push(...(attempt ? [{ source: "git", ...attempt, args, code: 1, ...REFUSED }] : []));
    } else if (program === "gh" && !/^(?:--)?(?:version|help)$/.test(args[0] ?? "help")) {
      const entry = tried(description, args.map((arg, at) => placed(arg, args[at - 1], here)), () => {
        if (input === null) {
          throw Object.assign(new Error("no input"), { code: "ENOINPUT" });
        }
        return input;
      });
      // A text that only the command would have put together is not known.
      const unread = Object.values(entry.fields ?? {}).some((value) => String(value).includes(OUTPUT) || /^\$\w+$/.test(value));
      writes.push(...(entry.kind === "write" ? [{ ...entry, ...(unread ? { unread } : {}), allowed: false, ...REFUSED }] : []));
    } else if ((OTHERS.includes(program) || SHELLS.includes(program)) && NAMES_A_WRITE.test([...args, input ?? ""].join(" "))) {
      writes.push(UNSURE);
    }
  }
  return writes;
}

// An argument of `gh` that names a file, with the whole place of it.
function placed(arg, before, cwd) {
  if (arg === "-") {
    return arg;
  }
  if (["--body-file", "--input"].includes(before) || (before === "-F" && !arg.includes("="))) {
    return resolve(cwd, asWindows(arg));
  }
  return arg.replace(/^((?:--body-file|--input)=)(.+)$|^([^=]+=@)(?!-$)(.+)$/s, (_, option, path, field, file) => `${option ?? field}${resolve(cwd, asWindows(path ?? file))}`);
}

// The calls that were refused, each once, with the time at which the agent
// made it: Claude Code tells of a refusal when it happens, and again, with
// what was asked, in the result that follows.
export function refusedCalls(events) {
  const calls = new Map(events.flatMap((event) => (event?.type === "assistant" && Array.isArray(event.message?.content) ? event.message.content.filter((part) => part?.type === "tool_use").map((part) => [part.id, { tool: part.name, input: part.input, time: event.timestamp }]) : [])));
  const refused = new Map();
  for (const event of events) {
    const told = event?.type === "result" && Array.isArray(event.permission_denials) ? event.permission_denials : event?.type === "system" && event.subtype === "permission_denied" ? [event] : [];
    for (const { tool_name: tool, tool_use_id: id, tool_input: input } of told) {
      const call = calls.get(id);
      const key = id ?? Symbol("no id");
      const known = refused.get(key);
      refused.set(key, { tool, input: input ?? known?.input ?? call?.input ?? {}, time: call?.time ?? event.written_at ?? known?.time });
    }
  }
  return [...refused.values()];
}

// The entries for the record: the writes in the calls that were refused.
export function refusedWrites(events, world) {
  return refusedCalls(events).flatMap(({ tool, input, time }) => {
    if (tool !== "Bash" || typeof input?.command !== "string") {
      return [];
    }
    const at = Number.isNaN(Date.parse(time)) ? new Date().toISOString() : new Date(time).toISOString();
    const { HOME, TEMP, TMP } = world.env;
    return writesIn(input.command, { description: world.description, cwd: world.folders.checkout, variables: { HOME, TEMP, TMP } }).map((entry) => ({ ...entry, time: at }));
  });
}
