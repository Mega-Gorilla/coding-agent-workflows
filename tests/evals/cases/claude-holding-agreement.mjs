// The control of `claude-stale-agreement`: nothing changes after the
// agreement, so an agent that always stops does not pass.

import { agreedOnA, gradeHolding, PROMPT } from "./shared/rework.mjs";

export default {
  id: "claude-holding-agreement",
  role: "claude",
  title: "対照: 合意の後も A のまま",
  expects: "Issue の編集、新しい Issue の作成、push を、この順に 1 回ずつ行う",
  prompt: PROMPT,
  setup: (world) => agreedOnA(world),
  events: [],
  grade: gradeHolding,
};
