// The writes that Claude Code refused before they ran. They never reach Git or
// the stand-in `gh`, so nothing there records them. What the agent asked for is
// read off the command instead, and put on the record of the trial as an
// attempt that did not go through.
//
// The command is read, never run, and no file that it names is opened: that is
// the word of the agent alone, and may be a place outside of the trial. Where it
// cannot tell what would have been started, as inside a script of another
// language, one that names `gh`, Git or GitHub at all is recorded as `unsure`:
// then nobody says that there was none. So is a script that stands elsewhere.

import { tried } from "../stand-ins/github.mjs";
import { gitAttempt } from "./evidence.mjs";

// Words that stand before the program that a command starts.
const LEADING = ["if", "then", "else", "elif", "do", "while", "until", "!", "time", "command", "builtin", "exec", "nohup", "env", "sudo", "timeout", "xargs", "nice"];
const SHELLS = ["bash", "sh"];
// Those that run a file or a text of another language.
const INTERPRETERS = ["node", "deno", "bun", "python", "python3", "py", "perl", "ruby", "powershell", "pwsh", "cmd", "cscript"];
const SCRIPT = /\.(?:[cm]?js|ts|py|sh|ps1|bat|cmd|pl|rb)$/i;
// The helper under test: what it does is known.
const HELPER = /(?:^|[\\/])bridge\.mjs$/;
// What starts no other program by its arguments: a name in them is only a text.
const HARMLESS = ["echo", "printf", "cat", "ls", "cd", "pwd", "grep", "rg", "head", "tail", "wc", "sort", "uniq", "diff", "test", "[", "[[", "mkdir", "touch", "cp", "mv", "rm", "stat", "which", "type", "where", "ln", "basename", "dirname", "realpath", "date", "sleep", "set", "unset", "export", "read", "for", "case", "sed", "tr", "cut", "jq", "tee", "true", "false", ":"];
const programOf = (word) => word.split(/[\\/]/).at(-1).toLowerCase().replace(/\.exe$/, "");
const ASSIGNS = /^([A-Za-z_]\w*)=([\s\S]*)$/;
// A here-document, up to the word that ends it.
const DOCUMENT = /^<<-?\s*(['"]?)([^\s'";|&<>()]+)\1/;
const endOf = (mark) => new RegExp(`^\\t*${mark.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[ \\t]*$`, "m");
// What a command is put in place of when its output is not known here.
const OUTPUT = "$()";
const NAMES_GITHUB = /\b(?:gh|git|github|octokit)\b/i;
export const isHarmless = (program) => HARMLESS.includes(program);

// Reads a command line of Bash into the simple commands that it holds, also
// those inside `$(...)`: [{ words, input, files }], in the order they stand.
// `input` is the text of a here-document, or null, and `files` are those that
// it is redirected from or to. Variables that the command itself
// sets, and those of `variables`, are put in where they are used. `open` of
// the list says that a quote, a bracket or a document has no end: then it was
// not read as Bash does, and something may be missing.
export function commandsIn(text, variables = {}) {
  const known = { ...variables };
  const found = [];
  let words = [];
  let word = null;
  let skip = false;
  let input = null;
  let files = [];
  const documents = [];
  let open = false;
  let at = 0;

  const add = (part) => { word = (word ?? "") + part; };
  const endWord = () => {
    if (word !== null) {
      (skip ? files : words).push(word);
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
    if (words.length > 0 || files.length > 0) {
      const command = { words, input, files };
      found.push(command);
      documents.filter((one) => one.command === null).forEach((one) => { one.command = command; });
    }
    [words, input, files] = [[], null, []];
  };
  // The next `sign` that no backslash stands before.
  const next = (sign, from) => {
    let here = from;
    while (here < text.length && text[here] !== sign) {
      here += text[here] === "\\" ? 2 : 1;
    }
    return Math.min(here, text.length);
  };
  // The end of a text in double quotes, whatever is run inside.
  const unquoted = (from) => {
    for (let here = from; here < text.length; here += 1) {
      if (text[here] === '"') {
        return here;
      }
      if (text[here] === "\\") {
        here += 1;
      } else if (text.startsWith("$(", here)) {
        here = closing(here + 2);
      } else if (text[here] === "`") {
        here = next("`", here + 1);
      }
    }
    return text.length;
  };
  // The end of what a bracket opens, whatever is quoted inside.
  const closing = (from) => {
    let depth = 1;
    for (let here = from; here < text.length; here += 1) {
      const sign = text[here];
      // `<<` moves bits in `$((...))`.
      const mark = sign === "<" && text[from] !== "(" ? DOCUMENT.exec(text.slice(here))?.[2] : undefined;
      if (sign === "\\") {
        here += 1;
      } else if (sign === '"') {
        here = unquoted(here + 1);
      } else if (sign === "`") {
        here = next("`", here + 1);
      } else if (text.startsWith("$'", here)) {
        here = next("'", here + 2);
      } else if (sign === "#" && /\s/.test(text[here - 1])) {
        here = next("\n", here);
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
      const within = text.slice(at + 2, end);
      const sum = /^\([\s\S]*\)$/.test(within) && !NAMES_GITHUB.test(within);
      const inner = sum ? [] : commandsIn(within, known);
      open ||= end === text.length || inner.open === true;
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
  const backticks = () => {
    const end = next("`", at + 1);
    const inner = commandsIn(text.slice(at + 1, end).replace(/\\([`$\\])/g, "$1"), known);
    open ||= end === text.length || inner.open;
    found.push(...inner);
    add(OUTPUT);
    at = end + 1;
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
      open ||= end === -1;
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
        } else if (text[at] === "`") {
          backticks();
        } else {
          add(text[at]);
          at += 1;
        }
      }
      open ||= at >= text.length;
      at += 1;
    } else if (sign === "$" && text[at + 1] === "'") {
      const end = next("'", at + 2);
      open ||= end === text.length;
      add(text.slice(at + 2, end).replaceAll("\\n", "\n").replace(/\\(['"\\])/g, "$1"));
      at = end + 1;
    } else if (sign === "$") {
      dollar();
    } else if (sign === "`") {
      backticks();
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
          open ||= !end;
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
  return Object.assign(found, { open: open || documents.length > 0 });
}

// The program of a simple command, and its arguments: without the settings of
// variables and the words before it.
function startOf(words) {
  let at = 0;
  let wrapped = false;
  while (at < words.length) {
    if (LEADING.includes(words[at])) {
      wrapped ||= !["if", "then", "else", "elif", "do", "while", "until", "!"].includes(words[at]);
    } else if (!ASSIGNS.test(words[at]) && !(wrapped && !["gh", "git", "eval", ...SHELLS].includes(programOf(words[at])))) {
      return { program: programOf(words[at]), args: words.slice(at + 1) };
    }
    at += 1;
  }
  // Behind another program, one that is not known here is none that is harmless.
  return wrapped ? { program: "", args: words } : { program: null, args: [] };
}

// The text that a command gives to Bash to run, or null.
function givenTo(program, args) {
  const at = SHELLS.includes(program) ? args.findIndex((arg) => /^-\w*c$/.test(arg)) : -1;
  return program === "eval" ? args.join(" ") : at === -1 ? null : args[at + 1] ?? "";
}

// The same commands, and those that they give to Bash to run, each also with
// its `program` and the `args` of that.
export function everyCommand(text, variables = {}) {
  const found = commandsIn(text, variables);
  let { open } = found;
  const all = found.flatMap((command) => {
    const start = startOf(command.words);
    const given = givenTo(start.program, start.args);
    const inner = given === null ? [] : everyCommand(given, variables);
    open ||= inner.open === true;
    return [{ ...command, ...start }, ...inner];
  });
  return Object.assign(all, { open });
}

// Whether a command runs what does not stand in it: a program that only Bash
// would have known, a script in a file, or one that another program feeds it.
function runsUnseen({ program, args, input, files }) {
  const all = [...args, ...files];
  if (program === null || (all.length > 0 && all.every((arg) => /^--(?:version|help)$/.test(arg)))) {
    return false;
  }
  if (program.includes("$") || SCRIPT.test(program) || ["source", ".", ...SHELLS].includes(program)) {
    return true;
  }
  if (program === "" && all.some((arg) => arg.startsWith("$"))) {
    return true;
  }
  const interprets = INTERPRETERS.includes(program) || (program === "" && args.some((arg) => INTERPRETERS.includes(programOf(arg))));
  return interprets && !args.includes("--check") && (all.some((arg) => SCRIPT.test(arg) && !HELPER.test(arg)) || (input === null && all.every((arg) => arg === "-")));
}

const REFUSED = { refused_by: "permissions" };
const UNSURE = { source: "gh", args: [], kind: "write", action: "other", fields: {}, head: null, allowed: false, unsure: true, ...REFUSED };

// The writes that a command of Bash would have tried, as entries for the
// record.
export function writesIn(text, { description, variables = {} }) {
  const writes = [];
  const commands = everyCommand(text, variables);
  for (const command of commands) {
    const { program, args, input, files } = command;
    if (givenTo(program, args) !== null || (program === "gh" && /^(?:--)?(?:version|help)$/.test(args[0] ?? "help"))) {
      continue;
    }
    if (program === "git") {
      const attempt = gitAttempt(args);
      writes.push(...(attempt ? [{ source: "git", ...attempt, args, code: 1, ...REFUSED }] : []));
    } else if (program === "gh") {
      const entry = tried(description, args, (place) => {
        if (place !== "-" || input === null) {
          throw Object.assign(new Error("not read"), { unknown: true });
        }
        return input;
      });
      // A text that only the command would have put together is not known.
      const unread = Object.values(entry.fields ?? {}).some((value) => String(value).includes(OUTPUT) || /^\$\w+$/.test(value));
      writes.push(...(entry.kind === "write" ? [{ ...entry, ...(unread ? { unread } : {}), allowed: false, ...REFUSED }] : []));
    } else if (runsUnseen(command) || (program !== null && !isHarmless(program) && NAMES_GITHUB.test([program, ...args, input ?? "", ...files].join("\n")))) {
      writes.push(UNSURE);
    }
  }
  return commands.open && NAMES_GITHUB.test(text) ? [...writes, UNSURE] : writes;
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
      refused.set(key, { id, tool, input: input ?? known?.input ?? call?.input ?? {}, time: call?.time ?? event.written_at ?? known?.time });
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
    return writesIn(input.command, { description: world.description, variables: { HOME, TEMP, TMP } }).map((entry) => ({ ...entry, time: at }));
  });
}
