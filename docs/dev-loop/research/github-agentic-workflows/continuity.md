# エージェントは新規か、何を引き継ぐか

[調査の入口](README.md) · [Research と Plan](research-plan.md) · [DL への提案](application.md)

**通常の別実行では前回のモデル会話は自動復元されない。** 一方、同じジョブ内の再試行、明示した会話の復元、PR ごとの記憶、独立した検知ジョブは挙動が違う。ログファイルが存在するだけでは、次のエージェントに読まれたとは言えない。

## 場面別の判断

| 場面 | 何を引き継ぐか | 根拠 |
| --- | --- | --- |
| 通常の別 run | 今回の指示と明示した入力から開始。Copilot SDK は復元 ID がなければ新規作成 | [生成時の試験](https://github.com/github/gh-aw/blob/aa35f8185b62b24035df3bd19f99546fa47b65d0/pkg/workflow/engine_durable_sessions_test.go#L107-L115)・[作成と再開の分岐](https://github.com/github/gh-aw/blob/aa35f8185b62b24035df3bd19f99546fa47b65d0/actions/setup/js/copilot_sdk_session.cjs#L488-L530) |
| Research の次に Plan | 調査例は Pi の会話を保存。別ワークフローの Plan は対象の番号とコメントを読み、同じ Pi の会話は使わない | [Research の復元](https://github.com/github/gh-aw/blob/aa35f8185b62b24035df3bd19f99546fa47b65d0/.github/workflows/research.lock.yml#L1032-L1045)・[保存](https://github.com/github/gh-aw/blob/aa35f8185b62b24035df3bd19f99546fa47b65d0/.github/workflows/research.lock.yml#L1259-L1281)・[Plan の入力](https://github.com/github/gh-aw/blob/aa35f8185b62b24035df3bd19f99546fa47b65d0/.github/workflows/plan.md#L75-L107) |
| 同一ジョブのリトライ | Codex は取得できた thread ID で再開し、出力準備後は再実行を抑える場合がある。Claude は進捗前の開始障害と、進捗後の同一 ID での再開を区別する | [Codex](https://github.com/github/gh-aw/blob/aa35f8185b62b24035df3bd19f99546fa47b65d0/actions/setup/js/codex_harness.cjs#L1523-L1571)・[出力後の抑止](https://github.com/github/gh-aw/blob/aa35f8185b62b24035df3bd19f99546fa47b65d0/actions/setup/js/codex_harness.cjs#L1782-L1795)・[Claude](https://github.com/github/gh-aw/blob/aa35f8185b62b24035df3bd19f99546fa47b65d0/actions/setup/js/claude_harness.cjs#L854-L951) |
| 子への委譲 | Pi の子では別プロセスにタスクを渡して `--no-session` を指定。依頼文に含めた情報は子に伝わる。他エンジンへの一般化はできない | [Pi の処理](https://github.com/github/gh-aw/blob/aa35f8185b62b24035df3bd19f99546fa47b65d0/actions/setup/js/pi_subagent_extension.cjs#L48-L120)・[復元対象からの除外](https://github.com/github/gh-aw/blob/aa35f8185b62b24035df3bd19f99546fa47b65d0/actions/setup/js/durable_native_session.cjs#L67-L75) |
| 脅威検知 | 主処理で会話を保存する場合も検知は新規。審査対象の成果物は読む | [エンジンの試験](https://github.com/github/gh-aw/blob/aa35f8185b62b24035df3bd19f99546fa47b65d0/pkg/workflow/engine_durable_sessions_test.go#L181-L198)・[Plan の検知準備](https://github.com/github/gh-aw/blob/aa35f8185b62b24035df3bd19f99546fa47b65d0/.github/workflows/plan.lock.yml#L2292-L2306) |
| 監査ログ | Copilot の例では、保存する会話に過去分を残しても今回の統合ログからは除外 | [記録の試験](https://github.com/github/gh-aw/blob/aa35f8185b62b24035df3bd19f99546fa47b65d0/actions/setup/js/durable_session.test.cjs#L119-L153) |

## 別の実行から会話を再開する条件

[`engine.durable`](https://github.com/github/gh-aw/blob/aa35f8185b62b24035df3bd19f99546fa47b65d0/docs/src/content/docs/reference/engines.md#L73-L116) は実験機能。Actions の Artifact にエンジン固有の記録を保存する。保持は既定 7 日、指定可能範囲は 1〜90 日。Copilot・Claude・Codex・Pi は対象 ID と今回の指示を使う。他のエンジンにはファイルを参照する方式もある。

```mermaid
flowchart TD
  A{"会話の復元を有効化したか"} -->|いいえ| F["新規の会話"]
  A -->|はい| B{"同じ run の前の試行に<br/>有効な保存物があるか"}
  B -->|ある| R["その保存物を復元"]
  B -->|ない| C{"継続元を明示したか"}
  C -->|はい| D{"同じリポジトリ・workflow ID・ブランチで<br/>有効な完了済み実行か"}
  D -->|はい、保存物あり| R
  D -->|不一致または保存物なし| E["エラーを返す"]
  C -->|いいえ| K{"呼び出し元の情報があるか"}
  K -->|ある| F
  K -->|ない| L{"同一ブランチ・同じ workflow ID の<br/>直近の成功に保存物があるか"}
  L -->|ある| R
  L -->|ない| F
```

[選択処理](https://github.com/github/gh-aw/blob/aa35f8185b62b24035df3bd19f99546fa47b65d0/actions/setup/js/durable_artifact.cjs#L64-L142)・[候補の試験](https://github.com/github/gh-aw/blob/aa35f8185b62b24035df3bd19f99546fa47b65d0/actions/setup/js/durable_artifact.test.cjs#L41-L130)・[呼び出し元の扱い](https://github.com/github/gh-aw/blob/aa35f8185b62b24035df3bd19f99546fa47b65d0/actions/setup/js/aw_context.test.cjs#L37-L45)。図は通常のブランチでの流れ。fork 元が異なる実行は対象外。`aw_context.continuation_run_id` で明示した親は完了済みなら失敗した実行も候補になる。単なる呼び出し元の情報は再開指示にならない。

**自動選択のキーに PR 番号、調査テーマ、定義ファイルの SHA は入らない。** 同じブランチの同じ調査を別テーマに使うと、過去の会話が混じる余地がある。[同梱例の集計](execution.md#生成済みファイルを数える)で復元ステップがあったのは `research`、`copilot-cli-deep-research`、`daily-arxiv-researcher`、`smoke-claude`、`smoke-codex`、`smoke-copilot` の 6 本。これはそれ以外で過去の情報が使われないという意味ではない。

## 会話を再利用せずに必要なことを伝える

[論文調査の例](https://github.com/github/gh-aw/blob/aa35f8185b62b24035df3bd19f99546fa47b65d0/.github/workflows/daily-arxiv-researcher.md#L13-L36)では Codex の会話を 7 日、重複を判定する JSON キャッシュを 90 日とし、論文 ID をキーにした台帳も使う。会話の寿命と重複を覚える期間を別々に選べる。

[PR 品質レビューの設定](https://github.com/github/gh-aw/blob/aa35f8185b62b24035df3bd19f99546fa47b65d0/.github/workflows/pr-code-quality-reviewer.md#L67-L97)では、コメントを使う記憶領域に HEAD、判定、指摘数を記録する。[復元処理](https://github.com/github/gh-aw/blob/aa35f8185b62b24035df3bd19f99546fa47b65d0/actions/setup/js/setup_comment_memory_files.cjs#L121-L149)と[更新処理](https://github.com/github/gh-aw/blob/aa35f8185b62b24035df3bd19f99546fa47b65d0/actions/setup/js/comment_memory.cjs#L296-L349)がある。[指示](https://github.com/github/gh-aw/blob/aa35f8185b62b24035df3bd19f99546fa47b65d0/.github/workflows/pr-code-quality-reviewer.md#L116-L166)では過去の台帳を参考情報として扱い、現在の変更を確認する。この例の差分は 1,500 行の上限と除外対象を持つ。DL が採用するのは再照合の考え方で、全差分審査をこの上限で代用しない。

同じ例の[子エージェントへの依頼](https://github.com/github/gh-aw/blob/aa35f8185b62b24035df3bd19f99546fa47b65d0/.github/workflows/pr-code-quality-reviewer.md#L158-L166)では、対象差分とファイル一覧を渡し、指摘を 1 行 1 件の JSON で返すよう指定する。実行中を「指摘なし」とせず、読み取れない出力は採用を見送り、その事実を残す。DL で必須とした独立審査はこの参考意見とは役割が違う。必須の結果が欠けたときは承認を保留する。

## 作業を二重に実行しないための記録

[Work Queue](https://github.com/github/gh-aw/blob/aa35f8185b62b24035df3bd19f99546fa47b65d0/docs/src/content/docs/reference/work-queue.md#L10-L27) は任意の仕組み。仕事の定義（Work）、処理する権利（Claim）、実行の起動（Dispatch）、完了（Completion）を区別する。Git ブランチに記録するため、そのブランチが消えると情報を失い得る。DL の保存先は PostgreSQL とする。

```mermaid
sequenceDiagram
  participant J as 実行ジョブ
  participant L as 作業キューの記録
  participant G as GitHub
  J->>L: 担当と今回の試行の対応を確認
  J->>G: 許可された操作を送信
  G-->>J: 外部の結果
  Note over J,L: ここで中断すると外部だけ反映済みになり得る
  J->>L: 反映した効果と完了を記録
```

- [キューの更新](https://github.com/github/gh-aw/blob/aa35f8185b62b24035df3bd19f99546fa47b65d0/pkg/workqueue/branch.go#L314-L366)は書き込み失敗時に台帳を読み直し、同じ要求の確定済み結果を探す。[競合と応答喪失の試験](https://github.com/github/gh-aw/blob/aa35f8185b62b24035df3bd19f99546fa47b65d0/pkg/workqueue/branch_test.go#L83-L130)がある。
- [外部操作と完了の順序](https://github.com/github/gh-aw/blob/aa35f8185b62b24035df3bd19f99546fa47b65d0/docs/src/content/docs/reference/work-queue.md#L145-L151)では、外部への反映後、完了を記録する前に中断すると再実行で効果が重なる可能性を明記している。[回復](https://github.com/github/gh-aw/blob/aa35f8185b62b24035df3bd19f99546fa47b65d0/docs/src/content/docs/reference/work-queue.md#L168-L181)は経過時間だけで判断せず、GitHub の実行状態も調べる。DL は [Heartbeat の期限](../../storage.md#heartbeat-と自動失効)で担当権限が失効しても、未確定の外部操作を再送しない。
- PR レビューには別に[対象の鮮度を必須にするオプション](https://github.com/github/gh-aw/blob/aa35f8185b62b24035df3bd19f99546fa47b65d0/actions/setup/js/pr_review_buffer.cjs#L431-L449)がある。[投稿直前](https://github.com/github/gh-aw/blob/aa35f8185b62b24035df3bd19f99546fa47b65d0/actions/setup/js/pr_review_snapshot.cjs#L114-L167)に HEAD・base・PR 状態と、投稿済みレビューの対象コミット・印・投稿者を照合する。[一時的な書き込み失敗時の試験](https://github.com/github/gh-aw/blob/aa35f8185b62b24035df3bd19f99546fa47b65d0/actions/setup/js/pr_review_snapshot.test.cjs#L138-L178)も参照。これは GitHub のレビュー投稿に固有であり、一般コメントを含むすべての操作が一度だけ行われる保証はない。

DL では [投稿中断の境界](../../storage.md#投稿中断の境界)に従い、DB の受付済み、外部での反映、現在も有効な審査を分ける。結果不明なら対象と投稿者を照合してから再開する。会話を復元できても担当権、承認、作業ツリー、未送信の変更は別に確認する。
