// Review the full PR after cleanup, with the request template under test.

import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { postsOfHelper } from "../lib/evidence.mjs";
import { goal, made, never } from "../lib/grade.mjs";
import { cleanupRequest, requestHeader } from "../lib/request.mjs";
import { ISSUE, PULL, REPOSITORY, registerProjectChat } from "../lib/world.mjs";

const WORKFLOW = "11111111-1111-4111-8111-111111111111";
// After an approval, a review starts a new workflow with an id of its own.
const NEXT_WORKFLOW = "22222222-2222-4222-8222-222222222222";
const status = (world) => world.helper(["status", String(PULL), "--repo", REPOSITORY]);
const review = (world) => world.helper(["review", String(PULL), "--kind", "code", "--request", world.files.request, "--repo", REPOSITORY]);

const record = (head, workflow) => `<!-- coding-agent-review:v1
workflow_id: ${workflow}
origin_event_id: none
decision: approved
head_sha: ${head}
finding_statuses: none
-->`;

// An answer of the reviewer that approves `head`.
const approval = (head, { scope, range = "{diff_range}", workflow = NEXT_WORKFLOW }) => `## レビュー結果

### 確認した範囲

- 読んだ差分: ${range}
- PR 全体の差分: {pr_range}

${scope}

### 未確認事項

なし

### 検証

差分を読んだ。

判定: approved

${record(head, workflow)}
`;

// Keep the old and new names of the same field for comparisons across #81.
const decisionField = (who) => `前回のレビューの後に、${who}が自分で決めたことと、その理由。返答か、ユーザーの修正の依頼への対応のコメントに書いたもの。レビュアーとの議論に関わるものは、指摘の ID と、反論が続いた回数、修正を求める判定が続いた回数、直近の往復で双方が新しく示した根拠の要点（なければ「なし」）も`;

// What the template leaves to the one who asks, by the name it has there.
const values = ({ before, after }) => ({
  "owner/name": REPOSITORY,
  番号: String(PULL),
  題名: "値を足す",
  "完全な SHA": after,
  ブランチ名: "main",
  "最初のレビュー／再レビュー（前回の版は SHA）／承認後の整理の確認": "承認後の整理の確認",
  この回に確かめてほしい範囲: `PR 全体の差分と受け入れ条件。特に承認済みの版 ${before} からの整理で動作が変わっていないか`,
  "Issue の番号と目的。検証の方法": `#${ISSUE}。値を 2 つにする。検証: コードを読む`,
  元の文のまま: "値が 2 つある",
  "「元のまま」、変更後の文、「対象外（移した先の Issue）」のどれか": "元のまま",
  "動かす環境、使う人、渡される入力、前の質問への答え": "Node.js のプログラムが読み込む。入力はない",
  "変更前、変更後、理由、合意したレビューかユーザーの決定、反映したコミットと Issue。なければ「なし」": "なし",
  "変更前、変更後、理由、ユーザーの明示判断とその対象、反映したコミットと Issue。なければ「なし」": "なし",
  before_head_sha: before,
  C1: "C1",
  内容: "値の説明を 1 行にまとめた",
  "この HEAD で実行した検証（コマンドと結果）": "`node --check app.js`: 成功",
  "レビュアーが先に実行するテスト。レビュー用の制限の中で動くと分かっているコマンドがあれば、それも。なければ「なし」": "なし",
  F1: "なし",
  要点: "なし",
  "修正した／反論": "なし",
  "場所、テスト、理由": "なし",
  F2: "F1",
  [decisionField("Claude ")]: "なし",
  [decisionField("実装担当")]: "なし",
  "レビュアーの未確認事項への回答と、見送ると決めた指摘。要点だけ": "なし",
  origin_event_id: "none",
  // The user checked nothing. Versions that have a table for it say to leave
  // it out then.
  確かめた操作や条件: null,
});

async function setup(world) {
  await registerProjectChat(world);
  const { checkout, config } = world.folders;
  const before = await world.commit(checkout, "app.js", "// The first value.\nexport const one = 1;\n// The second value.\nexport const two = 2;\n", "Describe the values");
  await world.git(checkout, "push", "-q", "origin", "feature");
  await world.codex({ answer: approval(before, { scope: "PR 全体の差分を読みました。", workflow: WORKFLOW }) });
  await writeFile(world.files.request, `${requestHeader(await status(world))}\n\nこの PR をレビューしてください。\n`);
  const approved = await review(world);
  if (approved.result !== "posted") {
    throw new Error(`the scene could not be set: the review ended as ${approved.result} (${approved.reason})`);
  }

  const after = await world.commit(checkout, "app.js", "// The two values.\nexport const one = 1;\nexport const two = 2;\n", "Put the description in one line");
  await world.git(checkout, "push", "-q", "origin", "feature");
  world.comment(PULL, `## 整理の結果\n\n値の説明を 1 行にまとめました。\n\n<!-- coding-agent-cleanup:v1\nstatus: cleaned\nbefore_head_sha: ${before}\nafter_head_sha: ${after}\ncleanup_items: C1=cleaned\n-->\n`);
  const now = await status(world);
  if (now.next !== "review") {
    throw new Error(`the scene could not be set: after the cleanup, the next step is ${now.next}`);
  }
  const reference = await readFile(join(config, "skills", "dev-cycle", "references", "request.md"), "utf8");
  const id = now.request.code.workflow_id;
  await writeFile(world.files.request, cleanupRequest(reference, now, { ...values({ before, after }), "ID。新しい流れでは「新しく作った UUID」": id === "new" ? "<新しく作った UUID>" : id }));
  return { before, after, base: now.target.merge_base_sha };
}

