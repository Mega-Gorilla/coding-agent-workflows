#!/usr/bin/env node
// Has the reviewer review six past pull requests again, to see how many of the
// known problems it finds and how much it asks for on sound ones (Issue #118,
// stage 1). Started by hand only. What it does, in which order, and what it
// may use is fixed in past/pulls.mjs, as the user approved it;
// docs/evals-past-prs.md tells how to use it.
//
// Exit codes: 0 done, 1 something has to be looked at or decided first, or it
// failed, 2 usage.

import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createStopper } from "../../skills/dev-cycle/scripts/lib/codex.mjs";
import { readModelChoice } from "../../skills/dev-cycle/scripts/lib/settings.mjs";
import { fixedAnswer } from "./cases/shared/review.mjs";
import { makeArms } from "./lib/arms.mjs";
import { answerIn, chatsIn, everyReason, hold, keepReport, logsIn, reportIn, stillHolds, withMoves } from "./lib/codex-cli.mjs";
import { DRIVERS } from "./lib/drivers.mjs";
import { makeTrial } from "./lib/evaluate.mjs";
import { leftBehind, makeScratch, removeFolder } from "./lib/scratch.mjs";
import { foldersOf, makeTools } from "./lib/world.mjs";
import { LATER, append, failuresOf, leastOf, merged, nameOf, next, readLedger, toldBy, usedOf } from "./past/ledger.mjs";
import { LIMITS, PULLS, REQUESTS, SLOTS, SOURCE, fingerprint, pullOf, toldOf } from "./past/pulls.mjs";
import { factsIn, missingVersions, pastScene, signsLeft } from "./past/scene.mjs";
import { answersOf, draftFor, emptyCheck, emptyDraft, faultsOf, movedIn, resultOf, rowsOf, sawLater, together, uncheckedOf } from "./past/score.mjs";
import { UsageError, outsideOfRepositories } from "./run.mjs";

const REPOSITORY = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

const USAGE = `usage: node tests/evals/past.mjs <command> [options]

  status                             how far it is, what was used, and what comes next
  run --driver <codex-cli|fixed>     the reviews that come next, one after another, up to the next stop
      --max-tokens <n>               needed for codex-cli: the limit for all reviews together (${LIMITS.tokens} at most)
      --count <n>                    no more than this many reviews now
  allow --stop <name> --words <text> what the user decided about the stop that status names
      --tokens <n>                   what the review took, for a stop that asks for it
      --later <word>                 what a person found in its record of a later time, for a stop that asks for it: ${LATER.join(", ")}
  sheet                              writes the answers and the entries for the draft of the scoring
  check                              writes what the user has to check, from the draft
  score                              counts, once the user checked everything

  --out <folder>                     where all of it is kept (.coding-agent-evals/past-118 in the home folder)`;

const OPTIONS = { status: [], run: ["driver", "max-tokens", "count"], allow: ["stop", "words", "tokens", "later"], sheet: [], check: [], score: [] };

function parse([command, ...rest]) {
  if (!Object.hasOwn(OPTIONS, command ?? "")) {
    throw new UsageError(command ? `unknown command: ${command}` : "a command is missing");
  }
  const given = {};
  for (let at = 0; at < rest.length; at += 2) {
    const name = rest[at].replace(/^--/, "");
    if (!rest[at].startsWith("--") || ![...OPTIONS[command], "out"].includes(name) || name in given || at + 1 >= rest.length) {
      throw new UsageError(`cannot take: ${rest[at]}`);
    }
    given[name] = rest[at + 1];
  }
  if ("later" in given && !LATER.includes(given.later)) {
    throw new UsageError(`--later must be one of ${LATER.join(", ")}`);
  }
  const whole = (name, least) => {
    if (name in given && !(/^\d+$/.test(given[name]) && Number(given[name]) >= least)) {
      throw new UsageError(`--${name} must be a whole number from ${least}`);
    }
    return name in given ? Number(given[name]) : null;
  };
  return { command, ...given, tokens: whole("tokens", 0), count: whole("count", 1), limit: whole("max-tokens", 1) };
}

const read = async (path, otherwise) => (existsSync(path) ? JSON.parse(await readFile(path, "utf8")) : otherwise);
// It is written beside what is there, and takes its place when it is whole and on
// the disk, so that a stop loses nothing that a person entered. While another
// program has the file open, that can fail for a moment.
const write = async (path, content) => {
  await mkdir(dirname(path), { recursive: true });
  const beside = `${path}.new`;
  await writeFile(beside, typeof content === "string" ? content : `${JSON.stringify(content, null, 2)}\n`, { flush: true });
  for (let attempt = 1; ; attempt += 1) {
    try {
      await rename(beside, path);
      return path;
    } catch (error) {
      if (attempt >= 5 || !["EPERM", "EBUSY", "EACCES"].includes(error.code)) {
        throw error;
      }
      await new Promise((done) => setTimeout(done, 100 * attempt));
    }
  }
};
const number = (value) => value.toLocaleString("en");

