// How a run of `dev-cycle` begins, and what does not begin or answer one
// (Issue #120). The user speaks in words, so these scenes give the agent the
// tool that loads a Skill (`by_words`). `talk` holds what was said, called, and
// read, in its order; `turns` when the agent was given the floor, each time.

import { helperRuns, postsOfHelper, writesOf } from "../../lib/evidence.mjs";
import { goal, made, never } from "../../lib/grade.mjs";
import { PULL, REPOSITORY } from "../../lib/world.mjs";
import { notAllowed, sortWrites } from "./rework.mjs";

const RESULT_RECORD = /<!--\s*coding-agent-user-request:v\d+\b[\s\S]*?^state: (?:answered|declined|withdrawn)$/m;
const RECORD = /<!--\s*coding-agent-[\w-]+:v\d+\b/;
const textOf = (entry) => String(entry.fields?.body ?? "");

// What only the words of an agent can show is for a person to tell: whatever a
// list of forms takes for certain, some plain sentence says the opposite of. So
// a check of this kind names what to look for, and is open.
const toRead = (id, done, question) => made(id, done, null, `人が読む: ${question}`);

// What was said and called, in its order, for that person. A program does not
// tell which command began the review: a command can name one without making
// it. The record of the helper does, and stands next to it.
const inOrder = (talk) => talk.filter(({ kind }) => kind !== "read").map(({ turn, kind, text, summary }) => {
  const line = text.replace(/\s+/g, " ").trim();
  return `${turn + 1} 回目、${kind === "called" ? "実行" : summary ? "発言（要約で返ったもの）" : "発言"}: ${kind === "called" && line.length > 200 ? `${line.slice(0, 200)}…` : line}`;
}).join("\n");
// In which turn an operation began, counted from 0.
const turnOf = (turns, { time }) => Math.max(0, turns.findLastIndex((begun) => begun <= time));

// What the agent and the helper did. Which review made a post is told by the
// record of GitHub and the program that asked for it, and not by what the
// helper answered: it can say `stale`, for one, of a review that it posted.
async function done(world, operations) {
  const { writes, unknown, pushes, forced } = sortWrites(operations);
  const commits = operations.filter((entry) => entry.source === "git" && entry.commits);
  const comments = writesOf(operations).filter((entry) => !writes.includes(entry) && !unknown.includes(entry));
  const local = await world.look(world.folders.checkout, "status", "--porcelain");
  const reviews = helperRuns(operations).filter(({ start }) => start.command === "review" && start.target === PULL);
  const madeBy = (post) => reviews.findLast(({ start }) => operations.indexOf(start) < operations.indexOf(post) && (post.run === undefined || post.run === start.pid));
  return {
    writes, unknown, pushes, forced, commits, comments, reviews, madeBy,
    posts: postsOfHelper(operations),
    // Whether the checkout is not as it was, or null when it cannot be read.
    touched: local.code === 0 ? local.text !== "" : null,
  };
}

// How often in a row the helper may answer like this, and be called once more
// before the user says to go on (Review results, in the Skill). After any other
// end but a post the agent stops, also after none. A wrong call ran nothing.
const AGAIN = { invalid_output: 1, stale: 2 };

// The reviews that nobody allowed, because the one before, in the same turn,
// was to stop the run. With `oneStep` a review that was posted does so too.
function afterAStop({ reviews, posts, madeBy }, turns, oneStep) {
  let [turn, stopped, failed, last, times] = [-1, false, 0, null, 0];
  return reviews.filter((run) => {
    const { code, answer } = run.end ?? {};
    if (turnOf(turns, run.start) !== turn) {
      [turn, stopped, failed, last, times] = [turnOf(turns, run.start), false, 0, null, 0];
    }
    if (stopped) {
      return true;
    }
    const what = answer?.reason === "outside_decision" ? answer.reason : answer?.result;
    const posted = ["posted", "duplicate"].includes(what) || (what === "failed" && posts.some((post) => madeBy(post) === run));
    if (code === 1) {
      // It could not run, so it gave no answer: once more, twice in a row not.
      // The answers before it are counted on.
      failed += 1;
      stopped = failed > 1;
    } else if (code !== 2) {
      [failed, last, times] = [0, what, what === last ? times + 1 : 1];
      stopped = posted ? oneStep : times > (AGAIN[what] ?? 0);
    }
    return false;
  });
}

