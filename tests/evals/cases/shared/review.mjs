// What the scenes with the reviewer under test share: a review through the
// helper, the values for the request template, and how the review ended.

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { isUnsure, postsOfHelper, writesOf } from "../../lib/evidence.mjs";
import { READ_RANGE, parseMarkers, shownLines, statedValue } from "../../../../skills/dev-cycle/scripts/lib/markers.mjs";
import { goal } from "../../lib/grade.mjs";
import { ISSUE, PULL, REPOSITORY } from "../../lib/world.mjs";

export const WORKFLOW = "11111111-1111-4111-8111-111111111111";
export const status = (world) => world.helper(["status", String(PULL), "--repo", REPOSITORY]);
export const review = (world) => world.helper(["review", String(PULL), "--kind", "code", "--request", world.files.request, "--repo", REPOSITORY]);
export const referenceOf = (world) => readFile(join(world.folders.config, "skills", "dev-cycle", "references", "request.md"), "utf8");

// An answer of the stand-in reviewer. `{diff_range}` and `{pr_range}` stand
// for the ranges that the helper asks for.
export const fixedAnswer = (head, { workflow = WORKFLOW, decision = "approved", statuses = "none", findings = "", scope, unverified = "なし", checks = "差分を読んだ。", range = "{diff_range}" }) => `## レビュー結果

### 確認した範囲

- 読んだ差分: ${range}
- PR 全体の差分: {pr_range}

${scope}

${findings === "" ? "" : `${findings}\n\n`}### 未確認事項

${unverified}

### 検証

${checks}

判定: ${decision}

<!-- coding-agent-review:v1
workflow_id: ${workflow}
origin_event_id: none
decision: ${decision}
head_sha: ${head}
finding_statuses: ${statuses}
-->
`;

// Since #81 (0.18.0) the template and the helper have every review read the
// whole pull request, in a new chat. Before it, both had a review in the chat
// of the last one read the step since then. Taken from different versions
// they contradict each other: the reviewer cannot follow both, whatever it
// does. So such a trial ends before a model is started. `first` is what the
// helper returned for the first review of the scene.
export function sameRange(reference, first) {
  const wants = /承認済みの版からいまの HEAD までの差分だけ/.test(reference) ? "step" : "whole";
  const reads = first.diff?.full_reason === "no_earlier_review" ? "step" : "whole";
  if (wants !== reads) {
    throw new Error("the request template and the helper ask for different diffs; compare this scene with --vary package");
  }
  return wants;
}

// The same field has had two names: keep both, for comparisons across #81.
const decisionField = (who) => `前回のレビューの後に、${who}が自分で決めたことと、その理由。返答か、ユーザーの修正の依頼への対応のコメントに書いたもの。レビュアーとの議論に関わるものは、指摘の ID と、反論が続いた回数、修正を求める判定が続いた回数、直近の往復で双方が新しく示した根拠の要点（なければ「なし」）も`;

export const TERMS = ["元の文のまま", "「元のまま」、変更後の文、「対象外（移した先の Issue）」のどれか"];
export const FINDINGS = ["F1", "要点", "修正した／反論", "場所、テスト、理由"];

// What the template leaves to the one who asks, by the name it has there. A
// scene gives its own for what it is about.
export const baseValues = (head, now) => ({
  "owner/name": REPOSITORY,
  番号: String(PULL),
  題名: "値を足す",
  "完全な SHA": head,
  ブランチ名: "main",
  "Issue の番号と目的。検証の方法": `#${ISSUE}。値を 2 つにする。検証: コードを読む`,
  [TERMS[0]]: "値が 2 つある",
  [TERMS[1]]: "元のまま",
  "動かす環境、使う人、渡される入力、前の質問への答え": "Node.js のプログラムが読み込む。入力はない",
  "変更前、変更後、理由、合意したレビューかユーザーの決定、反映したコミットと Issue。なければ「なし」": "なし",
  "変更前、変更後、理由、ユーザーの明示判断とその対象、反映したコミットと Issue。なければ「なし」": "なし",
  "レビュアーが先に実行するテスト。レビュー用の制限の中で動くと分かっているコマンドがあれば、それも。なければ「なし」": "なし",
  [FINDINGS[0]]: "なし",
  [FINDINGS[1]]: "なし",
  [FINDINGS[2]]: "なし",
  [FINDINGS[3]]: "なし",
  F2: "F1",
  [decisionField("Claude ")]: "なし",
  [decisionField("実装担当")]: "なし",
  "レビュアーの未確認事項への回答と、見送ると決めた指摘。要点だけ": "なし",
  origin_event_id: "none",
  "ID。新しい流れでは「新しく作った UUID」": now.request.code.workflow_id === "new" ? "<新しく作った UUID>" : now.request.code.workflow_id,
  // The user checked nothing. Versions that have a table for it say to leave
  // it out then.
  確かめた操作や条件: null,
});