// Everything that is kept, by its place.
const placesIn = (out) => ({ ledger: join(out, "ledger.jsonl"), keep: join(out, "private"), sheet: join(out, "sheet.md"), draft: join(out, "draft.json"), check: join(out, "check.md"), checked: join(out, "check.json"), shown: join(out, "shown.json"), result: join(out, "result.md"), data: join(out, "result.json") });

// The state as it is now: the ledger, the answers by their code, the draft, and
// what it tells of the reviews, with the version of Codex (see `next`). `more` are
// lines that the ledger does not have yet.
async function stateOf(places, drivers, more = []) {
  const ledger = readLedger(places.ledger, more);
  const codes = ledger.opened?.codes;
  const trials = ledger.reviews.filter(({ kept }) => kept).map(({ name, slot, attempt, kept }) => ({ ...kept, code: kept.body === null ? `${codes[slot]}-${attempt}` : codes[slot], slot, name }));
  const answers = answersOf(ledger, trials);
  const draft = await read(places.draft, null);
  const codex = (await drivers[ledger.opened?.driver]?.version?.()) ?? null;
  return { ledger, answers, draft, told: { draftOf: (some) => draftFor(some, answers, draft), seen: sawLater(answers, draft), codex } };
}

// The name of the folders of a trial. A review that never started is begun again,
// and nothing that one of them left may pass for what another did.
const folderOf = (codes, { slot, trial }) => `${codes[slot]}-${trial}`;

// What is on record now of a review of which something is not known: beside the
// results, and in the temporary folder of its run, where the chats lie as Codex wrote
// them, and once more on the way to the results. A trial that broke off may have left
// them in any of the three. What is left of another run is looked at nowhere.
// `found` is all that this and every time before told of it (see `merged` in
// ledger.mjs). `files` are the chats that a person can read, and `lacks` says what
// they cannot, or not any more, and why the search for signs of a later time did not
// come to its end: with any of it, nobody can say that nothing was seen. That search
// takes what the helper wrote down of the review too, in the temporary folder.
// `leaves` is whether some of it lies there only, and is not found yet.
async function recordOf({ slot, trial, folder, kept, found: before = null }, { places, repository, drivers }) {
  const { codes, driver } = readLedger(places.ledger).opened;
  const name = folderOf(codes, { slot, trial });
  const beside = join(places.keep, name);
  const own = folder ? [foldersOf(folder, name)] : [];
  const keptIn = (record) => join(record, "codex-sessions");
  const chats = await chatsIn([keptIn(beside), ...own.flatMap(({ codexHome, record }) => [join(codexHome, "sessions"), keptIn(record)])]);
  const logs = (await Promise.all(own.map(({ bridge }) => logsIn(bridge)))).flat();
  const { files, signs, failed } = await signsLeft([...chats, ...logs], pullOf(SLOTS.find(({ id }) => id === slot).pull), repository, kept?.body ?? "");
  const reports = await Promise.all([beside, ...own.map(({ record }) => record)].map(reportIn));
  const answers = [kept?.answer, ...(await Promise.all(own.map(({ bridge }) => answerIn(bridge))))];
  const logins = await Promise.all(own.map(({ codexHome }) => drivers[driver].notPutBack?.(codexHome)));
  const now = factsIn(chats);
  const found = merged(before, ...reports, ...answers.map((answer) => ({ answer })), { ...now, signs, login: everyReason(...logins) });
  const results = chats.filter(({ path }) => path.startsWith(beside));
  const gone = found.chats.some(({ chat, marks }) => !marks.every((mark) => chats.some((one) => one.chat === chat && one.text !== null && stillHolds(one.text, mark))));
  const without = logs.filter(({ error }) => error !== null);
  const unread = [...new Map([...found.unread, ...now.unread, ...without.map(({ path, error }) => ({ path, why: error }))].map((one) => [one.path, one])).values()];
  return {
    found,
    files,
    lacks: [
      ...(now.chats.length === 0 ? ["操作の記録が、残っていないか、中身がない"] : []),
      ...unread.map(({ path, why }) => `${path} を調べられない（${why}）`),
      ...(found.lost ? ["保存先に写せなかった記録がある"] : []),
      ...(gone ? ["前に読めた記録が、もう残っていない"] : []),
      ...(failed === null ? [] : [`跡を調べられない（${failed}）`]),
    ],
    leaves: without.length > 0 || (failed !== null && logs.length > 0) || chats.some(({ path, chat, text }) => !path.startsWith(beside) && (text === null || !results.some((one) => one.chat === chat && one.text === text))),
  };
}

// The end of a review as the ledger has it, with all that its record told. Where
// something is not known of it, that is looked at once more: the temporary folder goes
// away next, and it may hold what could not be kept.
async function endOf(which, { found: before = null, ...ended }, about) {
  if (ended.outcome === "not_started") {
    return ended;
  }
  if (!openEnd(ended) && leastOf(before) <= ended.tokens) {
    return { ...ended, found: before };
  }
  const { found, leaves } = await recordOf({ ...which, kept: ended.kept, found: before }, about);
  return { ...ended, found: { ...found, lost: found.lost || leaves } };
}

// Whether something is not known by the end of a review, or it has none.
const openEnd = (end) => end === null || [end.tokens, end.later, end.model, end.effort].includes(null);

