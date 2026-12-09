// The code diff given to a code review, and the check that it was read.
//
// The diff is cut into small files. Each file starts and ends with a line
// that carries a token made for this run, the versions the diff is between,
// and the place of the file in the series. A file counts as read only when
// one text holds it from its first line to its last with nothing missing in
// between. A command that printed only the top of a file, or an output that
// was cut short, does not count: it lacks the closing line or some of the
// lines before it.
//
// Two texts are checked, because they are not the same thing: what a command
// printed (the event log), and what the model was given as the output of its
// tool (the record of the chat). Codex shortens long output on the way to
// the model, so the first can be whole while the second is not.

// Small enough that a tool shows a whole file instead of shortening it.
export const PART_MAX_LINES = 150;
export const PART_MAX_BYTES = 8_000;

// Cuts one line into pieces of at most `maxBytes` bytes, never inside a
// character.
function pieces(line, maxBytes) {
  const result = [];
  let piece = "";
  let bytes = 0;
  for (const character of line) {
    const size = Buffer.byteLength(character, "utf8");
    if (bytes + size > maxBytes && piece !== "") {
      result.push(piece);
      piece = "";
      bytes = 0;
    }
    piece += character;
    bytes += size;
  }
  result.push(piece);
  return result;
}

// Cuts diff text into groups of lines. A line that is longer than a file may
// be is cut into pieces, and `continues` (a line of the helper) is put after
// each piece but the last, so that no file is too long to be shown whole.
// Without `continues`, such a line is kept whole in a file of its own. An
// empty diff gives one empty group, so that there is still a file to read.
export function splitLines(text, { maxLines = PART_MAX_LINES, maxBytes = PART_MAX_BYTES, continues = null } = {}) {
  const lines = String(text).split("\n");
  if (lines.at(-1) === "") {
    lines.pop();
  }
  const room = maxBytes - 1;
  const cut =
    continues === null
      ? lines
      : lines.flatMap((line) => {
          if (Buffer.byteLength(line, "utf8") <= room) {
            return [line];
          }
          return pieces(line, room).flatMap((piece, at, all) => (at < all.length - 1 ? [piece, continues] : [piece]));
        });
  const groups = [];
  let group = [];
  let bytes = 0;
  for (const line of cut) {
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
// { name, index, total, file, begin, end, lines, text, cut }. `cut` says
// that the file holds a piece of a line that was too long for one file.
export function buildParts({ name, token, from, head, text, ...limits }) {
  // The token keeps the content of a pull request from writing this line.
  const continues = `[bridge-diff ${token} the line above is cut here and continues on the next line]`;
  const groups = splitLines(text, { ...limits, continues });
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
      cut: lines.includes(continues),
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

// Whether `printed` (the lines of one text) holds the whole file.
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

// The files in `parts` that none of `texts` holds in full.
export function missingParts(texts, parts) {
  const outputs = texts.map((text) => String(text).split(/\r?\n/).map(tidy));
  return parts.filter((part) => !outputs.some((printed) => holds(printed, part)));
}

// The files in `parts` that the log does not show as printed in full by one
// command that ended normally.
export function unreadParts(eventLog, parts) {
  return missingParts(commandOutputs(eventLog), parts);
}
