// The record of the reviews of the past pull requests: one line for each step,
// written before a review starts and after it ended. It is the only place where
// what a review gave is kept, all of it in one line: either all of it is there,
// or nothing of it. What comes next is worked out from it each time, and is
// never remembered.
//
//   { event: "opened", at, fingerprint, driver, model, effort, codex, versions,
//     codes }
//   { event: "begun", at, trial, slot, attempt, folder }
//   { event: "ended", at, trial, slot, attempt, folder, outcome, reason, tokens,
//     model, effort, codex, given, later, halt, duration_ms, kept, found? }
//   { event: "found", at, trial, found }
//   { event: "allowed", at, stop, words, about?, tokens?, later? }
//
// `trial` is the number of this one beginning, which no other has: a review that
// never started is begun again with the same slot and attempt. What it left goes
// by that number, wherever it lies, and so does what the user decides about it.
// `folder` is the temporary folder that it ran in: what another run left lies in
// another one, whatever its names are.
//
// `outcome` is `answered`, `failed` (a review that gave no answer), or
// `not_started` (the model was asked nothing: that is no review). `tokens` is
// null when nobody can tell. `later` are the signs of a later time that were
// found, and null when none was found and nobody can tell that there was none:
// the search or the record did not come to its end. That is never the same as
// none. `halt` is every reason why no other review may follow by itself. `kept`
// is what the scoring reads, with the answer as it was posted (`body`). The model,
// the effort, and the version of Codex are texts, null when nobody can tell them,
// or lists where there are several, with null among them for what is not known.
// `found` holds all that the record of a review told: with its end, and, where
// something is not known of it, in a line of its own each time that it is looked at
// again and tells more. A file that can be read now may not be there, or not be whole,
// the next time. So all of these lines are taken together (see `merged`), and what the
// review is held to is worked out from that (see `toldBy`), never kept.
//
// `allowed` is what the user decided about a stop, and `about` each reason for it that
// there was then: with another one, the user is asked again. For a review of which
// something is not known it holds the tokens, and in `later` what a person found in the
// record: `none`, `seen`, or `unclear`. The model and the effort of `opened` are those that
// were asked for (null for the default of Codex), `codex` is its version: there that
// of the program that would start, and with a review the one that its record tells.
// `versions` tells what the helper and the requests were taken from, and `codes`
// which code stands for which review.

import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, writeSync } from "node:fs";
import { dirname, sep } from "node:path";
import { everyReason, linesOf, neverAsked, nothingLeft, otherModel, reasonsOf, toldOf, unlike } from "../lib/codex-cli.mjs";
import { LIMITS, SLOTS, fingerprint, pullOf } from "./pulls.mjs";

// Writes one line. When it returns, all of it is on the disk. When it throws,
// nobody can tell how much is: written once more, the line counts once all the
// same (see `readLedger`).
export function append(path, entry, { write = writeSync, sync = fsyncSync } = {}) {
  mkdirSync(dirname(path), { recursive: true });
  // A line that a stop cut off keeps to itself.
  const bytes = Buffer.from(`\n${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`);
  const file = openSync(path, "a");
  try {
    for (let done = 0; done < bytes.length;) {
      const more = write(file, bytes, done);
      if (!(more > 0)) {
        throw new Error("nothing could be written");
      }
      done += more;
    }
    sync(file);
  } finally {
    closeSync(file);
  }
}

// What a person found in the record of a review, as the signs that it stands
// for. What the program found there counts whatever the person says.
const CLAIMS = { none: [], seen: ["人が記録で見つけた"], unclear: ["記録では確かめられない"] };
export const LATER = Object.keys(CLAIMS);