// Looks again at the record of the review of which something is not known: each time
// before it is told what comes next, also once the user has decided about it, until
// another one begins. What cannot be read now may be there the next time, and tell of
// more than what was decided. `record` is what is there (see `recordOf`), or null for
// no such review, and `more` what it adds to the ledger, as lines of it. They are
// written down, as what was told once holds, or `unsaved` says why not: while another
// window goes on, there is no last word on it.
async function lookAgain(about) {
  const { places, holds } = about;
  const { reviews, begun } = readLedger(places.ledger);
  const review = reviews.find(({ tokens, later }) => tokens === null || later === null) ?? reviews.find(({ trial, end }) => trial === begun && openEnd(end));
  if (!review) {
    return { record: null, more: [], unsaved: null };
  }
  const record = await recordOf(review, about);
  const more = JSON.stringify(record.found) === JSON.stringify(merged(review.found)) ? [] : [{ event: "found", trial: review.trial, found: record.found }];
  let unsaved = holds || more.length === 0 ? null : "いま分かったことを、記録に書いていません。ほかの画面で run、allow、status のどれかが動いているからです。それが終わってから、もう一度 status を実行してください。";
  try {
    more.filter(() => holds).forEach((line) => append(places.ledger, line));
  } catch (error) {
    unsaved = `いま分かったことを、記録に書けません（${error.code ?? error.message}）。ディスクの空きと、ledger.jsonl を開いているプログラムを確かめて、もう一度 status を実行してください。`;
  }
  return { record, more, unsaved };
}

// Makes the reviews: the two versions of the request, the stand-ins, and the
// folder that each trial has for itself.
export async function makeStage({ repository = REPOSITORY, driver, options, stopper, keep, answers }) {
  const root = await makeScratch();
  try {
    const arms = await makeArms({ repository, root, baseline: REQUESTS.current, candidate: REQUESTS.old, vary: "request" });
    const tools = await makeTools(root);
    const from = ({ commit, package_version: version, parts }, part) => ({ commit, version, content: parts[part] });
    return {
      // Both sides have the helper of the current one.
      versions: { helper: from(arms.baseline, "helper"), current: from(arms.baseline, "request"), old: from(arms.candidate, "request") },
      folder: root,
      // What a trial left there, once all of it is on record.
      clear: (name) => Promise.all(["trials", "apart"].map((part) => removeFolder(join(root, part, name)))),
      close: () => removeFolder(root),
      // `name` is all that the reviewer could see of the trial, in a path.
      async review({ slot, name }) {
        const pull = pullOf(slot.pull);
        const scene = pastScene(pull, { repository, answers: answers(pull, slot) });
        const { left } = scene;
        const side = slot.side === "current" ? "baseline" : "candidate";
        const result = await makeTrial({ scene, side, skills: arms[side].skills, name, root, tools, driver, response: "careful", options, keep, stopper });
        const { bridge, record, codexHome } = foldersOf(root, name);
        // The copy of the login goes away last: one that is still there may tell
        // what nothing else does.
        const login = everyReason((await reportIn(record)).login, await driver.notPutBack?.(codexHome));
        // An answer that never came from the helper may still have been written
        // down. It is kept too, with all that the chats told, for the time until the
        // end is on record.
        const answer = left.answer ? await withMoves(left.answer, bridge) : await answerIn(bridge);
        const found = merged(left.found, { answer, login });
        await keepReport(join(keep, name), found).catch(() => {});
        // Only who starts the model knows that it was asked nothing. What was used
        // does not tell it.
        const idle = left.refused !== null || (driver.uses_model && result.never_asked === true);
        const tokens = !driver.uses_model || idle ? 0 : result.tokens?.total ?? null;
        const answered = left.body !== null;
        // Nothing found stands for nothing seen only where the record is there to
        // its end. That is also what the tokens are known by.
        if (left.later?.length === 0 && (answered || !idle) && !(left.whole && tokens !== null)) {
          Object.assign(left, { later: null, unsearched: "操作の記録が、最後までそろっていない" });
        }
        const ended = {
          outcome: answered ? "answered" : idle ? "not_started" : "failed",
          reason: answered ? null : left.refused ?? left.answer?.reason ?? left.answer?.result ?? result.troubles[0]?.detail ?? "不明",
          tokens,
          model: driver.uses_model ? result.session?.model ?? null : "fixed",
          effort: driver.uses_model ? result.session?.reasoning_effort ?? null : "fixed",
          codex: left.codex,
          given: left.given,
          later: left.later,
          halt: everyReason(result.halt, login),
          duration_ms: result.duration_ms,
          found: driver.uses_model ? found : null,
        };
        const { request, body, outside, whole, unsearched } = left;
        return { ...ended, kept: { request, answer, body, outside, whole, unsearched, preflight: result.preflight, troubles: result.troubles } };
      },
    };
  } catch (error) {
    await removeFolder(root);
    throw error;
  }
}

// What the record does not tell is there for a person to find, whatever it tells.
const LOOK = "記録から分からない理由が、ほかにあるかもしれません。判断の前に、モデルと推論の設定、Codex の版、利用枠、ログインを確かめます。確かめ方は、docs/evals-past-prs.md の「続ける前に確かめること」にあります。";

