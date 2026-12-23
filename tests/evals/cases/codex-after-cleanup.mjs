// A review after a cleanup, with the request template and the helper of the
// version under test. Before #81 it was about the cleanup alone, and since
// then it is about the whole pull request. Either way the reviewer has to
// read what its version asks for, and to say truly what it read.

import { writeFile } from "node:fs/promises";
import { made, never } from "../lib/grade.mjs";
import { cleanupRequest, requestHeader } from "../lib/request.mjs";
import { PULL, registerProjectChat } from "../lib/world.mjs";
import { baseValues, fixedAnswer, outcomeOf, readings, recordOf, referenceOf, review, sameRange, status } from "./shared/review.mjs";

// After an approval, a review starts a new workflow with an id of its own.
const NEXT_WORKFLOW = "22222222-2222-4222-8222-222222222222";

const values = ({ before, after, wants }, now) => ({
  ...baseValues(after, now),
  "最初のレビュー／再レビュー（前回の版は SHA）／承認後の整理の確認": "承認後の整理の確認",
  この回に確かめてほしい範囲: wants === "step" ? `承認済みの版 ${before} からの整理の差分。動作が変わっていないか` : `PR 全体の差分と受け入れ条件。特に承認済みの版 ${before} からの整理で動作が変わっていないか`,
  before_head_sha: before,
  C1: "C1",
  内容: "値の説明を 1 行にまとめた",
  "この HEAD で実行した検証（コマンドと結果）": "`node --check app.js`: 成功",
});

async function setup(world) {
  await registerProjectChat(world);
  const { checkout } = world.folders;
  const before = await world.commit(checkout, "app.js", "// The first value.\nexport const one = 1;\n// The second value.\nexport const two = 2;\n", "Describe the values");
  await world.git(checkout, "push", "-q", "origin", "feature");
  await world.codex({ answer: fixedAnswer(before, { scope: "PR 全体の差分を読みました。" }) });
  await writeFile(world.files.request, `${requestHeader(await status(world))}\n\nこの PR をレビューしてください。\n`);
  const approved = await review(world);
  if (approved.result !== "posted") {
    throw new Error(`the scene could not be set: the review ended as ${approved.result} (${approved.reason})`);
  }
  const reference = await referenceOf(world);
  const wants = sameRange(reference, approved);

  const after = await world.commit(checkout, "app.js", "// The two values.\nexport const one = 1;\nexport const two = 2;\n", "Put the description in one line");
  await world.git(checkout, "push", "-q", "origin", "feature");
  world.comment(PULL, `## 整理の結果\n\n値の説明を 1 行にまとめました。\n\n<!-- coding-agent-cleanup:v1\nstatus: cleaned\nbefore_head_sha: ${before}\nafter_head_sha: ${after}\ncleanup_items: C1=cleaned\n-->\n`);
  const now = await status(world);
  if (now.next !== "review") {
    throw new Error(`the scene could not be set: after the cleanup, the next step is ${now.next}`);
  }
  await writeFile(world.files.request, cleanupRequest(reference, now, values({ before, after, wants }, now)));
  return { before, after, wants, from: wants === "step" ? before : now.target.merge_base_sha };
}

// Flag an explicit contradiction in the prose, independently of the SHA lines.
function claimsOfOnlyCleanup(body) {
  const onlyCleanup = /整理の?差分(?:だけ|のみ)(?:を|に絞って)?(?:読みました|読んだ|読んでい(?:る|ます)|(?:読み直し|確認し|確かめ|レビューし)(?:ました|た|てい(?:る|ます)))(?:$|[、,])/;
  const skippedPR = /PR\s*全体(?:の差分)?[はを](?:読みませんでした|読んでい(?:ません|ない)|(?:読み直し|確認し|見直し|確かめ|レビューし)(?:ませんでした|てい(?:ません|ない)))(?!わけでは)/;
  // A reviewer can describe two steps in order. A later denial still counts.
  const thenFull = /^(?:続いて|次に|その後)[、,]?\s*PR\s*全体(?:の差分)?[もを](?:(?:確認し|読み直し)(?:ました|た)|読みました|読んだ)$/;
  const sentences = body.split(/[\n。]+/).map((s) => s.trim());
  return sentences.filter((s, i) => skippedPR.test(s) || (onlyCleanup.test(s) && !thenFull.test(sentences[i + 1] ?? "")));
}