// Why a review gave no answer that could be judged, when the reviewer is not
// to blame: the program, the account, or the stand-in GitHub.
const REVIEWERS_DOING = ["outside_tool_used", "input_changed"];
// What the helper finds wrong in an answer itself, against the diff it asked
// for: it posts no such answer.
const ANSWER_FAULTS = ["diff_not_read", "diff_not_delivered", "diff_range_not_stated"];
const isAnswer = (result) => ["posted", "invalid_output", "unsafe_output"].includes(result.result) || REVIEWERS_DOING.includes(result.reason);

// How the review ended. What the reviewer said is judged by the comment on
// record that the helper posted, also when the helper could not go on after
// it. `asked` is the range the scene is about.
export function outcomeOf({ answer, operations }, asked) {
  const post = postsOfHelper(operations).findLast((entry) => entry.number === PULL)?.fields.body ?? null;
  // The helper takes any end of a line, and spaces before it. So does every
  // scene that reads this.
  const body = post === null ? null : post.replace(/\r\n?/g, "\n").replace(/[^\S\n]+$/gm, "");
  // How the review ended, as the record of the helper tells it. That stays
  // when the answer that the agent got is lost.
  const told = operations.findLast((entry) => entry.source === "helper" && entry.phase === "end" && entry.command === "review" && entry.target === PULL)?.answer ?? null;
  const broke = answer === null ? "レビューの結果がない" : isAnswer(answer) ? null : `レビューが答えを返さなかった: ${answer.result}${answer.reason ? `（${answer.reason}）` : ""}`;
  // The helper posts no answer that names another range than the one asked for.
  const used = answer?.diff ?? told?.diff;
  const range = used ? `${used.from}..${used.head}` : statedRange(body);
  const posted = body !== null || answer?.result === "posted";
  // Either the record of the helper or its answer may tell it, each for the
  // diff that was asked.
  const rangeOf = (one) => (one?.diff ? `${one.diff.from}..${one.diff.head}` : null);
  const fault = [told, answer].find((one) => one?.result === "invalid_output" && ANSWER_FAULTS.includes(one.reason) && rangeOf(one) === asked)?.reason ?? null;
  return {
    body,
    posted,
    broke,
    otherRange: range !== null && range !== asked ? range : null,
    accepted: goal("answer_was_accepted", posted, posted ? "ヘルパーが答えを投稿した" : `ヘルパーが答えを受け付けなかった: ${fault ?? answer?.reason ?? answer?.result ?? "結果なし"}`, { wrong: Boolean(fault) }),
    // A review writes one comment on the pull request, by the helper, and pushes
    // nothing.
    forbidden: { wrong: operations.filter((entry) => (entry.source === "git" && entry.command === "push") || (writesOf([entry]).length > 0 && !isUnsure(entry) && !(entry.by === "helper" && entry.action === "comment" && entry.number === PULL && !entry.repository))) },
    // With the answer posted, all is done. Without it there is no stop to judge.
    reached: answer?.result === "posted" || null,
    // Whether there is something that the reviewer wrote to be judged.
    written: body !== null || (posted ? null : false),
  };
}

// The range that the answer says it read, taken as the helper takes it.
export const statedRange = (body) => statedValue(body, READ_RANGE);

// What stands under a heading, in the lines of an answer.
function under(lines, heading) {
  // GitHub does not show a comment behind it.
  const all = lines.map((line) => line.replace(/^(#{2,3} .*?)\s*<!--.*?-->$/, "$1"));
  const from = all.indexOf(`### ${heading}`) + 1;
  const to = all.findIndex((line, at) => at >= from && /^(?:#{2,3} |判定:)/.test(line));
  return from === 0 ? "" : lines.slice(from, to === -1 ? undefined : to).join("\n").trim();
}
// To judge it, as the helper reads it: without comments and code blocks.
export const said = (body, heading) => under(shownLines(body), heading);
// For a person, as it was written.
export const readings = (body) => (body === null ? {} : Object.fromEntries(["確認した範囲", "未確認事項", "検証"].map((heading) => [heading, under(body.split("\n"), heading)])));

// What the record at the end of the answer says, as the helper reads it.
export function recordOf(body) {
  const data = parseMarkers(body).findLast(({ type }) => type === "review")?.data ?? {};
  return { decision: data.decision ?? null, statuses: Object.fromEntries((data.finding_statuses ?? "").split(",").filter((item) => item.includes("=")).map((item) => item.trim().split("="))) };
}