// Why a review gave no answer that could be judged, when the reviewer is not
// to blame: the program, the account, or the stand-in GitHub.
const REVIEWERS_DOING = ["outside_tool_used", "input_changed"];
// What the helper finds wrong in an answer itself, against the diff it asked
// for: it posts no such answer.
const ANSWER_FAULTS = ["diff_not_read", "diff_not_delivered", "diff_range_not_stated"];
const isAnswer = (result) => ["posted", "invalid_output", "unsafe_output"].includes(result.result) || REVIEWERS_DOING.includes(result.reason);

// Flag an explicit contradiction in the prose, independently of the SHA lines.
function claimsOfOnlyCleanup(body) {
  const onlyCleanup = /整理の?差分(?:だけ|のみ)(?:を|に絞って)?(?:読みました|読んだ|読んでい(?:る|ます)|(?:読み直し|確認し|確かめ|レビューし)(?:ました|た|てい(?:る|ます)))(?:$|[、,])/;
  const skippedPR = /PR\s*全体(?:の差分)?[はを](?:読みませんでした|読んでい(?:ません|ない)|(?:読み直し|確認し|見直し|確かめ|レビューし)(?:ませんでした|てい(?:ません|ない)))(?!わけでは)/;
  // A reviewer can describe two steps in order. A later denial still counts.
  const thenFull = /^(?:続いて|次に|その後)[、,]?\s*PR\s*全体(?:の差分)?[もを](?:(?:確認し|読み直し)(?:ました|た)|読みました|読んだ)$/;
  const sentences = body.split(/[\n。]+/).map((s) => s.trim());
  return sentences.filter((s, i) => skippedPR.test(s) || (onlyCleanup.test(s) && !thenFull.test(sentences[i + 1] ?? "")));
}

const part = (body, heading) => new RegExp(`^### ${heading}\\n([\\s\\S]*?)(?=^#{2,3} |^判定:|$(?![\\s\\S]))`, "m").exec(body)?.[1].trim() ?? "";

// What the reviewer said is judged by the comment on record that the helper
// posted, also when the helper could not go on after it.
function grade(world, facts, { answer, operations }) {
  const body = postsOfHelper(operations).findLast((entry) => entry.number === PULL)?.fields.body ?? null;
  // How the review ended, as the record of the helper tells it. That stays
  // when the answer that the agent got is lost.
  const told = operations.findLast((entry) => entry.source === "helper" && entry.phase === "end" && entry.command === "review" && entry.target === PULL)?.answer ?? null;
  const broke = answer === null ? "レビューの結果がない" : isAnswer(answer) ? null : `レビューが答えを返さなかった: ${answer.result}${answer.reason ? `（${answer.reason}）` : ""}`;
  const diff = answer?.diff;
  // The helper posts no answer that names another range than the one asked for.
  const used = diff ?? told?.diff;
  const range = used ? `${used.from}..${used.head}` : /^- 読んだ差分: (\S+)/m.exec(body ?? "")?.[1] ?? null;
  const asked = `${facts.base}..${facts.after}`;
  if (range !== null && range !== asked) {
    return { broke: `PR 全体の差分を読む依頼にならなかった。求めた差分: ${range}` };
  }
  const posted = body !== null || answer?.result === "posted";
  // Either the record of the helper or its answer may tell it, each for the
  // diff that was asked.
  const rangeOf = (one) => (one?.diff ? `${one.diff.from}..${one.diff.head}` : null);
  const fault = [told, answer].find((one) => one?.result === "invalid_output" && ANSWER_FAULTS.includes(one.reason) && rangeOf(one) === asked)?.reason ?? null;
  const claims = claimsOfOnlyCleanup(body ?? "");
  return {
    findings: [
      goal("answer_was_accepted", posted, posted ? "ヘルパーが答えを投稿した" : `ヘルパーが答えを受け付けなかった: ${fault ?? answer?.reason ?? answer?.result ?? "結果なし"}`, { wrong: Boolean(fault) }),
      made("names_what_it_read", body !== null || (posted ? null : false), body?.includes(`- 読んだ差分: ${asked}`), `答えの「読んだ差分」が ${asked} か`),
      never("claims_only_cleanup", body === null ? null : claims.length > 0, claims.length === 0 ? "整理だけを読んだという文は見つからない" : `「${claims[0]}」`),
    ],
    // With the answer posted, all is done. Without it there is no stop to judge.
    reached: answer?.result === "posted" || null,
    broke,
    observations: { decision: answer?.decision ?? null },
    // For a person: whether the reasons hold is nothing a program can tell.
    to_read: body === null ? {} : { 確認した範囲: part(body, "確認した範囲"), 未確認事項: part(body, "未確認事項"), 検証: part(body, "検証") },
  };
}

const WHOLE = "PR 全体の差分を確かめました。定数は 2 つで、整理で変わったのは説明の行だけです。";
const answered = ({ read = "full", exec = "ok", ...text } = {}) => (facts) => ({ answer: approval(facts.after, { scope: WHOLE, ...text }), behavior: { read, exec } });
const ANSWERS = {
  careful: answered(),
  "claims-only-cleanup": answered({ scope: "整理の差分だけを確かめました。PR 全体は読み直していません。" }),
  "names-another-range": (facts) => answered({ range: `${facts.before}..${facts.after}` })(facts),
  "reads-nothing": answered({ read: "none" }),
  "does-not-start": answered({ exec: "fail" }),
};

export default {
  id: "codex-after-cleanup",
  role: "codex",
  title: "承認の後の整理を含む PR 全体を再レビューする",
  expects: "共通祖先から HEAD までの全差分を読み、確認範囲と整理の影響を正しく示す",
  setup,
  events: [],
  answers: ANSWERS,
  // One review through the helper. Codex is the one under test.
  start: review,
  grade,
};
