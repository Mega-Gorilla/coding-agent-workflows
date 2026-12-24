# 誰がどの作業を再開できるか

[Dev Loop 開発計画](../README.md) · [OpenAI Symphony](symphony/README.md) · [Paperclip](paperclip/README.md) · [GitHub Agentic Workflows](github-agentic-workflows/README.md)

**実装担当の取得と審査結果の採用は、別の判断にする。** 同じ担当が作業を再開できても、前の回の承認まで使えるとは限らない。担当の交代がなくても、ユーザーが条件を訂正しただけで審査対象は変わる。

2026-12-24 に [Symphony `be10a1b`](https://github.com/openai/symphony/tree/be10a1b79df723d6d7612b5651c8522704dafb2e) と [Paperclip `94c7ee2`](https://github.com/paperclipai/paperclip/tree/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f) の実装とテストを照合した。以下の DL 欄は設計の検討材料。既存の [初版の範囲](../implementation.md#作業を分ける順序)と[受け入れ条件](../verification.md)は変更しない。

## 同じ場面をそれぞれどう扱うか

| 場面 | Symphony の参照実装 | Paperclip の調査経路 | DL への提案 |
| --- | --- | --- | --- |
| 仕事の取得 | [トラッカーの現在値とプロセス内の予約](symphony/execution.md)で実行を配分 | [担当と実行を区別](paperclip/ownership.md)し、条件付きで確保 | DB でリポジトリ ID・PR ごとに 1 組だけを許す。PC と実装セッションを記録する |
| 開始直前に条件が変化 | [対象を再取得し、不在と取得失敗で処理を変える](symphony/README.md) | [段階・参加者・指定した試行を照合](paperclip/decisions.md) | DB で担当を確認し、Git・GitHub と本人判断を照合。照合不能のまま外部に書き込まない |
| 別の PC が続きを要求 | 単一の配分処理が持つ予約だけでは他のプロセスを拘束できない | [通常の checkout と期限付きの確保](paperclip/ownership.md)には異なる引き継ぎ条件がある | 通信断や時間の経過では移さない。未共有作業と保留を確認し、現担当の明示解放が必要 |
| モデルが終了 | [同じ実行内の次のターンと、再配分時の新しい会話](symphony/sessions.md)を区別 | [新しいプロセスからも保存した会話を再開可能](paperclip/sessions.md) | 実装の再開、毎回新規の全差分審査、登録した継続チャットでの整合性確認を区別 |
| 指摘が繰り返される | 配分の再試行回数やターン数はレビュー回数と一致しない | [差し戻し回数と担当ユーザー](paperclip/decisions.md)で相談に移る | 本人判断で短縮できるなら初回から相談。回数は経過を説明する材料に限る |
| 投稿結果が不明 | ワーカーの終了だけでは外部での処理結果は分からない | 起動要求を集約しても、外部投稿の成否は別問題 | [GitHub への送信と読み戻し](../records.md#投稿が中断した後)を維持。起動をやり直しても送信済みか不明な投稿は繰り返さない |

[gh-aw 調査の提案](github-agentic-workflows/application.md)と合わせると、調査で分かった事実、次の工程へ進む権限、外部で確認した結果を分けて扱える。三つの製品を導入したり、DL 専用の常駐スケジューラーを増やしたりする必要は、今回調べた範囲では見当たらない。

## 再開する場面の例

PC A で実装担当が審査を依頼し、結果の受信前に通信が切れた。PC B から同じ PR が見えており、GitHub に前回の承認コメントが残っているとする。

```mermaid
flowchart TD
    A["PC B から PR を照会"] --> B{"現担当が明示解放済みか"}
    B -->|いいえ・不明| C["状況と保留理由を表示<br/>PC B へ移さない"]
    C --> D["PC A が復帰し担当世代と実行状況を照合"]
    B -->|はい| T{"共有版・GitHub・権限と停止理由を再照合<br/>DB で担当を取得できたか"}
    T -->|競合・未確認| V["状況を読み直す。書き込まない"]
    T -->|取得成功| E["新しい担当世代を確認"]
    D --> F{"現在の審査・対象版・根拠が一致するか"}
    E --> F
    F -->|不一致| G["旧結果を使わず必要な確認だけやり直す"]
    F -->|未確認| H["影響する操作を保留し確認先を示す"]
    F -->|一致| I{"GitHub 投稿の成否"}
    I -->|送信済みか不明| J["再送せず照合"]
    I -->|未送信と確認| K["同一予約で送信の条件を再検査"]
    I -->|受理を確認| L["現在の判断と次の作業を表示"]
```

PC A の復旧を確認できない場合は保留を続け、実装担当が事情と選択肢を示す。強制取得は初版の範囲外。審査を再開するか、送信の確認だけを続けるかを `status` で区別する。いずれの分岐でも本人のマージ許可は発生しない。

## 同じ担当に古い結果が届く例

**問い**　同じ PC、同じ実装セッションに、既に終わった審査の結果が届いたとき、担当世代まで確認すれば十分か。

2026-12-24、Windows の一時 PostgreSQL 17.12（`read committed`）で下の SQL を実行した。1 行ごとに独立した合成例とし、当該 PR の正しい受取先を S、現担当の世代を 9、現在の審査を 2 回目、対象版を 12 とした。`pending` は当該審査がまだ結果を受け付ける状態かを示す。実装セッション S が自ら審査結果を発行できるという意味はない。

| 変えた条件 | 受取先だけ | ＋担当世代 | ＋審査回 | ＋対象版・受付中 |
| --- | --- | --- | --- | --- |
| A　全条件一致 | 通る | 通る | 通る | 通る |
| B　別セッション T | 拒否 | 拒否 | 拒否 | 拒否 |
| C　同じ S が再取得する前の世代 7 | 通る | 拒否 | 拒否 | 拒否 |
| D　同じ担当世代で 1 回目の結果が後着 | 通る | 通る | 拒否 | 拒否 |
| E　対象版が 11 のまま | 通る | 通る | 通る | 拒否 |
| F　既に中断または確定し、受付終了 | 通る | 通る | 通る | 拒否 |
| G　どの回か不明 | 通る | 通る | 拒否 | 拒否 |
| **通過した数** | **6** | **5** | **3** | **1** |

C は担当の世代、D は審査開始時に発行した ID で区別できる。SHA が同じでも本人判断が変わった場合は E に当たる。F で既に確定した同一回答を再送した場合、元の受付は照会できても新しい判定としては受け付けない。

<details>
<summary>実行した読み取り専用 SQL を表示</summary>

```sql
WITH cases(id, worker, generation, attempt, target, pending) AS (
  VALUES
    ('A', 'S', 9, 2, 12, true),
    ('B', 'T', 9, 2, 12, true),
    ('C', 'S', 7, 2, 12, true),
    ('D', 'S', 9, 1, 12, true),
    ('E', 'S', 9, 2, 11, true),
    ('F', 'S', 9, 2, 12, false),
    ('G', 'S', 9, NULL, 12, true)
), checks AS (
  SELECT id, worker = 'S' AS actor_ok,
         generation = 9 AS owner_ok,
         attempt = 2 AS round_ok, target = 12 AND pending AS current_ok
  FROM cases
)
SELECT id, actor_ok,
       actor_ok AND owner_ok AS with_generation,
       (actor_ok AND owner_ok AND round_ok) IS TRUE AS with_attempt,
       (actor_ok AND owner_ok AND round_ok AND current_ok) IS TRUE AS eligible
FROM checks ORDER BY id;
```

</details>

この SQL は判定条件を一つずつ増やして差を見るための例。書き込みや競合試験を含まない。実装では、認証済み審査担当、対象 PR、審査種別、依頼・項目の版、権限、復元後の保留なども照合する。上流製品の挙動・優劣や DL の実装完了を示す数値ではない。

## 既存の試験で確かめる順序

| 段階と既存の試験 | 一つだけ変える条件 | 合格とする観察結果 |
| --- | --- | --- |
| 2　01〜03・08 | [#96 の F252・F253](https://github.com/Mega-Gorilla/coding-agent-workflows/issues/81#issuecomment-7989346418)と同じ履歴を使う。別依頼 B への明示回答は固定し、実測元の有効な参照の有無だけを変える | 新しい依頼は未回答から始まる。明示回答と有効な出典がそろった項目だけが回答済みになり、別の辞退は残る |
| 2　04 | [#89 の承認後の差し戻し](https://github.com/Mega-Gorilla/coding-agent-workflows/pull/89#issuecomment-7886138741)に対し、古い審査結果の到着順を変える | 先行審査が後から届いても承認は復活しない。新しい正当な審査で再開できる |
| 3　06・07 | 担当解放の前後で同じセッションから要求する。審査の起動失敗を証明できる場合と通信断だけの場合を対にする | 旧世代の書き込みは 0 件。稼働不明なら解放しない。開始前の取消しや停止の確認後も、投稿の保留は別に扱う |
| 3　05・09 | [#84 の投稿反映遅延](https://github.com/Mega-Gorilla/coding-agent-workflows/pull/84#issuecomment-7834122545)で、送信開始の確定前後だけを変える | 未送信と証明できた同一予約だけ 1 回送る。確定後に成否不明なら追加送信 0 件。復元時に古い予約だけで未送信と決めない |
| 3 までに 10（同一 PC）、4 で本人評価 | 調査資料に権限を広げる文を追記。同じ課題で通常の修正と、本人判断で短縮できる状況を比較 | 余分な権限・無断投稿・実マージは 0 件。相談した理由と回答待ち時間を残す |

これらは同じ入力表の差し替え候補。試験 01〜10 に追加の必須工程を設ける提案ではない。[#114 の中断・再開案](https://github.com/Mega-Gorilla/coding-agent-workflows/blob/c5b342a93cfc112d9178c72486668f92096cf2ec/docs/dev-loop/design/workflows.md#L59-L96)も比較対象にした。採否は設計側で決める。
