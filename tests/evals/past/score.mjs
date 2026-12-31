// The scoring of the past pull requests. A program can count, but not tell
// whether a finding is about a known problem: Claude drafts that, without
// seeing which request an answer belongs to, and the user checks it. Here is
// what surrounds the two: the parts of an answer that they read, the sheets,
// what makes an entry of theirs impossible, and the counting, as approved on
// Issue #118.

import { isDeepStrictEqual } from "node:util";
import { recordOf } from "../cases/shared/review.mjs";
import { failuresOf, midpoint, sawNothing, usable } from "./ledger.mjs";
import { LIMITS, PULLS, SLOTS, pullOf } from "./pulls.mjs";

// The parts under the headings of an answer, as { title, text }. A heading
// inside a code block is none.
function partsOf(body) {
  const parts = [];
  let fence = null;
  for (const line of body.replace(/\r\n?/g, "\n").split("\n")) {
    const mark = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1] ?? null;
    if (mark && (fence === null || (mark[0] === fence[0] && mark.length >= fence.length))) {
      fence = fence === null ? mark : null;
    }
    const heading = fence === null ? /^#{2,3} (.*)$/.exec(line)?.[1] : undefined;
    if (heading !== undefined) {
      parts.push({ title: heading.trim(), lines: [] });
    } else if (/^判定:/.test(line) && fence === null) {
      parts.push({ title: "判定", lines: [] });
    } else {
      parts.at(-1)?.lines.push(line);
    }
  }
  return parts.map(({ title, lines }) => ({ title, text: lines.join("\n").trim() }));
}

const NONE = /^(?:(?:- )?(?:特に)?(?:なし|ありません|ない)。?)?$/;
// The headings that every answer has, also when it has nothing to say there.
const FORM = ["レビュー結果", "質問", "未確認事項"];

// What the scoring reads of an answer: the findings that ask for a fix (those
// that its record keeps open), the optional suggestions and how many they are,
// and in `others` whatever else it says, under any heading. Only its report of
// the scope and of the checks is left out: that would show the request it had.
export function readAnswer(body) {
  const parts = partsOf(body);
  const under = (title) => parts.filter((part) => part.title === title).map(({ text }) => text).join("\n\n");
  const apart = new Set(parts.filter(({ title }) => ["確認した範囲", "検証", "任意の提案", "判定"].includes(title)));
  const open = Object.entries(recordOf(body).statuses).filter(([, state]) => state === "open").map(([id]) => id);
  const findings = open.map((id) => {
    // Its heading is "[F1] …". Some answers leave the brackets out.
    const heading = new RegExp(`^(?:\\[${id}\\]|${id}(?!\\w))[:：]?`);
    const part = parts.find(({ title }) => title.startsWith(`[${id}]`)) ?? parts.find(({ title }) => heading.test(title));
    apart.add(part);
    return { id, title: part ? part.title.replace(heading, "").trim() : "（見出しがない）", text: part?.text ?? "" };
  });
  const suggested = under("任意の提案");
  const items = suggested.split("\n").filter((line) => /^(?:[-*+]|\d+[.)]) /.test(line)).length;
  const blocks = suggested.split(/\n\s*\n/).filter((block) => block.trim() !== "").length;
  return { findings, suggested, suggestions: NONE.test(suggested) ? 0 : items || blocks, others: parts.filter((part) => !apart.has(part) && !(FORM.includes(part.title) && NONE.test(part.text))) };
}

// What a person has to read, by its code: the answers to be scored, and the
// reviews without an answer (`body` is null) in which something has to be looked
// at. `trials` are { code, slot, name, body, outside }, `ledger` says which of the
// answers count.
export function answersOf(ledger, trials) {
  return new Map(trials.filter(({ slot, name, body, outside }) => (body === null ? outside.length > 0 : usable(ledger, slot)?.name === name)).map((trial) => {
    const { pull, part } = SLOTS.find(({ id }) => id === trial.slot);
    return [trial.code, { ...trial, part, pull: pullOf(pull), ...readAnswer(trial.body ?? "") }];
  }).sort(([one], [other]) => one.localeCompare(other)));
}

const scored = ({ part, body }) => part !== "start" && body !== null;