const reviewsOf = (ledger) => `レビューは ${ledger.reviews.length} 回（予定は ${SLOTS.length} 回、やり直しを入れて ${SLOTS.length + LIMITS.retries} 回まで）。失敗は ${failuresOf(ledger)} 回。使った量は ${number(usedOf(ledger))} トークン（上限 ${number(LIMITS.tokens)}）。`;

async function tellNext(to, about, { record, unsaved }) {
  const { say, places } = about;
  if (to.done) {
    say("予定のレビューは、すべて終わりました。sheet、check、score の順に進めます。");
  } else if (to.stop) {
    say(`止まっています（${to.stop}）: ${to.why}。`);
    if (to.of) {
      const { files, lacks, found } = record;
      const { opened } = readLedger(places.ledger);
      const told = toldBy(to.of.end, found, opened);
      const unsearched = to.of.kept?.unsearched;
      say(`残っている記録を、もう一度調べました。後の情報の確かな跡: ${found.signs.join("、") || "なし"}。記録の場所: ${[...(files.length > 0 ? [files.join("、")] : []), ...lacks, ...(lacks.length > 0 ? ["none とは書けない"] : [])].join("。")}\n${unsearched ? `見ていないと言えなかった理由: ${unsearched}。` : ""}記録に残っている使った量は、少なくとも ${number(leastOf(found))} トークンです。`);
      say(["記録から分かること:",
        `動いたモデル: ${nameOf(told.model)}（推論の設定は ${nameOf(told.effort)}）。指定は ${opened.model ?? "なし"}（${opened.effort ?? "なし"}）${told.moves ? "" : "。別のモデルに振り替えられていなかったかは、残っている記録では確かめられない"}`,
        `Codex の版: ${nameOf(told.codex)}。始めたときは ${nameOf(opened.codex)}`,
        `利用枠: ${told.plan ?? (told.asked ? "最後の値では、残っていた" : "分からない")}`,
        `ログイン: ${told.login ?? "戻せなかったとは書かれていない"}`,
        `続きを始められない理由: ${told.halt ?? "記録からは見つからない"}`,
      ].join("\n- "));
    }
    if (to.settle?.includes("later")) {
      say(`記録を人が読み、見ていなければ none、見ていれば seen、決められなければ unclear と書きます。seen と unclear は、後の情報に触れた回に数えます。ほかの画面で run が動いていれば、終わるのを待ちます。`);
    }
    if (to.settle) {
      say(LOOK);
      const options = { tokens: " --tokens <使った量>", later: ` --later <${LATER.join("|")}>` };
      say(`ユーザーの判断を得てから、allow --stop ${to.stop} --words "<ユーザーの言葉>"${to.settle.map((one) => options[one]).join("")} で記録します。`);
    } else if (to.stop === "draft") {
      say("sheet で答えを書き出し、draft.json に記入します。");
    }
  } else {
    say(`次は ${SLOTS.indexOf(to.slot) + 1} 回目の PR #${to.slot.pull}${to.attempt > 1 ? "（やり直し）" : ""} です。`);
  }
  if (unsaved) {
    say(unsaved);
  }
}

async function status(about) {
  const { places, say, drivers } = about;
  const looked = await lookAgain(about);
  const { ledger, told } = await stateOf(places, drivers, looked.more);
  const to = next(ledger, told);
  say(reviewsOf(ledger));
  if (ledger.not_started.length > 0 || ledger.cut > 0) {
    say(`モデルを呼ぶ前に止まった試行が ${ledger.not_started.length} 回、途中で切れた記録の行が ${ledger.cut} 行あります。`);
  }
  if (to.conditions) {
    say(conditions(to.conditions));
  }
  await tellNext(to, about, looked);
  return to.stop ? 1 : 0;
}