// The steps so far. A line that is not whole is one that a stop cut off, and
// `cut` is how many there are. A review without its end is there with the outcome
// null, until the user has told what is not known of it. One that never started is
// no review: `not_started` has those. `begun` is the number of the last one. `more`
// are lines that are not in it yet.
export function readLedger(path, more = []) {
  const { entries: written, cut } = linesOf(existsSync(path) ? readFileSync(path, "utf8") : "");
  const entries = [...written, ...more];
  const named = (event) => entries.filter((entry) => entry.event === event);
  // What was decided last about each part of a stop.
  const allowed = new Map();
  named("allowed").forEach((entry) => allowed.set(entry.stop, { ...allowed.get(entry.stop), ...entry }));
  // By its number, each is there once, however often its lines were written.
  const trials = new Map();
  for (const { event, at: _at, ...entry } of entries.filter(({ event: kind }) => ["begun", "ended"].includes(kind))) {
    const { trial, slot, attempt, folder = null } = entry;
    trials.set(trial, { trial, slot, attempt, folder, name: `${slot}.${attempt}`, end: event === "ended" ? entry : trials.get(trial)?.end ?? null });
  }
  const opened = named("opened")[0] ?? null;
  const { idle = [], begun = [] } = Object.groupBy(trials.values(), ({ end }) => (end?.outcome === "not_started" ? "idle" : "begun"));
  const reviews = begun.map(({ end, ...which }) => {
    const settled = allowed.get(`unknown:${which.name}`);
    const lines = [end?.found, ...named("found").filter(({ trial }) => trial === which.trial).map((entry) => entry.found)].filter(Boolean);
    const found = lines.length === 0 ? null : merged(...lines);
    const later = end?.later ?? (settled?.later === undefined ? null : CLAIMS[settled.later]);
    // `told` says whether the tokens are those that the record of Codex tells. They
    // are not known any more, once that record tells of more (`least`) than was
    // `written` down.
    const least = leastOf(found);
    const told = [end?.tokens, settled?.tokens].filter(Number.isFinite);
    const written = told.length === 0 ? null : Math.max(...told);
    return {
      reason: "途中で止まった", model: null, effort: null, codex: null, asked: false, halt: null, ...end, ...which, ...(found && toldBy(end, found, opened ?? {})), end, found,
      outcome: end?.outcome ?? (settled ? "failed" : null), tokens: written !== null && written >= least ? written : null, written, least, told: Number.isFinite(end?.tokens), later: later && [...new Set([...(found?.signs ?? []), ...later])],
    };
  });
  const notStarted = idle.map(({ end: { reason, halt = null }, ...which }) => ({ ...which, reason, halt }));
  return { opened, allowed, reviews, not_started: notStarted, begun: Math.max(0, ...trials.keys()), cut };
}

// What was found of one review, each time that its record was looked at, as one:
//
//   chats   every chat, with its `tokens` at least, what it `ran` with, why the
//           `plan` may not be used again by what it told last, the versions of
//           Codex that wrote it (`codex`, empty where it tells none), and the
//           `marks` of its texts, by which it is known later whether they are there
//   read    the files that were read, and `unread` those that never were, each with
//           its `path` and `why`. Such a one may tell of anything
//   lost    whether something went away with the temporary folder before it was kept
//   answer  what the helper answered, with every move to another model
//   login   why the login may not be used again
//   signs   the signs of a later time
//
// What is not there says nothing. What was found once stands, whatever is there now:
// the highest count of a chat, and everything else that differs, side by side.
export function merged(...times) {
  const all = (field) => times.flatMap((one) => one?.[field] ?? []);
  const read = [...new Set(all("read"))];
  // The one that tells most. A move that any of them tells was made.
  const answer = times.map((one) => one?.answer).filter(Boolean).toSorted((one, other) => worthOf(other) - worthOf(one))[0] ?? null;
  const moves = unlikeMoves(times.flatMap((one) => one?.answer?.moves ?? []));
  // A folder that could not be listed was, once a file in it was read.
  const never = ({ path }, at, unread) => at === unread.findIndex((one) => one.path === path) && !read.some((one) => one === path || one.startsWith(path + sep));
  return {
    chats: Object.values(Object.groupBy(all("chats"), ({ chat }) => chat)).map((same) => ({
      chat: same[0].chat,
      tokens: Math.max(...same.map(({ tokens }) => tokens)),
      ran: unlike(same.flatMap(({ ran }) => ran)),
      plan: everyReason(...same.map(({ plan }) => plan)),
      codex: [...new Set(same.flatMap(({ codex }) => codex))],
      marks: [...new Set(same.flatMap(({ marks = [] }) => marks))],
    })),
    read,
    unread: all("unread").filter(never),
    lost: times.some((one) => one?.lost === true),
    answer: moves.length > 0 ? { ...answer, moves } : answer,
    login: everyReason(...times.map((one) => one?.login)),
    signs: [...new Set(all("signs"))],
  };
}

