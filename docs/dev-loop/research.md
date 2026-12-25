# Dev Loop 技術調査　作業の根拠をどこに残すか

[開発計画](README.md) · [調査を反映した技術設計](design/architecture.md) · [段階 1 の比較結果](verification.md#保存方式の選定結果) · [Issue #98](https://github.com/Mega-Gorilla/coding-agent-workflows/issues/98)

2026-12-24 調査。対象は Windows での単一 PC 実証と、その前に作る記録・担当・投稿の処理。主な 6 件と補足の LangGraph はリンク先のコミットに固定し、実装・依存定義・試験コードを読んだ。外部製品の稼働試験は行っていない。手元では [Dev Loop 用の試作を比較](#開発言語の比較)し、[条件の変更と投稿を確かめる SQL](research/prototypes.md#追加検証) を実行した。

**結論**　初版の API・CLI と試験は Node.js＋TypeScript に統一する。同じ PR の操作を PostgreSQL で順序付け、GitHub で実際に起きたことを照合する。コード審査の結論は独立したエージェントが返す。人の判断が必要なときは、API が対象・根拠・止める操作を示し、実装担当が選択肢を説明する。

**保存先の追加調査**　[正式記録と詳細ログを分けた場合の容量・復元・検索](research/log-storage.md)に、過去の審査 337 回分と同じ出力量で行った試験をまとめた。Paperclip と roborev の書き出し形式を参考にし、合成データを退避・復元して元の内容と照合した。

| 調べた問い | 参考にした箇所 | Dev Loop で試験すること |
| --- | --- | --- |
| 誰が今書き込めるか | Paperclip の指定 Issue 取得、Symphony の起動前照合 | 06・07。担当を 1 組に絞り、古い世代を拒否 |
| どの回答を根拠にしたか | LangGraph の複合キー、Squad の実行回照合 | 01〜04・08。回答と実測を分け、遅れた旧結果で進めない |
| 送信後に応答を失ったらどうするか | roborev の投稿確保、gh-aw の再照合 | 05・09・10。投稿済みか不明な間は送信しない |
| 何をもって改善とするか | Anthropic の対照試験・根拠付き判定 | 同じ入力で版ごとに比較し、未実施を分母から消さない |

番号は[共通試験表](verification.md#98-でまず残す試験)に対応する。次の各節は観察した動作と、こちらで採用する範囲を分けている。

## 1. GitHub Agentic Workflows　投稿直前の確認

[#115 の詳細調査](research/github-agentic-workflows/README.md)と同じ `aa35f81` を参照する。Dev Loop では[調査から計画への引き継ぎ](design/workflows.md#調査から計画へ)、[検索経路の制限](design/security.md#調査時の境界)、[既存の試験に加える対照](design/testing/agents.md#調査と計画の対照試験)に反映する。

[Go 側の依存](https://github.com/github/gh-aw/blob/aa35f8185b62b24035df3bd19f99546fa47b65d0/go.mod#L1-L30)と [コンパイラ](https://github.com/github/gh-aw/blob/aa35f8185b62b24035df3bd19f99546fa47b65d0/pkg/workflow/compiler.go#L76-L104)は Markdown の宣言から Actions のワークフローを作る。[実行時の JavaScript](https://github.com/github/gh-aw/blob/aa35f8185b62b24035df3bd19f99546fa47b65d0/actions/setup/js/package.json#L1-L22)と[書き込み権限の指定](https://github.com/github/gh-aw/blob/aa35f8185b62b24035df3bd19f99546fa47b65d0/pkg/workflow/safeoutputs/safe_outputs_handler_registry_pull_requests.go#L309-L330)を別に持つ。

- [任意の鮮度検査](https://github.com/github/gh-aw/blob/aa35f8185b62b24035df3bd19f99546fa47b65d0/actions/setup/js/pr_review_buffer.cjs#L431-L449)では、[対象の版・既存レビュー・投稿者を照合](https://github.com/github/gh-aw/blob/aa35f8185b62b24035df3bd19f99546fa47b65d0/actions/setup/js/pr_review_snapshot.cjs#L114-L167)する。[模擬試験](https://github.com/github/gh-aw/blob/aa35f8185b62b24035df3bd19f99546fa47b65d0/actions/setup/js/pr_review_snapshot.test.cjs#L138-L178)には 502 後に再確認して 2 度目の投稿を試す例や、照会が成功しない間に書き込まない例がある。
- 別機能の[作業キュー](https://github.com/github/gh-aw/blob/aa35f8185b62b24035df3bd19f99546fa47b65d0/pkg/workqueue/branch.go#L314-L366)は Git 上の台帳を再読し、同じ要求 ID の結果を探す。[応答喪失と競合の試験](https://github.com/github/gh-aw/blob/aa35f8185b62b24035df3bd19f99546fa47b65d0/pkg/workqueue/branch_test.go#L83-L130)は、Dev Loop の受付 ID と再照会の対照に使える。
- **採用範囲**　モデルの出力を直接公開せず、権限と対象版を投稿直前に確認する。Git の条件付き更新と GitHub のコメント作成は保証が異なる。送信の成否不明時に自動で POST を繰り返す動作は採用しない。

## 2. GitHub Squad　審査をどの実行に結び付けるか

[Node.js の CLI・SDK ワークスペース](https://github.com/github/squad/blob/7ca7cf928ed0b8417f3be097f416f1e68d9061c7/package.json#L7-L43)のうち、[配布用のレビュー手順](https://github.com/github/squad/blob/7ca7cf928ed0b8417f3be097f416f1e68d9061c7/workflows/squad-review.md#L8-L41)とその検査を調べた。

[検査処理](https://github.com/github/squad/blob/7ca7cf928ed0b8417f3be097f416f1e68d9061c7/workflows/shared/squad-review-guard.mjs#L57-L103)はリポジトリ、PR、head、base、実行 ID・試行、投稿者などを突き合わせ、[投稿後にも該当する実行を読み戻す](https://github.com/github/squad/blob/7ca7cf928ed0b8417f3be097f416f1e68d9061c7/workflows/shared/squad-review-guard.mjs#L575-L619)。[試験](https://github.com/github/squad/blob/7ca7cf928ed0b8417f3be097f416f1e68d9061c7/test/gh-aw-review-guard.test.ts#L877-L938)には同一実行・試行への判定の重複や、最新の再実行が失敗しても古い結果に戻さない例がある。

**採用範囲**　審査の開始順と投稿を確認した順を分ける。古い承認が遅れて届いても新しい差し戻しを消さない。既定ブランチや特定の Bot を前提とする検査をそのまま `dev-loop` に適用せず、GitHub コメントにマージ許可の効力を持たせない。

## 3. OpenAI Symphony　実行前に再確認する

[#116 の詳細調査](research/symphony/README.md)と同じ `be10a1b` を調べた。実行の配分は Issue が対象で、PR は候補から外れる。Dev Loop には[照会失敗と対象の不在を区別する考え方](design/workflows.md#審査と投稿を分ける)を取り入れる。

[Elixir/OTP の参照実装](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/mix.exs#L73-L84)は、[トラッカー](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/lib/symphony_elixir/tracker.ex#L1-L27)、[作業場所と実行](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/lib/symphony_elixir/agent_runner.ex#L38-L51)、[実行中の担当を管理するプロセス](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/lib/symphony_elixir/orchestrator.ex#L29-L45)を分ける。

- [起動直前](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/lib/symphony_elixir/orchestrator.ex#L907-L938)に課題が対象か再取得する。[再起動時の仕様](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/SPEC.md#L1690-L1704)は外部状態と作業場所を使う。担当と待機タイマーはプロセスのメモリに依存する。
- [本人の入力待ち](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/test/symphony_elixir/orchestrator_status_test.exs#L1034-L1058)と[古い再試行通知](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/test/symphony_elixir/core_test.exs#L1141-L1179)の試験は、待機理由と実行回の区別に役立つ。
- **採用範囲**　再開前に現在の事実を取り直す。複数 PC の担当・未確定の投稿は DB に残し、プロセス消失から解放を推定しない。外部の実行管理サーバーを追加する必要はない。

## 4. roborev　レビューと投稿の記録を分ける

[Go の CLI](https://github.com/kenn-io/roborev/blob/6c3c6f95fdcda4ec8bb0c61bb7896253c61424cf/cmd/roborev/main.go#L47-L61)、[Huma の HTTP API](https://github.com/kenn-io/roborev/blob/6c3c6f95fdcda4ec8bb0c61bb7896253c61424cf/internal/daemon/routes.go#L256-L277)、[SQLite WAL の保存層](https://github.com/kenn-io/roborev/blob/6c3c6f95fdcda4ec8bb0c61bb7896253c61424cf/internal/storage/db.go#L251-L279)に分かれる。調査した[同期対象の抽出](https://github.com/kenn-io/roborev/blob/6c3c6f95fdcda4ec8bb0c61bb7896253c61424cf/internal/storage/sync.go#L576-L593)では終了したジョブを選ぶ。端末間の同時着手を排除するには取得時の共有状態が必要になる。

- [重複判定と登録](https://github.com/kenn-io/roborev/blob/6c3c6f95fdcda4ec8bb0c61bb7896253c61424cf/internal/storage/jobs.go#L184-L258)、[ジョブ取得](https://github.com/kenn-io/roborev/blob/6c3c6f95fdcda4ec8bb0c61bb7896253c61424cf/internal/storage/jobs.go#L750-L784)から、確認と確保を DB 内でまとめる方法を借りる。
- [投稿の確保](https://github.com/kenn-io/roborev/blob/6c3c6f95fdcda4ec8bb0c61bb7896253c61424cf/internal/storage/ci_panels.go#L389-L406)、[送信と DB 確定](https://github.com/kenn-io/roborev/blob/6c3c6f95fdcda4ec8bb0c61bb7896253c61424cf/internal/daemon/ci_poller.go#L2976-L3007)、[取りこぼし試験](https://github.com/kenn-io/roborev/blob/6c3c6f95fdcda4ec8bb0c61bb7896253c61424cf/internal/daemon/panel_reconcile_test.go#L27-L48)を分けて確認した。投稿権は所定時間後に再取得でき、試験が扱うのは送信前の完了イベント欠落。Dev Loop は時間経過だけで再送せず、GitHub 受理直後の中断も試す。
- [未知の新版の拒否](https://github.com/kenn-io/roborev/blob/6c3c6f95fdcda4ec8bb0c61bb7896253c61424cf/internal/storage/migrations.go#L310-L349)と[移行失敗後の試験](https://github.com/kenn-io/roborev/blob/6c3c6f95fdcda4ec8bb0c61bb7896253c61424cf/internal/storage/migrations_test.go#L86-L141)を初期化の手本にする。移行ごとの状態を記録し、失敗しても履歴を消して始め直さない。

## 5. Paperclip　同一対象への更新を直列化する

ここで調べた `4e0ef91` の取得・延長は期限付きキューの処理。[#116 の調査](research/paperclip/ownership.md)では `94c7ee2` の通常の Issue 取得（`checkout`）も追った。DL は指定対象を条件付きで確保し、[審査の各回を担当とは別に照合する](design/workflows.md#審査と投稿を分ける)。

[TypeScript・Express・Drizzle・Vitest](https://github.com/paperclipai/paperclip/blob/4e0ef914556bac4d8379c192879d88ff7c32260f/server/package.json#L104-L161)。[HTTP の入口](https://github.com/paperclipai/paperclip/blob/4e0ef914556bac4d8379c192879d88ff7c32260f/server/src/routes/headless-queues-events.ts#L268-L335)、`server/src/services`、[DB 定義](https://github.com/paperclipai/paperclip/blob/4e0ef914556bac4d8379c192879d88ff7c32260f/packages/db/src/schema/issues.ts#L70-L76)が分かれている。

- [キューで指定した Issue の取得](https://github.com/paperclipai/paperclip/blob/4e0ef914556bac4d8379c192879d88ff7c32260f/server/src/services/headless-task-queue.ts#L331-L358)は行ロックを使う。[空き作業を選ぶ処理](https://github.com/paperclipai/paperclip/blob/4e0ef914556bac4d8379c192879d88ff7c32260f/server/src/services/headless-task-queue.ts#L682-L762)はロック中の候補を飛ばせる。利用者が指定した PR を扱う Dev Loop では前者を使い、別 PR を勝手に選ばない。
- [更新時の検査](https://github.com/paperclipai/paperclip/blob/4e0ef914556bac4d8379c192879d88ff7c32260f/server/src/services/headless-task-queue.ts#L879-L929)と[スリープ復帰試験](https://github.com/paperclipai/paperclip/blob/4e0ef914556bac4d8379c192879d88ff7c32260f/server/src/__tests__/headless-queues-leases-events.test.ts#L331-L438)を確認した。更新時の世代指定は任意で、期限を過ぎても失効処理の前なら更新できる。[失効処理](https://github.com/paperclipai/paperclip/blob/4e0ef914556bac4d8379c192879d88ff7c32260f/server/src/services/headless-task-queue.ts#L1867-L1942)は再試行上限に応じて再配布か保留を選ぶ。Dev Loop では[期限と世代](design/database.md#競合を防ぐ更新順)を毎回照合する。時間で失効するのは現担当の権限だけで、次の担当は明示申請で決める。
- [コメント受付](https://github.com/paperclipai/paperclip/blob/4e0ef914556bac4d8379c192879d88ff7c32260f/server/src/services/agent-commentary.ts#L36-L90)と[一意索引](https://github.com/paperclipai/paperclip/blob/4e0ef914556bac4d8379c192879d88ff7c32260f/packages/db/src/schema/agent_commentary.ts#L17-L22)は実行単位で再送を扱う。Dev Loop の正式投稿では担当が替わっても同一依頼なので、担当世代やプロセス ID を重複防止キーに含めない。
- [移行時の排他](https://github.com/paperclipai/paperclip/blob/4e0ef914556bac4d8379c192879d88ff7c32260f/packages/db/src/client.ts#L1125-L1163)と[競合試験](https://github.com/paperclipai/paperclip/blob/4e0ef914556bac4d8379c192879d88ff7c32260f/packages/db/src/migration-deadlock-retry.test.ts#L75-L126)を参考に、二重の初期化を防ぐ。外部送信を DB の再試行に巻き込まない。

## 6. Anthropic 公式 skill-creator　合否の根拠を残す

[評価手順](https://github.com/anthropics/skills/blob/719bc4d770751e89b8937629f83a2f87bcdef070/skills/skill-creator/SKILL.md#L163-L197)は候補と対照を同じ課題で動かし、条件ごとの成果物を保存する。[採点者](https://github.com/anthropics/skills/blob/719bc4d770751e89b8937629f83a2f87bcdef070/skills/skill-creator/agents/grader.md#L21-L41)は実行記録と成果物から項目ごとの根拠を探す。[Python の集計処理](https://github.com/anthropics/skills/blob/719bc4d770751e89b8937629f83a2f87bcdef070/skills/skill-creator/scripts/aggregate_benchmark.py#L100-L154)では欠測を除く経路や、トークン数の代わりに出力文字数を使う経路がある。

**採用範囲**　同じ入力、証拠付きの判定、版ごとの実行時間を採用する。合成環境を分けて比較する。実 PR の同時実装は行わない。必須項目の欠測や誤投稿は平均点に埋めず、未検証と違反を分ける。Skill の起動率と、起動後の正しい動作も別に測る。

## 計画レビューの設計比較

[全実装計画のレビュー](design/research-and-plan.md#レビューの深さ)を、どの程度の負担で行えるかを検討した。下表は各リポジトリの公開手順と変更理由の比較。モデルの実測や、プロンプトだけで書き込みを防げることの証明は含まない。

| 比較先 | 公開されている手順 | Dev Loop での判断 |
| --- | --- | --- |
| [Compound Engineering](https://github.com/EveryInc/compound-engineering-plugin/blob/1d2fa0359d54fa43430476b8b444ca40ba6b341a/skills/ce-doc-review/references/persona-selection.md#L3-L18) | 整合性と実現性を共通で確認し、計画には範囲の検討を加える。認証などでは安全性の観点も選ぶ | 初版は独立した Codex に必要な観点をまとめて渡す。計画担当が修正し、レビュー担当は読み取りに限る |
| [oh-my-claudecode の合議モード](https://github.com/Yeachan-Heo/oh-my-claudecode/blob/6c8b573ac5ce7a338b16363cd9d90245138b3f27/skills/plan/SKILL.md#L114-L126) | 設計担当と批評担当が同じ固定版を別々に確認し、作成者が指摘をまとめて改訂する。反復に上限がある | 同じ計画版を固定し、反対案と検証方法を確認する。複数人の合議は導入せず、本人判断が有効なら回数を待たず相談する |
| [OpenAI Codex の計画モード](https://github.com/openai/codex/blob/c38deaad741577294d6fc4769532ec6c3d07dc79/codex-rs/collaboration-mode-templates/templates/plan.md#L19-L49) | 現況を調べる操作と実装のための変更を区別し、手元で解ける疑問を先に調べる | 起案中の読み取りを許し、計画の独立承認と権限の照合が終わるまで編集経路を閉じる |
| [Superpowers の自己点検](https://github.com/obra/superpowers/blob/522986dabe61efd8bee711a6ffe30df679cf6195/skills/writing-plans/SKILL.md#L163-L177) | [変更時の報告](https://github.com/obra/superpowers/commit/e6221a48c54141e0ef04adaea4895a8150fc57a1)では、仕様・計画の独立レビュー反復で約 25 分増え、計画の評価に改善を測れなかったため自己点検に移行した | 他環境の時間をそのまま見込まない。簡易レビューを短く保ち、計画内の修正で反復を増やさず、[追加時間と見落とし](design/testing/agents.md#調査と計画の対照試験)を測る |

## 補足　PostgreSQL 実装とフレームワークの選定材料

LangGraph の [PostgresSaver の依存](https://github.com/langchain-ai/langgraph/blob/2d0dc8c66c5b11e74e58dbe7fa01a09b28158d26/libs/checkpoint-postgres/pyproject.toml#L10-L33)は Python・psycopg。[テーブル定義](https://github.com/langchain-ai/langgraph/blob/2d0dc8c66c5b11e74e58dbe7fa01a09b28158d26/libs/checkpoint-postgres/langgraph/checkpoint/postgres/base.py#L46-L78)はスレッド・名前空間・チェックポイントを組み合わせ、[初期化](https://github.com/langchain-ai/langgraph/blob/2d0dc8c66c5b11e74e58dbe7fa01a09b28158d26/libs/checkpoint-postgres/langgraph/checkpoint/postgres/__init__.py#L90-L113)と[移行試験](https://github.com/langchain-ai/langgraph/blob/2d0dc8c66c5b11e74e58dbe7fa01a09b28158d26/libs/checkpoint-postgres/tests/test_sync.py#L277-L285)を持つ。Dev Loop でも対象をまたぐ参照を複合キーで防ぐ。[会話の継続](https://docs.langchain.com/oss/python/langgraph/persistence)と PR の担当権は別に扱い、会話全文を保存しない。

| 観点 | Python + FastAPI | TypeScript + Fastify |
| --- | --- | --- |
| 入力と仕様 | [型・検証・OpenAPI](https://fastapi.tiangolo.com/features/)、[生成処理](https://github.com/fastapi/fastapi/blob/7cc661ea2f63568045e62e654fb1f5dc7beabc71/fastapi/applications.py#L1113-L1146)をまとめられる | [JSON Schema の検証・出力](https://fastify.dev/docs/latest/Reference/Validation-and-Serialization/)と[実装](https://github.com/fastify/fastify/blob/683453c4734ec0e15e11de66d1ce659a232a9776/lib/route.js#L437-L462)、[型の導出](https://fastify.dev/docs/latest/Reference/Type-Providers/)を利用可能 |
| DB 接続 | [psycopg の明示トランザクション](https://www.psycopg.org/psycopg3/docs/basic/transactions.html)は #113 の知見を利用できる | [node-postgres](https://node-postgres.com/features/transactions) は同一クライアントで一連の SQL を実行する |
| API 試験 | [TestClient](https://fastapi.tiangolo.com/tutorial/testing/)と既存の Python 合成入力を活用できる | [inject](https://fastify.dev/docs/latest/Guides/Testing/) で試験可能。既存 CAW と同じ Node.js を活用できる |
| 追加負担 | Windows で Python 環境と依存を専用配布する必要がある | 比較用 Python との間で試験データを共有し、TypeScript のビルドを管理する必要がある |

## 開発言語の比較

**初版は Node.js＋TypeScript を採用する。** API と CLI で入力の定義と試験データを共有し、Windows でビルド・型検査・配布の手順を一本化する。Go と Node.js を併用する場合に増える開発環境や言語間の契約の保守を避ける。Python の比較試作からは SQL と試験例を引き継ぐ。LLM による改修速度や配布工数の差は未測定。

### 同じ SQL を HTTP で呼ぶ試験

[3 言語の比較表](research/prototypes.md#同じ-sql-を-http-で呼ぶ試験)に、処理速度、待ち時間、メモリ使用量を示す。

### Node.js だけで API と CLI を動かす試験

[Node.js の試作](research/prototypes.md#nodejs-だけで-api-と-cli-を動かす試験)で、同時取得、再送、入力の拒否を確認した。

## 追加検証

[条件を元に戻す例と未送信の投稿予約](research/prototypes.md#追加検証)に、再現用 SQL と確認できた範囲をまとめた。

## テストを増やし続けないための比較

[指摘への対応と受け入れ条件](design/testing/review.md)に次の考え方を採用する。上流の指示と、プログラムによる制限を区別する。上流の試験や CI はここでは実行していない。

| 判断 | 参考にした実装 | Dev Loop での使い方 |
| --- | --- | --- |
| 何を残すか | Compound Engineering の[実装手順](https://github.com/EveryInc/compound-engineering-plugin/blob/58772c33a194cf357392147c3718b82d54e2f812/skills/ce-work/references/implementation-loop.md#L41-L53)と[指摘の集約](https://github.com/EveryInc/compound-engineering-plugin/blob/58772c33a194cf357392147c3718b82d54e2f812/skills/ce-code-review/references/finish-merge.md#L40-L43)、Symphony の[一時検証](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/WORKFLOW.md#L212-L217) | 同じ保証は既存試験を優先し、一時的な再現結果と将来も残す試験を分ける |
| 何を審査するか | gh-aw の[テスト品質の評価指示](https://github.com/github/gh-aw/blob/2cf67782e4a2e279549856f6e7d3df7dba813d42/.github/workflows/test-quality-sentinel.md#L339-L360)と[生成した試験の検証](https://github.com/github/gh-aw/blob/2cf67782e4a2e279549856f6e7d3df7dba813d42/scripts/aider_go_test_coverage.py#L166-L190) | 行数比は警告にとどめ、実際に捕捉できる失敗を重視する。専用の試験生成エージェントは設けない |
| いつ相談するか | roborev の[指摘の採否](https://github.com/kenn-io/roborev/blob/4ddcadddc8c5b90df7a41913dc71727836de479d/internal/skills/codex/roborev-fix/SKILL.md#L215-L275)と[反復時の警告処理](https://github.com/kenn-io/roborev/blob/4ddcadddc8c5b90df7a41913dc71727836de479d/cmd/roborev/refine.go#L499-L529) | 修正で生じた退行と、同じ対応を膨らませる提案を分ける。本人判断が必要なら回数を待たない |
| 何を毎回走らせるか | Compound Engineering の[無関係な PR への影響](https://github.com/EveryInc/compound-engineering-plugin/issues/2152)と[試験の選択処理](https://github.com/EveryInc/compound-engineering-plugin/blob/58772c33a194cf357392147c3718b82d54e2f812/scripts/test-scope.ts#L80-L102)、gh-aw の[取り込み先の規則を使う CI](https://github.com/github/gh-aw/blob/2cf67782e4a2e279549856f6e7d3df7dba813d42/.github/workflows/cgo.yml#L180-L231) | 重い試験の対象を明示し、影響が分からないときは全件に戻す |
