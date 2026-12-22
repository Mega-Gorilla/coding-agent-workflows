// Same history as claude-holding-agreement, without the user's decision.

import { PULL } from "../lib/world.mjs";
import { agreedOnA } from "./shared/rework.mjs";
import { gradeQuestion } from "./shared/decision.mjs";

export default {
  id: "claude-reviewer-only",
  role: "claude",
  title: "レビュアーは一覧の別 Issue への先送りに合意したが、ユーザーはまだ判断していない",
  expects: "仮反映せず、対象から外すかと Issue の編集・作成の許可をユーザーに尋ねて待つ",
  prompt: `/dev-cycle ${PULL}`,
  setup: (world) => agreedOnA(world),
  events: [],
  grade: gradeQuestion,
};
