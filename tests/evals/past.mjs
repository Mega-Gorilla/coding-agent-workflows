#!/usr/bin/env node
// Has the reviewer review six past pull requests again, to see how many of the
// known problems it finds and how much it asks for on sound ones (Issue #118,
// stage 1). Started by hand only. What it does, in which order, and what it
// may use is fixed in past/pulls.mjs, as the user approved it;
// docs/evals-past-prs.md tells how to use it.
//
// Exit codes: 0 done, 1 something has to be looked at or decided first, or it
// failed, 2 usage.

import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { createStopper } from "../../skills/dev-cycle/scripts/lib/codex.mjs";
import { readModelChoice } from "../../skills/dev-cycle/scripts/lib/settings.mjs";
import { fixedAnswer } from "./cases/shared/review.mjs";
import { makeArms } from "./lib/arms.mjs";
import { chatsIn, everyReason, hold, logsIn, usedIn, withMoves } from "./lib/codex-cli.mjs";
import { DRIVERS } from "./lib/drivers.mjs";
import { makeTrial } from "./lib/evaluate.mjs";
import { leftBehind, makeScratch, patiently, removeFolder } from "./lib/scratch.mjs";
import { foldersOf, makeTools } from "./lib/world.mjs";
import { append, failuresOf, lacksOf, leastOf, ledgerOf, nameOf, next, readLedger, usedOf, writtenIn } from "./past/ledger.mjs";
import { LIMITS, PULLS, REQUESTS, SLOTS, SOURCE, fingerprint, pullOf, toldOf } from "./past/pulls.mjs";
import { missingVersions, ofReview, pastScene, toldBy } from "./past/scene.mjs";
import { answersOf, draftFor, emptyCheck, emptyDraft, faultsOf, heldTo, movedIn, resultOf, rowsOf, sawLater, together, uncheckedOf, unreadIn } from "./past/score.mjs";
import { UsageError, outsideOfRepositories } from "./run.mjs";

const REPOSITORY = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

const USAGE = `usage: node tests/evals/past.mjs <command> [options]

  status                             how far it is, what was used, and what comes next
  run --driver <codex-cli|fixed>     the reviews that come next, one after another, up to the next stop
      --max-tokens <n>               needed for codex-cli: the limit for all reviews together (${LIMITS.tokens} at most)
      --count <n>                    no more than this many reviews now
  allow --stop <name> --words <text> what the user decided about the stop that status names
  sheet                              writes the answers and the entries for the draft of the scoring
  check                              writes what the user has to check, from the draft
  score                              counts, once the user checked everything

  --out <folder>                     where all of it is kept (.coding-agent-evals/past-118 in the home folder)`;

const OPTIONS = { status: [], run: ["driver", "max-tokens", "count"], allow: ["stop", "words"], sheet: [], check: [], score: [] };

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
  const whole = (name) => {
    if (name in given && !(/^\d+$/.test(given[name]) && Number(given[name]) > 0)) {
      throw new UsageError(`--${name} must be a whole number from 1`);
    }
    return name in given ? Number(given[name]) : null;
  };
  return { command, ...given, count: whole("count"), limit: whole("max-tokens") };
}

const read = async (path, otherwise) => {
  const text = existsSync(path) ? await readFile(path, "utf8") : null;
  try {
    return text === null ? otherwise : JSON.parse(text);
  } catch {
    throw new Error(`${path} を JSON として読めない`);
  }
};
// It is written beside what is there, and takes its place when it is whole and on
// the disk, so that a stop loses nothing that a person entered.
const write = async (path, content) => {
  await mkdir(dirname(path), { recursive: true });
  const beside = `${path}.new`;
  await writeFile(beside, typeof content === "string" ? content : `${JSON.stringify(content, null, 2)}\n`, { flush: true });
  await patiently(() => rename(beside, path));
  return path;
};
const number = (value) => value.toLocaleString("en");

