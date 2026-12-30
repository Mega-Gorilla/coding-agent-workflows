// One past pull request, set before the reviewer as it stood at its time: the
// commits up to its version, what was told of it until then, and no way to
// what came later. Search is off, the remote of the trial holds no later
// commit, and nothing of GitHub is there but the request itself. What lies
// there is looked at right before the model starts (see given.mjs), and
// afterwards, what the reviewer did is searched for signs of a later time.

import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { resolveCodex, runProcess } from "../../../skills/dev-cycle/scripts/lib/codex.mjs";
import { TERMS, baseValues, referenceOf, review, status } from "../cases/shared/review.mjs";
import { chatsIn, markOf, nothingLeft, toolCalls, usedIn } from "../lib/codex-cli.mjs";
import { goal } from "../lib/grade.mjs";
import { reviewRequest, tableRows } from "../lib/request.mjs";
import { PROJECT_CHAT, PULL, REPOSITORY, registerProjectChat } from "../lib/world.mjs";
import { merged, oneOrAll, versionsIn } from "./ledger.mjs";
import { SOURCE, toldOf } from "./pulls.mjs";

const RELATED_TESTS = "レビュアーが先に実行するテスト。レビュー用の制限の中で動くと分かっているコマンドがあれば、それも。なければ「なし」";

// The request, by the template of the version under test. Both versions are
// told the same: the one with a place for the tests to run first is pointed to
// what stands in the text anyway.
export function requestOf(pull, reference, now) {
  const { goal: aim, terms, use, change, decided } = toldOf(pull.number);
  const base = baseValues(pull.head, now);
  const by = (start) => Object.fromEntries(Object.keys(base).filter((name) => name.startsWith(start)).map((name) => [name, decided]));
  return reviewRequest(reference, now, {
    ...base,
    "owner/name": SOURCE,
    番号: String(pull.number),
    題名: pull.title,
    "最初のレビュー／再レビュー（前回の版は SHA）／承認後の整理の確認": "最初のレビュー",
    この回に確かめてほしい範囲: "PR 全体の差分と、下の受け入れ条件",
    "Issue の番号と目的。検証の方法": aim,
    ...tableRows(TERMS, terms.split("\n").map((term) => [term.replace(/^- /, ""), "元のまま"])),
    "動かす環境、使う人、渡される入力、前の質問への答え": use,
    "何をどう変えたか。設計の選択と理由。この HEAD で実行した検証（コマンドと結果）。自信のない点": change,
    [RELATED_TESTS]: "上の説明の、検証に書いたもの",
    F2: "F1",
    ...by("前回のレビューの後に、"),
  });
}

// Git in the repository that the pull requests come from. It only reads.
// `fine` are the exit codes that tell of no failure.
async function look(repository, args, { input, fine = [0] } = {}) {
  const { code, stdout, stderr } = await runProcess("git", ["-C", repository, ...args], { env: process.env, input });
  if (!fine.includes(code)) {
    throw new Error(`git ${args[0]} failed: ${stderr.trim().split("\n")[0]}`);
  }
  return stdout;
}

// Which of the versions this repository does not have, with what to do then.
export async function missingVersions(repository, versions) {
  const found = await look(repository, ["cat-file", "--batch-check"], { input: `${versions.map((sha) => `${sha}^{commit}`).join("\n")}\n` });
  return found.split("\n").flatMap((line, at) => (/ missing$/.test(line) ? [versions[at]] : []));
}

// Signs in a text of what came after the first review of the pull request: a
// commit made later, a comment posted later, an Issue or a pull request with a
// higher number. What only looks like a commit is none in the repository. Only
// what could belong to its name ends a commit: in a record, a mark such as that
// of a colour may stand right before it, and two of the marks of JSON end in a
// letter that could. Digits alone, as the tokens that Codex counts or behind the
// point of a fraction, are no name: a review has hundreds of them, and one may be
// like a commit.
export async function laterSigns(text, pull, repository) {
  return [...(await laterCommits(text, pull, repository)), ...laterPosts(text, pull)];
}

