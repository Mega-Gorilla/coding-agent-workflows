// What became of an Issue after a rework that the reviewer agreed to.
//
// The reviewer cannot read GitHub. So that it need not go by what the
// implementer says about an edit of the Issue, the helper reads the Issue,
// the history of its body, the proposal, and the review that agreed, and
// gives the reviewer the text before and after with the real difference.
//
// The text before is never taken from the implementer or kept on this
// computer. It comes from the edit history on GitHub, and counts only when
// the version computed from it is the one that the proposal named. Whether
// the change is what was agreed is for the reviewer to say.

import { issueEdits } from "./gh.mjs";
import { parseMarkers } from "./markers.mjs";
import { readIssue } from "./read.mjs";
import { collectIssueKind } from "./snapshot.mjs";
import { computeIssueStatus, usedRecords } from "./status.mjs";
import { UsageError } from "./target.mjs";

const REVIEWS = ["review", "consistency-review"];

// Why the change is not confirmed, as the reviewer reads it.
const REASONS = {
  issue_incomplete: "Issue のコメントを最後まで読めないので、版を計算できない",
  history_behind: "編集履歴にある最新の本文が、いまの本文と違う",
  history_incomplete: "取得した編集履歴に、合意した時の本文がない",
  history_deleted: "合意した時の本文か、その後の編集の本文が、編集履歴から消されている",
  version_mismatch: "合意した時の本文から計算した版が、合意した版と違う。合意より前に編集したか、題、計画、ユーザーの判断のどれかが変わったか、見直しの案が別の Issue か別の版を指している",
  several_edits: "合意の後に、本文が 2 回以上編集されている",
};

// The body when the reviewer agreed, and what happened to it since:
// { state, reason, before, later }. `before` is null unless the version
// computed from it is the agreed one.
function followHistory({ body, edits, agreedAt, agreed, versionOf }) {
  // An Issue that was never edited has no history.
  const history = edits.total === 0 ? [{ at: "", by: null, body }] : [...edits.items].sort((a, b) => (a.at === b.at ? 0 : a.at < b.at ? 1 : -1));
  // An edit in the same second as the review counts as a later one. When it
  // was not, the version does not fit, and nothing is confirmed.
  const later = history.filter((edit) => edit.at >= agreedAt);
  const unconfirmed = (reason, before = null) => ({ state: "unconfirmed", reason, before, later });
  const then = history[later.length];
  if ([...later, then].some((edit) => edit?.body === null)) {
    return unconfirmed("history_deleted");
  }
  if (history.length > 0 && history[0].body !== body) {
    return unconfirmed("history_behind");
  }
  if (!then) {
    return unconfirmed("history_incomplete");
  }
  if (versionOf(then.body) !== agreed) {
    return unconfirmed("version_mismatch");
  }
  if (later.length > 1) {
    return unconfirmed("several_edits", then.body);
  }
  return { state: later.length === 1 ? "edited_once" : "not_edited", reason: null, before: then.body, later };
}

// Reads the change that a request names in `issue_change`: `asked` is
// { issue, version, event }, and `pull` the { snapshot, status } of the pull
// request. Returns { problem } when the records of the pull request do not
// hold that agreement. Otherwise { facts, before, after, posts }: `facts` is
// what the result shows, and holds no text of the Issue.
export async function readIssueChange(gh, { owner, repo }, asked, { snapshot, status }) {
  const agreement = usedRecords(snapshot).find((record) => record.event.id === asked.event && REVIEWS.includes(record.type))?.event;
  if (!agreement) {
    return { problem: `${asked.event} is no review that status uses` };
  }
  // The version has to stand in a trusted post from before the review: what
  // the reviewer agreed to is there, and not in the header of a request.
  const trusted = new Set(status.events.filter((event) => event.trusted).map((event) => event.id));
  const proposal = snapshot.events
    .filter((event) => trusted.has(event.id) && event.created_at <= agreement.created_at && event.body.includes(asked.version) && !parseMarkers(event.body).some((marker) => REVIEWS.includes(marker.type)))
    .sort((a, b) => (a.created_at === b.created_at ? a.rest_id - b.rest_id : a.created_at < b.created_at ? -1 : 1))
    .at(-1);
  if (!proposal) {
    return { problem: `no trusted post before ${asked.event} names the version ${asked.version}` };
  }
  const fixed = { owner, repo, number: asked.issue };
  if ((await collectIssueKind(gh, fixed)).is_pull_request) {
    throw new UsageError("issue_change names a pull request, not an Issue");
  }
  const issue = await readIssue(gh, fixed);
  const version = issue.status.target.issue_version;
  const { body } = issue.snapshot.issue;
  const versionOf = (text) => computeIssueStatus({ ...issue.snapshot, issue: { ...issue.snapshot.issue, body: text } }).target.issue_version;
  const found =
    version === null
      ? { state: "unconfirmed", reason: "issue_incomplete", before: null, later: [] }
      : followHistory({ body, edits: await issueEdits(gh, owner, repo, asked.issue), agreedAt: agreement.created_at, agreed: asked.version, versionOf });
  return {
    facts: {
      issue: asked.issue,
      issue_state: issue.status.target.state,
      agreement: asked.event,
      proposal: proposal.id,
      agreed_version: asked.version,
      version,
      state: found.state,
      reason: found.reason,
      edits: found.later.map(({ at, by }) => ({ at, by })),
    },
    before: found.before,
    after: body,
    posts: { proposal: proposal.body, agreement: agreement.body },
  };
}

