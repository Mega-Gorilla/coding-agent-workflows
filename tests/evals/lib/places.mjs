// The one rule for what a text that may be shown to others says about places
// on this computer. Names of folders are the user's, and a place can be
// written in more ways than anyone can list. So no sign of one is looked for:
// every slash has to belong to something that is known to be no such place,
// and from the word with the first other one on, the line is taken out.

const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;

const escaped = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// A place on this computer, however it is written: with either separator, and
// with the drive as `C:` or, as Git Bash has it, as `/c`.
function placePattern(path, end) {
  const [first, ...rest] = path.split(/[\\/]+/).filter(Boolean);
  const drive = /^([A-Za-z]):$/.exec(first);
  const start = drive ? `(?:${first}|/${drive[1]})` : `[\\\\/]*${escaped(first)}`;
  return new RegExp(`${[start, ...rest.map(escaped)].join("[\\\\/]+")}${end}`, "gi");
}
// The folder of a trial holds plain names only, so its places have an end.
const PLAIN = "(?![\\w.-])(?!\\S*\\.\\.)(?:[\\\\/]+[\\w.-]+)*[\\\\/]*";
const IN_A_TRIAL = `[\\\\/]+(?:coding-agent-evals|evals-test)-[\\w-]+${PLAIN}`;
const without = (text, patterns) => patterns.reduce((rest, pattern) => rest.replace(pattern, "<folder>"), text);

// Where a word starts, and one part of a path. A path that is known to be none
// of the user's starts in the folder of the call and goes up nowhere.
const START = "(?<![^\\s\"'`=([{,:;<>|（「『、。・→*])";
const PART = "[\\p{L}\\p{N}_.*@+-]+";
// Only the slashes of these are let through. What stands between them is read
// like the rest of the line.
const HARMLESS = [
  // A replacement of `sed`, in quotes of its own.
  /(?<=')s\/[^/\\\n']*\/[^/\\\n']*\/[gip]*(?=')|(?<=")s\/[^/\\\n"]*\/[^/\\\n"]*\/[gip]*(?=")/g,
  // An address on the web, up to what it asks for.
  /https:\/\/[\w-]+(?:\.[\w-]+)*(?::\d+)?(?:\/[\w.%@+-]+)*\/?/g,
  /(?<![\w.~}\])/\\-])\/dev\/null(?![\w/\\.-])/g,
  new RegExp(`${START}/(?:dev-cycle|pr-(?:review|followup)(?:-(?:watch|loop))?|pr-cleanup|pr-merge)(?![\\w/\\\\.-])`, "gu"),
  // What the reviewer is given stands next to its folder.
  new RegExp(`${START}\\.\\.[\\\\/]{1,2}input(?:[\\\\/]{1,2}(?!\\.\\.)${PART})*(?![^\\s"'\`),;:|（）「」、。])`, "gu"),
  new RegExp(`${START}(?![-+@]*[\\\\/]|-|\\.\\.)${PART}(?:/(?!\\.\\.)${PART})*/?`, "gu"),
  // A sign that is escaped: one that no name on Windows has, or one behind
  // which none begins.
  /\\(?=["*?<>|]|[nrtsdwb](?![\p{L}\p{N}_]))|(?<=[\p{L}\p{N}_)\]}])\\(?=['$`\s().+[\]{}^;&-])|\\(?=['$`\s().+[\]{}^;&-](?![\p{L}\p{N}_.-]))/gu,
  // One that stands alone.
  /(?<=\s)\/{1,2}(?=\s|$)/g,
];
// Japanese fonts and keyboards have a yen sign for the backslash.
const SIGN = /[\\/]|[¥￥＼](?=[\p{L}_.])|(?<![\w.])\.\.(?![\w.])|(?<![A-Za-z])[A-Za-z]:(?=\S)|~(?=[\p{L}_])/u;

// Where the word starts with the first thing in a line that may be a place, or
// -1. Everything before it may be shown.
function placeIn(line) {
  const left = HARMLESS.reduce((rest, pattern) => rest.replace(pattern, (found) => found.replace(/[\\/]|\.\.(?=[\\/])/g, (sign) => "\0".repeat(sign.length))), line);
  const at = left.search(SIGN);
  return at < 0 ? -1 : at - /[^\s"'`（）「」、。]*$/.exec(line.slice(0, at))[0].length;
}

const hidden = (text) => text.split("\n").map((line) => {
  const at = placeIn(line);
  return at < 0 ? line : `${line.slice(0, at)}<folder>…`;
}).join("\n");

// Takes places and ids out of every text of a value. The trials were made in
// the folders `temporary`. `<folder>…` stands for a place and for all that
// followed it in the line.
export function withoutPlaces(value, temporary = []) {
  const trials = temporary.map((path) => placePattern(path, IN_A_TRIAL));
  const clean = (item) => {
    if (typeof item === "string") {
      return hidden(without(item, trials)).replace(UUID, "<id>");
    }
    if (Array.isArray(item)) {
      return item.map(clean);
    }
    return item !== null && typeof item === "object" ? Object.fromEntries(Object.entries(item).map(([name, part]) => [name, clean(part)])) : item;
  };
  return clean(value);
}

// Whether a command names no place outside of the folders `inside`, for sure.
// A variable that it sets to one of them stands for that one.
export function namesNoPlace(text, inside) {
  let rest = without(text, inside.map((path) => placePattern(path, PLAIN)));
  for (const [, name] of [...rest.matchAll(/(?:^|[\s;&(])([A-Za-z_]\w*)=(["']?)<folder>\2(?=[\s;&]|$)/g)]) {
    rest = rest.replace(new RegExp(`\\$(?:${name}(?!\\w)|\\{${name}\\})(?!\\S*\\.\\.)(?:/[\\w.*-]+)*/?`, "g"), "<folder>");
  }
  return rest.split("\n").every((line) => placeIn(line) < 0);
}