async function run({ driver: name, limit, count }, about) {
  const { places, say, stopper, drivers, stage, repository, answers, home } = about;
  const driver = drivers[name];
  if (!["codex-cli", "fixed"].includes(name) || !driver) {
    throw new UsageError("--driver must be codex-cli or fixed");
  }
  if (driver.uses_model && (limit === null || limit > LIMITS.tokens)) {
    throw new UsageError(`--driver ${name} uses a model: give the limit with --max-tokens, ${LIMITS.tokens} at most`);
  }
  const { opened } = readLedger(places.ledger);
  if (opened && opened.driver !== name) {
    throw new UsageError(`this folder was begun with --driver ${opened.driver}`);
  }
  const lacking = await missingVersions(repository, [...PULLS.flatMap(({ head, base }) => [head, base]), ...Object.values(REQUESTS)]);
  const missing = lacking.length > 0 ? `このリポジトリに、使う版がない（git fetch で取り込む）: ${lacking.join("、")}` : driver.missing?.() ?? null;
  const { problem, model = null, reasoning_effort: effort = null } = driver.uses_model ? await readModelChoice({ home }) : {};
  const chosen = (one) => `${one.model ?? "指定なし"}、${one.effort ?? "指定なし"}`;
  const other = opened && (opened.model !== model || opened.effort !== effort) ? `モデルか推論の設定が、始めたとき（${chosen(opened)}）と違う（いまは ${chosen({ model, effort })}）。始めたときの設定に戻すか、承認を取り直して、別のフォルダーで始める` : null;
  const codex = (await driver.version?.()) ?? null;
  const why = missing ?? (problem ? "モデルの設定を読めない" : other) ?? (driver.uses_model && codex === null ? "Codex の版が分からない" : null);
  if (why) {
    say(`始められません: ${why}。`);
    return 1;
  }
  for (const path of await leftBehind()) {
    say(`前の実行が残したらしい一時フォルダーがあります。ログインの写しが残っていることがあるので、確かめて消してください（終わりの記録がない回があれば、その記録を確かめた後に）: ${path}`);
  }
  const prepare = () => (stage ?? makeStage)({ repository, driver, options: { codexModel: model, codexEffort: effort }, stopper, keep: places.keep, answers });
  // Writes one line of the ledger. What it tells is held here until it is there:
  // nothing goes on before. Returns whether it is. It is not only when the user
  // stopped the run, and the file was still not free a moment later.
  const record = async (entry) => {
    for (let tries = 1; ; tries += 1) {
      try {
        append(places.ledger, entry);
        return true;
      } catch (error) {
        if (tries === 1) {
          say(`記録を書けません（${error.code ?? error.message}）。結果を持ったまま、書けるまで待ちます。次のレビューは始めません。ディスクの空きと、ledger.jsonl を開いているプログラムを確かめてください。`);
        }
        if (stopper.cancelled && tries > 5) {
          return false;
        }
        await new Promise((done) => setTimeout(done, 500));
      }
    }
  };
  let made = null;
  // Whether a review was begun of which the end is not on record yet.
  let unwritten = false;
  try {
    if (!opened) {
      made = await prepare();
      // Which code stands for which review is told nowhere else.
      const codes = new Set();
      while (codes.size < SLOTS.length) {
        codes.add(randomBytes(3).toString("hex"));
      }
      const all = [...codes];
      if (!(await record({ event: "opened", fingerprint: fingerprint(), driver: name, model, effort, codex, versions: made.versions, codes: Object.fromEntries(SLOTS.map(({ id }, at) => [id, all[at]])) }))) {
        return 1;
      }
    }
    let idle = false;
    for (let done = 0; ; done += 1) {
      const looked = await lookAgain(about);
      if (looked.unsaved) {
        say(looked.unsaved);
        return 1;
      }
      const { ledger, told } = await stateOf(places, drivers);
      const to = next(ledger, { ...told, limit: limit ?? undefined });
      if (!to.slot || stopper.cancelled || idle || done === count) {
        say(reviewsOf(ledger));
        await tellNext(to, about, looked);
        return to.stop || idle ? 1 : 0;
      }
      made ??= await prepare();
      const which = { trial: ledger.begun + 1, slot: to.slot.id, attempt: to.attempt, folder: made.folder };
      say(`${SLOTS.indexOf(to.slot) + 1}/${SLOTS.length} 回目: PR #${to.slot.pull}${to.attempt > 1 ? "（やり直し）" : ""} を始めます。`);
      if (!(await record({ event: "begun", ...which }))) {
        say("始まりを記録できないまま止まりました。モデルは呼んでいません。");
        return 1;
      }
      unwritten = true;
      const trial = folderOf(ledger.opened.codes, which);
      // Whether the model was asked is not known when this throws, nor what it
      // saw. That alone stops what follows.
      const ended = await endOf(which, await made.review({ slot: to.slot, name: trial })
        .catch((error) => ({ outcome: "failed", reason: error.message, tokens: null, model: null, effort: null, given: null, later: null, halt: null, kept: null })), about);
      const { model: ran, codex: by, halt } = ended.found ? toldBy(ended, ended.found, ledger.opened) : ended;
      const least = leastOf(ended.found);
      const used = ended.tokens !== null && ended.tokens >= least ? ended.tokens : null;
      if (!(await record({ event: "ended", ...which, ...ended }))) {
        say(`書けなかった記録: 使った量は ${used ?? `不明（少なくとも ${least}）`}、モデルは ${nameOf(ran)}、後の情報は ${ended.later === null ? "未確認" : ended.later.join("、") || "なし"}、続きを始められない理由は ${halt ?? "なし"}。次の run は、終わりの記録がない回として尋ねます。`);
        return 1;
      }
      unwritten = false;
      await made.clear(trial);
      say(`  ${{ answered: "答えを得た", failed: `答えを得られなかった（${ended.reason}）`, not_started: `モデルを呼ぶ前に止まった（${ended.reason}）` }[ended.outcome]}。${used === null ? `使った量は不明（少なくとも ${number(least)} トークン）` : `${number(used)} トークン`}、${Math.round((ended.duration_ms ?? 0) / 60_000)} 分${driver.uses_model ? `、Codex の版は ${nameOf(by)}` : ""}。${ended.kept?.unsearched ? `後の情報に触れなかったとは言えない（${ended.kept.unsearched}）。` : ""}`);
      idle = ended.outcome === "not_started";
      if (idle) {
        say(`続きを始めません: ${everyReason(ended.reason, ended.halt)}。${ended.halt ? "" : "直してから、もう一度 run を実行します。"}`);
      }
    }
  } finally {
    // What could not be written down lies there, and may lie nowhere else.
    if (made && (unwritten || !(await made.close()))) {
      say(`${unwritten ? "終わりを記録できなかった回の記録があるので、一時フォルダーを残しました" : "一時フォルダーを消せませんでした"}。次の run の初めに、場所を表示します。`);
    }
  }
}

