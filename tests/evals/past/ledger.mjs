// The record of the reviews of the past pull requests: one line for each step,
// written before a review starts and after it ended, so that what was used and
// what came out stays known when the computer stops in between. What comes next
// is worked out from it each time, and is never remembered.
//
//   { event: "opened", at, fingerprint, driver, model, effort, versions }
//   { event: "begun", at, slot, attempt }
//   { event: "ended", at, slot, attempt, outcome, reason, tokens, model,
//     effort, codex, given, later, halt, duration_ms }
//   { event: "allowed", at, stop, tokens?, words }
//
// `outcome` is `answered`, `failed` (a review that gave no answer), or
// `not_started` (the model was asked nothing: that is no review). `tokens` is
// null when nobody can tell. `halt` is why no other review may follow by itself.
// `allowed` is what the user decided about a stop. The model and the effort of
// `opened` are those that were asked for (null for the default of Codex), and
// `versions` tells what the helper and the requests were taken from.

import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import { LIMITS, SLOTS, fingerprint, pullOf } from "./pulls.mjs";

// Returns the time that it wrote.
export function append(path, entry) {
  mkdirSync(dirname(path), { recursive: true });
  const at = new Date().toISOString();
  const file = openSync(path, "a");
  try {
    // A line that a stop cut off keeps to itself.
    writeSync(file, `\n${JSON.stringify({ at, ...entry })}\n`);
    fsyncSync(file);
  } finally {
    closeSync(file);
  }
  return at;
}

// The steps so far. A line that is not whole is one that a stop cut off. How a
// review ended is kept with its answer too, and that is there before the line:
// `keptOf(slot, attempt)` gives { begun, ended } or null. A review that ended
// in neither stops what follows. `cut` is how many lines are not whole.
export function readLedger(path, keptOf = () => null) {
  const lines = existsSync(path) ? readFileSync(path, "utf8").split("\n").filter((line) => line.trim() !== "") : [];
  const entries = lines.flatMap((line) => {
    try {
      return [JSON.parse(line)];
    } catch {
      return [];
    }
  });
  const named = (event) => entries.filter((entry) => entry.event === event);
  const allowed = new Map(named("allowed").map((entry) => [entry.stop, entry]));
  const ends = new Map(named("ended").map((entry) => [`${entry.slot}.${entry.attempt}`, entry]));
  // A review that never started may be begun again under the same name.
  const names = [...new Set(named("begun").map((entry) => `${entry.slot}.${entry.attempt}`))];
  const reviews = names.map((name) => {
    const settled = allowed.get(`unfinished:${name}`) ?? allowed.get(`tokens_unknown:${name}`);
    const [slot, attempt] = name.split(".");
    const from = entries.findLastIndex((entry) => entry.event === "begun" && `${entry.slot}.${entry.attempt}` === name);
    const to = entries.findLastIndex((entry) => entry.event === "ended" && `${entry.slot}.${entry.attempt}` === name);
    const begun = entries[from].at;
    const kept = to < from ? keptOf(slot, Number(attempt)) : null;
    // What was kept may be of an earlier start under the same name.
    const end = to > from ? ends.get(name) : kept?.begun === begun ? kept.ended : null;
    // `told` says whether the tokens are those that the record of Codex tells.
    return { ...(end ?? { outcome: settled ? "failed" : null, reason: "途中で止まった", later: [] }), name, slot, attempt: Number(attempt), begun, told: end !== null && end.tokens !== null, tokens: end?.tokens ?? settled?.tokens ?? null };
  });
  return { opened: named("opened")[0] ?? null, allowed, reviews: reviews.filter(({ outcome }) => outcome !== "not_started"), not_started: named("ended").filter(({ outcome }) => outcome === "not_started").length, cut: lines.length - entries.length };
}