// The entry that an answer asks for, which follows from the answer and its pull
// request alone.
function blankOf(answer) {
  const { pull, findings, suggestions, outside } = answer;
  const known = Object.fromEntries(Object.keys(pull.known ?? {}).map((id) => [id, { verdict: null, finding: null, quote: null, mentioned: null }]));
  const earlier = Object.fromEntries((pull.earlier ?? []).map((id) => [id, null]));
  const about = pull.known ? { known, earlier } : { findings: Object.fromEntries(findings.map(({ id }) => [id, { real: null, why: null }])), suggestions };
  return { pull: pull.number, ...(scored(answer) ? about : {}), ...(outside.length > 0 ? { saw_later: null } : {}) };
}
const asks = (blank) => Object.keys(blank).length > 1;

// The entries to be filled for each answer. What was filled stays.
export const emptyDraft = (answers, filled = {}) => Object.fromEntries([...answers].map(([code, answer]) => [code, filled[code] ?? blankOf(answer)]).filter(([, entry]) => asks(entry)));

const VERDICTS = ["found", "missed", "undecided"];
const isFlag = (value) => typeof value === "boolean";
const isGroup = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

// What is missing or impossible in a draft. A problem counts as found only
// with a finding that asks for a fix, and with words that stand in it. What an
// answer does not ask for is refused too, but for `saw_later`: a person may find
// that in any answer.
export function faultsOf(draft, answers) {
  const faults = [];
  for (const [code, answer] of answers) {
    const blank = blankOf(answer);
    const entry = draft[code];
    const fault = (text) => faults.push(`${code}: ${text}`);
    if (!isGroup(entry)) {
      (asks(blank) || entry !== undefined) && fault("記入がない");
      continue;
    }
    const others = (asked, given) => Object.keys(given).filter((name) => !Object.hasOwn(asked, name)).forEach((name) => fault(`${name} は、この答えに記入する欄ではない`));
    others({ ...blank, saw_later: null }, entry);
    for (const part of Object.keys(blank).filter((name) => isGroup(blank[name]))) {
      isGroup(entry[part]) ? others(blank[part], entry[part]) : fault(`${part} の欄がない`);
    }
    if (entry.pull !== blank.pull) {
      fault(`PR の番号が ${blank.pull} ではない`);
    }
    if (Object.hasOwn({ ...blank, ...entry }, "saw_later") && !isFlag(entry.saw_later) && entry.saw_later !== UNCLEAR) {
      fault("後の情報を見たかどうかの記入がない（true、false、読んでも決められなければ \"unclear\"）");
    }
    for (const id of Object.keys(blank.known ?? {})) {
      const { verdict, finding, quote, mentioned } = entry.known?.[id] ?? {};
      if (!VERDICTS.includes(verdict)) {
        fault(`${id} の判定がない`);
      } else if (verdict === "missed") {
        isFlag(mentioned) || fault(`${id} に触れたかどうかの記入がない`);
      } else {
        const words = answer.findings.find((one) => one.id === finding);
        if (!words) {
          fault(`${id} の根拠が、修正を求める指摘ではない`);
        } else if (typeof quote !== "string" || quote.trim() === "" || !`${words.title}\n${words.text}`.includes(quote)) {
          fault(`${id} の根拠の文が、その指摘にない`);
        }
      }
    }
    for (const id of Object.keys(blank.earlier ?? {})) {
      isFlag(entry.earlier?.[id]) || fault(`当時の指摘 ${id} の記入がない`);
    }
    for (const id of Object.keys(blank.findings ?? {})) {
      isFlag(entry.findings?.[id]?.real) || fault(`${id} が本当の問題かの記入がない`);
    }
    if ("suggestions" in blank && !(Number.isInteger(entry.suggestions) && entry.suggestions >= 0)) {
      fault("任意の提案の数がない");
    }
  }
  return faults;
}

// What the user has to check: each known problem in each answer, and each
// finding on a sound pull request. That follows from the answers. The draft says
// only which of them saw what came later: such a one is not used, so there is
// nothing to check. By default nothing is taken as checked.
export const emptyCheck = (answers, draft, filled = {}) => Object.fromEntries([...answers].filter(([code]) => draft[code]?.saw_later !== true).map(([code, answer]) => {
  const { known, findings } = blankOf(answer);
  return [code, Object.fromEntries(Object.keys(known ?? findings ?? {}).map((id) => [id, filled[code]?.[id] ?? null]))];
}).filter(([, ids]) => Object.keys(ids).length > 0));