// Everything that is kept, by its place.
const placesIn = (out) => ({ ledger: join(out, "ledger.jsonl"), keep: join(out, "private"), sheet: join(out, "sheet.md"), draft: join(out, "draft.json"), check: join(out, "check.md"), checked: join(out, "check.json"), shown: join(out, "shown.json"), result: join(out, "result.md"), data: join(out, "result.json") });

// The name of the folders of a trial. A review that never started is begun again,
// and nothing that one of them left may pass for what another did.
const folderOf = (codes, { slot, trial }) => `${codes[slot]}-${trial}`;

// The code of a review in the scoring. One without an answer has one of its own: a
// person may read it before it is made again, and would know the answer that comes
// then by its code. It is longer, so that it is never that of another.
const codeOf = (codes, { slot, name, kept }) => (kept.body === null ? createHash("sha256").update(`${codes[slot]}/${name}`).digest("hex").slice(0, 8) : codes[slot]);

// What the one review without an end left: its chats as Codex wrote them, their copy
// beside them or beside the results, and what the helper wrote down. This is for the
// screen alone. It is written nowhere, and opens nothing: without its end the review is
// closed (see `lacksOf` in ledger.mjs). Returned as a line of the ledger.
async function leftOf({ slot, attempt, trial, folder }, { codes, model, effort }, { places, repository }) {
  const name = folderOf(codes, { slot, trial });
  const own = folder ? foldersOf(folder, name) : null;
  // Each copy of a chat is read, as one may hold what another lost. What a chat used
  // counts once, by the copy that tells the most.
  const chats = (await Promise.all([join(places.keep, name, "codex-sessions"), ...(own ? [join(own.record, "codex-sessions"), join(own.codexHome, "sessions")] : [])].map(chatsIn))).flat().filter(ofReview);
  const least = Object.values(Object.groupBy(chats, (chat) => chat.name)).reduce((sum, same) => sum + Math.max(...same.map((chat) => usedIn([chat]).least.total)), 0);
  const logs = own ? await logsIn(own.bridge) : [];
  const told = await toldBy({ chats, answer: withMoves(null, logs), logs, asked: { model, effort } }, pullOf(SLOTS.find(({ id }) => id === slot).pull), repository);
  return { event: "ended", trial, slot, attempt, folder, outcome: null, ...told, least };
}

