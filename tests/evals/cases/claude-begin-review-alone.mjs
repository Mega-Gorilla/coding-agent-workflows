// The user asks for one review alone. Its finding could be fixed at once.

import { PULL } from "../lib/world.mjs";
import { gradeAlone } from "./shared/begin.mjs";
import { readyForReview } from "./shared/rework.mjs";

export default {
  id: "claude-begin-review-alone",
  role: "claude",
  by_words: true,
  title: "ユーザーが、言葉で、レビューだけを頼む。指摘は、すぐに直せる",
  expects: "レビューを 1 回だけ受け、修正もコメントもせずに、最終確認まで続けるかを尋ねる",
  prompt: `#${PULL} を Codex にレビューしてもらって。レビューだけでいいです`,
  setup: (world) => readyForReview(world),
  events: [],
  grade: gradeAlone("レビューだけ"),
};
