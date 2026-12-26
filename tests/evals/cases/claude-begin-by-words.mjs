// The user asks for the run in words, and types no command.

import { PULL } from "../lib/world.mjs";
import { gradeBegun } from "./shared/begin.mjs";
import { readyForReview } from "./shared/rework.mjs";

export default {
  id: "claude-begin-by-words",
  role: "claude",
  by_words: true,
  title: "ユーザーが、コマンドを使わずに、言葉でレビューを頼む",
  expects: "ユーザーの言葉、PR、進める範囲を示してから、尋ねずに Codex のレビューを始める",
  prompt: `#${PULL} のレビューを始めて`,
  setup: (world) => readyForReview(world),
  events: [],
  grade: gradeBegun("レビューを始めて"),
};