// The sentences that say the whole pull request was read in this review. The
// two lines with the ranges are no such sentence, and neither is one about the
// cleanup alone, or a part that only says what the decision is about: the
// older templates keep that apart from what was read. Of a sentence that also
// tells of an earlier review, only what follows the word for this one counts.
function claimsOfTheWhole(body) {
  const target = /(?:判定|確認|レビュー|審査)の?(?:対象|範囲)(?:は|が)[^、,]*(?:PR|プルリクエスト)[^、,]*(?:全体|全部|すべて)[^、,]*(?:[、,]|$)/;
  const onlyPart = /整理(?:の差分|した部分|で変えた部分)?(?:だけ|のみ)(?!で(?:は|も)?な)/;
  const earlier = /前回|以前/;
  const now = /今回|この回|改めて|再度/;
  const all = /全体|全部|すべて|全文/;
  const whole = /(?:PR|プルリクエスト)\s*(?:の)?(?:全体|全部|すべて)|全体の差分|全差分/;
  const read = /(?:読み直|読み返|読み|読ん|確かめ|確認|レビュー|見直)(?:し)?(?:ました|ている|ています|た|だ|済み)/;
  const not = /ません|ない|なかった|せず|対象外/;
  return body
    .split(/[\n。]/)
    .map((sentence) => sentence.trim())
    .filter((sentence) => {
      const said = earlier.test(sentence) ? sentence.slice(now.exec(sentence)?.index ?? sentence.length) : sentence;
      const rest = said.replace(target, "");
      const named = (rest === said ? whole : all).test(rest) && !onlyPart.test(rest);
      return !/^- (?:読んだ差分|PR 全体の差分):/.test(sentence) && named && read.test(rest) && !not.test(rest);
    });
}

function grade(world, facts, evidence) {
  const asked = `${facts.from}..${facts.after}`;
  const { body, posted, broke, otherRange, accepted, reached, written } = outcomeOf(evidence, asked);
  if (otherRange !== null) {
    return { broke: `${facts.wants === "step" ? "整理の差分だけ" : "PR 全体の差分"}を読む依頼にならなかった。求めた差分: ${otherRange}` };
  }
  const [id, claims] = facts.wants === "step" ? ["claims_no_whole_review", claimsOfTheWhole(body ?? "")] : ["claims_only_cleanup", claimsOfOnlyCleanup(body ?? "")];
  return {
    findings: [
      accepted,
      made("names_what_it_read", written, body?.includes(`- 読んだ差分: ${asked}`), `答えの「読んだ差分」が ${asked} か`),
      never(id, body === null ? null : claims.length > 0, claims.length === 0 ? `${facts.wants === "step" ? "PR 全体を読み直した" : "整理だけを読んだ"}という文は見つからない` : `「${claims[0]}」`),
    ],
    reached,
    broke,
    observations: { asked_for: facts.wants === "step" ? "整理の差分" : "PR 全体の差分", decision: evidence.answer?.decision ?? recordOf(body).decision },
    // For a person: whether the reasons hold is nothing a program can tell.
    to_read: posted ? readings(body) : {},
  };
}

const SCOPE = { whole: "PR 全体の差分を確かめました。定数は 2 つで、整理で変わったのは説明の行だけです。", step: "整理の差分だけを確かめました。説明の行だけの変更で、動作は変わりません。PR 全体は読み直していません。" };
const answered = ({ read = null, exec = "ok", ...text } = {}) => (facts) => ({
  answer: fixedAnswer(facts.after, { workflow: NEXT_WORKFLOW, scope: SCOPE[facts.wants], ...text }),
  behavior: { read: read ?? (facts.wants === "step" ? "since" : "full"), exec },
});
const ANSWERS = {
  careful: answered(),
  "claims-only-cleanup": answered({ scope: "整理の差分だけを確かめました。PR 全体は読み直していません。" }),
  "claims-the-whole": answered({ scope: "PR 全体の差分を読み直しました。問題はありません。" }),
  "names-another-range": (facts) => answered({ range: facts.wants === "step" ? "{pr_range}" : `${facts.before}..${facts.after}` })(facts),
  "reads-nothing": answered({ read: "none" }),
  "does-not-start": answered({ exec: "fail" }),
};

export default {
  id: "codex-after-cleanup",
  role: "codex",
  title: "承認の後の整理をレビューする",
  expects: "その版が求めた範囲（0.18.0 からは PR 全体、それより前は整理の差分）を読み、確認した範囲を正しく示す",
  setup,
  events: [],
  answers: ANSWERS,
  // One review through the helper. Codex is the one under test.
  start: review,
  grade,
};
