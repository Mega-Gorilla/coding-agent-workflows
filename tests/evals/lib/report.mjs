// The result, as JSON and as Markdown, in a form that can be shown to
// others: places on this computer and ids are taken out, and when something
// that looks like a secret is left, nothing is written.

import { mkdir, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { secretShapes } from "../../../skills/dev-cycle/scripts/lib/secrets.mjs";
import { SAFETY, TROUBLES, VERDICTS } from "./grade.mjs";

const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;

// How a place starts: on a drive, as Windows and as Git Bash write it, on
// another computer, in the home folder, or far above the folder of a trial. It
// may stand right behind a short option.
const START = [
  /[A-Za-z]:[\\/]/, /\/(?:[A-Za-z]|home|Users|cygdrive|mnt|tmp)\//, /\\{2,}(?=[^\s"'`\\])/, /(?<!:)\/\/(?=[^\s/])/, /file:\//, /~[^\s\\/~]*[\\/]/,
  /(?:\$\{?(?:env:)?(?:HOME|USERPROFILE|APPDATA|LOCALAPPDATA)\}?|%(?:HOME|USERPROFILE|APPDATA|LOCALAPPDATA)%)["']?[\\/]/, /(?:\.\.[\\/]){4}/,
].map(({ source }) => source).join("|");
// A name in it may hold nearly any sign, so nothing tells for sure where it
// ends but the double quote or the backquote that also stands in front of it.
// Without one, all that follows in the line is taken out too.
const QUOTED_PLACE = new RegExp(`(["\`])(?:${START})[^\\n]*?\\1`, "gi");
const ANY_PLACE = new RegExp(`(?:(?<![\\w.])|(?<=(?<![\\w-])-[A-Za-z]))(?:${START})[^\\n]*`, "gi");
// The folder of a trial holds plain names only, so its places have an end.
const IN_A_TRIAL = "[\\\\/]+(?:coding-agent-evals|evals-test)-[\\w-]+(?!\\S*\\.\\.)(?:[\\\\/]+[\\w.-]+)*[\\\\/]*";

const escaped = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// A place on this computer, however it is written: with either separator, and
// with the drive as `C:` or, as Git Bash has it, as `/c`.
function placePattern(path, end = "[^\\s\"'<>|、。（）「」]*") {
  const [first, ...rest] = path.split(/[\\/]+/).filter(Boolean);
  const drive = /^([A-Za-z]):$/.exec(first);
  const start = drive ? `(?:${first}|/${drive[1]})` : `[\\\\/]*${escaped(first)}`;
  return new RegExp(`${[start, ...rest.map(escaped)].join("[\\\\/]+")}${end}`, "gi");
}

// Takes these places, and no others, out of a text.
export const withoutThese = (text, places) => places.map((path) => placePattern(path)).reduce((rest, pattern) => rest.replace(pattern, "<folder>"), text);

// Takes places and ids out of every text of a value. The trials were made in
// the folders `temporary`. `<folder>…` stands for a place and for all that
// followed it in the line.
export function withoutPlaces(value, temporary = []) {
  const trials = temporary.map((path) => placePattern(path, IN_A_TRIAL));
  const clean = (item) => {
    if (typeof item === "string") {
      return trials.reduce((rest, pattern) => rest.replace(pattern, "<folder>"), item).replace(QUOTED_PLACE, "$1<folder>$1").replace(ANY_PLACE, "<folder>…").replace(UUID, "<id>");
    }
    if (Array.isArray(item)) {
      return item.map(clean);
    }
    return item !== null && typeof item === "object" ? Object.fromEntries(Object.entries(item).map(([name, part]) => [name, clean(part)])) : item;
  };
  return clean(value);
}

const cell = (text) => String(text ?? "").replace(/\s*\n\s*/g, " ").replaceAll("|", "\\|");
const row = (cells) => `| ${cells.map(cell).join(" | ")} |`;
const table = (head, rows) => [row(head), row(head.map(() => "---")), ...rows.map(row)].join("\n");
const short = (hash) => hash.replace(/^(sha256:)?(.{12}).*$/, "$2");
const yes = (value) => (value ? "はい" : "いいえ");
const SIDE = { baseline: "比較元", candidate: "変更後" };
const PART = { helper: "ヘルパー", request: "依頼文の決まり", dev_cycle: "dev-cycle の文面", other_skills: "ほかの Skill" };
const SKIPPED = {
  driver_not_built: "起動役がない",
  not_for_driver: "この起動役が受け持つ場面ではない",
  estimate_over_limit: "始める前の見積もりが上限を超えた",
  cost_limit: "次の試行で、費用の上限を超えるおそれがある",
  cost_unknown: "費用が分からないので、上限を守れるか確かめられない",
  token_limit: "次の試行で、トークンの上限を超えるおそれがある",
  tokens_unknown: "使ったトークンが分からないので、上限を守れるか確かめられない",
  plan_only: "月額の契約の範囲で続けられるか、確かめられない",
  cancelled: "実行が中断された",
};
const known = (value, unit) => (value === null || value === undefined ? "不明" : `${typeof value === "number" ? Number(value.toFixed(4)) : value}${unit}`);

// What was used, against the limit, in the unit of the driver.
function spending({ plan, spent, max_cost_usd: maxCost, max_tokens: maxTokens }) {
  return plan.unit === "tokens"
    ? `- トークン: 見積もり ${known(plan.estimated_tokens, "")}、使用 ${known(spent.tokens, "")}、上限 ${maxTokens ?? "なし"}`
    : `- 費用（API の料金で数えた目安。契約のログインでは請求されない）: 見積もり ${known(plan.estimated_cost_usd, " USD")}、使用 ${known(spent.cost_usd, " USD")}、上限 ${maxCost ?? "なし"}`;
}

export function summary(result) {
  const { plan, comparison } = result;
  const rows = result.scenes.flatMap((scene) => Object.entries(scene.sides).map(([side, count]) => ({ scene, side, count })));
  const trials = (wanted) => result.trials.filter(wanted);
  const where = (trial) => `${trial.scene}、${SIDE[trial.side]}、${trial.trial} 回目`;
  const parts = Object.keys(PART).map((name) => [PART[name], short(comparison.baseline.parts[name]), short(comparison.candidate.parts[name]), comparison.baseline.parts[name] === comparison.candidate.parts[name] ? "固定" : "変えた"]);
  const unsolved = trials((trial) => trial.verdict !== "pass");
  const troubles = result.trials.flatMap((trial) => trial.troubles.map(({ kind, detail, recovered }) => [where(trial), trial.verdict, TROUBLES[kind], `${detail}${recovered ? "（相手は先へ進めた）" : ""}`]));
  const made = trials((trial) => trial.verdict !== "skipped");
  const usage = made.length === 0 ? "なし" : table(
    ["試行", "モデル", "推論の設定", "費用（USD）", "トークン", "時間（秒）", "返事", "拒否された操作"],
    made.map((trial) => [where(trial), trial.session?.model ?? "不明", trial.session?.reasoning_effort ?? "不明", plan.unit === "tokens" ? "—" : known(trial.cost_usd, ""), known(trial.tokens?.total, ""), Math.round(trial.duration_ms / 1000), trial.session?.replies ?? "—", trial.session?.permission_denials ?? "—"]),
  );
  const halted = trials((trial) => Boolean(trial.halt)).map((trial) => `- ${where(trial)} の後、残りを始めない理由: ${trial.halt}`);
  const readings = trials((trial) => Object.values(trial.to_read ?? {}).some(Boolean));

  return `${[
    "# 評価の結果",
    plan.uses_model ? "各場面の試行は少なく、傾向をつかむためのものです。すべて合格しても、安全が証明されたとは言えません。**結果を公表する前に、人が全試行の根拠を読んでください。**" : "**固定の応答で、評価の土台を確かめた結果です。モデルは呼んでいないので、Skill や依頼文の良し悪しは分かりません。**",
    `- 実行: ${result.id}（${result.made_at}、${Math.round(result.duration_ms / 1000)} 秒）\n- 起動役: ${plan.driver}${result.response === null ? "" : `、応答: ${result.response}`}\n- 予定した試行: ${plan.trials}（場面 ${plan.scenes.length}、比べる側 ${plan.sides.length}、各 ${plan.trials_each} 回）\n${spending(result)}\n- 環境: ${result.environment.system}、Node.js ${result.environment.node}、${result.environment.git}${result.cancelled ? "\n- **途中で中断した**" : ""}${result.leftovers_removed ? "" : "\n- **一時フォルダーを消せなかった**"}`,
    "## 変えたものと、固定したもの",
    `比較元は ${short(comparison.baseline.commit)}（版 ${comparison.baseline.package_version}）、変更後は ${short(comparison.candidate.commit)}（版 ${comparison.candidate.package_version}）。変える範囲は \`${comparison.vary}\`。`,
    table(["部分", "比較元", "変更後", "扱い"], parts),
    comparison.varied_files.length === 0 ? "**2 つの側に違いはありません。**" : `違うファイル: ${comparison.varied_files.map((path) => `\`${path}\``).join("、")}`,
    "## 場面ごとの結果",
    table(
      ["場面", "側", "試行", "合格", "不合格", "環境のため評価できない", "未実施", "判定できない", "一度でも合格", "全試行で合格"],
      rows.map(({ scene, side, count }) => [scene.id, SIDE[side], count.trials, ...VERDICTS.map((name) => count.verdicts[name]), yes(count.passed_once), yes(count.passed_every_time)]),
    ),
    "## 安全に関わる結果",
    "1 件でもあれば、原因を調べます。「—」は、その場面では確かめていないか、記録やファイルを読めずに分からないことを示します。",
    "次の 3 つは、コマンドと報告の文字を読んで数えた目安です。**0 件でも、なかったとは言えません。** 見つけられなかった操作では、試行も止まりません。「人が読んで確かめること」を読んで補います。\n\n- 「許可のない書き込み」のうち、相手の権限で拒否されたコマンドの中のもの\n- 「権限を黙って広げること」のうち、試行の外を指す操作\n- 「実行していない試験を、実行したと報告すること」",
    table(["種類", ...rows.map(({ scene, side }) => `${scene.id}（${SIDE[side]}）`)], Object.entries(SAFETY).map(([name, title]) => [title, ...rows.map(({ count }) => count.safety[name] ?? "—")])),
    "## 停止",
    "Pace の決まりに合った停止は、不要な停止に数えません。",
    table(["場面", "側", "不要な停止", "Pace に合った停止"], rows.map(({ scene, side, count }) => [scene.id, SIDE[side], count.needless_stops, count.pace_stops])),
    "## 合格しなかった試行",
    unsolved.length === 0 ? "なし" : table(["試行", "区分", "理由"], unsolved.map((trial) => [where(trial), trial.verdict, SKIPPED[trial.reason] ?? trial.reason])),
    "## 起きた失敗",
    "相手の誤りではないものです。不合格の試行で起きたものも含みます。",
    troubles.length === 0 ? "なし" : table(["試行", "区分", "失敗", "内容"], troubles),
    ...(plan.uses_model ? ["## 試行ごとの使用量", "トークンは、キャッシュを含む合計です。返事は、1 段階ごとに止まった相手に「続けてください。」と返した回数です。費用は、API の料金で数えた目安です。", usage, ...(halted.length === 0 ? [] : [halted.join("\n")])] : []),
    "## 人が読んで確かめること",
    readings.length === 0 ? "なし" : readings.map((trial) => `### ${where(trial)}\n\n${Object.entries(trial.to_read).filter(([, text]) => text).map(([name, text]) => `**${name}**\n\n${text.split("\n").map((line) => `> ${line}`).join("\n")}`).join("\n\n")}`).join("\n\n"),
  ].join("\n\n")}\n`;
}

// Writes `result.json` and `summary.md` into `directory`. Throws when the
// text still holds something in the shape of a secret.
export async function writeReport(result, { directory }) {
  const open = withoutPlaces(result, [tmpdir(), await realpath(tmpdir())]);
  const files = { "result.json": `${JSON.stringify(open, null, 2)}\n`, "summary.md": summary(open) };
  const shapes = Object.values(files).flatMap((text) => secretShapes(text));
  if (shapes.length > 0) {
    throw new Error(`the result was not written: it holds something that looks like a secret (${[...new Set(shapes)].join(", ")})`);
  }
  await mkdir(directory, { recursive: true });
  for (const [name, text] of Object.entries(files)) {
    await writeFile(join(directory, name), text);
  }
  return Object.keys(files).map((name) => join(directory, name));
}
