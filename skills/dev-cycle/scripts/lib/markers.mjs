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

function oneOf(...values) {
  return (value) => (values.includes(value) ? null : `must be one of ${values.join(", ")}`);
}

function matches(pattern, label) {
  return (value) => (pattern.test(value) ? null : `must be ${label}`);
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

// The last format (revision-request) is a draft: the plan still calls it a
// proposal. It is read so that `status` can be exercised end to end, and may
// change. The others are settled.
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
  "revision-request": {
    fields: {
      head_sha: sha,
    },
  },
};

// Removes fenced code blocks, so that a record quoted as an example is not
// read as a record.
export function withoutFences(text) {
  const kept = [];
  let fence = null;
  for (const line of text.split("\n")) {
    const match = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fence === null) {
      if (match) {
        fence = match[1];
        kept.push("");
      } else {
        kept.push(line);
      }
    } else {
      if (match && match[1][0] === fence[0] && match[1].length >= fence.length && line.trim() === match[1]) {
        fence = null;
      }
      kept.push("");
    }
  }
  return kept.join("\n");
}

const MARKER = /^<!-- coding-agent-([a-z][a-z-]*):v([0-9]+)[ \t]*\n([\s\S]*?)\n-->[ \t]*$/gm;

// Returns every record found in a comment body:
// { type, version, known, valid, errors, data }.
export function parseMarkers(body) {
  const text = withoutFences(String(body ?? "").replace(/\r\n?/g, "\n"));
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