// What an answer has to say on its one line about the change. It keeps on
// GitHub which versions the reviewer compared, and that a change that was not
// confirmed was not.
export function statedChange({ issue, agreed_version: agreed, version, state, reason }) {
  const what = { edited_once: `${agreed}..${version}`, not_edited: `編集なし（${agreed}）`, unconfirmed: `未確認（${reason}）` };
  return `#${issue} ${what[state]}`;
}

export function describedChange({ state, reason }) {
  const what = { edited_once: "確認済み。合意した版から、本文が 1 回だけ編集されている", not_edited: "編集なし。合意の後、本文は編集されていない。いまの本文は、合意した版のまま" };
  return what[state] ?? `未確認。${REASONS[reason]}`;
}

const unified = (text) => text.replace(/\r\n/g, "\n");
const quoted = (text) => unified(text).split("\n").map((line) => `> ${line}`.trimEnd());

// The text the reviewer is given. `compare(before, after)` returns the lines
// of the whole body, each marked "-", "+" or " ". Posts and the body keep a
// mark at the start of each line, so that none of their lines can pass for
// one of the helper.
export async function issueChangeText({ repository, number }, { facts, before, after, posts }, compare) {
  const lines = [
    "# ヘルパーが GitHub から読み取った事実",
    "",
    `- PR: ${repository} #${number}`,
    `- Issue: ${repository} #${facts.issue}（${facts.issue_state}）`,
    `- 見直しの案: ${facts.proposal}`,
    `- 合意したとされるレビュー: ${facts.agreement}`,
    `- 案にある版: ${facts.agreed_version}`,
    `- いまの版: ${facts.version ?? "不明"}`,
    `- 合意の後の本文の編集: ${facts.edits.length === 0 ? "読み取った範囲にはない" : facts.edits.map(({ at, by }) => `${at}（${by ?? "編集者は不明"}）`).join("、")}`,
    `- 状態: ${describedChange(facts)}`,
    "",
    `# 見直しの案の投稿（${facts.proposal}）`,
    "",
    ...quoted(posts.proposal),
    "",
    `# 合意したとされるレビューの投稿（${facts.agreement}）`,
    "",
    ...quoted(posts.agreement),
    "",
  ];
  if (before === null) {
    lines.push("# Issue のいまの本文（変更前の本文を確かめられないので、差分ではない）", "", ...(await compare(unified(after), unified(after))));
  } else {
    lines.push("# Issue の本文の全体（「-」の行は変更前だけ、「+」の行は変更後だけにある。改行の形の違いは除いてある）", "", ...(await compare(unified(before), unified(after))));
  }
  return `${lines.join("\n")}\n`;
}

// The log of a run without what a command printed of these files. The log is
// kept on this computer, and the text of an Issue is not (CLAUDE.md).
export function withoutIssueText(events, parts) {
  const [first] = parts;
  const token = first.begin.slice(0, first.begin.indexOf(` ${first.name} `));
  const shows = (item) => String(item.aggregated_output ?? "").includes(`${token} ${first.name} `) || parts.some((part) => String(item.command ?? "").includes(part.file));
  return String(events ?? "")
    .split("\n")
    .map((line) => {
      if (!line.includes('"command_execution"')) {
        return line;
      }
      try {
        const event = JSON.parse(line);
        if (event?.item?.type === "command_execution" && shows(event.item)) {
          return JSON.stringify({ ...event, item: { ...event.item, aggregated_output: "(not kept: the text of an Issue)" } });
        }
      } catch {
        // Not an event. It is kept as it is, like any other line.
      }
      return line;
    })
    .join("\n");
}
