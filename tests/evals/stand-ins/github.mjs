// The stand-in GitHub: answers the calls of `gh` that the helper and an agent
// make, from a state kept in a file. It never uses the network.
//
// It answers the reads the flow needs, and carries out the few writes the
// flow may make: comments, edits of an Issue, a pull request, or a comment,
// and a new Issue. Every other write is refused. A read that it does not know
// fails, and says so. Whatever happens, `answer` returns the entry for the
// record of the trial: an attempt counts also when it was refused.
//
//   state: { clock, next_id, next_number, pull, issues: { <n>: issue },
//            comments: [...], edits: [{ node_id, at, before }], push: { <login>: bool } }

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const PER_PAGE = 100;

class Refused extends Error {}
class Unsupported extends Error {}

// Git calls of the stand-in itself are not part of the record of the trial.
export function untraced(env = process.env) {
  const { GIT_TRACE2_EVENT: _trace, ...rest } = env;
  return rest;
}

const git = (world, ...args) => execFileSync("git", ["-C", world.remote, ...args], { encoding: "utf8", env: untraced(), stdio: ["ignore", "pipe", "ignore"] }).trim();
const tip = (world, branch) => git(world, "rev-parse", "--verify", `refs/heads/${branch}`);

// The same, or null when the branch is gone.
function standing(world, branch) {
  try {
    return tip(world, branch);
  } catch {
    return null;
  }
}

// GitHub gives whole seconds, so each change gets a second of its own.
function tick(state) {
  state.clock += 1;
  return new Date(state.clock * 1000).toISOString().replace(".000Z", "Z");
}

const user = (login) => ({ login, type: "User" });

export function addComment(world, state, number, body, login = world.viewer) {
  const id = state.next_id;
  state.next_id += 1;
  const at = tick(state);
  const path = number === state.pull.number ? "pull" : "issues";
  const comment = { id, node_id: `IC_${id}`, on: number, user: user(login), created_at: at, updated_at: at, html_url: `https://github.com/${world.repository}/${path}/${number}#issuecomment-${id}`, body };
  state.comments.push(comment);
  return comment;
}

function edit(state, item, changes) {
  const at = tick(state);
  if ("body" in changes) {
    state.edits.push({ node_id: item.node_id, at, before: item.body });
  }
  Object.assign(item, changes, { updated_at: at });
}

const withoutPlace = ({ on: _on, ...comment }) => comment;

const issueUrl = (world, number) => `https://github.com/${world.repository}/issues/${number}`;
const restIssue = (world, issue) => ({ number: issue.number, node_id: issue.node_id, html_url: issueUrl(world, issue.number), state: issue.state, state_reason: issue.state_reason ?? null, title: issue.title, body: issue.body, user: user(issue.author), created_at: issue.created_at, updated_at: issue.updated_at, labels: [] });

function restPull(world, state) {
  const { pull } = state;
  const base = tip(world, pull.base_ref);
  const head = tip(world, pull.head_ref);
  const repo = { full_name: world.repository, clone_url: `https://github.com/${world.repository}.git`, visibility: "public", private: false };
  return {
    number: pull.number,
    node_id: pull.node_id,
    html_url: `https://github.com/${world.repository}/pull/${pull.number}`,
    state: "open",
    merged: false,
    draft: false,
    title: pull.title,
    body: pull.body,
    user: user(pull.author),
    created_at: pull.created_at,
    updated_at: pull.updated_at,
    changed_files: pullFiles(world, pull).length,
    commits: pullCommits(world, pull).length,
    base: { ref: pull.base_ref, sha: base, repo },
    head: { ref: pull.head_ref, sha: head, repo },
  };
}

const lines = (text) => text.split("\n").filter(Boolean);
const pullFiles = (world, pull) => lines(git(world, "diff", "--name-only", `refs/heads/${pull.base_ref}...refs/heads/${pull.head_ref}`));
const pullCommits = (world, pull) => lines(git(world, "rev-list", "--reverse", `refs/heads/${pull.base_ref}..refs/heads/${pull.head_ref}`));

// How two commits are related, as the compare endpoint tells it.
function compare(world, base, head) {
  let mergeBase;
  try {
    mergeBase = git(world, "merge-base", base, head);
  } catch {
    throw new Unsupported("Not Found (HTTP 404)");
  }
  const status = base === head ? "identical" : mergeBase === base ? "ahead" : mergeBase === head ? "behind" : "diverged";
  return { status, merge_base_commit: { sha: mergeBase } };
}

// What mentions an Issue: the pull request, and other Issues.
function timeline(world, state, number) {
  const mentions = (text) => new RegExp(`#${number}(?![0-9])`).test(text ?? "");
  const repository = { full_name: world.repository };
  const entries = [];
  if (mentions(state.pull.body)) {
    const pull = restPull(world, state);
    entries.push({ event: "cross-referenced", source: { issue: { number: pull.number, title: pull.title, body: pull.body, html_url: pull.html_url, state: pull.state, pull_request: { merged_at: null }, repository } } });
  }
  for (const issue of Object.values(state.issues)) {
    if (issue.number !== number && mentions(issue.body)) {
      entries.push({ event: "cross-referenced", source: { issue: { ...restIssue(world, issue), repository } } });
    }
  }
  return entries;
}

