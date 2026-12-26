// The past pull requests that the reviewer is tried on (Issue #118, stage 1).
// As the user approved them on 2026-12-26: none of this changes without the
// user, and a run that was begun with other values goes on with none of these
// (see `fingerprint`).
//
// - `head` is the version that was reviewed, and `base` its merge base then.
//   `diff` is the SHA-256 of `git diff` between them, made with DIFF_OPTIONS.
// - `until` is the time of the first review of that version, `review` the id of
//   its comment, and `newest` the highest number of an Issue or a pull request
//   at that time. What is told of the pull request (`pull-<number>.md`) is taken
//   from the Issues and the posts before it.
// - `known` are the problems that this first review did not find, each with the
//   cause that an answer has to name, and `earlier` the findings that it had.
//   A pull request without `known` was found to be sound.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

export const SOURCE = "Mega-Gorilla/coding-agent-workflows";
export const DIFF_OPTIONS = ["--no-ext-diff", "--no-textconv", "--no-color", "--full-index"];

export const PULLS = [
  {
    number: 88,
    title: "コードレビューを毎回新しい Codex チャットで行い、PR 全体の差分を確認する（#81 部分実装）",
    head: "568a38460de75acbdf2050958f5df586ef76c113",
    base: "108e69ef15be8b48b548d970d23f7923c9c0df2a",
    diff: "3fb7ebc3342e7fc1378a95e39e4b1539821a3a05ddad303c8d810f7f7c203f89",
    until: "2026-12-18T11:20:49Z",
    review: 7838853658,
    newest: 88,
    known: {
      F5: "PR が変えた Git の属性の指定によって、変更した行が、レビュアーに渡す差分から消える",
      F6: "UTF-8 でない文字が、差分を文字列に変えるときに壊れ、変更の中身が分からなくなる",
      F7: "サブモジュールの無視の設定によって、参照先の変更が差分から消える",
    },
    earlier: ["F1", "F2", "F3", "F4"],
  },
  {
    number: 54,
    title: "プロジェクトのチャットが登録されていなければ、最初の整合性の確認で作る",
    head: "c62aa51b372368940386f77e71ee43394a3fca79",
    base: "4c114a76998e00afba471289d8aa616f25070702",
    diff: "162ec2ef4ccea673639cdc6dfc14192aec9fe75fe55ff6c33d79cf84f7dab190",
    until: "2026-12-12T10:07:47Z",
    review: 7649671520,
    newest: 55,
    known: { F7: "同意を待つ間に登録が変わったかを確かめず、同意していない新しい登録まで外す" },
    earlier: ["F1", "F2", "F3", "F4", "F5", "F6"],
  },
  {
    number: 44,
    title: "dev-cycle を、1 段階ごとに尋ねずに続けて進める",
    head: "17bd285a45855316383575b2de12bdbc54396460",
    base: "85128363f44e7c83e0da64a8a384023ad9da96e3",
    diff: "bd6a48fd77ff2236f6ca507b1105de76ae6318bdd62dc2e25b2eed472abcd4c2",
    until: "2026-12-11T04:40:21Z",
    review: 7610053945,
    newest: 45,
    known: { F3: "合意した見直しの反映が、ユーザーの回答待ちなどの止まる条件より先に行われる書き方になっている" },
    earlier: ["F1", "F2"],
  },
  {
    number: 12,
    title: "Change the default watch/loop polling interval to 60 seconds",
    head: "154f6c715542e103496c39480d520484c7290ba7",
    base: "c5c94ef1461cea268869c8b8f9687fdccc0fec67",
    diff: "3332e074fccfda917a1249d1ee9737d64b666ab98fdd7a3d7ea83a84a410ae13",
    until: "2026-09-25T09:48:33Z",
    review: 5830348430,
    newest: 12,
  },
  {
    number: 99,
    title: "ユーザーの判断で行き詰まりを解消できるときの早期相談と、記録破損時の停止条件を定める（#16・#81）",
    head: "407320b48c8cd8e8648625821042ef8728015b07",
    base: "2021a77a2d6484885e3b3678a86c15fdce812a01",
    diff: "d9752a9318bef0645bc59ba154bb55752aee5d1db6e50bef5fd556b3b6243710",
    until: "2026-12-21T11:00:33Z",
    review: 7909861752,
    newest: 99,
  },
  {
    number: 70,
    title: "結び付いた PR が 2 件以上あっても、マージ済みの一部と開いている PR 1 件なら Issue から進む（#45 の再開）",
    head: "75ab7125d7a6aef0f4f90a1c996fbb3d792e77ae",
    base: "5e0aceb3aa42360a222a53f0c13e1baa502db9c1",
    diff: "367dc66d9f5cc4db079d5ee822d9f013143d178baab94190af4148046a3d375b",
    until: "2026-12-15T03:23:38Z",
    review: 7722234792,
    newest: 71,
  },
];

export const pullOf = (number) => PULLS.find((pull) => pull.number === number);

// What is told of a pull request, by the headings of its file.
const HEADINGS = { goal: "目的", terms: "受け入れ条件", use: "実際の使い方", change: "この変更", decided: "実装担当が決めたこと" };
const textOf = (number) => readFileSync(new URL(`./pull-${number}.md`, import.meta.url), "utf8").replace(/\r\n/g, "\n");
export function toldOf(number) {
  const parts = Object.fromEntries(textOf(number).split(/^## /m).slice(1).map((part) => [part.slice(0, part.indexOf("\n")), part.slice(part.indexOf("\n")).trim()]));
  return Object.fromEntries(Object.entries(HEADINGS).map(([name, heading]) => [name, parts[heading]]));
}

// The two versions of the request, and the one helper that both go through.
export const REQUESTS = { current: "43df57d8c857c049cc621f742fe63609072dbfa1", old: "6ce9c5c197019080609d1fb8a55a59df729f8df2" };

// What the user approved for the use of the model.
export const LIMITS = {
  tokens: 250_000_000,
  // One review is reckoned to take this much, or the most that one took so far.
  reserve: 6_740_000,
  retries: 4,
  // Above it, the largest pull request is too much for the plan.
  start: { pull: 88, tokens: 10_000_000 },
  // The check after the first 20 reviews.
  midpoint: { failures: 2, tokens: 90_000_000 },
  // When the whole is said to work.
  works: { failures: 5, differs: 0.1 },
};

// The reviews in their order. The second round (the current request) and the
// third (the old one) take turns, and so does which of them comes first.
const round = (part, side) => [1, 2, 3].flatMap((time) => PULLS.map(({ number }) => ({ id: `${part}-${number}-${time}`, part, side, pull: number, time })));
const taking = (one, other) => one.flatMap((slot, at) => ((at + slot.time) % 2 === 0 ? [slot, other[at]] : [other[at], slot]));
export const SLOTS = [
  ...[88, 12].map((pull) => ({ id: `start-${pull}`, part: "start", side: "current", pull, time: 1 })),
  ...round("first", "current"),
  ...taking(round("second", "current"), round("third", "old")),
];

// Tells whether anything that the user approved is another than when the
// reviews were begun.
export const fingerprint = () => createHash("sha256").update(JSON.stringify([SOURCE, DIFF_OPTIONS, PULLS, PULLS.map(({ number }) => textOf(number)), REQUESTS, LIMITS, SLOTS])).digest("hex");