// What was used, and the most that one review took.
export const usedOf = ({ reviews }) => reviews.reduce((all, { tokens }) => all + (tokens ?? 0), 0);
const most = ({ reviews }) => Math.max(LIMITS.reserve, ...reviews.map(({ tokens }) => tokens ?? 0));
export const failuresOf = ({ reviews }) => reviews.filter(({ outcome }) => outcome === "failed").length;

// The review that stands for a slot, or null: the one that gave an answer in
// which nothing of a later time was found.
export const usable = ({ reviews }, slot) => reviews.find((review) => review.slot === slot && review.outcome === "answered" && review.later.length === 0) ?? null;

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
  const later = reviews.filter((review) => review.later?.length > 0 || seen.includes(review.name));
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
// { stop, why } for something that the user has to decide first. `settle` says
// what the decision needs: "words", "tokens" for the number that nobody could
// tell, or null when it cannot be decided here. `limit` is the most tokens that
// were asked for in this call, never above what was approved. `draftOf(ledger)`
// and `seen` are what `midpoint` needs. A stop at the check has its
// `conditions` with it.
export function next(ledger, { draftOf = () => null, seen = [], limit = LIMITS.tokens } = {}) {
  const { opened, reviews, allowed } = ledger;
  const stop = (id, why, settle = "words", more = {}) => (allowed.has(id) ? null : { stop: id, why, settle, ...more });
  if (opened && opened.fingerprint !== fingerprint()) {
    return { stop: "changed", why: "問題集、上限、順番、依頼文の版のどれかが、始めたときと違う。承認を取り直して、別のフォルダーで始める", settle: null };
  }
  let before = null;
  for (const review of reviews) {
    const { name, slot, outcome, tokens, later, halt, told } = review;
    const model = review.model ?? null;
    const signs = [...later, ...(seen.includes(name) ? ["下書きの記入"] : [])];
    // Whatever became of the answer. Where nobody could tell what a review used
    // either, the user has decided about it already.
    const asked = outcome === "answered" || model !== null || (told && tokens > 0);
    const found = (outcome === null && stop(`unfinished:${name}`, `${name} は、始まったまま終わりの記録がない。使ったトークンの量を確かめる`, "tokens"))
      || (tokens === null && stop(`tokens_unknown:${name}`, `${name} が使ったトークンの量が分からない`, "tokens"))
      || (signs.length > 0 && stop(`later:${name}`, `${name} が、後の情報に触れた: ${signs.join("、")}`))
      || (halt && stop(`halt:${name}`, `${name} の後に、続きを始められない理由がある: ${halt}`))
      || (asked && (model === null || (before !== null && (model !== before.model || review.effort !== before.effort))) && stop(`model:${name}`, `${name} のモデルか推論の設定が、それまでと違うか、分からない`))
      || (slot === `start-${LIMITS.start.pull}` && tokens > LIMITS.start.tokens && stop(`start_large:${name}`, `起動の確認の #${LIMITS.start.pull} が ${tokens.toLocaleString("en")} トークンを使った（基準は ${LIMITS.start.tokens.toLocaleString("en")}）`));
    if (found) {
      return found;
    }
    before = model === null ? before : review;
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
      : conditions.every(({ ok }) => ok) ? null : stop(`midpoint:${count}`, `${count} 回での点検で、満たさない条件がある: ${listed(conditions)}`, "words", { conditions });
  };
  // What cannot be mended any more is asked about at once, unless the check of
  // the first 20 has told it already.
  const lost = () => {
    const broken = (some) => midpoint({ ...ledger, reviews: some }).filter(({ ok, lasting }) => lasting && !ok);
    const told = early.length < untilCheck.length ? [] : broken(early.slice(0, untilCheck.length)).map(({ id }) => id);
    const one = broken(early).find(({ id, lasting }) => !told.includes(id) && !allowed.has(lasting));
    return one ? stop(one.lasting, `中間の点検の条件を、もう満たせない: ${listed([one])}`, "words", { conditions: midpoint(ledger) }) : null;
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
    return { slot, attempt: tried.length + 1 };
  }
  return { done: true };
}