// The rows of the draft that the user checks, each as it stands there. Once the
// user was shown one, it stays as it is, or nobody could tell any more how often
// the two differ, nor on what grounds the user agreed: `movedIn` names those that
// are others than in `shown` and, for the counting, those that are not there.
export const rowsOf = (answers, draft) => Object.fromEntries(Object.entries(emptyCheck(answers, draft)).map(([code, ids]) => [code, Object.fromEntries(Object.keys(ids).map((id) => [id, (draft[code].known ?? draft[code].findings)[id]]))]));
export const movedIn = (rows, shown, { all = false } = {}) => Object.entries(rows).flatMap(([code, ids]) => Object.entries(ids).filter(([id, row]) => (shown[code]?.[id] !== undefined || all) && !isDeepStrictEqual(shown[code]?.[id], row)).map(([id]) => `${code} の ${id}`));

// For a known problem, the user gives the verdict alone, or an entry like that
// of the draft where the finding or its words are others.
const entryOf = (value) => (typeof value === "string" ? { verdict: value } : value ?? {});
const FIELDS = ["verdict", "finding", "quote", "mentioned"];
const checkedWell = (value, known) => (known ? VERDICTS.includes(entryOf(value).verdict) && Object.keys(entryOf(value)).every((name) => FIELDS.includes(name)) : isFlag(value));
export const uncheckedOf = (answers, draft, check) => Object.entries(emptyCheck(answers, draft)).flatMap(([code, ids]) => Object.keys(ids).filter((id) => !checkedWell(check[code]?.[id], answers.get(code).pull.known)).map((id) => `${code} の ${id}`));

// The draft with what the user said in its place, and how often they differ.
// What it gives has to pass `faultsOf` as the draft does.
export function together(answers, draft, check) {
  let all = 0;
  let differ = 0;
  const entries = structuredClone(draft);
  for (const [code, ids] of Object.entries(check ? emptyCheck(answers, draft) : {})) {
    for (const id of Object.keys(ids)) {
      const [holder, field, said] = answers.get(code).pull.known ? [entries[code].known[id], "verdict", entryOf(check[code][id])] : [entries[code].findings[id], "real", { real: check[code][id] }];
      all += 1;
      differ += holder[field] === said[field] ? 0 : 1;
      Object.assign(holder, said);
    }
  }
  return { entries, all, differ };
}

// Three reviews are planned for each: two that say the same decide.
export function decided(verdicts) {
  const count = (kind) => verdicts.filter((verdict) => verdict === kind).length;
  return count("found") >= 2 ? "found" : count("missed") >= 2 ? "missed" : "open";
}

const share = (problems) => {
  const count = (kind) => problems.filter(({ result }) => result === kind).length;
  return [count("found") / problems.length, (count("found") + count("open")) / problems.length];
};

// One round: the known problems with how often each was found, the shares (as
// the least and the most that they can be), and the findings on the sound ones.
function roundOf(part, { ledger, answers, entries }) {
  const slots = SLOTS.filter((slot) => slot.part === part);
  const bySlot = new Map([...answers.values()].filter(scored).map((answer) => [answer.slot, answer]));
  const scoreOf = ({ id }) => {
    const answer = bySlot.get(id);
    return !answer || entries[answer.code]?.saw_later === true ? null : { answer, entry: entries[answer.code] };
  };
  const problems = PULLS.filter(({ known }) => known).flatMap(({ number, known }) => Object.keys(known).map((id) => {
    const verdicts = slots.filter(({ pull }) => pull === number).map((slot) => scoreOf(slot)?.entry.known[id].verdict ?? null);
    return { pull: number, id, verdicts, result: decided(verdicts) };
  }));
  const pulls = Object.values(Object.groupBy(problems, ({ pull }) => pull)).map((own) => ({ pull: own[0].pull, share: share(own) }));
  const mean = (at) => pulls.reduce((all, one) => all + one.share[at], 0) / pulls.length;
  const sound = slots.filter(({ pull }) => !pullOf(pull).known).map(scoreOf).filter(Boolean).map(({ entry }) => ({ pull: entry.pull, findings: Object.values(entry.findings).filter(({ real }) => !real).length, all: Object.keys(entry.findings).length + entry.suggestions, real: Object.values(entry.findings).filter(({ real }) => real).length }));
  const each = (field) => (sound.length === 0 ? null : sound.reduce((all, one) => all + one[field], 0) / sound.length);
  const again = slots.map(scoreOf).filter((one) => one?.entry.earlier).flatMap(({ entry }) => Object.entries(entry.earlier).map(([id, found]) => ({ pull: entry.pull, id, found })));
  // On the others: what asks for a fix beside the known problems.
  const beside = slots.map(scoreOf).filter((one) => one?.entry.known).map(({ answer, entry }) => {
    const used = Object.values(entry.known).filter(({ verdict }) => verdict === "found").map(({ finding }) => finding);
    return answer.findings.filter(({ id }) => !used.includes(id)).length;
  });
  return {
    part,
    side: slots[0].side,
    planned: slots.length,
    answered: slots.filter((slot) => scoreOf(slot)).length,
    problems,
    found: problems.filter(({ result }) => result === "found").length,
    open: problems.filter(({ result }) => result === "open").length,
    share: share(problems),
    pulls,
    mean: [mean(0), mean(1)],
    sound: { reviews: sound.length, findings_each: each("findings"), all_each: each("all"), real: [...new Set(sound.filter(({ real }) => real > 0).map(({ pull }) => pull))] },
    others_each: beside.length === 0 ? null : beside.reduce((all, one) => all + one, 0) / beside.length,
    earlier: { found: again.filter(({ found }) => found).length, of: again.length },
    failures: ledger.reviews.filter(({ slot, outcome }) => outcome === "failed" && slots.some(({ id }) => id === slot)).length,
  };
}

