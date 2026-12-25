// Parsing of the machine-readable records ("markers") that the workflow leaves
// in GitHub comments. A record is an HTML comment whose first line names its
// type and version and whose other lines are `key: value` fields.
//
// Parsing is strict on purpose: a record that is malformed in any way is
// reported and never used to decide state.

const SHA = /^[0-9a-f]{40}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const EVENT = /^(?:none|(?:issue_comment|pull_review|review_comment):[1-9][0-9]*)$/;
const ISSUE_VERSION = /^sha256:[0-9a-f]{64}$/;
const ISSUE_NUMBER = /^[1-9][0-9]{0,9}$/;
const COMMENT = /^issue_comment:[1-9][0-9]*$/;
// What Git allows in no name of a branch (git check-ref-format --branch):
// a space, a control character, and ~ ^ : ? * [ \ anywhere.
const NOT_IN_BRANCH = /[\x00-\x20\x7f~^:?*[\\]/;

// Whether a value is the version of an Issue that `status` computes.
export function isIssueVersion(value) {
  return ISSUE_VERSION.test(String(value));
}

// Whether a value is the number of an Issue, as a link record writes it.
export function isIssueNumber(value) {
  return ISSUE_NUMBER.test(String(value));
}

function oneOf(...values) {
  return (value) => (values.includes(value) ? null : `must be one of ${values.join(", ")}`);
}

function matches(pattern, label) {
  return (value) => (pattern.test(value) ? null : `must be ${label}`);
}

// The name of a branch, by the rules of `git check-ref-format --branch`. A
// record with a name that no branch can have is malformed, as one with a
// wrong SHA is.
function branchName(value) {
  const valid = value.length > 0 && value.length <= 255
    && !NOT_IN_BRANCH.test(value)
    && !value.includes("..") && !value.includes("@{") && !value.includes("//")
    && !value.startsWith("-") && !value.startsWith("/") && !value.endsWith("/") && !value.endsWith(".")
    && value !== "HEAD"
    && value.split("/").every((part) => !part.startsWith(".") && !part.endsWith(".lock"));
  return valid ? null : "must be the name of a branch";
}

function noneOr(pattern, label) {
  return (value) => (value === "none" || pattern.test(value) ? null : `must be ${label}`);
}

// `none` or a comma-separated list of `<prefix><n>=<value>` with no duplicate id.
function statusList(prefix, values) {
  const entry = new RegExp(`^(${prefix}[1-9][0-9]*)=([a-z_]+)$`);
  return (value) => {
    if (value === "none") {
      return null;
    }
    const seen = new Set();
    for (const part of value.split(",")) {
      const match = entry.exec(part);
      if (!match) {
        return `has an invalid entry "${part}"`;
      }
      if (!values.includes(match[2])) {
        return `has an unknown value "${match[2]}"`;
      }
      if (seen.has(match[1])) {
        return `repeats ${match[1]}`;
      }
      seen.add(match[1]);
    }
    return null;
  };
}

// `none` or a comma-separated list of finding ids.
function idList(value) {
  if (value === "none") {
    return null;
  }
  const seen = new Set();
  for (const part of value.split(",")) {
    if (!/^F[1-9][0-9]*$/.test(part)) {
      return `has an invalid entry "${part}"`;
    }
    if (seen.has(part)) {
      return `repeats ${part}`;
    }
    seen.add(part);
  }
  return null;
}

export function parseStatusList(value) {
  if (value === "none") {
    return [];
  }
  return value.split(",").map((part) => {
    const [id, status] = part.split("=");
    return { id, status };
  });
}

const sha = matches(SHA, "a complete 40-character lowercase SHA");
const uuid = matches(UUID, "a lowercase UUID");

// The formats of the records of version 1. `dev-cycle` posts a revision
// request when the user asks for changes at the final confirmation
// (references/final-confirmation.md).
const SCHEMAS = {
  review: {
    fields: {
      workflow_id: uuid,
      origin_event_id: matches(EVENT, "none or a typed REST event id"),
      decision: oneOf("approved", "changes_requested", "commented", "blocked"),
      head_sha: sha,
      finding_statuses: statusList("F", ["open", "resolved"]),
    },
    check(data) {
      const open = parseStatusList(data.finding_statuses).some((f) => f.status === "open");
      if (data.decision === "approved" && open) {
        return "approved must not contain an open finding";
      }
      if (data.decision === "changes_requested" && !open) {
        return "changes_requested must contain an open finding";
      }
      if (data.decision === "commented" && open) {
        return "commented must not contain an open finding";
      }
      return null;
    },
  },
  followup: {
    fields: {
      workflow_id: uuid,
      origin_event_id: matches(EVENT, "none or a typed REST event id"),
      status: oneOf("applied", "partially_applied", "not_applied", "already_resolved", "blocked"),
      reviewed_head_sha: sha,
      result_head_sha: sha,
      finding_statuses: statusList("F", ["applied", "partially_applied", "not_applied", "already_resolved", "blocked"]),
    },
  },
  cleanup: {
    fields: {
      // `clean` is the short record for "nothing to clean" that the plan adds.
      status: oneOf("clean", "cleaned", "partially_cleaned", "needs_decision", "blocked"),
      before_head_sha: sha,
      after_head_sha: sha,
      cleanup_items: statusList("C", ["cleaned", "deferred", "kept_intended", "out_of_scope", "needs_decision", "blocked"]),
    },
    check(data) {
      if (data.status === "clean" && data.before_head_sha !== data.after_head_sha) {
        return "clean must have the same before and after SHA";
      }
      return null;
    },
  },
  "consistency-review": {
    fields: {
      workflow_id: uuid,
      decision: oneOf("approved", "changes_requested", "needs_user_decision", "blocked"),
      head_sha: sha,
      base_sha: sha,
      finding_statuses: statusList("F", ["open", "resolved"]),
    },
  },
  "user-request": {
    fields: {
      // `none` while nothing on the pull request has been reviewed yet.
      workflow_id: (value) => (value === "none" || UUID.test(value) ? null : "must be a lowercase UUID or none"),
      request_id: uuid,
      head_sha: (value) => (SHA.test(value) || ISSUE_VERSION.test(value) ? null : "must be a complete SHA or an issue version"),
      items: idList,
      required: oneOf("yes", "no"),
      state: oneOf("waiting", "answered", "declined", "withdrawn"),
    },
  },
  // In the body of a pull request: the Issue it implements, and how much of
  // it (references/issue-link.md). `status` finds the pull requests of an
  // Issue by this record.
  "issue-link": {
    fields: {
      issue: matches(ISSUE_NUMBER, "a positive issue number"),
      scope: oneOf("full", "partial", "plan"),
    },
  },
  // In an Issue comment that holds an implementation plan. Such a comment
  // counts toward the version of the Issue.
  "issue-plan": {
    fields: {
      route: oneOf("plan", "split"),
    },
  },
  "revision-request": {
    fields: {
      head_sha: sha,
    },
  },
  // In the comment that holds the final confirmation material
  // (references/final-confirmation.md): the versions it is for, the branch
  // the pull request goes into, and the records it was written from. It
  // approves nothing and answers nothing.
  "final-report": {
    // The record of the material is the first thing in its comment: there
    // nothing can show it as an example, however the code blocks of the
    // comment are nested. One that stands anywhere else is malformed, so
    // that a comment that shows or carries one further down is read as any
    // other comment. It still counts as a record of the comment.
    first: true,
    fields: {
      head_sha: sha,
      base_sha: sha,
      base_ref: branchName,
      // The comment of the code review it rests on.
      review_event: matches(COMMENT, "the id of a comment"),
      // That of the consistency check, or `none` when the check was skipped.
      consistency_event: noneOr(COMMENT, "none or the id of a comment"),
      // That of the user's latest revision request, or `none`.
      revision_event: noneOr(COMMENT, "none or the id of a comment"),
    },
  },
};

// The formats of version 2. A record of version 1 stays as it is.
//
// A request to the user is of version 2 when it asks the user to check
// something, and gives each thing to check an ID. Its results are always of
// version 2: they say what kind of answer the user gave and, for a check,
// which of those things the user checked, on which commit
// (references/user-request.md).
const CHECK_RESULTS = ["passed", "failed", "not_checked"];
const SCHEMAS_V2 = {
  "user-request": {
    // It starts its comment, as the record of the material does, and what
    // follows is text for people: whatever that text holds, and however its
    // code blocks are read, it neither hides the record nor adds one.
    first: true,
    alone: true,
    fields: {
      ...SCHEMAS["user-request"].fields,
      answer_kind: oneOf("verification", "decision", "criteria_change", "operation"),
      checks: statusList("V", CHECK_RESULTS),
      // The commit the user checked, pushed or not. `unknown` when it cannot
      // be told, `none` when the record says of no check that it was made.
      verified_sha: (value) => (["none", "unknown"].includes(value) || SHA.test(value) ? null : "must be a complete SHA, unknown, or none"),
    },
    check(data) {
      const checks = parseStatusList(data.checks);
      const checked = checks.some(({ status }) => status !== "not_checked");
      if (data.state === "waiting" && (data.answer_kind !== "verification" || checks.length === 0)) {
        return "waiting must name what to check; any other request is of version 1";
      }
      if (data.state !== "answered" || data.answer_kind !== "verification") {
        return checked || data.verified_sha !== "none" ? "only an answer of the kind verification says what was checked" : null;
      }
      if (checks.length > 0 && !checked) {
        return "answered must say of at least one check that it was made";
      }
      return data.verified_sha === "none" ? "a verification must name the commit, or unknown" : null;
    },
  },
};

// The formats by version. A type is looked up as a name of its own, so that
// one such as "constructor" is not found on every object.
const FORMATS = { 1: SCHEMAS, 2: SCHEMAS_V2 };

// Removes fenced code blocks, so that a record quoted as an example is not
// read as a record. A line opens a block as GitHub reads it: a run of
// backticks opens none when another backtick follows on the line, because
// that is a code span, such as three backticks around a word. Taking it for
// an opening would turn the blocks after it inside out, and a record shown
// in one of them would be read as a record.
//
// A block can stand in a list item or a quote: where the item starts, as in
// "- ~~~js", or on a later line of it. The lines of an item are indented by
// the width of its marker, and that much is taken off before a line is
// looked at, so that a closing line indented further is still one. The block
// ends with its closing line, or where its item or quote ends. A record
// starts at the left margin, so what matters is whether a block there is one
// of the comment or one of an item that ends before the record.
//
// For that, this follows the items and quotes that are open, as GitHub does
// (the reading was compared with what GitHub renders, see docs/helper.md):
//
// - An item starts with "-", "+", "*", or a number and "." or ")", and text
//   or the end of the line. In the middle of a paragraph, a line with only
//   the marker, or with a number other than 1, is text.
// - A line of three or more of the same sign, as "- - -", is a thematic
//   break, and starts no item.
// - A line without the indentation of its item, or without the ">" of its
//   quote, ends it. But a line that goes on with the paragraph before it
//   stays in it: one that starts no block of its own.
// - A paragraph ends with a line of "=" or "-" under it, which makes a
//   heading of it, and none starts with four spaces: the line after either
//   goes on with no paragraph.
//
// It reads no tabs as indentation, and knows of HTML only that a line
// starting with "<" starts a block.
const QUOTE = /^ {0,3}>[ \t]?/;
const ITEM = /^( {0,3}(?:[-+*]|([0-9]{1,9})[.)]))(?:( +)(?=\S)|[ \t]*$)/;
const BREAK = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
// The line under a paragraph that makes a heading of it, which ends it.
const UNDERLINE = /^ {0,3}(?:=+|-+)[ \t]*$/;
// A heading, or the start of HTML: a block of its own, and no paragraph.
const OTHER_BLOCK = /^ {0,3}(?:#{1,6}(?:[ \t]|$)|<)/;
const OPENING = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const CLOSING = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
const opens = (line) => {
  const match = OPENING.exec(line);
  return match && !(match[1][0] === "`" && match[2].includes("`")) ? match[1] : null;
};

// Takes the open items and quotes off the start of a line, outermost first.
// `open` is how many of them the line is still in: an empty line stays in an
// item, and ends a quote. An item that started with its marker alone ends
// with an empty line right after it.
function within(containers, line) {
  let rest = line;
  let open = 0;
  for (const container of containers) {
    if (container.quote) {
      const quote = QUOTE.exec(rest);
      if (!quote) {
        break;
      }
      rest = rest.slice(quote[0].length);
    } else if (rest.trim() !== "") {
      if (!rest.startsWith(" ".repeat(container.width))) {
        break;
      }
      rest = rest.slice(container.width);
      container.bare = false;
    } else if (container.bare) {
      break;
    }
    open += 1;
  }
  return { rest, open };
}

// The items and quotes that start on a line, and what stands after them. An
// item whose text starts five or more spaces after its marker is as wide as
// the marker and one space: the rest is indentation of its text.
function opened(line, inParagraph) {
  const started = [];
  let rest = line;
  for (;;) {
    const quote = QUOTE.exec(rest);
    if (quote) {
      started.push({ quote: true });
      rest = rest.slice(quote[0].length);
      continue;
    }
    const item = BREAK.test(rest) ? null : ITEM.exec(rest);
    const [, marker, number, spaces] = item ?? [];
    const first = inParagraph && started.length === 0;
    if (!item || (first && (spaces === undefined || (number !== undefined && Number(number) !== 1)))) {
      return { started, rest };
    }
    if (spaces === undefined) {
      started.push({ quote: false, width: marker.length + 1, bare: true });
      return { started, rest: "" };
    }
    const width = marker.length + (spaces.length > 4 ? 1 : spaces.length);
    started.push({ quote: false, width, bare: false });
    rest = rest.slice(width);
  }
}

export function withoutFences(text) {
  const kept = [];
  // The list items and quotes that are open, outermost first.
  let containers = [];
  // The open block: its fence, and how many of them it stands in.
  let fence = null;
  // Whether the line before was text of a paragraph, which the next line can
  // go on with.
  let paragraph = false;
  for (const line of text.split("\n")) {
    const { rest, open } = within(containers, line);
    if (fence !== null) {
      if (open >= fence.depth) {
        const mark = CLOSING.exec(rest)?.[1];
        if (mark && mark[0] === fence.mark[0] && mark.length >= fence.mark.length) {
          fence = null;
        }
        kept.push("");
        continue;
      }
      // The item or the quote ended, and the block with it.
      fence = null;
    }
    const inside = open === containers.length;
    const { started, rest: after } = opened(rest, paragraph && inside);
    const mark = opens(after);
    const plain = after.trim() !== "" && mark === null && !BREAK.test(after) && !OTHER_BLOCK.test(after);
    if (!inside && paragraph && started.length === 0 && plain) {
      // The line goes on with the paragraph, in the items and quotes it is in.
      kept.push(line);
      continue;
    }
    containers = [...containers.slice(0, open), ...started];
    if (mark !== null) {
      fence = { mark, depth: containers.length };
    }
    // Four spaces start no paragraph: they go on with one, or are code. A
    // line of "=" or "-" under a paragraph ends it.
    const goesOn = paragraph && inside && started.length === 0;
    paragraph = plain && (goesOn ? !UNDERLINE.test(after) : !/^ {4}/.test(after));
    kept.push(mark === null ? line : "");
  }
  return kept.join("\n");
}

// A code span, or an HTML comment, whichever starts first. A code span is a
// run of backticks up to the next run of the same length within the
// paragraph; "<!--" in it is shown as it is. A comment that is not closed
// hides the rest.
const SPAN_OR_COMMENT = /(?<!`)(`+)(?!`)(?:(?!\n[ \t]*\n)[\s\S])*?(?<!`)\1(?!`)|<!--[\s\S]*?(?:-->|$)/g;

// The lines of an answer that are read as what it says: not those in a code
// block, which show an example, and not those in an HTML comment, which
// GitHub does not show.
export function shownLines(text) {
  return withoutFences(String(text ?? "").replace(/\r\n?/g, "\n"))
    .replace(SPAN_OR_COMMENT, (found) => (found.startsWith("<!--") ? "" : found))
    .split("\n")
    .map((line) => line.trimEnd());
}

// The lines under one heading, up to the next heading of the same level or
// above, for each place the heading is used.
function sectionLines(lines, heading) {
  const found = [];
  let inside = false;
  for (const line of lines) {
    if (/^#{1,3} /.test(line)) {
      inside = line === heading;
    } else if (inside) {
      found.push(line);
    }
  }
  return found;
}

// The heading under which an answer says what it checked.
const SCOPE_HEADING = "### 確認した範囲";

// The value of the one line "- <label>: <value>" of an answer, or null. The
// answer has no other such line anywhere, and this one is under the heading
// of what it checked, so that a value elsewhere does not stand for a wrong
// one there.
export function statedValue(text, label) {
  const pattern = new RegExp(`^- ${label}: (.*)$`);
  const lines = shownLines(text);
  const anywhere = lines.filter((line) => pattern.test(line));
  const there = sectionLines(lines, SCOPE_HEADING).map((line) => pattern.exec(line)).filter(Boolean);
  return anywhere.length === 1 && there.length === 1 ? there[0][1].trim() : null;
}

// What a code review says it ran itself.
const CHECKED_HEADING = "### 検証";
const checkedLines = (text) => sectionLines(shownLines(text), CHECKED_HEADING).filter((line) => line !== "");

// How many tests a code review says it ran, from the first line under that
// heading: "- 動かしたテスト: 3 件（成功 2、失敗 1）" or
// "- 動かしたテスト: 0 件（理由: <why>）". null when that line says something
// else, and when it gives no reason for none.
export function statedTests(text) {
  const [, count, about] = /^- 動かしたテスト[:：]\s*([0-9]+)\s*件\s*[（(]\s*(.+)$/.exec(checkedLines(text)[0] ?? "") ?? [];
  const whole = Number(count) === 0 ? /^理由[:：]\s*[^\s）)]/ : /^成功\s*[0-9]+\s*件?\s*[、,]\s*失敗\s*[0-9]+/;
  return count !== undefined && whole.test(about) ? Number(count) : null;
}

// Whether a code review says, with what it ran, which Python there was:
// "Python 3.13.5", with nothing between the two but signs and words such as
// "の版は". A version further on in the line can be that of a library.
export function statesPython(text, version) {
  const stated = new RegExp(`(?<![a-z])c?python(?:[\\s:：=|\`*_（(「]|の|は|版|バージョン|version)*${version.replace(/[.+]/g, "\\$&")}(?![0-9a-z]|\\.[0-9])`, "i");
  return checkedLines(text).some((line) => stated.test(line));
}

// The two lines of a code review that say which diff it was about. "読んだ差分"
// is the diff it read: the whole one, or the one since the head reviewed
// last. "PR 全体の差分" is the whole diff of the pull request its decision is
// for, from the merge base to the head, also when only the part since last
// time was read.
export const READ_RANGE = "読んだ差分";
export const PULL_REQUEST_RANGE = "PR 全体の差分";

const RANGE = /^([0-9a-f]{40})\.\.([0-9a-f]{40})$/;

// The merge base a code review says its decision is for: the start of its
// line "- PR 全体の差分: <merge base>..<head>", when that line ends at the
// head of its record. null otherwise, as for a review from before the line
// was asked for.
export function statedMergeBase(body, headSha) {
  const match = RANGE.exec(statedValue(body, PULL_REQUEST_RANGE) ?? "");
  return match && match[2] === headSha ? match[1] : null;
}

const MARKER =/^<!-- coding-agent-([a-z][a-z-]*):v([0-9]+)[ \t]*\n([\s\S]*?)\n-->[ \t]*$/gm;

// Returns every record found in a comment body:
// { type, version, known, valid, errors, data }.
export function parseMarkers(body) {
  // A record that starts the text starts the comment: no code block can
  // have opened before the first line.
  const text = withoutFences(String(body ?? "").replace(/\r\n?/g, "\n"));
  const found = [];
  for (const match of text.matchAll(MARKER)) {
    const [, type, versionText, block] = match;
    const version = Number(versionText);
    const schema = Object.hasOwn(FORMATS[version] ?? {}, type) ? FORMATS[version][type] : undefined;
    const marker = { type, version, known: Boolean(schema), valid: false, errors: [], data: {} };
    found.push(marker);
    if (!schema) {
      marker.errors.push(version === 1 ? `unknown record type ${type}` : `unknown version v${version}`);
      continue;
    }
    if (block.includes("<!--")) {
      marker.errors.push("record is not closed before another comment starts");
      continue;
    }
    if (schema.first && match.index !== 0) {
      marker.errors.push("record must be the first lines of the comment");
    }
    for (const line of block.split("\n")) {
      const field = /^([a-z_]+): (.*)$/.exec(line);
      if (!field) {
        marker.errors.push(`line is not "key: value": ${JSON.stringify(line.slice(0, 40))}`);
        continue;
      }
      const [, key, value] = field;
      if (!(key in schema.fields)) {
        marker.errors.push(`unknown field ${key}`);
      } else if (key in marker.data) {
        marker.errors.push(`repeats field ${key}`);
      } else {
        marker.data[key] = value;
        const problem = schema.fields[key](value);
        if (problem) {
          marker.errors.push(`${key} ${problem}`);
        }
      }
    }
    for (const key of Object.keys(schema.fields)) {
      if (!(key in marker.data)) {
        marker.errors.push(`missing field ${key}`);
      }
    }
    if (marker.errors.length === 0 && schema.check) {
      const problem = schema.check(marker.data);
      if (problem) {
        marker.errors.push(problem);
      }
    }
    marker.valid = marker.errors.length === 0;
    if (schema.alone && match.index === 0) {
      break;
    }
  }
  return found;
}
