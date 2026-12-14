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

// The formats of the records. `dev-cycle` posts a revision request when the
// user asks for changes at the final confirmation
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
    // Nothing in a comment is shown as code before its first code block. So
    // a record that stands before every run of three backticks or tildes is
    // no example, however the blocks after it are nested, and one that
    // stands after such a run is not taken for material.
    beforeCode: true,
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

// Removes fenced code blocks, so that a record quoted as an example is not
// read as a record. A line opens a block as GitHub reads it: a run of
// backticks opens none when another backtick follows on the line, because
// that is a code span, such as three backticks around a word. Taking it for
// an opening would turn the blocks after it inside out, and a record shown
// in one of them would be read as a record.
//
// A block can also start where a list item or a quote starts, as in
// "- ~~~js". It then ends with its closing line inside that item or quote,
// or where the item or quote ends, and the lines of the item are indented by
// the width of its marker. Without this, the closing line of such a block
// was taken for an opening, with the same result as above.
const QUOTE = /^ {0,3}>[ \t]?/;
const ITEM = /^ {0,3}(?:[-+*]|[0-9]{1,9}[.)])(?: {1,4}|\t)/;
const OPENING = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const CLOSING = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;

// The block that a line opens: its fence, and the list items and quotes it
// stands in, outermost first. null when the line opens none.
function openedFence(line) {
  const inside = [];
  let rest = line;
  for (;;) {
    const quote = QUOTE.exec(rest);
    const item = quote ? null : ITEM.exec(rest);
    if (!quote && !item) {
      break;
    }
    inside.push(quote ? { quote: true } : { quote: false, width: item[0].length });
    rest = rest.slice((quote ?? item)[0].length);
  }
  const match = OPENING.exec(rest);
  if (!match || (match[1][0] === "`" && match[2].includes("`"))) {
    return null;
  }
  return { mark: match[1], inside };
}

// What a line holds inside the items and quotes of an open block, or null
// when the line is outside one of them, which ends the block.
function insideOf(fence, line) {
  let rest = line;
  for (const container of fence.inside) {
    if (container.quote) {
      const quote = QUOTE.exec(rest);
      if (!quote) {
        return null;
      }
      rest = rest.slice(quote[0].length);
    } else if (rest.trim() !== "") {
      if (!rest.startsWith(" ".repeat(container.width))) {
        return null;
      }
      rest = rest.slice(container.width);
    }
  }
  return rest;
}

export function withoutFences(text) {
  const kept = [];
  let fence = null;
  for (const line of text.split("\n")) {
    if (fence !== null) {
      const rest = insideOf(fence, line);
      if (rest !== null) {
        const match = CLOSING.exec(rest);
        if (match && match[1][0] === fence.mark[0] && match[1].length >= fence.mark.length) {
          fence = null;
        }
        kept.push("");
        continue;
      }
      // The item or the quote ended, and the block with it.
      fence = null;
    }
    fence = openedFence(line);
    kept.push(fence === null ? line : "");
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

// Three backticks or tildes in a row: what a code block starts with.
const CODE_RUN = /`{3}|~{3}/;

const MARKER =/^<!-- coding-agent-([a-z][a-z-]*):v([0-9]+)[ \t]*\n([\s\S]*?)\n-->[ \t]*$/gm;

// Returns every record found in a comment body:
// { type, version, known, valid, errors, data }.
export function parseMarkers(body) {
  const source = String(body ?? "").replace(/\r\n?/g, "\n");
  // The lines keep their numbers: a line of a code block is left empty.
  const text = withoutFences(source);
  const found = [];
  for (const match of text.matchAll(MARKER)) {
    const [, type, versionText, block] = match;
    const version = Number(versionText);
    const schema = version === 1 ? SCHEMAS[type] : undefined;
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
    if (schema.beforeCode && CODE_RUN.test(source.split("\n").slice(0, text.slice(0, match.index).split("\n").length - 1).join("\n"))) {
      marker.errors.push("record must stand before every code block of the comment");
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
  }
  return found;
}