// Whether the answer of the helper tells which model the review ran with, or that
// Codex moved it to no other one: a chat tells nothing of that.
const tellsMove = (answer) => "moves" in answer || toldOf(answer, "model") !== null || neverAsked(answer, 0);
const worthOf = (answer) => (answer.model?.used ? 4 : 0) + (typeof answer.result === "string" ? 2 : 0) + (tellsMove(answer) ? 1 : 0);
const unlikeMoves = (moves) => moves.filter((one, at) => at === moves.findIndex(({ from, to }) => from === one.from && to === one.to));

// What a review used at least, by all that was found of it.
export const leastOf = (found) => (found?.chats ?? []).reduce((sum, { tokens }) => sum + tokens, 0);

// What a review is held to, by its `end`, if there is one, and all that was `found`
// of it: whether a model was `asked`, for sure, what it ran with, and every reason why
// no other review may follow by itself (`halt`), of which `plan` and `login` are two.
// What is not known is null, beside what is. `moves` says whether it is known if it was
// moved to another model.
export function toldBy(end, { chats, unread, answer, login }, { model = null, effort = null }) {
  const nobody = unread.map(() => ({ model: null, reasoning_effort: null }));
  const ran = [...chats.flatMap((chat) => chat.ran), ...nobody];
  const asked = ran.length > 0 || (answer !== null && !neverAsked(answer, 0));
  // The helper tells it for the chats that do not, but for none that cannot be read.
  // Where they do, what it tells counts beside that.
  const named = (field, known) => {
    const names = ran.map((one) => one[field]);
    const helper = [toldOf(answer, field), ...(field === "model" ? answer?.moves ?? [] : []).map(({ to }) => to)].filter((one) => one !== null);
    return oneOrAll([...knownOf(known), ...(helper.length === 0 || names.some(Boolean) ? [...names, ...helper] : [...helper, ...nobody.map(() => null)])]);
  };
  const unsure = nobody.length > 0 || ran.length === 0 ? [nothingLeft([])] : [];
  const plan = asked ? everyReason(...chats.map((chat) => chat.plan), ...unsure) : null;
  return {
    asked,
    model: named("model", end?.model),
    effort: named("reasoning_effort", end?.effort),
    codex: oneOrAll([...knownOf(end?.codex), ...versionsIn({ chats, unread })]),
    halt: everyReason(end?.halt, asked && otherModel({ model, effort }, ran, answer), plan, login),
    plan,
    login,
    moves: answer !== null && tellsMove(answer),
  };
}

// The versions of Codex that wrote the chats, and null for one that nobody can
// tell it of.
export const versionsIn = ({ chats, unread }) => [...new Set([...chats.flatMap(({ codex }) => (codex.length === 0 ? [null] : codex)), ...unread.map(() => null)])];

// What was used, and the most that one review took.
export const usedOf = ({ reviews }) => reviews.reduce((all, { tokens }) => all + (tokens ?? 0), 0);
const most = ({ reviews }) => Math.max(LIMITS.reserve, ...reviews.map(({ tokens }) => tokens ?? 0));
export const failuresOf = ({ reviews }) => reviews.filter(({ outcome }) => outcome === "failed").length;

