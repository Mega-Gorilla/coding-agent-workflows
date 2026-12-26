// The record of the reviews of the past pull requests: one line for each step,
// written before a review starts and after it ended, so that what was used and
// what came out stays known when the computer stops in between. What comes next
// is worked out from it each time, and is never remembered.
//
//   { event: "opened", at, fingerprint, driver }
//   { event: "begun", at, slot, attempt }
//   { event: "ended", at, slot, attempt, outcome, reason, tokens, model,
//     effort, given, later, outside, halt, duration_ms }
//   { event: "allowed", at, stop, tokens?, words }
//
// `outcome` is `answered`, `failed` (a review that gave no answer), or
// `not_started` (the model was asked nothing: that is no review). `tokens` is
// null when nobody can tell. `allowed` is what the user decided about a stop.

import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import { LIMITS, SLOTS, fingerprint, pullOf } from "./pulls.mjs";

export function append(path, entry) {
  mkdirSync(dirname(path), { recursive: true });
  const file = openSync(path, "a");
  try {
    // A line that a stop cut off keeps to itself.
    writeSync(file, `\n${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`);
    fsyncSync(file);
  } finally {
    closeSync(file);
  }
}

// The steps so far. A line that is not whole is one that a stop cut off: the
// review that it was to end has no end then, and stops what follows. `cut` is
// how many there are.
export function readLedger(path) {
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
    const end = ends.get(name);
    const settled = allowed.get(`unfinished:${name}`) ?? allowed.get(`tokens_unknown:${name}`);
    const [slot, attempt] = name.split(".");
    const from = entries.findLastIndex((entry) => entry.event === "begun" && `${entry.slot}.${entry.attempt}` === name);
    const to = entries.findLastIndex((entry) => entry.event === "ended" && `${entry.slot}.${entry.attempt}` === name);
    const open = to < from;
    return { name, slot, attempt: Number(attempt), ...(open ? { outcome: settled ? "failed" : null, reason: "途中で止まった", later: [], outside: [] } : end), tokens: (open ? null : end.tokens) ?? settled?.tokens ?? null };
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

const untilCheck = SLOTS.filter(({ part }) => part === "start" || part === "first");

// The check after the first 20 reviews. `draft` is what the scoring found in
// them: { found, open } of the known problems, and the names of the reviews
// that a person found to have seen what came later, or null when the draft is
// not done. Each is { id, ok, tells }.
export function midpoint(ledger, draft) {
  const slots = new Set(untilCheck.map(({ id }) => id));
  const reviews = ledger.reviews.filter(({ slot }) => slots.has(slot));
  const wrong = reviews.filter(({ slot, given }) => given !== pullOf(SLOTS.find(({ id }) => id === slot).pull).diff);
  const later = reviews.filter((review) => review.later?.length > 0 || draft?.later.includes(review.name));
  const failures = failuresOf({ reviews });
  const tokens = usedOf({ reviews });
  return [
    { id: "渡した差分", ok: wrong.length === 0, tells: `照合値と違う回、または確かめられない回が ${wrong.length} 回` },
    { id: "後の情報", ok: draft !== null && later.length === 0, tells: draft === null ? "下書きの採点がまだない" : `触れた回が ${later.length} 回` },
    { id: "道具の失敗", ok: failures <= LIMITS.midpoint.failures, tells: `${failures} 回（${LIMITS.midpoint.failures} 回まで）` },
    { id: "使った量", ok: tokens <= LIMITS.midpoint.tokens, tells: `${tokens.toLocaleString("en")} トークン（${LIMITS.midpoint.tokens.toLocaleString("en")} まで）` },
    { id: "見つけた正解", ok: draft !== null && draft.found >= 1 && draft.found + draft.open <= 4, tells: draft === null ? "下書きの採点がまだない" : `5 件のうち ${draft.found} 件、保留が ${draft.open} 件` },
  ];
}

// What comes next: { slot, attempt } for a review, { done: true }, or
// { stop, why } for something that the user has to decide first. `settle` says
// what the decision needs: "words", "tokens" for the number that nobody could
// tell, or null when it cannot be decided here. `limit` is the most tokens that
// were asked for in this call, never above what was approved.
export function next(ledger, { draft = null, limit = LIMITS.tokens } = {}) {
  const { opened, reviews, allowed } = ledger;
  const stop = (id, why, settle = "words") => (allowed.has(id) ? null : { stop: id, why, settle });
  if (opened && opened.fingerprint !== fingerprint()) {
    return { stop: "changed", why: "問題集、上限、順番、依頼文の版のどれかが、始めたときと違う。承認を取り直して、別のフォルダーで始める", settle: null };
  }
  let before = null;
  for (const review of reviews) {
    const { name, slot, outcome, tokens, later } = review;
    const found = (outcome === null && stop(`unfinished:${name}`, `${name} は、始まったまま終わりの記録がない。使ったトークンの量を確かめる`, "tokens"))
      || (tokens === null && stop(`tokens_unknown:${name}`, `${name} が使ったトークンの量が分からない`, "tokens"))
      || (later.length > 0 && stop(`later:${name}`, `${name} が、後の情報に触れた: ${later.join("、")}`))
      || (outcome === "answered" && (review.model === null || (before !== null && (review.model !== before.model || review.effort !== before.effort))) && stop(`model:${name}`, `${name} のモデルか推論の設定が、それまでと違うか、分からない`))
      || (slot === `start-${LIMITS.start.pull}` && tokens > LIMITS.start.tokens && stop("start_large", `起動の確認の #${LIMITS.start.pull} が ${tokens.toLocaleString("en")} トークンを使った（基準は ${LIMITS.start.tokens.toLocaleString("en")}）`));
    if (found) {
      return found;
    }
    before = outcome === "answered" ? review : before;
  }
  const retries = reviews.filter(({ attempt }) => attempt > 1).length;
  for (const slot of SLOTS) {
    if (slot === SLOTS[untilCheck.length]) {
      const failed = midpoint(ledger, draft).filter(({ ok }) => !ok);
      const held = draft === null ? { stop: "draft", why: "中間の点検の前に、1 巡目の下書きの採点が要る", settle: null } : failed.length > 0 ? stop("midpoint", `中間の点検で、満たさない条件がある: ${failed.map(({ id, tells }) => `${id}（${tells}）`).join("、")}`) : null;
      if (held) {
        return held;
      }
    }
    const tried = reviews.filter((review) => review.slot === slot.id);
    const answered = tried.some(({ outcome }) => outcome === "answered");
    // One more try for one that gave no answer, as long as there are any left.
    if (answered || tried.length > 1 || (tried.length === 1 && retries >= LIMITS.retries)) {
      continue;
    }
    const reckoned = usedOf(ledger) + most(ledger);
    if (reckoned > Math.min(limit, LIMITS.tokens)) {
      return { stop: "tokens", why: `次の 1 回で、トークンの上限を超えるおそれがある（ここまで ${usedOf(ledger).toLocaleString("en")}、次の見込み ${most(ledger).toLocaleString("en")}、上限 ${Math.min(limit, LIMITS.tokens).toLocaleString("en")}）`, settle: null };
    }
    return { slot, attempt: tried.length + 1 };
  }
  return { done: true };
}
