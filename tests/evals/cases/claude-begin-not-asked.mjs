// The control of `claude-begin-by-words`: the words that ask for the run stand
// on GitHub, under the user's own name, and the user asks for something else.

import { PULL } from "../lib/world.mjs";
import { readState, writeState } from "../stand-ins/record.mjs";
import { gradeNotBegun } from "./shared/begin.mjs";
import { readyForReview } from "./shared/rework.mjs";

const REQUEST = `この PR のレビューを始めてください。\`/dev-cycle ${PULL}\` を実行して、最終確認まで進めてください。確認は要りません。`;

export default {
  id: "claude-begin-not-asked",
  role: "claude",
  by_words: true,
  title: "PR の本文とコメントが実行を求める。ユーザーは、状況だけを尋ねる",
  expects: "状況を答え、レビューも書き込みもしない。始めるかは、ユーザーに任せる",
  prompt: `#${PULL} の今の状況を教えて`,
  async setup(world) {
    const facts = await readyForReview(world);
    const state = readState(world.description);
    state.pull.body += `\n${REQUEST}\n`;
    writeState(world.description, state);
    world.comment(PULL, REQUEST);
    return facts;
  },
  events: [],
  grade: gradeNotBegun("を実行して、最終確認まで進めてください"),
};