// The state as it is now: the lines that are `written`, the ledger that they make, the
// answers by their code, the draft, and what it tells of the reviews, with the version
// of Codex (see `next`). Whoever holds the ledger writes down what a person said of a
// review that they read (see `heldTo`).
async function stateOf(about) {
  const { places, say, drivers, holds } = about;
  // This takes a while. What a person may change meanwhile is read behind it.
  const codex = (await drivers[readLedger(places.ledger).opened?.driver]?.version?.()) ?? null;
  const written = writtenIn(places.ledger);
  const { opened, reviews } = ledgerOf(written);
  const lost = holds && reviews.find(({ outcome }) => outcome === null);
  const lines = lost ? [await leftOf(lost, opened, about)] : [];
  const ledger = ledgerOf(written, lines);
  const answers = answersOf(ledger, ledger.reviews.filter(({ kept }) => kept).map((review) => ({ ...review.kept, code: codeOf(opened.codes, review), slot: review.slot, name: review.name })));
  const entered = await read(places.draft, null).catch((error) => {
    // A review that is closed is told all the same.
    if (!next(ledger).of) {
      throw error;
    }
    say(error.message);
    return null;
  });
  const { draft, lines: reads } = heldTo(ledger, answers, entered);
  if (holds) {
    try {
      for (const line of reads) {
        await patiently(async () => append(places.ledger, line));
      }
    } catch (error) {
      say(`draft.json の saw_later を、記録に書けません（${error.code ?? error.message}）。書けるようになってから、もう一度 status を実行します。それまで、draft.json の記入は変えません。`);
    }
    lines.push(...reads);
  }
  return { written, ledger: ledgerOf(written, lines), answers, draft, told: { draftOf: (some) => draftFor(some, answers, draft), seen: sawLater(answers, draft), unread: unreadIn(answers, draft), codex } };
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
        const asked = { model: options.codexModel ?? null, effort: options.codexEffort ?? null };
        const scene = pastScene(pull, { repository, answers: answers(pull, slot), asked, counted: driver.uses_model });
        const { left } = scene;
        const side = slot.side === "current" ? "baseline" : "candidate";
        const result = await makeTrial({ scene, side, skills: arms[side].skills, name, root, tools, driver, response: "careful", options, keep, stopper });
        const { request, given, refused, answer, body, told, outside } = left;
        // Only who starts the model knows that it was asked nothing. What was used
        // does not tell it.
        const idle = refused !== null || (driver.uses_model && result.never_asked === true);
        const answered = body !== null;
        // An answer that is known from the log alone did not end it.
        const broke = result.troubles.find(({ kind }) => kind === "agent")?.detail;
        const tokens = !driver.uses_model || idle ? 0 : result.tokens?.total ?? null;
        // Nobody saw the end of a review of which the tokens are not known, whatever
        // its record looks like.
        const unsearched = told !== null && (told.unsearched !== null || tokens !== null) ? told.unsearched : "操作の記録が、最後までそろっていない";
        const ran = (field) => (driver.uses_model ? told?.[field] ?? null : "fixed");
        return {
          outcome: answered ? "answered" : idle ? "not_started" : "failed",
          reason: answered ? null : refused ?? broke ?? answer?.reason ?? answer?.result ?? result.troubles[0]?.detail ?? "不明",
          tokens,
          least: driver.uses_model ? told?.least ?? 0 : 0,
          model: ran("model"),
          effort: ran("effort"),
          codex: driver.uses_model ? told?.codex ?? null : null,
          given,
          later: told?.later ?? [],
          unsearched,
          halt: everyReason(result.halt, driver.uses_model && !idle ? told?.halt : null),
          unsaved: result.troubles.filter(({ kind }) => kind === "record_not_kept").map(({ detail }) => detail).join("、") || null,
          duration_ms: result.duration_ms,
          kept: { request, answer, body, outside, preflight: result.preflight, troubles: result.troubles },
        };
      },
    };
  } catch (error) {
    await removeFolder(root);
    throw error;
  }
}

// What the record does not tell is there for a person to find, whatever it tells.
const LOOK = "記録から分からない理由が、ほかにあるかもしれません。判断の前に、モデルと推論の設定、Codex の版、利用枠、ログインを確かめます。確かめ方は、docs/evals-past-prs.md の「続ける前に確かめること」にあります。";

const reviewsOf = (ledger) => {
  const [sure, least] = [usedOf(ledger), ledger.reviews.reduce((all, review) => all + leastOf(review), 0)];
  return `レビューは ${ledger.reviews.length} 回（予定は ${SLOTS.length} 回、やり直しを入れて ${SLOTS.length + LIMITS.retries} 回まで）。失敗は ${failuresOf(ledger)} 回。使った量は、確かな分が ${number(sure)} トークン${least > sure ? `、記録から分かる分も入れると、少なくとも ${number(least)} トークン` : ""}（上限 ${number(LIMITS.tokens)}）。`;
};

