// The code diff given to a code review, and the check that it was read.
//
// The diff is cut into small files. Each file starts and ends with a line
// that carries a token made for this run, the versions the diff is between,
// and the place of the file in the series. A file counts as read only when
// one command that ended normally printed it from its first line to its last
// with nothing missing in between. A command that printed only the top of a
// file, or whose output was cut short, does not count: its output lacks the
// closing line or some of the lines before it.

// Small enough that a tool shows a whole file instead of shortening it.
export const PART_MAX_LINES = 150;
export const PART_MAX_BYTES = 8_000;

// Cuts diff text into groups of lines. A line is never split; a line longer
// than the size limit gets a file of its own. An empty diff gives one empty
// group, so that there is still a file to read.
export function splitLines(text, { maxLines = PART_MAX_LINES, maxBytes = PART_MAX_BYTES } = {}) {
  const lines = String(text).split("\n");
  if (lines.at(-1) === "") {
    lines.pop();
  }
  const groups = [];
  let group = [];
  let bytes = 0;
  for (const line of lines) {
    const size = Buffer.byteLength(line, "utf8") + 1;
    if (group.length > 0 && (group.length >= maxLines || bytes + size > maxBytes)) {
      groups.push(group);
      group = [];
      bytes = 0;
    }
    group.push(line);
    bytes += size;
  }
  if (group.length > 0 || groups.length === 0) {
    groups.push(group);
  }
  return groups;
}

// The files of one diff. `name` is `full` (merge base to head) or `since`
// (the version reviewed before to head). Returns a list of
// { name, index, total, file, begin, end, lines, text }.
export function buildParts({ name, token, from, head, text, ...limits }) {
  const groups = splitLines(text, limits);
  const width = Math.max(3, String(groups.length).length);
  const pad = (value) => String(value).padStart(width, "0");
  return groups.map((lines, at) => {
    const index = at + 1;
    const begin = `[bridge-diff ${token} ${name} ${index}/${groups.length} ${from}..${head} begin]`;
    const end = `[bridge-diff ${token} ${name} ${index}/${groups.length} end]`;
    return {
      name,
      index,
      total: groups.length,
      file: `${name}-${pad(index)}-of-${pad(groups.length)}.txt`,
      begin,
      end,
      lines,
      text: `${[begin, ...lines, end].join("\n")}\n`,
    };
  });
}

// What each command that ended normally printed, from the JSON event log of
// `codex exec --json`.
export function commandOutputs(eventLog) {
  const outputs = [];
  for (const line of String(eventLog ?? "").split(/\r?\n/)) {
    if (!line.includes('"command_execution"')) {
      continue;
    }
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    const item = event?.item;
    if (event?.type === "item.completed" && item?.type === "command_execution" && item.status === "completed" && item.exit_code === 0 && typeof item.aggregated_output === "string") {
      outputs.push(item.aggregated_output);
    }
  }
  return outputs;
}

const tidy = (line) => line.replace(/\s+$/, "");
const PLAIN = /^[\t\x20-\x7e]*$/;

// Whether `printed` (the lines of one command's output) holds the whole file.
// Lines of plain ASCII must be the same. A line with other characters only
// has to be there: a shell may print such a line in another encoding, and
// that says nothing about whether the output was complete.
function holds(printed, part) {
  const wanted = [part.begin, ...part.lines, part.end].map(tidy);
  for (let start = printed.indexOf(wanted[0]); start !== -1; start = printed.indexOf(wanted[0], start + 1)) {
    if (start + wanted.length > printed.length) {
      return false;
    }
    if (wanted.every((line, offset) => (PLAIN.test(line) ? printed[start + offset] === line : true)) && printed[start + wanted.length - 1] === wanted.at(-1)) {
      return true;
    }
  }
  return false;
}

// The files in `parts` that the log does not show as read in full.
export function unreadParts(eventLog, parts) {
  const outputs = commandOutputs(eventLog).map((output) => output.split(/\r?\n/).map(tidy));
  return parts.filter((part) => !outputs.some((printed) => holds(printed, part)));
}