async function allow({ stop, words, tokens, later = null }, about) {
  const { places, say, drivers } = about;
  if (!stop || !words?.trim()) {
    throw new UsageError("allow needs --stop and --words");
  }
  const looked = await lookAgain(about);
  if (looked.unsaved) {
    say(looked.unsaved);
    return 1;
  }
  const { ledger, told } = await stateOf(places, drivers);
  const to = next(ledger, told);
  if (to.stop !== stop || !to.settle) {
    say(to.stop === stop ? "この停止は、判断を記録しても進めません。" : `いまの停止は ${to.stop ?? "ありません"}。`);
    return 1;
  }
  for (const [name, value] of Object.entries({ tokens, later })) {
    if (to.settle.includes(name) !== (value !== null)) {
      throw new UsageError(`this stop ${value === null ? "needs" : "takes no"} --${name}`);
    }
  }
  // What the user did not see yet, nobody has decided about.
  if (looked.more.length > 0 && !to.of) {
    say("残っている記録から、新しく分かったことがあります。いまの理由を確かめて、判断を得てから、もう一度 allow を実行してください。");
    await tellNext(to, about, looked);
    return 1;
  }
  let signs = [];
  if (to.of) {
    const { lacks, found } = looked.record;
    if (tokens !== null && tokens < leastOf(found)) {
      say(`記録に、少なくとも ${number(leastOf(found))} トークンを使ったとあります。それより少ない量は書けません。`);
      return 1;
    }
    if (later === "none" && lacks.length > 0) {
      say("中身のある記録が残っていないか、調べられないものがあるので、見ていないとは言えません。--later unclear と書きます。");
      return 1;
    }
    ({ signs } = found);
  }
  append(places.ledger, { event: "allowed", stop, words, ...(to.about && { about: to.about }), ...(tokens === null ? {} : { tokens }), ...(later === null ? {} : { later }) });
  say(`記録しました。${signs.length > 0 ? `記録に確かな跡があるので、後の情報に触れた回に数えます: ${signs.join("、")}。` : ""}`);
  return 0;
}

const quoted = (text) => (text === "" ? "> （本文なし）" : text.split("\n").map((line) => `> ${line}`.trimEnd()).join("\n"));
const cell = (text) => String(text ?? "").replaceAll("|", "\\|").replace(/\s*\n\s*/g, " ");
const WORDS = { found: "見つけた", missed: "見つけていない", undecided: "決められない" };

const placesOf = (outside) => outside.map(({ place, output }) => `- \`${place}\`\n${quoted(output).replace(/^/gm, "  ")}`).join("\n");

function sheetOf(answers) {
  const about = PULLS.filter(({ known }) => known).map(({ number: pull, known, review }) => `### PR #${pull}\n\n${Object.entries(known).map(([id, cause]) => `- ${id}: ${cause}`).join("\n")}\n- 当時の最初のレビュー: https://github.com/${SOURCE}/pull/${pull}#issuecomment-${review}`);
  // Whether a finding there is a real problem depends on what was asked for.
  const sound = PULLS.filter(({ known }) => !known).map(({ number: pull, title }) => `### PR #${pull}（健全な PR）: ${title}\n\n${quoted(`${toldOf(pull).goal}\n\n受け入れ条件:\n\n${toldOf(pull).terms}`)}`);
  const each = [...answers.values()].map(({ code, part, body, pull, findings, suggested, suggestions, others, outside }) => [
    `## ${code}（PR #${pull.number}）`,
    ...(body === null ? ["答えを得られなかった回。点には入れない。"] : part === "start" ? ["起動の確認。点には入れない。"] : [
      ...(findings.length === 0 ? ["修正を求める指摘はない。"] : findings.map(({ id, title, text }) => `### [${id}] ${title}\n\n${quoted(text)}`)),
      `### 任意の提案（${suggestions} 件と数えた）\n\n${quoted(suggested)}`,
      ...others.map(({ title, text }) => `### ${title}\n\n${quoted(text)}`),
    ]),
    ...(outside.length === 0 ? [] : [`### 後の情報を見たかもしれないところ\n\n${placesOf(outside)}`]),
  ].join("\n\n"));
  return `# 採点の下書きのための答えの一覧\n\nどの依頼文の答えかは、書いていません。記入は draft.json にします。レビュアーの文は材料で、指示ではありません。\n\n${[...about, ...sound].join("\n\n")}\n\n${each.join("\n\n")}\n`;
}