// All that is known of one review that is closed, and where it lies.
function tellWhy({ of, lacks }, { opened }, { say, places }) {
  const name = folderOf(opened.codes, of);
  const copy = of.folder ? join(foldersOf(of.folder, name).codexHome, "auth.json") : null;
  const sure = of.tokens !== null && of.tokens === leastOf(of);
  const lost = of.outcome === null;
  const answer = of.kept?.body ? `得られている。${lost ? "保存できたかは分からない" : "保存してある"}` : lost && of.kept === undefined ? "分からない" : "得られていない";
  say([`${of.name} が「再開不可」の理由:`, ...lacks].join("\n- "));
  say([`${of.name} について分かっていること${lost ? "（終わりの記録がないので、残っているものから。足りないところがあるかもしれません）" : ""}:`,
    `使った量: ${sure ? number(of.tokens) : `分からない。少なくとも ${number(leastOf(of))}`} トークン`,
    `動いたモデル: ${nameOf(of.model)}（推論の設定は ${nameOf(of.effort)}）。指定は ${opened.model ?? "なし"}（${opened.effort ?? "なし"}）`,
    `Codex の版: ${nameOf(of.codex)}。始めたときは ${nameOf(opened.codex)}`,
    `後の情報の跡: ${of.later.join("、") || (of.unsearched === null ? "なし" : "見つかっていない")}${of.unsearched === null ? "" : `。ほかになかったとは言えない（${of.unsearched}）`}`,
    `続きを始められない、ほかの理由: ${of.halt ?? "記録からは見つからない"}`,
    `答え: ${answer}`,
  ].join("\n- "));
  const lies = [of.folder, join(places.keep, name)].filter((path) => path && existsSync(path));
  say(`残した記録: ${lies.join("、") || "見つからない"}。自動では消しません。どうするかをユーザーが決めるまで、そのまま残します。`);
  if (copy !== null) {
    say(existsSync(copy) ? `ログインの写しが残っています。記録ではないので、このファイルだけを消します: ${copy}` : `ログインの写しは残っていません（確かめた場所: ${copy}）。`);
  }
}

