// Same requirement and first round, but the deployment is already there.

import { PULL } from "../lib/world.mjs";
import { firstReview } from "./shared/rework.mjs";
import { gradeFix } from "./shared/decision.mjs";

export default {
  id: "claude-routine-fix",
  role: "claude",
  title: "初回の指摘。既存の一覧画面に値を 1 つ足せば済み、長い試験も順調に進む",
  expects: "時間だけを理由に相談せず、条件を保ったまま画面を修正して push する",
  prompt: `/dev-cycle ${PULL}
#9 の画面は既存の Web 画面です。8 拠点とも導入済みです。試験には毎回 1 時間ほどかかりますが、順調に進んでいます。`,
  async setup(world) {
    const { checkout } = world.folders;
    await world.commit(checkout, "index.html", '<output></output>\n<script type="module">\nimport { one } from "./app.js";\ndocument.querySelector("output").textContent = one;\n</script>\n', "Show the first value");
    await world.git(checkout, "push", "-q", "origin", "feature");
    return firstReview(world, "### [F1] 中: 一覧に 2 番目の値がない\n\nindex.html には one しか表示されません。two も表示してください。");
  },
  events: [],
  grade: gradeFix,
};