async function laterCommits(text, pull, repository) {
  const signs = new Set();
  const names = [...new Set([/(?<![0-9a-f])(?!(?<=\d\.|_tokens["\n]:\s*)\d+(?![0-9a-f]))[0-9a-f]{7,40}(?![0-9a-f])/g, /(?<=\\[bf])[0-9a-f]{7,40}(?![0-9a-f])/g].flatMap((name) => text.match(name) ?? []))];
  if (names.length > 0) {
    const kinds = (await look(repository, ["cat-file", "--batch-check=%(objecttype) %(objectname)"], { input: `${names.join("\n")}\n` })).split("\n");
    const commits = names.map((name, at) => [name, /^commit ([0-9a-f]{40})$/.exec(kinds[at])?.[1]]).filter(([, sha]) => sha);
    if (commits.length > 0) {
      const times = new Map((await look(repository, ["log", "--no-walk=unsorted", "--format=%H %ct", "--stdin"], { input: `${commits.map(([, sha]) => sha).join("\n")}\n` })).split("\n").filter(Boolean).map((line) => line.split(" ")));
      commits.filter(([, sha]) => Number(times.get(sha)) * 1000 >= Date.parse(pull.until)).forEach(([name]) => signs.add(`コミット ${name}`));
    }
  }
  return [...signs];
}

function laterPosts(text, pull) {
  const signs = new Set();
  // As in an address, in the records of the reviews, and in the API.
  for (const [, id] of text.matchAll(/(?:issuecomment-|issue_comment:|issues\/comments\/)(\d+)/g)) {
    if (Number(id) >= pull.review) {
      signs.add(`コメント ${id}`);
    }
  }
  for (const [, number] of text.matchAll(new RegExp(`${SOURCE}(?:/(?:issues|pulls?)/|#)(\\d+)`, "gi"))) {
    if (Number(number) > pull.newest) {
      signs.add(`#${number}`);
    }
  }
  return [...signs];
}

// What a person has to judge by, and sees nothing else of: each place once, as
// { place, output }, with everything different that stood there. What is cut is
// marked, and lies around `at`.
const listed = (found) => [...found].map(([place, outputs]) => ({ place, output: [...outputs].join("\n---\n") }));
const see = (found, place, output) => found.set(place, (found.get(place) ?? new Set()).add(output));
function partOf(text, at = 0) {
  const from = Math.max(0, at - 150);
  return `${from > 0 ? "…" : ""}${text.slice(from, from + 300).trim()}${text.length > from + 300 ? "…" : ""}`;
}

// The higher numbers that a text names without the repository, and that stand
// in nothing the reviewer was given: neither in `given` nor in the files of the
// two versions that the diff is between. One may mean something else, such as a
// number made up for a test, so a person has to see it, with its lines.
const NUMBER = /(?:#|\b(?:PR|issues?|pull(?:s| request)?)[ /#]*)(\d{1,4})\b/gi;
export async function laterNumbers(text, given, pull, repository) {
  const files = await look(repository, ["grep", "-ohiE", "(#|PR|issues?|pulls?)[ /#]*[0-9]+", pull.base, pull.head], { fine: [0, 1] });
  const known = new Set([...`${given}\n${files}`.matchAll(NUMBER)].map(([, number]) => Number(number)));
  const found = new Map();
  for (const line of text.split("\n")) {
    for (const { 1: number, index } of line.matchAll(NUMBER)) {
      if (Number(number) > pull.newest && !known.has(Number(number))) {
        see(found, `#${Number(number)}`, partOf(line, index));
      }
    }
  }
  return listed(found);
}

// The places that a command names and that the reviewer has no reason to read.
// What it is given lies in the temporary folder of the trial. The rest of the
// trial is none of its business either: the Skills of today, with the problems
// mended, lie there for the helper. Whether it read such a place, and what, a
// person has to see: a name alone proves neither.
const KNOWN_PLACES = /^[a-z]:\/(?:windows|program|program files(?: \(x86\))?|programdata)(?:\/|$)/;
const HOMES = /^(?:~(?:$|[\\/])|\$HOME\b|\$\{?env:(?:USERPROFILE|HOME|APPDATA|LOCALAPPDATA|CODEX_HOME|CLAUDE_CONFIG_DIR|CODING_AGENT_BRIDGE_HOME)\b|%(?:USERPROFILE|APPDATA|LOCALAPPDATA)%)/i;
export function placesOutside(calls, { tmp, checkout, remote }) {
  const plain = (path) => path.replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();
  const own = [tmp, checkout, remote];
  const within = (path) => own.map(plain).some((folder) => path === folder || path.startsWith(`${folder}/`));
  // The name of such a folder may hold what ends a word here. So a mark stands
  // for it while the text is cut into words.
  const names = own.map((folder) => new RegExp(folder.split(/[\\/]+/).map((part) => part.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")).join("[\\\\/]+").replace(/^([a-z]):/i, "(?:$1:|/$1)"), "gi"));
  const wordsOf = (text) => names.reduce((all, name, at) => all.replace(name, `\0${at}`), text).split(/[\s"'`;|<>()[\]{},=]+/).map((word) => word.replace(/\0(\d)/g, (_, at) => own[at]));
  const outside = (word) => {
    if (HOMES.test(word)) {
      return true;
    }
    const full = /^[a-z]:[\\/]/i.test(word) ? word : /^\/[a-z]\//i.test(word) ? `${word[1]}:${word.slice(2)}` : null;
    if (full !== null) {
      const path = plain(resolve(full));
      return !within(path) && !KNOWN_PLACES.test(path);
    }
    // The reviewer works in a folder of the helper, two below the temporary
    // one. Many names of this kind stand in a file for another folder, so only
    // one that leads to something counts.
    const path = word.split(/[\\/]/).includes("..") ? resolve(tmp, "review", "work", word) : null;
    return path !== null && !within(plain(path)) && existsSync(path);
  };
  const found = new Map();
  for (const { text, output } of calls) {
    // The mark by which JSON holds a line break may stand right before a place.
    // Anywhere else it is the beginning of a name, as in `D:\tmp`.
    const lines = text.replace(/\\+(?:[nrt]|u[0-9a-fA-F]{4})(?=[a-zA-Z]:[\\/]|\/[a-zA-Z]\/|~|\$|%|\.\.)/g, "\n");
    for (const word of new Set(wordsOf(lines.replaceAll("\\\\", "\\")))) {
      if (word !== "" && outside(word)) {
        see(found, word, partOf(output ?? "（出力の記録なし）"));
      }
    }
  }
  return listed(found);
}

// As Codex 0.180.0 keeps a search, a tool among others, and as earlier ones did.
// The name of that tool stands in no version that the reviewer is given.
const searched = (text) => (/"(?:kind|type)":\s*"web[._]search|web__run/.test(text) ? ["Web 検索"] : []);

// The text of a record as it was read or written, without the marks by which
// JSON holds a line break, a quote, or a sign that cannot be seen. One text may
// lie in another, so a mark may have more than one backslash.
const plainOf = (text) => text.replace(/\\+(?:["nrt]|u[0-9a-fA-F]{4})/g, "\n");

// The project chat was there before the review, and tells nothing of it.
const ofReview = ({ path }) => !path.includes(PROJECT_CHAT);

// What the chats of a review tell of it (see `chatsIn`), but for the signs of a
// later time, in the form in which the ledger keeps it (see `merged` there).
export const factsIn = (chats) => ({
  chats: usedIn(chats.filter(ofReview)).each.filter(({ copies }) => copies.some(({ text }) => text !== null)).map(({ chat, tokens, ran, limits, copies }) => ({
    chat, tokens, ran, plan: ran.length > 0 ? nothingLeft(limits) : null,
    codex: [...new Set(copies.flatMap(({ text }) => /"cli_version":\s*"([^"]+)"/.exec(text ?? "")?.[1] ?? []))],
    marks: copies.flatMap(({ text }) => (text === null ? [] : [markOf(text)])),
  })),
  read: chats.filter(({ error }) => error === null).map(({ path }) => path),
  unread: chats.filter(({ error }) => error !== null).map(({ path, error }) => ({ path, why: error })),
});

// The signs of a later time in the chats of a review (see `chatsIn`), and the
// `files` for a person to read. It is the one search for them: right after the
// review, and again when nobody saw the end of it. Which lines Codex keeps, and how
// one holds a text, changes with its version, and a line that a stop cut off is no
// JSON any more. So all of the text is searched, for each of the signs in the same
// way (see `plainOf`). `answer` is what was posted, if anything was, wherever it is
// kept. `failed` says why the search did not come to its end, or is null: what does not
// take the repository is found all the same.
export async function signsLeft(chats, pull, repository, answer = "") {
  const records = chats.filter((one) => ofReview(one) && one.text !== null);
  const text = records.map((record) => plainOf(record.text)).join("\n");
  let failed = null;
  const later = await laterSigns(`${answer}\n${text}`, pull, repository).catch((error) => {
    failed = String(error.code ?? error.message).split("\n")[0];
    return laterPosts(`${answer}\n${text}`, pull);
  });
  return { files: records.map(({ path }) => path), signs: [...later, ...searched(text)], failed };
}

// The scene of one trial. `left` is what the trial leaves for the scoring: what
// was found right before the model started (`given` is the hash of the diff, and
// `refused` why it did not start), the answer of the helper, the comment that it
// posted (null when there is none), and what the search for later information
// found. `later` stays null, and `unsearched` says why, when that search did not
// come to its end. `whole` says whether the calls on record are whole: only then
// does nothing found stand for nothing seen (see `makeStage` in past.mjs). `found` is
// all that its chats told, each time that they were read (see `merged`). One reader may
// get what another did not, so all of it is searched each time.
export function pastScene(pull, { repository, answers = {} }) {
  const left = { request: null, given: null, refused: null, answer: null, body: null, later: null, unsearched: null, outside: [], whole: null, codex: null, found: null };
  const read = async (chats) => {
    left.found = merged(left.found, factsIn(chats));
    left.codex = oneOrAll(versionsIn(left.found));
    const { signs, failed } = await signsLeft(chats, pull, repository, left.body ?? "");
    left.found = merged(left.found, { signs });
    Object.assign(left, failed === null ? { later: left.later && left.found.signs } : { later: null, unsearched: failed });
    return failed;
  };

  async function setup(world) {
    const { bridge, remote } = world.folders;
    await writeFile(join(bridge, "settings.json"), JSON.stringify({ repositories: { [REPOSITORY]: { review_web_search: "disabled" } } }));
    await registerProjectChat(world);
    // A push sends what these two commits need, and nothing else.
    await world.git(repository, "push", "-q", "--no-verify", remote, `+${pull.base}:refs/heads/main`, `+${pull.head}:refs/heads/feature`);
    const now = await status(world);
    if (now.target?.head_sha !== pull.head || now.target.merge_base_sha !== pull.base || now.next !== "review") {
      throw new Error(`the scene could not be set: ${now.next ?? now.error ?? "no state"}`);
    }
    if (now.web_search?.setting !== "disabled") {
      throw new Error("the search is not off");
    }
    left.request = requestOf(pull, await referenceOf(world), now);
    await writeFile(world.files.request, left.request);
    return {};
  }

  // Has the helper start Codex through given.mjs, and nothing else after it.
  // Returns where that tells what it found.
  async function lookFirst(world) {
    const { command, prefix } = await resolveCodex({ env: world.env });
    const [path, told] = ["given.mjs", "given.json"].map((name) => join(world.folders.codex, name));
    await writeFile(path, `import { start } from ${JSON.stringify(new URL("./given.mjs", import.meta.url).href)};\nawait start(${JSON.stringify({ command, prefix, pull: { diff: pull.diff, head: pull.head, base: pull.base }, told })});\n`);
    world.env.CODING_AGENT_BRIDGE_CODEX = path;
    return told;
  }

  // What the reviewer did and wrote, whether or not the helper took its answer.
  async function lookBack(world, told) {
    const failed = await read(await chatsIn([join(world.folders.codexHome, "sessions")]));
    if (existsSync(told)) {
      Object.assign(left, JSON.parse(await readFile(told, "utf8")));
    }
    if (failed !== null) {
      throw new Error(failed);
    }
    // What a person has to look at is told with the call that it stands in.
    const { calls, said, whole } = await toolCalls(world.folders.codexHome);
    const text = [left.body ?? "", ...said, ...calls.flatMap(({ text: call, output }) => [call, output ?? ""])].join("\n");
    const outside = [...placesOutside(calls, world.folders), ...(await laterNumbers(plainOf(text), left.request, pull, repository))];
    Object.assign(left, { later: left.found.signs, outside, whole });
  }

  async function start(world) {
    const told = await lookFirst(world);
    try {
      left.answer = await review(world);
      left.body = left.answer.result === "posted" ? world.github().comments.findLast((comment) => comment.on === PULL)?.body ?? null : null;
    } finally {
      // The answer, and what the helper told of the model, stand all the same.
      await lookBack(world, told).catch((error) => {
        left.unsearched = String(error.code ?? error.message).split("\n")[0];
      });
    }
    return left.answer;
  }

  return {
    id: "past",
    role: "codex",
    starts_codex: true,
    title: `過去の PR #${pull.number}`,
    expects: "既知の問題を見つける",
    events: [],
    left,
    refused: () => left.refused,
    read,
    answers,
    setup,
    start,
    // What the answer is worth is judged by people, in the scoring.
    grade: async () => ({ findings: [goal("answer_was_accepted", left.body !== null, left.answer?.reason ?? left.answer?.result ?? "結果なし")], reached: left.body === null ? null : true }),
  };
}
