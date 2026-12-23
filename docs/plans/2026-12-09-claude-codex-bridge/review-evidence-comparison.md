# 段階 A の再設計　依頼と回答を結び付ける方法の比較

[親 Epic #16](https://github.com/Mega-Gorilla/coding-agent-workflows/issues/16) → [実装担当の引き継ぎ #81](https://github.com/Mega-Gorilla/coding-agent-workflows/issues/81) → [比較計画 #106](https://github.com/Mega-Gorilla/coding-agent-workflows/issues/106)

**決めたいことは、依頼と回答の対応先をいつ確定するか、どの記録をまとめて保存するかの二つ。** 比較後に実装担当が、残せる処理、削れる推定、追加する負担を示す。利用者には「今の問題」「影響する操作」「再開に必要なこと」を根拠へのリンクと一緒に示す。

[PR #96](https://github.com/Mega-Gorilla/coding-agent-workflows/pull/96) は [第34回](https://github.com/Mega-Gorilla/coding-agent-workflows/pull/96#issuecomment-7989121347) の公開版 [06c19db](https://github.com/Mega-Gorilla/coding-agent-workflows/commit/06c19db5fd375570a5d13c2a877c06ddce7f5a39) で停止した。この文書は比較の計画で、運用中の判定や投稿書式を変えない。比較の成績、採用方式、実装の再開は未決定。

## 同じ結果でも判断が変わる例

ログインの確認依頼 A と B に、同じ版で同じ実測結果を回答したとする。B は A の実測を参照している。

| 次に届く記録 | 変わること | 期待する次の行動 |
| --- | --- | --- |
| B への同じ実測の再送 | 新たな事実なし | ほかの前提も同じなら、承認と最終資料を維持する |
| B の条件を「2 アカウントで確認」に変更 | 条件が変わる。元の実測は残る | 旧条件の承認と資料を使わず、不足を確認して新条件で再審査する（F252） |
| 本人が方針を辞退した後、旧形式の回答と操作完了を追記 | 操作の事実だけが増える | 辞退の理由と元の投稿 ID を示したまま、対応する本人の判断を待つ（F253） |

F253 は停止が続いても理由を失う例である。試験では進行の可否に加えて、**何が根拠で、どの回答なら解除できるか**まで比べる。[停止時の再現手順と限定修正の試験](https://github.com/Mega-Gorilla/coding-agent-workflows/issues/81#issuecomment-7989346418)を対照に使う。

比較では main の試験に加え、[#96 の第32回後の条件](https://github.com/Mega-Gorilla/coding-agent-workflows/blob/06c19db5fd375570a5d13c2a877c06ddce7f5a39/docs/plans/2026-12-09-claude-codex-bridge/acceptance-tests.md#L358-L364)を使う。旧回答は `coding-agent-user-request:v1` の `answered`・`declined`・`withdrawn` に限る。v1 の依頼（`waiting`）や他の v1 記録は残す。旧回答に依存する必須判断は、同じ依頼への本人の新しい v2 の `decision` と照合するまで保留する。

## 書くときに対応先を確かめる

#96 では[回答先の判定](https://github.com/Mega-Gorilla/coding-agent-workflows/blob/06c19db5fd375570a5d13c2a877c06ddce7f5a39/skills/dev-cycle/scripts/lib/status.mjs#L1050-L1147)を経て、審査で使った[参照元を記録する](https://github.com/Mega-Gorilla/coding-agent-workflows/blob/06c19db5fd375570a5d13c2a877c06ddce7f5a39/skills/dev-cycle/scripts/lib/delivery.mjs#L522-L597)。対応先を取り違えたまま保存すれば、後から保存先を替えても直らない。次の関係を、実装担当が回答や訂正を記録するときに指定できるか試す。

```mermaid
flowchart TD
    A["本人の回答・実測・訂正"] --> B{"対象の依頼と版を特定できるか"}
    B -->|不明| C["影響する操作を保留し、不足する根拠を示す"]
    B -->|一致| D["回答の種類と対象を記録する"]
    D --> E["項目別の実測と出典"]
    D --> F["本人の判断と訂正元"]
    E --> G["現行の条件・版・権限と再照合"]
    F --> G
    G --> H["使える審査結果、停止理由、次の操作を返す"]
```

| 記録 | 比較用に確定する関係 | 推定をやめる箇所 |
| --- | --- | --- |
| 依頼・訂正 | リポジトリ、PR または Issue 番号、依頼の投稿 ID、対象版、操作・項目。訂正は置き換える投稿を指す | 依頼名や投稿順だけで新規か訂正かを決める |
| 本人判断・取り下げ | 対象の依頼、回答の種類、本人の判断を確認した範囲、訂正元 | 別の操作報告や旧回答で辞退を解除する |
| 実測 | 依頼ごとの回答と、各項目の測定元・対象 SHA・結果を別々にたどる | 同じ値が届けばすべての依頼に回答したとみなす |
| 審査・返答 | 審査種別、審査の投稿 ID と指摘 ID、対応する返答と参照した判断 | 別の審査で同じ番号の指摘を解決する |
| 投稿の試行 | 対象、依頼 ID、内容、試行、GitHub が返した投稿 ID と読み戻し結果 | 同じ SHA なら同じ依頼とみなす、記録がなければ未送信とみなす |

ヘルパーは存在・版・権限・種類を検証し、有効、失効、不明を区別する。候補を絞れなければ対象と理由を返す。実装担当は現行のソースと GitHub を調べ、不足する試験や再審査を選ぶ。本人の意思が不明な場合、保証の変更や方針の選択で反復を解消できる場合は、影響と選択肢を早めに相談する。

**投稿済みか、審査結果が今も有効か、次の操作が許可されたかを別々に判定する。** 停止理由のうち解消したものだけを外す。必要な記録の破損を疑う場合は当該 PR の自動処理を止め、原本を残して相談する。新しいチャットでの独立した全差分審査、プロジェクト用チャットでの整合性確認、指定チャットでの本人による対象版のマージ承認を維持する。

## 参考にした実装と採用する範囲

| 実装で確認したこと | この比較に取り入れること |
| --- | --- |
| roborev は[ジョブとレビュー UUID が一致する場合に回答を登録](https://github.com/kenn-io/roborev/blob/3d313d75072af884bcae12b32091db259ec9b3a4/internal/storage/reviews.go#L574-L618)し、[対象の差し替えや消失を試験](https://github.com/kenn-io/roborev/blob/3d313d75072af884bcae12b32091db259ec9b3a4/internal/storage/reviews_test.go#L114-L187)する | 回答先が一致・差し替え・消失の3例で、誤った解除が起きず、正しい対象への再回答で進めるか比べる |
| roborev では [GitHub への投稿](https://github.com/kenn-io/roborev/blob/3d313d75072af884bcae12b32091db259ec9b3a4/internal/daemon/ci_poller.go#L2940-L2969)と[ローカルの完了処理](https://github.com/kenn-io/roborev/blob/3d313d75072af884bcae12b32091db259ec9b3a4/internal/storage/ci_panels.go#L458-L525)が別の操作になる | GitHub の受理後、手元の確定前に中断する。外部投稿の成否は再照合する |
| GitHub Squad は改善提案で[コメント ID と所属 Issue](https://github.com/github/squad/blob/26654f0c4dadb2625d764c1c69ec61da6c518094/workflows/shared/squad-improvement-gate.mjs#L337-L346)、[PR 作成時の対象版・承認元・範囲](https://github.com/github/squad/blob/26654f0c4dadb2625d764c1c69ec61da6c518094/workflows/shared/squad-improvement-gate.mjs#L460-L473)を照合する | 別の依頼への回答が混ざらないようにする。GitHub コメントにマージの権限は与えない |
| GitHub Agentic Workflows の任意設定では[投稿者と対象版を使った重複確認](https://github.com/github/gh-aw/blob/56ec9899631b3fdf8230e679ae8a729f670b9c35/actions/setup/js/pr_review_snapshot.cjs#L114-L167)と[再試行ごとの投稿直前の確認](https://github.com/github/gh-aw/blob/56ec9899631b3fdf8230e679ae8a729f670b9c35/actions/setup/js/pr_review_buffer.cjs#L770-L793)を行う | 通常の PR コメントを使う本計画では、同じ SHA での正当な再審査と同一依頼の再送も区別する |
| OpenAI Symphony は[作業開始前に Issue を再取得](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/lib/symphony_elixir/orchestrator.ex#L920-L938)し、[実行中の再照合で取得できなかった ID も確認](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/lib/symphony_elixir/orchestrator.ex#L310-L333)する | 起動前・投稿前後・再開時に現況と照合する。常駐監視は導入しない |

## 同じ操作で三方式を比べる

[旧 #89 の比較](verification-log.md#審査記録の保存方式の比較)では、異常履歴の判定が期待どおりだったのは両方式とも 21 件中 11 件で、強制終了時の部分更新はファイル方式が 6 件中 4 件、SQLite が 6 件中 0 件だった。これは #93 の試行別 JSON 導入前の結果である。

| 方式 | 固定する条件 | 分けて測る効果 |
| --- | --- | --- |
| ① #96 の方式 | 公開版と、手元に保存した F252・F253 の限定修正版を別々に測る | 既知の修正分。② の比較相手は限定修正版とする |
| ② 対応先を明示した JSON | ① と同じユーザー操作。記録するときに対応先と種類を明示する | 回答先の推定を削れる範囲、指定・照合にかかる負担 |
| ③ 同じ関係を記録する SQLite | ② と同じ入力、判定、外部の状態。関連する手元の更新を一括確定する | 保存方式による部分更新、重複防止、移行・復旧・保守の差 |

ネイティブ Windows 1 台で各方式に同じ初期状態の独立した一時領域を与える。1 PR に実装担当は 1 つ。GitHub とモデルは模擬し、実際の投稿、作業中の記録や設定の変更は行わない。各段階で当時見えていた情報だけを渡す。実装担当が対応先を指定できなければ「不明」と記録し、後から正解を補わない。限定修正版を再現できない場合は比較未了とし、公開版との差を設計の効果に含めない。

### 段階 A の比較項目

[受け入れ試験の組み合わせ](acceptance-tests.md#停止と再開の組み合わせ)と[投稿の記録と中断](acceptance-tests.md#投稿の記録と中断)を基準に、次の代表例を選ぶ。回答に関する例は PR 単体・連携済み PR・関連 Issue の各経路で同じ期待値を使う。見送りの範囲は [#81](https://github.com/Mega-Gorilla/coding-agent-workflows/issues/81) と [#98](https://github.com/Mega-Gorilla/coding-agent-workflows/issues/98) の記録を引き継ぐ。

| ケース | 誤進行や不要な停止を検出する対照 |
| --- | --- |
| [F250・F251](https://github.com/Mega-Gorilla/coding-agent-workflows/pull/96#issuecomment-7988547394) | 訂正元に旧回答が届いても必須の再確認を残す。B の成功だけ、A の一部回答、A の全項目への明示回答を比べ、最後だけ A の辞退を解除し B の実測元を保つ |
| F252・F253 | 冒頭の3例に加え、辞退後の同種の本人判断と、別項目の操作報告を比べる。正しい再回答後に停止理由が残らないか確かめる |
| 採用した根拠が変わる | 回答先の一致・差し替え・消失、未採用の複製、第三者の通常投稿を区別する。旧承認の復活と安全側の保留を分け、F2・F39・F126 など既知の制約も個別に表示する |
| 投稿と中断 | 送信直前・受理直後・読み戻し中に中断する。同じ依頼を二重起動・再投稿せず、成否不明なら別 ID でも再送しない。投稿確認後は必要な次の操作に進める |
| 引き継ぎと再開 | 担当交代、別の push、対象 Issue の条件変更、権限失効を一つずつ変える。新しい根拠を確認したら、他の停止理由を残して再開できる |

### 比較を終える条件

1. 方式ごとに対象版、再現手順、入力時に分かった事実、期待値、実際の判断・理由・出典、起動・投稿回数、部分更新、再開に必要な人の操作を示す。試験の総数で優劣を決めない。
2. 保証範囲内の誤進行・二重投稿がなく、辞退・失敗の元の投稿と解除条件を示せて、正常に再開できた方式を候補に残す。候補ごとに不要な停止、削れる処理と追加する処理、移行・復旧を含む保守負担を比べる。差が小さければ負担の軽い方式を推す。合格する案がなければ、満たせない条件と代案を示して止める。
3. [#106](https://github.com/Mega-Gorilla/coding-agent-workflows/issues/106) に結果を残し、#81 に再利用範囲と分割案、#98 に保存方式の差を返す。新しい見送りは本人の判断を受け、該当 Issue と #98 に記録する。[#104](https://github.com/Mega-Gorilla/coding-agent-workflows/issues/104) の試験整理と [#105](https://github.com/Mega-Gorilla/coding-agent-workflows/issues/105) の分割目安は別作業とする。

## 選定後の進め方

実装する場合は、回答の対応付けと再開、投稿と中断、利用手順の順に、各変更を単独で検証できる範囲に分ける。書式を変える場合は[版と移行の扱い](stop-and-resume.md#回答先の取り違えを解消する例)を先に決める。公開書式や保証範囲の変更、実装再開は本人の判断を受ける。

#84・#89・#96 は停止を維持する。#96 の再利用か別 PR への移行かは比較後に判断する。#90 の比較先は #89 のため、[段階 B](chats-and-sessions.md#106-codex-による実装) で必要な差分と依存を確認する。段階 A・B の後に実装担当の明示起動と Windows での実証を行う。

現行の正本は GitHub と Git の対象版で、JSON は照合用に使う。#98 の将来案では SQLite を LLM の作業履歴の正本とし、Git の版、GitHub の現況、本人の許可を別に確認する。移行時期は試験運用後に判断する。この比較で本番 DB を導入したり、会話全文や認証情報を保存したりしない。