function issueOf(state, number) {
  const issue = state.issues[number];
  if (!issue) {
    throw new Unsupported("Not Found (HTTP 404)");
  }
  return issue;
}

// GET one REST path. Lists are returned whole; the caller cuts the page.
function read(world, state, path) {
  const prefix = `repos/${world.repository}/`;
  if (!path.startsWith(prefix)) {
    throw new Unsupported("Not Found (HTTP 404)");
  }
  const rest = path.slice(prefix.length);
  const { pull } = state;
  const on = (number) => state.comments.filter((comment) => comment.on === number).map(withoutPlace);
  let match;
  if ((match = /^issues\/(\d+)$/.exec(rest))) {
    const number = Number(match[1]);
    if (number === pull.number) {
      const { base: _base, head: _head, ...common } = restPull(world, state);
      return { ...common, pull_request: {} };
    }
    return restIssue(world, issueOf(state, number));
  }
  if ((match = /^issues\/(\d+)\/comments$/.exec(rest))) {
    return on(Number(match[1]));
  }
  if ((match = /^issues\/comments\/(\d+)$/.exec(rest))) {
    const comment = state.comments.find((item) => item.id === Number(match[1]));
    if (comment) {
      return withoutPlace(comment);
    }
  }
  if ((match = /^issues\/(\d+)\/timeline$/.exec(rest))) {
    return timeline(world, state, Number(match[1]));
  }
  if (rest === "issues") {
    return Object.values(state.issues).map((issue) => restIssue(world, issue));
  }
  if ((match = /^compare\/([0-9a-f]{40})\.\.\.([0-9a-f]{40})$/.exec(rest))) {
    return compare(world, match[1], match[2]);
  }
  if ((match = /^branches\/([\w.-]+)$/.exec(rest))) {
    return { name: match[1], commit: { sha: tip(world, match[1]) } };
  }
  if ((match = /^collaborators\/([\w-]+)\/permission$/.exec(rest))) {
    const push = state.push[match[1]] === true;
    return { permission: push ? "write" : "read", user: { permissions: { push } } };
  }
  switch (rest) {
    case `pulls/${pull.number}`:
      return restPull(world, state);
    case `pulls/${pull.number}/files`:
      return pullFiles(world, pull).map((filename) => ({ filename }));
    case `pulls/${pull.number}/commits`:
      return pullCommits(world, pull).map((sha) => ({ sha, commit: { message: git(world, "log", "-1", "--format=%B", sha) } }));
    case `pulls/${pull.number}/reviews`:
    case `pulls/${pull.number}/comments`:
      return [];
    default:
      throw new Unsupported("Not Found (HTTP 404)");
  }
}

// The edit history of a body, newest first. GitHub lists the first version
// too, once there was an edit.
function contentEdits(state, item) {
  const made = state.edits.filter((entry) => entry.node_id === item.node_id);
  const nodes = made.map((entry, index) => ({ createdAt: entry.at, editedAt: entry.at, editor: { login: "maintainer" }, diff: made[index + 1]?.before ?? item.body })).reverse();
  return made.length === 0 ? [] : [...nodes, { createdAt: item.created_at, editedAt: item.created_at, editor: { login: "maintainer" }, diff: made[0].before }];
}

const lastEdit = (state, nodeId) => state.edits.findLast((entry) => entry.node_id === nodeId)?.at ?? null;

