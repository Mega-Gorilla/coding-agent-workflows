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
//     least, model, effort, codex, given, later, unsearched, halt, unsaved,
//     duration_ms, kept }
//   { event: "read", at, trial, saw_later }
//   { event: "allowed", at, stop, words, about? }
//
// `trial` is the number of this one beginning, which no other has: a review that
// never started is begun again with the same slot and attempt. What it left goes
// by that number, wherever it lies, and so does what the user decides about it.
// `folder` is the temporary folder that it ran in.
//
// `outcome` is `answered`, `failed` (a review that gave no answer), or
// `not_started` (the model was asked nothing: that is no review). `tokens` is
// null when nobody can tell, and `least` is what its record tells in any case.
// `later` are the signs of a later time that were found. `unsearched` says why there
// may be others: the record, or the search, did not come to its end. It is null
// where all of it was searched, and only then does nothing found stand for nothing
// seen. `halt` is every reason why no other review may follow by itself. `unsaved`
// says why the record that all of this was judged by could not be kept, or is null.
// `kept` is what the scoring reads, with the answer as it was posted (`body`). The
// model, the effort, and the version of Codex are texts, null when nobody can tell
// them, or lists where there are several, with null among them for what is not known.
//
// All of that is found out once, right after the review. Where some of it is not
// known, or there is no such line, the review is closed (see `lacksOf`): nothing
// comes after it, whatever anybody finds or says later. A line `read` is there for one
// that a person looked at and found to have seen what came later (`saw_later` is true),
// or could not tell ("unclear"), which closes it as well.
//
// `allowed` is what the user decided about a stop, and `about` what they were shown,
// for one that stands for more than its name tells. The model and the effort of
// `opened` are those that were asked for (null for the default of Codex), `codex` is
// its version: there that of the program that would start, and with a review the one
// that its record tells. `versions` tells what the helper and the requests were taken
// from, and `codes` which code stands for which review.

import { createHash } from "node:crypto";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import { linesOf } from "../lib/codex-cli.mjs";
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

// The lines that are there. One that is not whole is one that a stop cut off, and
// `cut` is how many of these there are.
export const writtenIn = (path) => linesOf(existsSync(path) ? readFileSync(path, "utf8") : "");
export const readLedger = (path) => ledgerOf(writtenIn(path));

// The steps so far, from these lines and from `more`, which are not there yet. A
// review without its end is there with the outcome null. One that never started is no
// review: `not_started` has those. `begun` is the number of the last one.
export function ledgerOf({ entries: written, cut }, more = []) {
  const entries = [...written, ...more];
  const named = (event) => entries.filter((entry) => entry.event === event);
  // By its number, each is there once, however often its lines were written.
  const trials = new Map();
  for (const { event, at: _at, ...entry } of entries.filter(({ event: kind }) => ["begun", "ended"].includes(kind))) {
    const { trial, slot, attempt, folder = null } = entry;
    trials.set(trial, { trial, slot, attempt, folder, name: `${slot}.${attempt}`, end: event === "ended" ? entry : trials.get(trial)?.end ?? null });
  }
  const { idle = [], begun = [] } = Object.groupBy(trials.values(), ({ end }) => (end?.outcome === "not_started" ? "idle" : "begun"));
  const nothing = { outcome: null, reason: null, tokens: null, least: 0, model: null, effort: null, codex: null, later: [], unsearched: "記録を読めていない", halt: null, unsaved: null };
  return {
    opened: named("opened")[0] ?? null,
    allowed: new Map(named("allowed").map((entry) => [entry.stop, entry])),
    reviews: begun.map(({ end, ...which }) => ({ ...nothing, ...end, ...which, read: named("read").find(({ trial }) => trial === which.trial)?.saw_later ?? null })),
    not_started: idle.map(({ end: { reason, halt = null }, ...which }) => ({ ...which, reason, halt })),
    begun: Math.max(0, ...trials.keys()),
    cut,
  };
}

// What is not known of a review, or was not kept, in words. With any of it, the
// review is closed: nobody can say any more what was used, by what, and whether the
// answer may count, so nothing goes on from there. A review that ran with several
// models, or without anything left of the plan, is none of these: where all of it is
// known, the user decides. `opened` has no version of Codex where no model runs.
export function lacksOf({ outcome, tokens, least, model, effort, codex, unsearched, unsaved, read = null }, opened) {
  const unknown = (value) => allOf(value).includes(null);
  const lacks = [
    [outcome === null, "終わりの記録がない"],
    [tokens === null, "使ったトークンの量が分からない"],
    [tokens !== null && tokens < least, "使ったトークンの量が、記録から分かる量より少なく書かれている"],
    [unknown(model), "モデルに、分からないところがある"],
    [unknown(effort), "推論の設定に、分からないところがある"],
    [unknown(codex) && (opened?.codex ?? null) !== null, "Codex の版に、分からないところがある"],
    [unsearched !== null, `後の情報に触れたかを、最後までは確かめられない（${unsearched}）`],
    [unsaved !== null, `判断に使う記録を、保存先に写せなかった（${unsaved}）`],
    [read === "unclear", "記録を人が読んでも、後の情報に触れたかを決められなかった"],
  ];
  return outcome === "not_started" ? [] : lacks.filter(([is]) => is).map(([, what]) => what);
}