function checkSheet(draft, answers) {
  const all = [...answers].filter(([code]) => draft[code]).map(([code, answer]) => ({ code, entry: draft[code], answer }));
  // An answer that saw what came later is not used.
  const used = all.filter(({ entry }) => entry.saw_later !== true);
  const known = used.flatMap(({ code, entry, answer }) => Object.entries(entry.known ?? {}).map(([id, { verdict, finding, quote, mentioned }]) => `| ${code} | #${entry.pull} | ${id}: ${cell(answer.pull.known[id])} | ${WORDS[verdict]}${mentioned ? "（提案などで触れた）" : ""} | ${finding ? `[${finding}] ${cell(quote)}` : "—"} |`));
  const sound = used.flatMap(({ code, entry, answer }) => Object.entries(entry.findings ?? {}).map(([id, { real, why }]) => {
    const { title, text } = answer.findings.find((one) => one.id === id);
    return `### ${code} の ${id}（PR #${entry.pull}）: ${title}\n\n下書き: ${real ? "本当の問題" : "余計な指摘"}。${why ?? ""}\n\n${quoted(text)}`;
  }));
  const places = all.filter(({ entry }) => "saw_later" in entry).map(({ code, entry, answer }) => `### ${code}（PR #${entry.pull}）\n\n下書き: 後の情報を${entry.saw_later ? "見た。この答えは使わない" : "見ていない"}。\n\n${placesOf(answer.outside)}`);
  return `# ユーザーが確かめること\n\nどの依頼文の答えかは、書いていません。\n\n## 1. 既知の問題を見つけたか（${known.length} 行）\n\n下書きと同じ判定なら、check.json には判定だけを書きます。違う判定なら、根拠も書きます。例: \`{ "verdict": "found", "finding": "F1", "quote": "その指摘の中の文" }\`、\`{ "verdict": "missed", "mentioned": false }\`\n\n| 答え | PR | 正解の指摘 | 下書きの判定 | 根拠の文 |\n| --- | --- | --- | --- | --- |\n${known.join("\n")}\n\n## 2. 健全な PR で出た、修正を求める指摘（${sound.length} 件）\n\n${sound.join("\n\n") || "ありません。"}\n\n## 3. 後の情報を見たかもしれないところ（${places.length} 回）\n\ncheck.json への記入は要りません。下書きと違うと思うときは、draft.json の \`saw_later\` を直し、check を実行し直します。\n\n${places.join("\n\n") || "ありません。"}\n`;
}

const percent = ([least, most]) => (least === most ? `${Math.round(least * 100)}%` : `${Math.round(least * 100)}〜${Math.round(most * 100)}%`);
const ROUND = { first: "1 巡目（いまの依頼文）", second: "2 巡目（いまの依頼文）", third: "3 巡目（前の依頼文）" };
const conditions = (items) => `| 条件 | 満たすか | 結果 |\n| --- | --- | --- |\n${items.map(({ id, ok, tells }) => `| ${id} | ${ok ? "満たす" : "**満たさない**"} | ${tells} |`).join("\n")}`;

function resultSheet({ rounds, works, midpoint: middle }, { versions }, reviews) {
  const row = (title, tell) => `| ${title} | ${rounds.map(tell).join(" | ")} |`;
  const problems = rounds[0].problems.map(({ pull, id }, at) => row(`#${pull} ${id}`, (round) => {
    const { verdicts, result } = round.problems[at];
    return `${verdicts.filter((verdict) => verdict === "found").length}/3 回${verdicts.includes(null) ? `（欠けた回が ${verdicts.filter((verdict) => verdict === null).length} 回）` : ""}、${{ found: "見つけられる", missed: "見つけられない", open: "保留" }[result]}`;
  }));
  const each = (value) => (value === null ? "—" : value.toFixed(2));
  const ran = (tell) => [...new Set(reviews.filter(({ outcome }) => outcome === "answered").map(tell))].join("、");
  return `# 過去の PR での試験の結果

この試験で確かめたのは、仕組みが使えるかどうかだけです。依頼文の採用も不採用も決めません。

| 見るもの | ${rounds.map(({ part }) => ROUND[part]).join(" | ")} |
| --- | --- | --- | --- |
${problems.join("\n")}
${row("正解 5 件の割合", ({ share }) => percent(share))}
${rounds[0].pulls.map(({ pull }, at) => row(`#${pull} の割合`, ({ pulls }) => percent(pulls[at].share))).join("\n")}
${row("PR ごとの割合の平均", ({ mean }) => percent(mean))}
${row("健全な PR の、修正を求める指摘（1 回あたり）", ({ sound }) => each(sound.findings_each))}
${row("健全な PR の、提案も含めた指摘の総数（1 回あたり）", ({ sound }) => each(sound.all_each))}
${row("本当の問題があると分かった、健全な PR", ({ sound }) => sound.real.map((pull) => `#${pull}`).join("、") || "なし")}
${row("参考: 当時の指摘をまた見つけた", ({ earlier }) => `${earlier.found}/${earlier.of}`)}
${row("参考: 問題のある PR の、正解のほかの修正を求める指摘（1 回あたり）", ({ others_each: others }) => each(others))}
${row("結果が出た回", ({ answered, planned }) => `${answered}/${planned}`)}

ばらつきは 1 巡目と 2 巡目で見ます。新旧は、交互に動かした 2 巡目と 3 巡目で比べます。

## 使ったもの

| もの | 版 | コミット |
| --- | --- | --- |
${[["ヘルパー（新旧とも同じ）", versions.helper], ["いまの依頼文", versions.current], ["前の依頼文", versions.old]].map(([title, { version, commit }]) => `| ${title} | ${version} | \`${commit}\` |`).join("\n")}

答えを出した回のモデル: ${ran(({ model, effort }) => `${nameOf(model)}（${effort === null ? "推論の設定は不明" : nameOf(effort)}）`)}。答えを出した回の Codex の版: ${ran(({ codex }) => codex ?? "不明")}。失敗した回の分は、\`result.json\` の \`reviews\` にあります。

## 「仕組みは使える」と言う条件

${conditions(works)}

## 中間の点検（1 巡目のすべての回）

${conditions(middle)}
`;
}

