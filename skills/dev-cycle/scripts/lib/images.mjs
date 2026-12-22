// Which changes of a pull request are images, and what the diff says of them
// in place of their content.
//
// A code review reads the whole diff as text, and an image cannot be read so.
// Only a change that is surely one of an image is taken out of the text: a
// regular file that is not text, and whose name and first bytes both say the
// same format, on every side there is. A change of the content that can be read
// in the diff stays there, next to the record of the image. What Git or
// `.gitattributes` calls binary is not asked, because the pull request decides
// that, and could hide code with it. A file that is not text for another
// reason, such as source in another encoding, still stops the review.

import { isUtf8 } from "node:buffer";

const startsWith = (bytes, at, text) => bytes.subarray(at, at + text.length).equals(Buffer.from(text, "latin1"));

const FORMATS = [
  { name: /\.png$/i, matches: (bytes) => startsWith(bytes, 0, "\x89PNG\r\n\x1a\n") },
  { name: /\.jpe?g$/i, matches: (bytes) => startsWith(bytes, 0, "\xff\xd8\xff") },
  { name: /\.gif$/i, matches: (bytes) => startsWith(bytes, 0, "GIF87a") || startsWith(bytes, 0, "GIF89a") },
  { name: /\.webp$/i, matches: (bytes) => startsWith(bytes, 0, "RIFF") && startsWith(bytes, 8, "WEBP") },
];
const REGULAR_FILE = ["100644", "100755"];
const NO_FILE = "000000";
// How many bytes are read at once, but for a larger single file.
const READ_AT_ONCE = 64 * 1024 * 1024;
const CHANGES = { A: "added", M: "modified", D: "deleted", R: "renamed" };

export const isText = (bytes) => !bytes.includes(0) && isUtf8(bytes);

// Reads the list `git diff --raw -z --no-abbrev` prints. A path stays the
// bytes Git gave, so that Git can be handed the very same path again. A side
// without a file is null. Returns null for a list that is not understood.
export function parseChanges(bytes) {
  const fields = [];
  for (let start = 0, end; (end = bytes.indexOf(0, start)) !== -1; start = end + 1) {
    fields.push(bytes.subarray(start, end));
  }
  const changes = [];
  while (fields.length > 0) {
    const found = /^:(\d{6}) (\d{6}) ([0-9a-f]{40}) ([0-9a-f]{40}) ([A-Z])\d*$/.exec(fields.shift().toString("latin1"));
    const from = fields.shift();
    const path = found?.[5] === "R" ? fields.shift() : from;
    if (found === null || path === undefined) {
      return null;
    }
    const [, beforeMode, afterMode, beforeBlob, afterBlob, status] = found;
    const side = (name, mode, blob) => (mode === NO_FILE ? null : { path: name, mode, blob });
    changes.push({ status, path, before: side(from, beforeMode, beforeBlob), after: side(path, afterMode, afterBlob) });
  }
  return changes;
}

const sidesOf = (change) => [change.before, change.after].filter(Boolean);
const formatOf = (path) => FORMATS.find((format) => format.name.test(path.toString("latin1")));

// Whether a change can be one of an image, before its content is looked at.
export const mayBeImage = (change) => sidesOf(change).every(({ path, mode }) => REGULAR_FILE.includes(mode) && isUtf8(path) && formatOf(path) !== undefined);

// Whether only the name or the mode changed. Git shows all of that as text.
export const sameContent = ({ before, after }) => before?.blob === after?.blob;

// Reads the blobs of these changes with `git`. Returns for each its size, its
// first bytes, and whether all of it is text, or null when Git gave something
// else. The content itself is not kept: images can be large and many.
export async function readBlobs(git, changes) {
  const names = [...new Set(changes.flatMap(sidesOf).map(({ blob }) => blob))];
  const contents = new Map();
  if (names.length === 0) {
    return contents;
  }
  const lines = (list) => list.map((name) => `${name}\n`).join("");
  const sizes = (await git(["cat-file", "--batch-check=%(objectsize)"], { input: lines(names) })).split("\n").map(Number);
  for (let at = 0; at < names.length; ) {
    const first = at;
    let bytes = 0;
    do {
      bytes += sizes[at];
      at += 1;
    } while (at < names.length && bytes + sizes[at] <= READ_AT_ONCE);
    const output = await git(["cat-file", "--batch"], { input: lines(names.slice(first, at)), rawStdout: true });
    let position = 0;
    for (let index = first; index < at; index += 1) {
      const size = sizes[index];
      const heading = `${names[index]} blob ${size}\n`;
      const start = position + heading.length;
      if (output.toString("latin1", position, start) !== heading || output.length <= start + size) {
        return null;
      }
      const content = output.subarray(start, start + size);
      contents.set(names[index], { size, start: Buffer.from(content.subarray(0, 16)), text: isText(content) });
      position = start + size + 1;
    }
  }
  return contents;
}

// Whether it is one. `contents` is what `readBlobs` returned. A side that is
// text is no image, whatever its first bytes say.
export const isImage = (change, contents) => sidesOf(change).every(({ path, blob }) => formatOf(path).matches(contents.get(blob).start) && !contents.get(blob).text);

// One side of the images as the input of `git update-index -z --index-info`
// that takes them out of an index: mode 0 means that.
export function removals(images, side) {
  return Buffer.concat(images.flatMap((change) => (change[side] ? [Buffer.from(`0 ${"0".repeat(40)}\t`), change[side].path, Buffer.from([0])] : [])));
}

// A path is chosen by the pull request. Line breaks, control characters, and
// characters that change how the text around them is shown are written as
// escapes, which are those of JSON.
const escaped = (json) => json.replace(/[\p{Cc}\p{Cf}\p{Co}\p{Zl}\p{Zp}]/gu, (character) => character.split("").map((unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`).join(""));
export const shownPath = (path) => escaped(JSON.stringify(path.toString("utf8")));

// The lines in the diff that tell of the images, one for each. `readable` are
// those whose change is shown as text as well. The token of the run keeps the
// content of a pull request from writing such a line.
export function imageRecords(images, contents, readable, token) {
  const side = (value) => value && { blob: value.blob, bytes: contents.get(value.blob).size, mode: value.mode };
  return images
    .map((change, at) => {
      const { status, path, before, after } = change;
      const from = before && !before.path.equals(path) ? { from: before.path.toString("utf8") } : {};
      const record = { change: CHANGES[status], path: path.toString("utf8"), ...from, before: side(before), after: side(after) };
      return `[bridge-diff ${token} image ${at + 1}/${images.length}, ${readable.includes(change) ? "shown as text only" : "content not shown"}] ${escaped(JSON.stringify(record))}\n`;
    })
    .join("");
}

// The changes whose part of a diff is not text. Git starts the part of each
// change with a line of its own, in the order of its list, and every line of
// content has a mark before it. A change of the type of a file has two parts.
// Returns null when the parts are not those of the list.
export function changesNotText(diff, changes) {
  const heading = Buffer.from("\ndiff --git ");
  const starts = diff.length === 0 ? [] : [0];
  for (let at = diff.indexOf(heading); at !== -1; at = diff.indexOf(heading, at + 1)) {
    starts.push(at + 1);
  }
  const owners = changes.flatMap((change) => (change.status === "T" ? [change, change] : [change]));
  if (owners.length !== starts.length) {
    return null;
  }
  return [...new Set(owners.filter((_, at) => !isText(diff.subarray(starts[at], starts[at + 1]))))];
}