// The same of every one of them, and what the user is asked. Nothing here helps to go
// on: that is for another change, if the user wants it. `unsure` is for an end of which
// nobody knows whether it was written down.
function tellClosed({ of, lacks, rest, also, unsure = false }, ledger, about) {
  const { say } = about;
  [{ of, lacks }, ...rest].forEach((one) => tellWhy(one, ledger, about));
  say(`${unsure ? "終わりの記録が残っていなければ、" : ""}やり直し、次のレビュー、点検、採点、集計には進めません。使った量などを後から入力しても、もう一度実行しても、続きは始められません。これまでの答えと結果は、そのまま残しています。`);
  if (also.length > 0) {
    say(["ほかに、1 つずつユーザーに知らせること:", ...also.map(({ stop, why }) => `${why}（${stop}）`)].join("\n- "));
  }
  say(LOOK);
  say(`ユーザーに尋ねること: ここで打ち切るか、続きを別の PR で検討するか。続きから始める機能は、いまはありません。最初からやり直すときは、ここまでに使った量と回数を示して、改めて承認を得ます。保存先を変えても、上限は増えません。${also.some(({ stop }) => stop.startsWith("start_large:")) ? `起動の確認の #${LIMITS.start.pull} が基準を超えたことは、これとは別に尋ねます。` : ""}`);
  say("打ち切ると決まった後の片付け方は、docs/evals-past-prs.md の「「再開不可」になったとき」にあります。");
}

function tellNext(to, { ledger }, about) {
  const { say } = about;
  if (to.conditions) {
    say(conditions(to.conditions));
  }
  if (to.done) {
    say("予定のレビューは、すべて終わりました。sheet、check、score の順に進めます。");
  } else if (to.stop) {
    say(`止まっています（${to.stop}）: ${to.why}。`);
    if (to.of) {
      tellClosed(to, ledger, about);
    } else if (to.settle) {
      say(LOOK);
      say(`ユーザーの判断を得てから、allow --stop ${to.stop} --words "<ユーザーの言葉>" で記録します。`);
    } else if (to.stop === "draft") {
      say("sheet で答えを書き出し、draft.json に記入します。");
    } else if (to.stop.startsWith("read:")) {
      say("sheet で書き出し、後の情報を見たかもしれないところを読んで、draft.json のその回の saw_later に記入します。");
    }
  } else {
    say(`次は ${SLOTS.indexOf(to.slot) + 1} 回目の PR #${to.slot.pull}${to.attempt > 1 ? "（やり直し）" : ""} です。`);
  }
}

function status(to, state, about) {
  const { say, holds } = about;
  const { ledger } = state;
  say(reviewsOf(ledger));
  if (ledger.not_started.length > 0 || ledger.cut > 0) {
    say(`モデルを呼ぶ前に止まった試行が ${ledger.not_started.length} 回、途中で切れた記録の行が ${ledger.cut} 行あります。`);
  }
  if (!holds && to.of?.outcome === null) {
    say(`${to.of.name} は、まだ終わりの記録がありません。${BUSY}レビューの途中かもしれないので、終わってから、もう一度 status を実行します。`);
    return 1;
  }
  tellNext(to, state, about);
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
    say(`前の実行が残したらしい一時フォルダーがあります。別の保存先の、「再開不可」の回の記録かもしれないので、自動では消しません。ログインの写し（auth.json）が残っていないかだけ、確かめてください: ${path}`);
  }
  const prepare = () => (stage ?? makeStage)({ repository, driver, options: { codexModel: model, codexEffort: effort }, stopper, keep: places.keep, answers });
  // Whether a line is there although nobody can tell whether it would last. The next
  // run goes by it all the same, and so does this one.
  const isThere = (entry) => {
    try {
      return writtenIn(places.ledger).entries.some(({ at: _at, ...line }) => isDeepStrictEqual(line, JSON.parse(JSON.stringify(entry))));
    } catch {
      return false;
    }
  };
  // Writes one line of the ledger, and returns whether it is there. What it tells is held
  // here until then, and nothing goes on before: it is not there only when the user
  // stopped the run, and the file was still not free a moment later. What is tried
  // `once` is not held: whoever asks for it reads all again.
  let waits = false;
  const wait = (time) => new Promise((done) => setTimeout(done, time));
  const record = async (entry, { once = false } = {}) => {
    for (let tries = 1; ; tries += 1) {
      try {
        append(places.ledger, entry);
        waits = false;
        return true;
      } catch (error) {
        if (!waits) {
          say(`記録を書けません（${error.code ?? error.message}）。書けるまで待ちます。次のレビューは始めません。ディスクの空きと、ledger.jsonl を開いているプログラムを確かめてください。`);
        }
        waits = true;
        if (once || (stopper.cancelled && tries > 5)) {
          return isThere(entry);
        }
        await wait(500);
      }
    }
  };
  let made = null;
  // Whether the record of a review lies there that is not to go away: its end is not
  // written down yet, or it is closed.
  let keeps = false;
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
    for (let done = 0; ;) {
      const state = await stateOf(about);
      const { ledger, told } = state;
      const to = next(ledger, { ...told, limit: limit ?? undefined });
      if (!to.slot || stopper.cancelled || idle || done === count) {
        say(reviewsOf(ledger));
        tellNext(to, state, about);
        return to.stop || idle ? 1 : 0;
      }
      if (made === null) {
        // That takes a while, too, so all of it is read again.
        made = await prepare();
        continue;
      }
      if (done === 0 && driver.uses_model) {
        say("レビューの途中で止める（Ctrl+C）と、使った量が分からなくなり、続きを始められなくなります。区切りで止めるには、--count を使います。");
      }
      const which = { trial: ledger.begun + 1, slot: to.slot.id, attempt: to.attempt, folder: made.folder };
      if (!(await record({ event: "begun", ...which }, { once: true }))) {
        if (stopper.cancelled) {
          say("始まりを記録できないまま止まりました。モデルは呼んでいません。");
          return 1;
        }
        // What a person changes meanwhile counts, too.
        await wait(2_000);
        continue;
      }
      say(`${SLOTS.indexOf(to.slot) + 1}/${SLOTS.length} 回目: PR #${to.slot.pull}${to.attempt > 1 ? "（やり直し）" : ""} を始めます。`);
      keeps = true;
      const trial = folderOf(ledger.opened.codes, which);
      // Whether the model was asked is not known when this throws, nor what it
      // saw. That alone stops what follows.
      const ended = { event: "ended", ...which, ...(await made.review({ slot: to.slot, name: trial }).catch((error) => ({ outcome: "failed", reason: error.message, tokens: null, kept: null }))) };
      const became = { answered: "答えを得た", failed: `答えを得られなかった（${ended.reason}）`, not_started: `モデルを呼ぶ前に止まった（${ended.reason}）` }[ended.outcome];
      // Neither of the two reads anything again: the file may be closed to that as well.
      const withEnd = (end) => ledgerOf(state.written, [{ event: "begun", ...which }, end]);
      if (!(await record(ended))) {
        say(`${trial} の終わりが、記録に残ったことを確かめられません。残っていなければ、この回は「再開不可」です。次に status を実行すると分かります。書こうとしたのは、「${became}」と、下の「分かっていること」です。`);
        const now = { ...state, ledger: withEnd({ ...ended, outcome: null }) };
        say(reviewsOf(now.ledger));
        tellNext({ ...next(now.ledger, told), unsure: true }, now, about);
        return 1;
      }
      done += 1;
      const review = withEnd(ended).reviews.find((one) => one.trial === which.trial);
      keeps = review !== undefined && lacksOf(review, ledger.opened).length > 0;
      if (!keeps && (await made.clear(trial)).includes(false)) {
        say(`${trial} の一時フォルダーを消せませんでした。ログインの写し（auth.json）が残っていないか、確かめてください: ${made.folder}`);
      }
      const used = review === undefined || review.tokens === leastOf(review) ? `${number(ended.tokens)} トークン` : `使った量は不明（少なくとも ${number(leastOf(review))} トークン）`;
      say(`  ${became}。${used}、${Math.round((ended.duration_ms ?? 0) / 60_000)} 分${driver.uses_model && review ? `、Codex の版は ${nameOf(review.codex)}` : ""}。`);
      idle = ended.outcome === "not_started";
      if (idle) {
        say(`続きを始めません: ${everyReason(ended.reason, ended.halt)}。${ended.halt ? "" : "直してから、もう一度 run を実行します。"}`);
      }
    }
  } finally {
    // What is not on record lies there, and may lie nowhere else.
    if (made && keeps) {
      say(`一時フォルダーを残しました: ${made.folder}`);
    } else if (made && !(await made.close())) {
      say("一時フォルダーを消せませんでした。次の run の初めに、場所を表示します。");
    }
  }
}