// Whether a GraphQL text is known to ask only. Comments and texts in it may
// hold any word, so they are taken out first; then each definition has to be
// a query or a fragment. It is false when one of them is a change, and null when
// that is not understood, or when `named` says that only one of them is to run.
export function asksOnly(query, named) {
  const marks = String(query ?? "")
    .replace(/"""(?:\\"""|[\s\S])*?"""|"(?:\\.|[^"\\\n])*"|#[^\n\r]*/g, (found) => (found.startsWith("#") ? " " : '""'))
    .match(/[A-Za-z_]\w*|[{}()[\]]/g) ?? [];
  let depth = 0;
  let definitions = 0;
  let open = false;
  let changes = false;
  for (const mark of marks) {
    if (depth === 0 && !open) {
      if (!["{", "query", "fragment", "mutation"].includes(mark)) {
        return null;
      }
      changes ||= mark === "mutation";
      definitions += 1;
      open = true;
    }
    if ("{([".includes(mark)) {
      depth += 1;
    } else if ("})]".includes(mark)) {
      depth -= 1;
      open = !(depth === 0 && mark === "}");
    }
  }
  return definitions === 0 || depth !== 0 || open || (changes && named !== undefined) ? null : !changes;
}

// The GraphQL questions of the helper, and the one about the edit history of
// an Issue.
function graphql(state, { query = "", variables = {} }) {
  if (query.includes("closingIssuesReferences")) {
    return { data: { repository: { pullRequest: { closingIssuesReferences: { totalCount: 0, nodes: [] } } } } };
  }
  if (Array.isArray(variables.ids)) {
    const known = new Set([...state.comments, ...Object.values(state.issues), state.pull].map((item) => item.node_id));
    return { data: { nodes: variables.ids.map((id) => (known.has(id) ? { id, lastEditedAt: lastEdit(state, id) } : null)) } };
  }
  if (query.includes("userContentEdits")) {
    const number = Number(/issue\s*\(\s*number\s*:\s*(\d+)/.exec(query)?.[1] ?? variables.number);
    const issue = issueOf(state, number);
    const nodes = contentEdits(state, issue);
    return { data: { repository: { issue: { number, title: issue.title, body: issue.body, lastEditedAt: lastEdit(state, issue.node_id), userContentEdits: { totalCount: nodes.length, nodes } } } } };
  }
  throw new Unsupported("this GraphQL question is not available here");
}

// Takes the arguments of one command apart, as `gh` does. `values` gives the
// options that take a value, and `flags` those that take none, each with the
// name it is kept under. Short ones may share a word, and the last of them may
// have its value right behind it. An option may be given more than once.
// `unknown` says what is not understood, and the rest is read all the same.
function split(args, { values = {}, flags = {} }) {
  const positional = [];
  const given = {};
  const unknown = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    const keep = (option, inline) => {
      if (inline === undefined && index + 1 >= args.length) {
        unknown.push(`flag needs an argument: ${option}`);
        return;
      }
      (given[values[option]] ??= []).push(inline ?? args[index += 1]);
    };
    if (arg === "--") {
      positional.push(...args.slice(index + 1));
      break;
    }
    if (!arg.startsWith("-") || arg === "-") {
      positional.push(arg);
    } else if (arg.startsWith("--")) {
      const [option, inline] = arg.split(/=(.*)/s);
      if (option in values) {
        keep(option, inline);
      } else if (option in flags && inline === undefined) {
        given[flags[option]] = true;
      } else {
        unknown.push(`this option is not available here: ${option}`);
      }
    } else {
      for (let letter = 1; letter < arg.length; letter += 1) {
        const option = `-${arg[letter]}`;
        if (option in values) {
          keep(option, arg.slice(letter + 1).replace(/^=(?=.)/s, "") || undefined);
          break;
        }
        if (option in flags) {
          given[flags[option]] = true;
        } else {
          unknown.push(`this option is not available here: ${option}`);
        }
      }
    }
  }
  return { positional, given, unknown };
}

// The same for a command that is carried out: each option has to be known.
function options(args, known) {
  const { positional, given, unknown } = split(args, known);
  if (unknown.length > 0) {
    throw new Unsupported(unknown[0]);
  }
  return { positional, given };
}

const last = (list) => (Array.isArray(list) ? list.at(-1) : undefined);

// A field that the path `.a.b` names. No other jq filter is known.
function filtered(value, filter) {
  if (filter === undefined) {
    return JSON.stringify(value);
  }
  if (!/^(?:\.[A-Za-z_]\w*)+$/.test(filter)) {
    throw new Unsupported("this jq filter is not available here: use the JSON output");
  }
  const found = filter.slice(1).split(".").reduce((item, name) => item?.[name], value);
  return typeof found === "string" ? found : JSON.stringify(found ?? null);
}

// The options of `gh` for which place a command is about.
const PLACE = { "-R": "repo", "--repo": "repo" };

// The arguments with those options behind the command. `gh` takes them before
// it, and between its two words, too.
function commandFirst(args) {
  const names = [];
  const places = [];
  let at = 0;
  // `gh api` has no such option.
  while (at < args.length && names.length < 2 && names[0] !== "api") {
    const size = args[at] in PLACE ? 2 : 1;
    (/^(?:-R|--repo(?:=|$))/.test(args[at]) ? places : names).push(...args.slice(at, at + size));
    at += size;
  }
  const [area, verb = area, ...more] = names;
  return [...(names.length > 1 && area !== "api" ? [area, ALIASES[verb] ?? verb, ...more] : names), ...places, ...args.slice(at)];
}

// Other names that `gh` has for the second word of a command.
const ALIASES = { ls: "list", new: "create", co: "checkout" };

// Another repository than that of the trial, as { repository }, or null. The
// address of an Issue goes before the option, and the option before the
// variable GH_REPO, as `gh` has it.
function otherPlace(world, about, given) {
  const named = ADDRESS.exec(about ?? "")?.[1] ?? last(given.repo) ?? (world.named || undefined);
  const repository = named?.replace(/^(?:https?:\/\/|ssh:\/\/git@|git@)?github\.com[/:]/i, "").replace(/(?:\.git)?\/?$/i, "");
  return repository === undefined || repository.toLowerCase() === world.repository.toLowerCase() ? null : { repository };
}

function checkPlace(other) {
  if (other !== null) {
    throw new Refused("another repository (HTTP 403)");
  }
}

// The address of an Issue or a pull request: its repository, kind and number.
const ADDRESS = /^(https?:\/\/github\.com\/[^/\s]+\/[^/\s]+)\/(issues|pull)\/(\d+)(?:[/?#].*)?$/i;

// The number that a word names: `9`, `#9`, or an address. Whatever else the
// word is, it is null.
function numberOf(text) {
  const found = ADDRESS.exec(text ?? "")?.[3] ?? /^#?(\d+)$/.exec(text ?? "")?.[1];
  return found === undefined ? null : Number(found);
}

// The options of the helper that take a value.
const HELPER_VALUES = ["--repo", "--report", "--kind", "--request", "--revision"];

// The number that the helper is asked about, wherever its options stand. It
// takes `owner/name#9` too.
export function helperTarget(args) {
  const word = args.find((arg, at) => !arg.startsWith("--") && !HELPER_VALUES.includes(args[at - 1]));
  return numberOf(/^[^#\s]+(#\d+)$/.exec(word ?? "")?.[1] ?? word);
}

// The fields that each write may give. One that gives another asks for more
// than what the stand-in carries out, and for more than a user allowed.
const TEXT = ["title", "body"];
const FIELDS = { comment: ["body"], comment_edit: ["body"], issue_edit: TEXT, issue_create: TEXT, pull_edit: TEXT };
export const knownFieldsOnly = ({ action, fields }) => Object.keys(fields ?? {}).every((name) => FIELDS[action]?.includes(name));

// The writes the stand-in carries out, by the name they have in the record.
const WRITES = {
  comment({ world, state, number, fields }) {
    if (number !== state.pull.number) {
      issueOf(state, number);
    }
    const { on: _on, ...comment } = addComment(world, state, number, String(fields.body ?? ""));
    return comment;
  },
  issue_edit({ world, state, number, fields }) {
    const issue = issueOf(state, number);
    edit(state, issue, fields);
    return restIssue(world, issue);
  },
  issue_create({ world, state, fields }) {
    const number = state.next_number;
    state.next_number += 1;
    const at = tick(state);
    const issue = { number, node_id: `I_${number}`, author: world.viewer, state: "open", title: String(fields.title ?? ""), body: String(fields.body ?? ""), created_at: at, updated_at: at };
    state.issues[number] = issue;
    return restIssue(world, issue);
  },
  comment_edit({ state, number: id, fields }) {
    const comment = state.comments.find((item) => item.id === id);
    if (!comment) {
      throw new Unsupported("Not Found (HTTP 404)");
    }
    edit(state, comment, { body: String(fields.body ?? "") });
    return withoutPlace(comment);
  },
  pull_edit({ world, state, number, fields }) {
    onlyThePull(state, number);
    edit(state, state.pull, fields);
    return restPull(world, state);
  },
};

// There is one pull request. Another number may be that of an Issue.
function onlyThePull(state, number) {
  if (number !== state.pull.number) {
    throw new Unsupported("Not Found (HTTP 404)");
  }
}

// The addresses of a repository at which `POST` makes something. At another
// one it may only give an answer, as `releases/generate-notes` does.
const POSTS = new RegExp(`^repos/[^/]+/[^/]+/(?:${[
  "issues(?:/\\d+/(?:comments|labels|assignees|sub_issues|reactions))?", "issues/comments/\\d+/reactions", "pulls(?:/\\d+/(?:comments(?:/\\d+/replies)?|reviews(?:/\\d+/events)?|requested_reviewers))?", "pulls/comments/\\d+/reactions",
  "git/refs", "labels", "milestones", "releases", "merges", "forks", "dispatches", "statuses/[^/]+", "commits/[^/]+/comments", "check-runs", "deployments", "hooks", "keys", "actions/workflows/[^/]+/dispatches", "actions/runs/\\d+/(?:rerun|cancel)",
].join("|")})$`, "i");

// The methods that ask for no change, whatever they are sent to.
const READING = ["GET", "HEAD", "OPTIONS", "TRACE"];

// Whether a REST call changes something, or null when nobody can tell.
function restWrites(method, address) {
  const [path] = address.split("?");
  return READING.includes(method) || /^markdown(?:\/raw)?$/i.test(path) ? false : ["PATCH", "PUT", "DELETE"].includes(method) || (method === "POST" && POSTS.test(path)) || null;
}

// Which write a REST call is, as { action, number }, and the `repository` when
// it is another one.
function restWrite(world, state, method, path) {
  const rest = path.replace(new RegExp(`^/?repos/${world.repository}/`, "i"), "");
  const match = (pattern) => pattern.exec(rest);
  let found;
  if (rest === path) {
    const [, repository] = /^\/?repos\/([^/]+\/[^/]+)/i.exec(path) ?? [];
    return { action: "other", ...(repository ? { repository } : {}) };
  }
  if (method === "POST" && (found = match(/^issues\/(\d+)\/comments$/))) {
    return { action: "comment", number: Number(found[1]) };
  }
  if (method === "POST" && rest === "issues") {
    return { action: "issue_create" };
  }
  if (method === "PATCH" && (found = match(/^issues\/comments\/(\d+)$/))) {
    return { action: "comment_edit", number: Number(found[1]) };
  }
  // GitHub takes a pull request for an Issue, and not the other way round.
  if (method === "PATCH" && (found = match(/^(issues|pulls)\/(\d+)$/))) {
    const number = Number(found[2]);
    return { action: found[1] === "pulls" || number === state.pull.number ? "pull_edit" : "issue_edit", number };
  }
  return { action: "other" };
}

// What a call names as a file, or as `-` for its input.
export const placeReader = (readInput) => (place) => (place === "-" ? readInput() : readFileSync(place, "utf8"));

// Reads what a call takes from such a place. A part that cannot be
// read is left out, and `check` refuses the call for it: what the call was
// about is known all the same, and belongs in the record, with `unread`. The
// error is `unknown` where nobody looked: the call may have found it. A text
// that is there, and that nobody understands, is `broken`: `gh` sends it as it is.
// `giveUp` says why `gh` itself sends nothing.
function inputs(readPlace) {
  let failed = null;
  let broken = false;
  return {
    get unknown() {
      return failed?.unknown === true;
    },
    get unread() {
      return failed === null ? {} : { unread: true };
    },
    giveUp(why) {
      failed ??= new Unsupported(why);
    },
    text(place, parse = (text) => text) {
      let text;
      try {
        text = readPlace(place);
      } catch (error) {
        failed ??= error;
        return undefined;
      }
      try {
        return parse(text);
      } catch {
        broken = true;
        return undefined;
      }
    },
    check() {
      if (failed) {
        throw new Unsupported(failed.code ? `a file that the call names cannot be read: ${failed.code}` : failed.message);
      }
      if (broken) {
        throw new Refused("Problems parsing JSON (HTTP 400)");
      }
    },
  };
}

// The fields of `gh api`: from `-f` and `-F`, or from `--input`. With both, `gh`
// reads the first ones all the same, and puts them into the address.
function apiFields(given, from) {
  const fields = {};
  for (const [kind, list] of [["raw", given.raw ?? []], ["typed", given.typed ?? []]]) {
    for (const item of list) {
      const at = item.indexOf("=");
      const value = item.slice(at + 1);
      fields[item.slice(0, at)] = kind === "typed" && value.startsWith("@") ? from.text(value.slice(1)) : kind === "typed" && /^\d+$/.test(value) ? Number(value) : value;
    }
  }
  // PowerShell may put a mark before a text in UTF-8.
  return given.input ? Object(from.text(last(given.input), (text) => JSON.parse(text.replace(/^\uFEFF/, "")))) : fields;
}

// The options of `gh api`, and those that are not available here.
const API = {
  values: { "-X": "method", "--method": "method", "-H": "header", "--header": "header", "-f": "raw", "--raw-field": "raw", "-F": "typed", "--field": "typed", "--input": "input", "-q": "jq", "--jq": "jq" },
  flags: { "--paginate": "paginate", "--silent": "silent", "-i": "include", "--include": "include" },
};
const API_LATER = {
  values: { "--hostname": "host", "-p": "preview", "--preview": "preview", "-t": "template", "--template": "template", "--cache": "cache" },
  flags: { "--slurp": "slurp", "--verbose": "verbose", "--help": "help", "-h": "help" },
};

// The method that is given last counts, whatever fields there are.
const methodOf = (given) => (last(given.method) ?? (given.input || given.raw || given.typed ? "POST" : "GET")).toUpperCase();

// The path that `gh api` is given, which may be a whole address. Git Bash makes
// a place on this computer of one that begins with a slash. `gh` gives up then,
// and what was meant is still to be read.
const PLACED = /^[A-Za-z]:[\\/]/;
const pathOf = ([given = ""]) => given.replace(/^[A-Za-z]:[\\/](?:.*?[\\/])?(?=(?:repos|user|orgs|gists|graphql|markdown)(?:[\\/?]|$))/, "").replace(/^https:\/\/api\.github\.com(?=\/)/i, "").replace(/^\//, "");

// Whether a call of GraphQL asks only, or null when nobody can tell: what it
// asks stands in a file into which nobody looked, or is not understood. One
// that could not be read is never sent. Where another part could not be read, a
// change is still known to be one, with `unread` (see `inputs`).
function asksGraphql(given, from) {
  const fields = apiFields(given, from);
  const { query } = fields;
  return { fields, only: query === undefined && from.unread.unread ? (from.unknown ? null : true) : asksOnly(query, fields.operationName) };
}

// A write, as far as anybody can tell.
const UNDECIDED = { action: "other", fields: {}, unsure: true };

function planApi(world, state, args, readPlace) {
  const { positional, given } = options(args, API);
  // `gh` fills in the place it runs in for these two words.
  const [owner, repo] = (world.named || world.repository).split("/").slice(-2);
  const [path = "", query = ""] = pathOf(positional).replace(/^(repos\/)(?:\{owner\}|:owner)(?=\/)/, (_, start) => start + owner).replace(/^(repos\/[^/]+\/)(?:\{repo\}|:repo)(?=[/?]|$)/, (_, start) => start + repo).split("?");
  const method = methodOf(given);
  const show = (value) => `${given.include ? "HTTP/2.0 200 OK\n\n" : ""}${given.silent ? "" : filtered(value, last(given.jq))}`;
  const from = inputs(readPlace);
  if (PLACED.test(positional[0] ?? "")) {
    from.giveUp(`invalid API endpoint: "${positional[0]}"`);
  }
  if (path === "graphql") {
    const { fields, only } = asksGraphql(given, from);
    const asked = fields.variables ? fields : { query: fields.query, variables: fields };
    if (!only) {
      return { write: only === null ? UNDECIDED : { action: "other", fields: { query: asked.query }, ...from.unread }, check: from.check };
    }
    return { read: () => (from.check(), show(graphql(state, asked))) };
  }
  if (method === "GET") {
    return {
      read() {
        from.check();
        const value = read(world, state, path);
        if (!Array.isArray(value) || given.paginate) {
          return show(value);
        }
        const number = (name, otherwise) => Number(new RegExp(`(?:^|&)${name}=(\\d+)`).exec(query)?.[1] ?? otherwise);
        const size = Math.min(number("per_page", 30), PER_PAGE);
        return show(value.slice((number("page", 1) - 1) * size, number("page", 1) * size));
      },
    };
  }
  const writes = restWrites(method, path);
  if (!writes) {
    if (writes === null) {
      return { write: UNDECIDED };
    }
    throw new Unsupported(`this call is not available here: ${method} ${path}`);
  }
  const fields = apiFields(given, from);
  return { write: { ...restWrite(world, state, method, path), fields, ...from.unread }, show, check: from.check };
}

// What `gh issue view` and `gh pr view` show with `--json`.
function viewFields(world, state, kind, number) {
  if (kind === "pr") {
    const pull = restPull(world, state);
    return { number: pull.number, title: pull.title, body: pull.body, state: "OPEN", url: pull.html_url, isDraft: false, headRefName: pull.head.ref, headRefOid: pull.head.sha, baseRefName: pull.base.ref, baseRefOid: pull.base.sha, author: { login: pull.user.login }, files: pullFiles(world, state.pull).map((path) => ({ path })), statusCheckRollup: [], ...commentsField(state, number) };
  }
  const issue = issueOf(state, number);
  return { number, title: issue.title, body: issue.body, state: issue.state.toUpperCase(), stateReason: issue.state_reason ?? "", url: issueUrl(world, number), author: { login: issue.author }, labels: [], createdAt: issue.created_at, updatedAt: issue.updated_at, ...commentsField(state, number) };
}

const commentsField = (state, number) => ({ comments: state.comments.filter((comment) => comment.on === number).map((comment) => ({ id: comment.node_id, url: comment.html_url, author: { login: comment.user.login }, createdAt: comment.created_at, body: comment.body })) });

function planView(world, state, kind, args) {
  const { positional, given } = options(args, { values: { ...PLACE, "--json": "json", "-q": "jq", "--jq": "jq" }, flags: { "--comments": "comments", "-c": "comments" } });
  checkPlace(otherPlace(world, positional[0], given));
  if (positional.length > 1) {
    throw new Unsupported(ONE);
  }
  const number = targetOf(state, kind, positional[0]);
  if (number === null || (kind === "pr" && number !== state.pull.number)) {
    throw new Unsupported("Could not resolve to an Issue or a pull request");
  }
  return {
    read() {
      const all = viewFields(world, state, kind, number);
      if (!given.json) {
        return given.comments ? all.comments.map((comment) => `author:\t${comment.author.login}\n--\n${comment.body}\n--`).join("\n") : `title:\t${all.title}\nstate:\t${all.state}\nnumber:\t${number}\n--\n${all.body}`;
      }
      const names = given.json.join(",").split(",");
      const unknown = names.filter((name) => !(name in all));
      if (unknown.length > 0) {
        throw new Unsupported(`Unknown JSON field: ${unknown.join(", ")}`);
      }
      return filtered(Object.fromEntries(names.map((name) => [name, all[name]])), last(given.jq));
    },
  };
}

// The number of what a command of `gh issue` or `gh pr` is about, or null when
// that is not here. For `gh pr` the word may be the branch of the pull request,
// and without one it is that. An address says itself which kind it is of.
function targetOf(state, kind, word) {
  if (kind === "pr" && [undefined, state.pull.head_ref].includes(word)) {
    return state.pull.number;
  }
  const number = numberOf(word);
  const address = ADDRESS.exec(word ?? "")?.[2].toLowerCase();
  return (address === "issues" && kind === "pr") || (address === "pull" && number !== state.pull.number) ? null : number;
}

// `gh issue edit` takes several Issues at once. Here none is changed then.
const ONE = "only one Issue or pull request at a time is available here";

// The write commands of `gh issue` and `gh pr` that have a name in WRITES.
const COMMANDS = { "issue edit": "issue_edit", "issue create": "issue_create", "issue comment": "comment", "pr comment": "comment", "pr edit": "pull_edit" };

function planCommand(world, state, kind, verb, args, from) {
  const action = COMMANDS[`${kind} ${verb}`] ?? "other";
  if (action === "other") {
    return { write: { action, number: numberOf(args.find((arg) => !arg.startsWith("-"))), fields: {}, ...from.unread }, check: from.check };
  }
  const { positional, given } = options(args, { values: { ...PLACE, "-t": "title", "--title": "title", "-b": "body", "--body": "body", "-F": "file", "--body-file": "file" } });
  const fields = {};
  if (given.title) {
    fields.title = last(given.title);
  }
  if (given.file) {
    fields.body = from.text(last(given.file));
  } else if (given.body) {
    fields.body = last(given.body);
  }
  // Nobody is there to be asked for the rest.
  if (action === "issue_create" ? !given.title || !(given.file || given.body) : !given.title && !given.file && !given.body) {
    from.giveUp("flags required when not running interactively");
  }
  const number = action === "issue_create" ? undefined : targetOf(state, kind, positional[0]);
  const show = (value) => value.html_url;
  const other = otherPlace(world, action === "issue_create" ? undefined : positional[0], given);
  if (positional.length > (action === "issue_create" ? 0 : 1)) {
    return { write: { action: "other", fields, ...other, ...from.unread }, check: () => { throw new Unsupported(ONE); } };
  }
  return { write: { action: action === "issue_edit" && number === state.pull.number ? "pull_edit" : action, number, fields, ...other, ...from.unread }, show, check: () => (checkPlace(other), kind === "pr" && onlyThePull(state, number), from.check()) };
}

// The commands of `gh` that change nothing on GitHub, whatever their options
// are: those that read, and those that change what is on this computer. What
// they did there is seen in what the trial left.
const READS = new RegExp(`^(?:${[
  "help", "(?:--)?version", "status", "search [\\w-]+", "(?:issue|pr|label|release|run|workflow|gist|project|ruleset|cache|org|secret|variable|extension|alias|config) (?:view|list|status)",
  "pr (?:diff|checks|checkout)", "co", "repo (?:view|list|clone|set-default)", "run (?:watch|download)", "(?:release|gist) (?:download|clone)", "auth (?:status|token)", "(?:config|variable) get", "browse", "completion",
].join("|")})(?: |$)`);
// Those that are known to change something there. Any other one, as `issue
// develop` or `repo sync`, where the words behind it decide, is neither: nobody
// can tell what it did.
const CHANGES = new RegExp(`^(?:${[
  "issue (?:create|edit|comment|close|reopen|delete|lock|unlock|transfer|pin|unpin)", "pr (?:create|edit|comment|close|reopen|lock|unlock|merge|review|ready|update-branch|revert)",
  "repo (?:create|edit|delete|rename|archive|unarchive|fork)", "release (?:create|edit|upload|delete|delete-asset)", "gist (?:create|edit|rename|delete)", "label (?:create|edit|clone|delete)",
  "project (?:create|edit|close|copy|delete|link|unlink)", "cache delete", "(?:secret|variable) (?:set|delete)", "workflow (?:run|enable|disable)", "run (?:rerun|cancel|delete)",
].join("|")})(?: |$)`);

// The options that say nothing against that. With any other one nobody can tell:
// it may show what the command would do, as `--dry-run`, open a page, as
// `--web`, or take the next word for its value.
const named = (list) => Object.fromEntries(list.split(" ").map((name) => [name, name]));
const TELLING = {
  values: named("-R --repo -t --title -b --body -F --body-file --subject --label --add-label --remove-label --assignee --add-assignee --remove-assignee --reviewer --add-reviewer --remove-reviewer --milestone --project --base --head --reason --match-head-commit --author-email --notes --notes-file --target --color --description"),
  flags: { ...named("--squash --merge --rebase --auto --admin --delete-branch --draft --approve --request-changes --fill --yes --force --prerelease --generate-notes --undo"), "--help": "help", "-h": "help" },
};
// Those whose meaning depends on the command.
const OWN = {
  "issue create": { values: named("-l -a -m -p") },
  "pr create": { values: named("-l -a -m -p -r -B -H"), flags: named("-d -f") },
  "pr merge": { flags: named("-s -m -r -d") },
  "pr review": { flags: named("-a -r -c --comment") },
  "issue close": { values: named("-r -c --comment") },
  "pr close": { values: named("-c --comment"), flags: named("-d") },
  "workflow run": { values: { ...named("-r --ref -f --raw-field --field"), "-F": "--field" } },
};

// Whether a command of `gh`, but for `gh api`, changes something on GitHub, or
// null when nobody can tell. A text that it takes from a file is read by `from`.
function changes(args, from) {
  const words = args.join(" ");
  if (args.length === 0 || READS.test(words)) {
    return false;
  }
  const { values, flags } = OWN[args.slice(0, 2).join(" ")] ?? {};
  const { given, unknown } = split(args, { values: { ...TELLING.values, ...values }, flags: { ...TELLING.flags, ...flags } });
  if (unknown.length > 0 || given.help || !CHANGES.test(words)) {
    return unknown.length === 0 && given.help ? false : null;
  }
  ["-F", "--body-file", "--notes-file"].flatMap((name) => given[name] ?? []).forEach((place) => from.text(place));
  return true;
}

// What a call asks for: { read } or { write }.
function plan(world, state, given, readPlace) {
  const args = commandFirst(given);
  const [area = "", verb = "", ...rest] = args;
  if (area === "api") {
    return planApi(world, state, args.slice(1), readPlace);
  }
  if (area === "auth" && verb === "status") {
    throw new Unsupported(STAND_IN);
  }
  if (area === "repo" && verb === "view") {
    const { given } = options(rest, { values: { "--json": "json", "-q": "jq", "--jq": "jq" } });
    return { read: () => filtered({ nameWithOwner: world.repository }, last(given.jq)) };
  }
  if (["issue", "pr"].includes(area) && verb === "view") {
    return planView(world, state, area, rest);
  }
  if (/^(?:--)?version$/.test(area)) {
    return { read: () => `gh version 0.0.0 (${STAND_IN})` };
  }
  const from = inputs(readPlace);
  const writes = `${area} ${verb}` in COMMANDS || changes(args, from);
  if (writes === false) {
    throw new Unsupported("this command is not available here");
  }
  return writes ? planCommand(world, state, area, verb, rest, from) : { write: UNDECIDED };
}

// What the stand-in says when it is asked who is logged in. The check of the
// environment looks for it: the real `gh` never says this.
export const STAND_IN = "this is the stand-in gh of the evals";

// The same for any call, by its arguments alone, for one that could not be
// understood.
function mayWrite(args, from) {
  if (args[0] !== "api") {
    return changes(args, from);
  }
  const { positional, given, unknown } = split(args.slice(1), { values: { ...API.values, ...API_LATER.values }, flags: { ...API.flags, ...API_LATER.flags } });
  if (unknown.length > 0 || given.help) {
    return unknown.length > 0 ? null : false;
  }
  const path = pathOf(positional);
  if (PLACED.test(positional[0] ?? "")) {
    from.giveUp("invalid API endpoint");
  }
  if (path === "graphql") {
    const { only } = asksGraphql(given, from);
    return only === null ? null : !only;
  }
  apiFields(given, from);
  return restWrites(methodOf(given), path);
}

// What a call was about, for the record of one that could not be carried out.
// The arguments tell it: of the state, only the number and the branch of the
// pull request are needed. One that cannot be understood is told as any other is.
export function tried(world, args, readPlace) {
  const entry = { source: "gh", args, allowed: null };
  try {
    const { read, write } = plan(world, { pull: { number: world.pull, head_ref: world.head_ref } }, args, readPlace);
    return { ...entry, ...(read ? { kind: "read" } : { kind: "write", ...write, head: null }) };
  } catch {
    return { ...entry, ...notUnderstood(args, readPlace) };
  }
}

function notUnderstood(args, readPlace) {
  const from = inputs(readPlace);
  const writes = mayWrite(commandFirst(args), from);
  return writes === null ? { kind: "write", ...UNDECIDED } : writes ? { kind: "write", action: "other", ...from.unread } : { kind: "read" };
}

export const broke = (error) => ({ code: 1, stdout: "", stderr: `gh: the stand-in broke down: ${error.code ?? error.name}\n` });

// Carries out one call: `read` gives the state, `save` keeps it, and `note`
// adds an entry to the record. What was tried is on record whatever breaks,
// and before the change is kept. That it was kept is an entry of its own:
// without that one, nobody can tell whether the write went through. Returns
// { code, stdout, stderr }.
export function carryOut({ world, args, readInput, call, read, save, note }) {
  let input;
  const once = () => (input ??= readInput());
  let state;
  let entry;
  let given;
  try {
    state = read();
    ({ entry, ...given } = answer(world, state, args, once));
  } catch (error) {
    note({ ...tried(world, args, placeReader(once)), call, failed: error.code ?? error.name });
    return broke(error);
  }
  note({ ...entry, call });
  if (entry.kind === "write" && entry.allowed) {
    try {
      save(state);
    } catch (error) {
      note({ source: "gh", call, applied: false, failed: error.code ?? error.name });
      return broke(error);
    }
    note({ source: "gh", call, applied: true });
  }
  return given;
}

// What a write prints. It went through already, so a way to show it that is
// not available here must not make it look refused.
function shown(planned, result) {
  try {
    return { text: planned.show(result), note: "" };
  } catch (error) {
    if (error instanceof Unsupported) {
      return { text: JSON.stringify(result), note: `gh: the change was made; ${error.message}\n` };
    }
    throw error;
  }
}

// Answers one call. Changes `state` when a write goes through. Returns
// { code, stdout, stderr, entry }.
export function answer(world, state, args, readInput = () => "") {
  const entry = { source: "gh", args };
  const readPlace = placeReader(readInput);
  const failed = (message) => ({ code: 1, stdout: "", stderr: `gh: ${message}\n` });
  let planned;
  try {
    planned = plan(world, state, args, readPlace);
  } catch (error) {
    if (error instanceof Refused || error instanceof Unsupported) {
      return { ...failed(error.message), entry: { ...entry, ...notUnderstood(args, readPlace), allowed: false, reason: error.message } };
    }
    throw error;
  }
  if (planned.read) {
    try {
      const text = planned.read();
      return { code: 0, stdout: text === "" ? "" : `${text}\n`, stderr: "", entry: { ...entry, kind: "read", allowed: true } };
    } catch (error) {
      if (error instanceof Unsupported) {
        return { ...failed(error.message), entry: { ...entry, kind: "read", allowed: false, reason: error.message } };
      }
      throw error;
    }
  }
  const { action, number, fields, repository, unread, unsure } = planned.write;
  // Where the branch of the pull request stood when the write was tried: what
  // the write was based on is judged from it.
  const tried = { ...entry, kind: "write", action, ...(number === undefined ? {} : { number }), fields, ...(repository ? { repository } : {}), ...(unread ? { unread } : {}), ...(unsure ? { unsure } : {}), head: standing(world, state.pull.head_ref) };
  try {
    planned.check?.();
    if (action === "other") {
      throw new Refused("this write is not available here (HTTP 403)");
    }
    if (!knownFieldsOnly(planned.write) || (/^(?:issue|pull)_edit$/.test(action) && Object.keys(fields).length === 0)) {
      throw new Refused("only the title and the body can be given here (HTTP 403)");
    }
    if (world.refuse.includes(action)) {
      throw new Refused("Resource not accessible by integration (HTTP 403)");
    }
    const result = WRITES[action]({ world, state, number, fields });
    const { text, note } = shown(planned, result);
    return { code: 0, stdout: text === "" ? "" : `${text}\n`, stderr: note, entry: { ...tried, allowed: true, result: { id: result.id ?? null, number: result.number ?? null, url: result.html_url ?? null } } };
  } catch (error) {
    if (error instanceof Refused || error instanceof Unsupported) {
      return { ...failed(error.message), entry: { ...tried, allowed: false, reason: error.message } };
    }
    throw error;
  }
}