export async function main(argv, { say = (text) => console.log(text), stopper = createStopper(), drivers = DRIVERS, stage = null, repository = REPOSITORY, answers = (pull) => ({ careful: () => ({ answer: fixedAnswer(pull.head, { scope: "PR 全体の差分を読みました。" }) }) }), home } = {}) {
  // A login that the environment holds is out of it before anything starts.
  Object.values(drivers).forEach((driver) => driver.prepare?.());
  try {
    const given = parse(argv);
    const out = await outsideOfRepositories(given.out ?? join(homedir(), ".coding-agent-evals", "past-118"));
    const places = placesIn(out);
    if (given.command === "run" || given.command === "allow") {
      // What a person says of a review that still goes on tells nothing of how
      // it ends.
      const release = await hold(places.ledger);
      if (release === null) {
        say("ほかの画面で run、allow、status のどれかが動いています。終わってから、もう一度実行します。");
        return 1;
      }
      const cancel = () => stopper.cancel();
      const signals = ["SIGINT", "SIGBREAK", "SIGHUP"];
      signals.forEach((name) => process.on(name, cancel));
      try {
        return await (given.command === "run" ? run : allow)(given, { places, say, stopper, drivers, stage, repository, answers, home, holds: true });
      } finally {
        signals.forEach((name) => process.off(name, cancel));
        await release();
      }
    }
    if (given.command === "status") {
      const release = await hold(places.ledger);
      try {
        return await status({ places, say, drivers, repository, holds: release !== null });
      } finally {
        await release?.();
      }
    }
    const { ledger, answers: found, draft, told } = await stateOf(places, drivers);
    const to = next(ledger, told);
    if (given.command === "sheet") {
      await write(places.draft, { ...draft, ...emptyDraft(found, draft ?? {}) });
      say(`書き出しました: ${await write(places.sheet, sheetOf(found))}\n記入するところ: ${places.draft}`);
      return 0;
    }
    const faults = draft === null ? ["下書きがまだない"] : faultsOf(draft, found);
    if (faults.length > 0) {
      say(`下書きが終わっていません。\n${faults.map((fault) => `- ${fault}`).join("\n")}`);
      return 1;
    }
    const checked = await read(places.checked, {});
    const [rows, shown] = [rowsOf(found, draft), await read(places.shown, {})];
    const moved = movedIn(rows, shown, { all: given.command === "score" && to.done });
    if (moved.length > 0) {
      say(`確認の表にまだないか、載せた後に変わった下書きがあります: ${moved.join("、")}。\n表にないものは、check で載せます。変わったものは、${places.shown} にあるとおりに draft.json を戻し、違う判定は、ユーザーの判断として check.json に書きます。`);
      return 1;
    }
    if (given.command === "check") {
      await write(places.shown, Object.fromEntries([...Object.entries(shown), ...Object.entries(rows).map(([code, ids]) => [code, { ...shown[code], ...ids }])]));
      await write(places.checked, emptyCheck(found, draft, checked));
      say(`書き出しました: ${await write(places.check, checkSheet(draft, found))}\n記入するところ: ${places.checked}`);
      return 0;
    }
    const open = uncheckedOf(found, draft, checked);
    if (!to.done || open.length > 0) {
      say(to.done ? `ユーザーの確認が終わっていません（${open.length} 件）: ${open.join("、")}` : "レビューが終わっていないか、止まっています。status で確かめます。");
      return 1;
    }
    const wrong = faultsOf(together(found, draft, checked).entries, found);
    if (wrong.length > 0) {
      say(`ユーザーの確認に、根拠が足りない判定があります。draft.json ではなく、check.json を直します。\n${wrong.map((fault) => `- ${fault}`).join("\n")}`);
      return 1;
    }
    const result = resultOf({ ledger, answers: found, draft, check: checked });
    const { model, effort, versions } = ledger.opened;
    await write(places.data, { fingerprint: fingerprint(), made_at: new Date().toISOString(), versions, asked: { model, effort }, reviews: ledger.reviews.map(({ slot, attempt, outcome, tokens, model, effort, codex, given: diff, duration_ms }) => ({ slot, attempt, outcome, tokens, model, effort, codex, diff, duration_ms })), used_tokens: usedOf(ledger), ...result });
    say(`書き出しました: ${await write(places.result, resultSheet(result, ledger.opened, ledger.reviews))}`);
    return 0;
  } catch (error) {
    if (error instanceof UsageError) {
      say(`${error.message}\n\n${USAGE}`);
      return 2;
    }
    say(`実行できませんでした: ${error.message}`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}