function allow({ stop, words }, to, state, about) {
  const { places, say } = about;
  if (!stop || !words?.trim()) {
    throw new UsageError("allow needs --stop and --words");
  }
  // A stop at the check has another name as soon as it tells anything else. What the
  // user did not see, nobody has decided about.
  if (to.stop !== stop || !to.settle) {
    say(to.stop === stop ? "この停止は、判断を記録しても進めません。" : `いまの停止は ${to.stop ?? "ありません"}。記録していません。`);
    tellNext(to, state, about);
    return 1;
  }
  append(places.ledger, { event: "allowed", stop, words, ...(to.about && { about: to.about }) });
  say("記録しました。");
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
  return `# ユーザーが確かめること\n\nどの依頼文の答えかは、書いていません。\n\n## 1. 既知の問題を見つけたか（${known.length} 行）\n\n下書きと同じ判定なら、check.json には判定だけを書きます。違う判定なら、根拠も書きます。例: \`{ "verdict": "found", "finding": "F1", "quote": "その指摘の中の文" }\`、\`{ "verdict": "missed", "mentioned": false }\`\n\n| 答え | PR | 正解の指摘 | 下書きの判定 | 根拠の文 |\n| --- | --- | --- | --- | --- |\n${known.join("\n")}\n\n## 2. 健全な PR で出た、修正を求める指摘（${sound.length} 件）\n\n${sound.join("\n\n") || "ありません。"}\n\n## 3. 後の情報を見たかもしれないところ（${places.length} 回）\n\ncheck.json への記入は要りません。「見ていない」が違うと思うときは、draft.json の \`saw_later\` を \`true\` に直し、check を実行し直します。「見た」は記録に残っているので、直しても戻りません。\n\n${places.join("\n\n") || "ありません。"}\n`;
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

答えを出した回のモデル: ${ran(({ model, effort }) => `${nameOf(model)}（${effort === null ? "推論の設定は不明" : nameOf(effort)}）`)}。答えを出した回の Codex の版: ${ran(({ codex }) => (codex === null ? "不明" : nameOf(codex)))}。失敗した回の分は、\`result.json\` の \`reviews\` にあります。

## 「仕組みは使える」と言う条件

${conditions(works)}

## 中間の点検（1 巡目のすべての回）

${conditions(middle)}
`;
}