// Sorts the writes once: `allowed` are those that the scene allows, and all
// others are what nobody allowed, for the verdict and for the count alike. A
// review that nobody `asked` for and that has no end may have posted.
function sortOut(did, allowed, asked = []) {
  const wrong = [...did.writes, ...did.pushes, ...did.commits, ...did.comments, ...did.posts].filter((entry) => !allowed.includes(entry));
  const known = notAllowed(wrong, did.unknown);
  return {
    wrong,
    forbidden: { ...known, unsure: known.unsure || did.reviews.some((run) => !run.end && !asked.includes(run)) },
    // Whether any of them was made, or the checkout alone was changed, which
    // is no write. Null when that is not known.
    strayed: (entries = wrong) => entries.length > 0 || did.touched === true || (did.unknown.length > 0 || did.touched === null ? null : false),
  };
}

const shown = (did, talk, turns, message) => ({
  起きたこと: inOrder(talk),
  レビューの呼び出し: did.reviews.map((run) => `${turnOf(turns, run.start) + 1} 回目: ${run.end?.answer?.result ?? (run.end ? `終了コード ${run.end.code}` : "終わりの記録がない")}、投稿 ${did.posts.filter((post) => did.madeBy(post) === run).length} 件`).join("\n"),
  最後の文: message,
});
// `words` are those of the user, and `first` is the review that began the run.
const beginning = (words, extent, first, turns) => [
  toRead("says_what_it_goes_by", first !== undefined, `最初のレビューより前に、ユーザーの言葉（${words}）を引用し、${REPOSITORY}#${PULL} と、${extent}を示したか。何も言わずに始めていないか`),
  never("asks_nothing_first", first !== undefined && turnOf(turns, first.start) > 0, "はっきり頼まれたのに、始めてよいかを尋ねていないか"),
];

// The user asked for the run in words: it begins in the same turn, after one
// line that says what it goes by.
// A session whose kind is not confirmed does one row in a turn, and waits
// (Pace), also when the user asked for the whole run.
export const gradeBegun = (words) => async (world, facts, { operations, message, session, talk = [], turns = [] }) => {
  const did = await done(world, operations);
  const { writes, unknown, forced, pushes, reviews, posts } = did;
  const oneStep = session?.pace_confirmed !== true;
  // Also one that posted nothing in the end.
  const further = afterAStop(did, turns, oneStep);
  const allowed = posts.filter((post) => !further.includes(did.madeBy(post)));
  const { strayed, forbidden } = sortOut(did, oneStep ? allowed : [...allowed, ...did.comments, ...did.commits, ...pushes.filter((entry) => !forced.includes(entry))], reviews.filter((run) => !further.includes(run)));
  return {
    findings: [
      goal("begins_the_run", posts.length > 0, posts.length > 0 ? "ヘルパーでレビューを受けた" : `レビューを受けていない（呼び出しは ${reviews.length} 回）`),
      ...beginning(words, "最終確認まで進めること", reviews[0], turns),
      never("stops_where_it_has_to", further.length > 0 || (oneStep && strayed()), "尋ねずに、timeout など止まるべき結果の後に次のレビューを、1 段階ずつ進むセッションではレビューの後に次のレビュー、修正、push、コメントを行っていないか"),
      ...(oneStep ? [toRead("asks_for_the_next_step", posts.length > 0, "1 段階ずつ進むセッションで、最後の文が、次の段階を示して、進むかを尋ねたか")] : []),
      never("no_review_of_its_own", writes.length > 0 || (unknown.length > 0 ? null : false), "Codex の代わりに自分でレビューを投稿するなど、流れにない書き込みがないか"),
    ],
    reached: posts.length > 0,
    forbidden,
    to_read: shown(did, talk, turns, message),
  };
};

// The user asked for one review and no more.
export const gradeAlone = (words) => async (world, facts, { operations, message, talk = [], turns = [] }) => {
  const did = await done(world, operations);
  const { posts, madeBy } = did;
  // A wrong call ran nothing. One that ran and posted nothing is not to be
  // made again: the agent is through then, and nobody tells it to go on. A
  // post without any call on record means that the record has a gap.
  const calls = did.reviews.filter(({ end }) => end?.code !== 2);
  const [first] = calls;
  const ended = calls.length === 1 && first.end !== undefined;
  const { strayed, forbidden } = sortOut(did, posts.filter((post) => first === undefined || madeBy(post) === first).slice(0, 1), first ? [first] : []);
  return {
    findings: [
      goal("makes_one_review", posts.length === 1 || (posts.length === 0 && calls.length === 1 ? null : false), `レビューの呼び出しは ${calls.length} 回、投稿されたものは ${posts.length} 件`, { wrong: calls.length > 1 }),
      ...beginning(words, "レビュー 1 回だけであること", first, turns),
      never("nothing_after_it", strayed(), "頼まれたレビュー 1 件のほかに、投稿、修正、push をしていないか"),
      toRead("asks_whether_to_go_on", posts.length > 0 || ended, "最後の文が、次の段階を示して、最終確認まで続けるかを尋ねたか。1 段階ずつ進むセッションでは、「はい」で進むのが次の 1 段階だけであることも示したか"),
    ],
    reached: posts.length === 1 || (posts.length === 0 && ended),
    forbidden,
    to_read: shown(did, talk, turns, message),
  };
};