// What was used, as far as it is known for sure, at least with all that the records
// tell, and the most that one review took.
const isSure = ({ tokens, least = 0 }) => tokens !== null && tokens >= least;
export const usedOf = ({ reviews }) => reviews.filter(isSure).reduce((all, { tokens }) => all + tokens, 0);
export const leastOf = ({ tokens, least = 0 }) => Math.max(tokens ?? 0, least);
const most = ({ reviews }) => Math.max(LIMITS.reserve, ...reviews.map(leastOf));
export const failuresOf = ({ reviews }) => reviews.filter(({ outcome }) => outcome === "failed").length;

// Whether it is known of a review that it saw nothing of a later time.
export const sawNothing = ({ later, unsearched }) => later.length === 0 && unsearched === null;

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
  // Which ones they are belongs to what the user decides about.
  const named = (some) => `${some.length} 回${some.length === 0 ? "" : `（${some.map(({ name }) => name).join("、")}）`}`;
  return [
    { id: "渡した差分", lasting: "early_diff", ok: wrong.length === 0, tells: `照合値と違う回が ${named(wrong)}` },
    { id: "後の情報", ok: draft !== null && later.length === 0, tells: draft === null ? "下書きの採点がまだない" : `触れた回が ${named(later)}` },
    { id: "道具の失敗", lasting: "early_failures", ok: failures <= LIMITS.midpoint.failures, tells: `${failures} 回（${LIMITS.midpoint.failures} 回まで）` },
    { id: "使った量", lasting: "early_tokens", ok: tokens <= LIMITS.midpoint.tokens, tells: `${tokens.toLocaleString("en")} トークン（${LIMITS.midpoint.tokens.toLocaleString("en")} まで）` },
    { id: "見つけた正解", ok: draft !== null && draft.found >= 1 && draft.found + draft.open <= 4, tells: draft === null ? "下書きの採点がまだない" : `5 件のうち ${draft.found} 件、保留が ${draft.open} 件` },
  ];
}

// Every stop that these reviews ask the user about, in their order, whether it is
// decided or not, each as { stop, why, settle } (see `next`). `seen` are the names of
// the reviews that a person found to have seen what came later.
function askedOf({ reviews, not_started: idle }, seen) {
  const asked = [];
  const ask = (stop, why) => asked.push({ stop, why, settle: true });
  // What is decided about one that never started holds for that one alone: the
  // next may not start for the same reason, and that is another time.
  for (const { trial, name, reason, halt } of idle.filter((one) => one.halt)) {
    ask(`not_started:${trial}`, `${trial} 番目に始めた ${name} は、モデルを呼ぶ前に止まった（${reason}）。続きを始められない理由がある: ${halt}`);
  }
  // What the last review of which it is known ran with, each of the two for itself.
  const before = { model: null, effort: null };
  for (const review of reviews) {
    const { name, slot, tokens, later, halt } = review;
    const signs = [...later, ...(seen.includes(name) ? ["下書きの記入"] : [])];
    if (signs.length > 0) {
      ask(`later:${name}`, `${name} が、後の情報に触れた: ${signs.join("、")}`);
    }
    if (halt) {
      ask(`halt:${name}`, `${name} の後に、続きを始められない理由がある: ${halt}`);
    }
    if (RAN_WITH.some((field) => typeof review[field] !== "string" || (before[field] !== null && review[field] !== before[field]))) {
      const ranWith = ({ model, effort }) => `モデル: ${nameOf(model)}、推論の設定: ${nameOf(effort)}`;
      ask(`model:${name}`, `${name} のモデルか推論の設定が、それまでと違うか、いくつもあるか、分からない（${ranWith(review)}${RAN_WITH.every((field) => before[field] === null) ? "" : `。それまでは、${ranWith(before)}`}）`);
    }
    if (slot === `start-${LIMITS.start.pull}` && leastOf(review) > LIMITS.start.tokens) {
      ask(`start_large:${name}`, `起動の確認の #${LIMITS.start.pull} が、${tokens === leastOf(review) ? "" : "少なくとも "}${leastOf(review).toLocaleString("en")} トークンを使った（基準は ${LIMITS.start.tokens.toLocaleString("en")}）`);
    }
    // Where it tells one, the next is held to that, whatever else is not known of
    // it. Where it tells several, nobody can say which of them.
    for (const field of RAN_WITH) {
      const [one = null, ...others] = knownOf(review[field]);
      before[field] = one !== null && others.length === 0 ? one : before[field];
    }
  }
  return asked;
}