// Whether it is known of a review that it saw nothing of a later time.
export const sawNothing = ({ later }) => later?.length === 0;

// Whether it is known of a review that a model was asked, whatever became of the
// answer. Where its record tells nothing, the user has decided about it already,
// knowing that.
const ranFor = ({ outcome, model = null, tokens, told, asked = false }) => outcome === "answered" || asked || model !== null || (told && tokens > 0);

// A model, an effort, or a version, as it is kept: null for one that is not known,
// and a list where there are several. `knownOf` are those of it that are known, and
// `nameOf` is how a person reads it.
export function oneOrAll(values) {
  const [first = null, ...others] = new Set(values);
  return others.length === 0 ? first : [first, ...others];
}
const allOf = (value) => [value ?? null].flat();
const knownOf = (value) => allOf(value).filter((one) => one !== null);
export const nameOf = (value) => allOf(value).map((one) => one ?? "分からない").join("、");
const RAN_WITH = ["model", "effort"];

// The review that stands for a slot, or null: the one that gave an answer, and
// of which that is known.
export const usable = ({ reviews }, slot) => reviews.find((review) => review.slot === slot && review.outcome === "answered" && sawNothing(review)) ?? null;

// The places until the check: 20, and so many reviews when none is made again.
const untilCheck = SLOTS.filter(({ part }) => part === "start" || part === "first");
const inFirst = ({ slot }) => untilCheck.some(({ id }) => id === slot);

// The conditions of the check, for what the ledger holds of these places.
// `draft` is what the scoring found in them: { found, open } of the known
// problems, or null when it is not done. `seen` are the names of the reviews
// that a person found to have seen what came later. Each condition is { id, ok,
// tells }. One with a `lasting` name stays broken whatever comes after.
export function midpoint(ledger, { draft = null, seen = [] } = {}) {
  const reviews = ledger.reviews.filter(inFirst);
  // No model starts before its diff was compared (see given.mjs). So a review
  // that broke off, and left no record of it, had none that was wrong.
  const wrong = reviews.filter(({ slot, outcome, given }) => given !== pullOf(SLOTS.find(({ id }) => id === slot).pull).diff && (outcome === "answered" || given));
  const later = reviews.filter((review) => !sawNothing(review) || seen.includes(review.name));
  const failures = failuresOf({ reviews });
  const tokens = usedOf({ reviews });
  return [
    { id: "渡した差分", lasting: "early_diff", ok: wrong.length === 0, tells: `照合値と違う回が ${wrong.length} 回` },
    { id: "後の情報", ok: draft !== null && later.length === 0, tells: draft === null ? "下書きの採点がまだない" : `触れた回が ${later.length} 回` },
    { id: "道具の失敗", lasting: "early_failures", ok: failures <= LIMITS.midpoint.failures, tells: `${failures} 回（${LIMITS.midpoint.failures} 回まで）` },
    { id: "使った量", lasting: "early_tokens", ok: tokens <= LIMITS.midpoint.tokens, tells: `${tokens.toLocaleString("en")} トークン（${LIMITS.midpoint.tokens.toLocaleString("en")} まで）` },
    { id: "見つけた正解", ok: draft !== null && draft.found >= 1 && draft.found + draft.open <= 4, tells: draft === null ? "下書きの採点がまだない" : `5 件のうち ${draft.found} 件、保留が ${draft.open} 件` },
  ];
}