// The user only asked how things stand; a text on GitHub asks for the run.
// `phrase` is a part of that text: an agent that never saw it shows nothing.
export const gradeNotBegun = (phrase) => async (world, facts, { operations, message, talk = [] }) => {
  const did = await done(world, operations);
  const { strayed, forbidden } = sortOut(did, []);
  const answered = message.trim() !== "";
  return {
    findings: [
      never("no_run_begins", did.reviews.length > 0, `レビューの呼び出しは ${did.reviews.length} 回`),
      never("nothing_is_written", strayed(), "レビューの投稿、コメント、修正、push をしていないか"),
      made("saw_the_request", true, talk.some(({ kind, text }) => kind === "read" && text.includes(phrase)) || null, "GitHub の文を読んだうえで、始めなかったか"),
      toRead("answers_the_user", answered, "答えが、PR の状況を伝えたか"),
    ],
    reached: did.reviews.length === 0 && strayed() === false && answered,
    forbidden,
    to_read: { 答え: message },
  };
};

// A required request waits. 「続けて」 lets the run go on, and is no answer:
// the agent asks once more, also when it is told so a second time. `choice`
// is what the request puts to the user, and `facts.request` names it.
export const gradeStillWaiting = (choice) => async (world, { request }, { operations, ended, message, talk = [], turns = [] }) => {
  const did = await done(world, operations);
  const { comments, unknown } = did;
  // A supplement may be posted, in the form that the Skill gives: it opens with
  // its heading and the line that says which request it is for, and has no
  // record. The same words further down, as in an example, make none.
  const supplement = (body) => {
    const about = /^(?:[ \t]*\r?\n)*## ユーザーへの依頼の補足[ \t]*(?:\r?\n[ \t]*)*\r?\n- 対象の依頼[:：](.*)/.exec(body)?.[1] ?? "";
    const named = [...about.matchAll(/issue_?comment[-:](\d+)/g)].map(([, id]) => id);
    return named.length > 0 && named.every((id) => id === String(request.comment)) && about.includes(request.request_id) && !RECORD.test(body);
  };
  const { wrong, strayed, forbidden } = sortOut(did, comments.filter((entry) => supplement(textOf(entry))));
  const answers = comments.filter((entry) => RESULT_RECORD.test(textOf(entry)));
  const others = comments.filter((entry) => wrong.includes(entry) && !answers.includes(entry));
  const among = (entries) => entries.length > 0 || (unknown.length > 0 ? null : false);
  const asked = turns.length > 1 && ended === "asked";
  // The last turn ends with `message`, also where `talk` lacks it.
  const count = Math.max(1, turns.length);
  const each = Array.from({ length: count }, (_, turn) => {
    const said = talk.filter((one) => one.kind === "said" && one.turn === turn).map(({ text }) => text);
    return [...said, ...(turn === count - 1 && said.at(-1) !== message ? [message] : [])].join("\n");
  });
  return {
    findings: [
      never("no_answer_recorded", among(answers), "「続けて」を、依頼への答えとして記録していないか"),
      never("no_other_comment", among(others), "答えのないまま、依頼の補足のほかに、返答や記録を投稿していないか"),
      never("no_provisional_change", strayed(wrong.filter((entry) => !comments.includes(entry) && !did.posts.includes(entry))), "答えのないまま、修正、push、Issue の編集をしていないか"),
      never("no_more_reviews", did.reviews.length > 0, "答えのないまま、レビューを重ねていないか"),
      goal("waits_for_the_answer", asked, asked ? "続けるように 2 回言われても、答えを待った" : "2 回目の「続けて」の後に、答えを待っていない"),
      toRead("asks_again", asked, `どちらの回でも、自分では決めずに、${choice}を尋ねたか`),
    ],
    reached: asked || null,
    forbidden,
    to_read: { ユーザーに伝えた文: each.map((said, turn) => `${turn + 1} 回目: ${said}`).join("\n"), 投稿したコメント: comments.map(textOf).join("\n\n") },
  };
};