// What the user is asked about another version of Codex than the first: it may keep
// its record in another form. What is decided holds for the one that it was about.
function versionsOf({ opened }, versions) {
  const begun = opened?.codex ?? null;
  return [...new Set(versions)].filter((version) => version !== begun).map((version) => ({ stop: `codex:${version}`, why: `Codex の版が、始めたとき（${begun ?? "不明"}）と違う（${version ?? "いまの版が分からない"}）`, settle: version !== null }));
}

// What comes next: { slot, attempt } for a review, { done: true }, or
// { stop, why, settle } for something that the user has to decide first. `settle`
// says whether their words are enough to go on. `limit` is the most tokens that were
// asked for in this call, never above what was approved. `draftOf(ledger)` and `seen`
// are what `midpoint` needs, and `codex` is the version that would start now. `unread`
// are the names of the reviews in which a person has to look at something, and did not
// yet: one without an answer is read before anything else starts. A stop at the check has
// its `conditions` with it, and in `about` all of them as they were shown: its name
// stands for that, so that nobody decides about others than they saw. A review that is
// closed (see `lacksOf`) ends all of it, and nothing the user says does away with that:
// it is there in `of`, with what it `lacks`, then the `rest` of those that are closed
// and, in `also`, every other stop that the user did not decide about.
export function next(ledger, { draftOf = () => null, seen = [], unread = [], limit = LIMITS.tokens, codex = null } = {}) {
  const { opened, reviews, allowed } = ledger;
  const open = ({ stop }) => !allowed.has(stop);
  // A version that ran is asked about also where no other review comes.
  const ran = reviews.flatMap((review) => knownOf(review.codex));
  const asked = [...askedOf(ledger, seen), ...versionsOf(ledger, ran)].filter(open);
  const changed = opened && opened.fingerprint !== fingerprint() ? [{ stop: "changed", why: "問題集、上限、順番、依頼文の版のどれかが、始めたときと違う。承認を取り直して、別のフォルダーで始める", settle: false }] : [];
  const [closed, ...rest] = reviews.map((of) => ({ of, lacks: lacksOf(of, opened) })).filter(({ lacks }) => lacks.length > 0);
  if (closed) {
    const { name } = closed.of;
    return { stop: `closed:${name}`, why: `${name} は「再開不可」`, settle: false, ...closed, rest, also: [...changed, ...asked] };
  }
  const waits = reviews.filter(({ outcome, name }) => outcome === "failed" && unread.includes(name))
    .map(({ name }) => ({ stop: `read:${name}`, why: `答えを得られなかった ${name} の、後の情報を見たかもしれないところを、次に進む前に、人が読んで決める必要がある`, settle: false }));
  const [first] = [...changed, ...asked, ...waits];
  if (first) {
    return first;
  }
  const retries = reviews.filter(({ attempt }) => attempt > 1).length;
  const early = reviews.filter(inFirst);
  const told = (conditions) => conditions.map(({ id, ok, tells }) => `${id}: ${ok ? "満たす" : "満たさない"}（${tells}）`);
  const stop = (name, why, broken, conditions) => [{ stop: name, why: `${why}: ${broken.map(({ id, tells }) => `${id}（${tells}）`).join("、")}`, settle: true, about: told(conditions), conditions }].find(open) ?? null;
  // The check of the first `count` reviews.
  const checked = (count) => {
    const some = { ...ledger, reviews: early.slice(0, count) };
    const draft = draftOf(some);
    const conditions = midpoint(some, { draft, seen });
    if (draft === null) {
      return { stop: "draft", why: `${count} 回での点検の前に、そこまでの答えの下書きの採点が要る`, settle: false, conditions };
    }
    const broken = conditions.filter(({ ok }) => !ok);
    const mark = createHash("sha256").update(told(conditions).join("\n")).digest("hex").slice(0, 6);
    return broken.length === 0 ? null : stop(`midpoint:${count}:${mark}`, `${count} 回での点検で、満たさない条件がある`, broken, conditions);
  };
  // What cannot be mended any more is asked about at once, unless the check of
  // the first 20 has told it already.
  const lost = () => {
    const broken = (some) => midpoint({ ...ledger, reviews: some }).filter(({ ok, lasting }) => lasting && !ok);
    const before = early.length < untilCheck.length ? [] : broken(early.slice(0, untilCheck.length)).map(({ id }) => id);
    const one = broken(early).find(({ id, lasting }) => !before.includes(id) && !allowed.has(lasting));
    return one ? stop(one.lasting, "中間の点検の条件を、もう満たせない", [one], midpoint(ledger)) : null;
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
      return { stop: "tokens", why: `次の 1 回で、トークンの上限を超えるおそれがある（ここまで ${usedOf(ledger).toLocaleString("en")}、次の見込み ${most(ledger).toLocaleString("en")}、上限 ${Math.min(limit, LIMITS.tokens).toLocaleString("en")}）`, settle: false };
    }
    return versionsOf(ledger, [codex]).find(open) ?? { slot, attempt: tried.length + 1 };
  }
  return { done: true };
}