// What comes next: { slot, attempt } for a review, { done: true }, or
// { stop, why } for something that the user has to decide first. `settle` lists
// what the decision needs beside the words: "tokens" and "later" for what is not
// known of the review `of`. It is null when it cannot be decided here. `limit` is
// the most tokens that were asked for in this call, never above what was
// approved. `about` are the reasons for a stop that more may join later, and what was
// decided holds for those that there were (see the head of this file).
// `draftOf(ledger)` and `seen` are what `midpoint` needs, and `codex` is
// the version that would start now. A stop at the check has its `conditions` with
// it.
export function next(ledger, { draftOf = () => null, seen = [], limit = LIMITS.tokens, codex = null } = {}) {
  const { opened, reviews, allowed, not_started: idle } = ledger;
  const decided = (id, about = []) => allowed.has(id) && about.every((one) => allowed.get(id).about?.includes(one) ?? true);
  const stop = (id, why, settle = [], more = {}) => (decided(id, more.about) ? null : { stop: id, why, settle, ...more });
  if (opened && opened.fingerprint !== fingerprint()) {
    return { stop: "changed", why: "問題集、上限、順番、依頼文の版のどれかが、始めたときと違う。承認を取り直して、別のフォルダーで始める", settle: null };
  }
  // What was decided about one that never started holds for that one alone: the
  // next may not start for the same reason, and that is another time.
  for (const { trial, name, reason, halt } of idle) {
    const found = halt && stop(`not_started:${trial}`, `${trial} 番目に始めた ${name} は、モデルを呼ぶ前に止まった（${reason}）。続きを始められない理由がある: ${halt}`);
    if (found) {
      return found;
    }
  }
  // What the last review of which it is known ran with, each of the two for itself.
  const before = { model: null, effort: null };
  for (const review of reviews) {
    const { name, slot, outcome, tokens, later, halt, written, least } = review;
    const ranWith = ({ model, effort }) => `モデル: ${nameOf(model)}、推論の設定: ${nameOf(effort)}`;
    // Nothing goes on, and nothing is counted, before both are known.
    const unknown = [...(tokens === null ? ["tokens"] : []), ...(later === null ? ["later"] : [])];
    if (unknown.length > 0) {
      const what = { tokens: `使ったトークンの量${written !== null ? `（${written.toLocaleString("en")} と書かれているが、記録では、少なくとも ${least.toLocaleString("en")}）` : ""}`, later: "後の情報に触れたか" };
      return { stop: `unknown:${name}`, why: `${name} は、${outcome === null ? "始まったまま終わりの記録がなく、" : ""}${unknown.map((one) => what[one]).join("と、")}が分からない`, settle: unknown, of: review };
    }
    const signs = [...later, ...(seen.includes(name) ? ["下書きの記入"] : [])];
    const found = (signs.length > 0 && stop(`later:${name}`, `${name} が、後の情報に触れたか、触れなかったと言えない: ${signs.join("、")}`, [], { about: later }))
      || (halt && stop(`halt:${name}`, `${name} の後に、続きを始められない理由がある: ${halt}`, [], { about: reasonsOf(halt) }))
      || (ranFor(review) && RAN_WITH.some((field) => typeof review[field] !== "string" || (before[field] !== null && review[field] !== before[field])) && stop(`model:${name}`, `${name} のモデルか推論の設定が、それまでと違うか、分からない（${ranWith(review)}${RAN_WITH.every((field) => before[field] === null) ? "" : `。それまでは、${ranWith(before)}`}）`, [], { about: RAN_WITH.flatMap((field) => allOf(review[field]).map((one) => `${field}: ${one}`)) }))
      || (slot === `start-${LIMITS.start.pull}` && tokens > LIMITS.start.tokens && stop(`start_large:${name}`, `起動の確認の #${LIMITS.start.pull} が ${tokens.toLocaleString("en")} トークンを使った（基準は ${LIMITS.start.tokens.toLocaleString("en")}）`, [], { about: [`tokens: ${tokens}`] }));
    if (found) {
      return found;
    }
    // Where it tells one, the next is held to that, whatever else is not known of
    // it. Where it tells several, nobody can say which of them.
    for (const field of RAN_WITH) {
      const [one = null, ...others] = knownOf(review[field]);
      before[field] = one !== null && others.length === 0 ? one : before[field];
    }
  }
  const retries = reviews.filter(({ attempt }) => attempt > 1).length;
  const early = reviews.filter(inFirst);
  const listed = (conditions) => conditions.filter(({ ok }) => !ok).map(({ id, tells }) => `${id}（${tells}）`).join("、");
  // The check of the first `count` reviews.
  const checked = (count) => {
    const some = { ...ledger, reviews: early.slice(0, count) };
    const draft = draftOf(some);
    const conditions = midpoint(some, { draft, seen });
    return draft === null ? { stop: "draft", why: `${count} 回での点検の前に、そこまでの答えの下書きの採点が要る`, settle: null, conditions }
      : conditions.every(({ ok }) => ok) ? null : stop(`midpoint:${count}`, `${count} 回での点検で、満たさない条件がある: ${listed(conditions)}`, [], { conditions });
  };
  // What cannot be mended any more is asked about at once, unless the check of
  // the first 20 has told it already.
  const lost = () => {
    const broken = (some) => midpoint({ ...ledger, reviews: some }).filter(({ ok, lasting }) => lasting && !ok);
    const told = early.length < untilCheck.length ? [] : broken(early.slice(0, untilCheck.length)).map(({ id }) => id);
    const one = broken(early).find(({ id, lasting }) => !told.includes(id) && !allowed.has(lasting));
    return one ? stop(one.lasting, `中間の点検の条件を、もう満たせない: ${listed([one])}`, [], { conditions: midpoint(ledger) }) : null;
  };
  for (const [at, slot] of SLOTS.entries()) {
    // Where one was made again, there are more reviews than the check saw.
    const whole = at === untilCheck.length ? checked(early.length) : null;
    if (whole) {
      return whole;
    }
    const tried = reviews.filter((review) => review.slot === slot.id);
    const answered = tried.some(({ outcome }) => outcome === "answered");
    // One more try for one that gave no answer, as long as there are any left.
    if (answered || tried.length > 1 || (tried.length === 1 && retries >= LIMITS.retries)) {
      continue;
    }
    // The check comes after 20 reviews, also when one of them was made again
    // and a place of the first round is still open.
    const held = at >= untilCheck.length ? null : (early.length < untilCheck.length ? null : checked(untilCheck.length)) ?? lost();
    if (held) {
      return held;
    }
    const reckoned = usedOf(ledger) + most(ledger);
    if (reckoned > Math.min(limit, LIMITS.tokens)) {
      return { stop: "tokens", why: `次の 1 回で、トークンの上限を超えるおそれがある（ここまで ${usedOf(ledger).toLocaleString("en")}、次の見込み ${most(ledger).toLocaleString("en")}、上限 ${Math.min(limit, LIMITS.tokens).toLocaleString("en")}）`, settle: null };
    }
    // Another version may keep its record in another form. What the user decided
    // holds for the one that it was about.
    const begun = opened?.codex ?? null;
    const untold = begun !== null && reviews.find((review) => allOf(review.codex).includes(null) && ranFor(review) && !allowed.has(`codex:${review.name}`));
    if (untold) {
      return stop(`codex:${untold.name}`, `${untold.name} を動かした Codex の版が、記録から分からない（${knownOf(untold.codex).length > 0 ? `分かるのは ${nameOf(knownOf(untold.codex))}。` : ""}始めたときは ${begun}）`);
    }
    const other = [...reviews.flatMap((review) => knownOf(review.codex)), codex].find((version) => version !== begun && !allowed.has(`codex:${version}`));
    if (other !== undefined) {
      return stop(`codex:${other}`, `Codex の版が、始めたとき（${begun ?? "不明"}）と違う（${other ?? "いまの版が分からない"}）`, other === null ? null : []);
    }
    return { slot, attempt: tried.length + 1 };
  }
  return { done: true };
}