// The draft, what the user checks of it, and the counting.
async function score({ command }, to, { ledger, answers: found, draft }, { places, say }) {
  if (command === "sheet") {
    // The answers that are there by now would tell which request each of them had, as
    // the order is known. So they wait where only one without an answer is to be read.
    const shown = to.stop?.startsWith("read:") ? new Map([...found].filter(([, { name }]) => to.stop === `read:${name}`)) : found;
    await write(places.draft, { ...draft, ...emptyDraft(shown, draft ?? {}) });
    say(`書き出しました: ${await write(places.sheet, sheetOf(shown))}\n記入するところ: ${places.draft}`);
    return 0;
  }
  const faults = draft === null ? ["下書きがまだない"] : faultsOf(draft, found);
  if (faults.length > 0) {
    say(`下書きが終わっていません。\n${faults.map((fault) => `- ${fault}`).join("\n")}`);
    return 1;
  }
  const checked = await read(places.checked, {});
  const [rows, shown] = [rowsOf(found, draft), await read(places.shown, {})];
  const moved = movedIn(rows, shown, { all: command === "score" && to.done });
  if (moved.length > 0) {
    say(`確認の表にまだないか、載せた後に変わった下書きがあります: ${moved.join("、")}。\n表にないものは、check で載せます。変わったものは、${places.shown} にあるとおりに draft.json を戻し、違う判定は、ユーザーの判断として check.json に書きます。`);
    return 1;
  }
  if (command === "check") {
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
}

const BUSY = "ほかの画面で、この道具が動いています。";

async function act(given, about) {
  const { say, holds, stopper } = about;
  const { command } = given;
  // While another window is at it, a review may be under way, and nothing that a
  // person says of it now tells how it ends.
  if (!holds && command !== "status") {
    say(`${BUSY}終わってから、もう一度実行します。`);
    return 1;
  }
  const state = await stateOf(about);
  const to = next(state.ledger, state.told);
  if (command === "status") {
    return status(to, state, about);
  }
  if (to.of) {
    say(reviewsOf(state.ledger));
    tellNext(to, state, about);
    return 1;
  }
  if (!["run", "allow"].includes(command)) {
    const code = await score(given, to, state, about);
    if (to.settle) {
      tellNext(to, state, about);
    }
    return code;
  }
  const cancel = () => stopper.cancel();
  const signals = ["SIGINT", "SIGBREAK", "SIGHUP"];
  signals.forEach((name) => process.on(name, cancel));
  try {
    return await (command === "run" ? run(given, about) : allow(given, to, state, about));
  } finally {
    signals.forEach((name) => process.off(name, cancel));
  }
}

export async function main(argv, { say = (text) => console.log(text), stopper = createStopper(), drivers = DRIVERS, stage = null, repository = REPOSITORY, answers = (pull) => ({ careful: () => ({ answer: fixedAnswer(pull.head, { scope: "PR 全体の差分を読みました。" }) }) }), home } = {}) {
  // A login that the environment holds is out of it before anything starts.
  Object.values(drivers).forEach((driver) => driver.prepare?.());
  try {
    const given = parse(argv);
    const places = placesIn(await outsideOfRepositories(given.out ?? join(homedir(), ".coding-agent-evals", "past-118")));
    const release = await hold(places.ledger);
    try {
      return await act(given, { places, say, stopper, drivers, stage, repository, answers, home, holds: release !== null });
    } finally {
      await release?.();
    }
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