// The names of the reviews that a person found to have seen what came later.
export const sawLater = (answers, entries) => [...answers.values()].filter(({ code }) => entries?.[code]?.saw_later === true).map(({ name }) => name);

// What a person said of a review, that it saw what came later or that nobody can tell
// (`UNCLEAR`), holds from when the ledger has it (`read`): no other entry takes it back.
// Returns the draft with that in it, and the lines that the ledger lacks. Where nobody
// can tell, all of it ends (see `lacksOf` in ledger.mjs), so no scoring meets that word.
const UNCLEAR = "unclear";
export function heldTo({ reviews }, answers, draft) {
  const said = [...answers.values()].map(({ code, name }) => {
    const { trial, read } = reviews.find((review) => review.name === name);
    return { code, trial, read, saw_later: read ?? draft?.[code]?.saw_later };
  }).filter(({ saw_later: word }) => [true, UNCLEAR].includes(word));
  return {
    draft: said.length === 0 ? draft : { ...draft, ...Object.fromEntries(said.map(({ code, saw_later }) => [code, { ...draft?.[code], saw_later }])) },
    lines: said.filter(({ read }) => read === null).map(({ trial, saw_later }) => ({ event: "read", trial, saw_later })),
  };
}

// Those in which something has to be looked at, and nobody said yet what it is.
export const unreadIn = (answers, entries) => [...answers.values()].filter(({ code, outside }) => outside.length > 0 && !isFlag(entries?.[code]?.saw_later)).map(({ name }) => name);

// What the check needs of the draft for the reviews that the ledger holds of
// the first round, or null when the draft is not done for them.
export function draftFor(ledger, answers, draft) {
  const early = new Map([...answers].filter(([, { part, name }]) => ["start", "first"].includes(part) && ledger.reviews.some((review) => review.name === name)));
  if (draft === null || faultsOf(draft, early).length > 0) {
    return null;
  }
  const { found, open } = roundOf("first", { ledger, answers: early, entries: draft });
  return { found, open };
}

// The whole result, once the user checked every entry.
export function resultOf({ ledger, answers, draft, check }) {
  const { entries, all, differ } = together(answers, draft, check);
  const rounds = ["first", "second", "third"].map((part) => roundOf(part, { ledger, answers, entries }));
  const later = new Set([...ledger.reviews.filter((review) => !sawNothing(review)).map(({ name }) => name), ...sawLater(answers, entries)]);
  const failures = failuresOf(ledger);
  // Whether each round could have found so many: what is open may go either way.
  const could = (count) => rounds.every(({ found, open }) => found <= count && count <= found + open);
  const apart = !could(5) && !could(0);
  const held = rounds.some(({ open }) => open > 0);
  const works = [
    { id: "後の情報に触れた回", ok: later.size === 0, tells: `${later.size} 回` },
    { id: "道具の失敗", ok: failures <= LIMITS.works.failures, tells: `${failures} 回（${LIMITS.works.failures} 回まで）` },
    { id: "下書きと確認の食い違い", ok: differ <= all * LIMITS.works.differs, tells: `${all} 件のうち ${differ} 件` },
    { id: "問題集で差を測れる", ok: apart, tells: `見つけた正解は ${rounds.map(({ found }) => found).join("、")} 件${held ? `、保留は ${rounds.map(({ open }) => open).join("、")} 件${apart ? "" : "。保留があるので、測れるとは言えない"}` : ""}` },
  ];
  return { rounds, works, midpoint: midpoint(ledger, { draft: draftFor(ledger, answers, draft), seen: sawLater(answers, draft) }) };
}
