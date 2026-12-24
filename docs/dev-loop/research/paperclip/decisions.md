# 計画の受け渡しと、長引く審査の止め方

[調査の入口](README.md) · [担当と実行](ownership.md) · [会話の再開](sessions.md) · [DL の相談基準](../../skills.md#早めに本人に相談する場面)

**どの計画を渡したか、どの回の審査か、誰が判断したかを別々に記録する。** Paperclip の設計でとくに参考になるのは、エージェント同士で解決しない差し戻しを人に渡し、無関係の更新ではその保留を解除しない点。

## 調査から実装までに渡すもの

Paperclip の [会話タスク向け Skill](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/skills/paperclip/SKILL.md#L32-L52)では、会話の中で調査・確認し、計画文書を更新する。引き渡しを許可されたら、元の会話を残し、承認された範囲を実行タスクに渡す。全タスクが必ず専用の調査エージェントを経由するという手順ではない。

| 観点 | 実装と指示の違い | DL への提案 |
| --- | --- | --- |
| 実行開始との競合 | Skill は `initialPlan` と重複防止のキーを指定し、作成後に計画を確認するよう求める。[Issue 作成処理](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/services/issues.ts#L13037-L13045)では空白以外の初期計画が渡された場合に同じトランザクションで `plan` 文書を保存する | 必要な計画の版と参照先を審査開始時に固定する。起動後のチャット追記を必須情報の搬送手段にしない |
| 根拠の出所 | [出典を照合する処理](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/services/source-trust.ts#L365-L382)には、指定された実行 ID が見つからない場合や実行のエージェントと書き手が違う場合に隔離扱いにする分岐がある。[本文を置き換える処理](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/services/source-trust.ts#L125-L148)と[通常・隔離資料の対照](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/__tests__/source-trust.test.ts#L48-L83)がある | 出典が確認できない依頼文も調査の手掛かりにはなる。本人回答や権限を増やす証拠には使わない |
| 外部入力 | [上流の検知方針](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/doc/prompt-injection-prevention.md#L1-L35)では対応するツール出力にパターン検査があり、モデル検査は任意。機密を除いた結果の外部送信と費用を伴う。[検索とプラグインの試験](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/__tests__/prompt-injection-gateway.test.ts#L334-L396)は経路別 | 検知で事実の正しさは分からない。公式資料・対象版・実測を照合し、許可と送信先は API が別に確認する。分類サービスは初版に追加しない |

## どの回への返答か

同じレビュー担当が同じ段階を 2 回受け持つと、担当 ID と段階 ID だけでは、最初の承認が遅れて届いた場合に区別できない。

1. [再提出の回帰試験](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/__tests__/issue-execution-policy.test.ts#L2411-L2491)では、差し戻し後に同じ `currentStageId` で次の回に進み、`currentStageAttemptId` が変わる。同じ回の担当表示を修復するだけなら試行 ID は維持する。
2. [サービスでの検査](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/services/issues.ts#L13931-L13939)は期待する段階 ID が指定された場合に走る。[照合関数](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/services/issue-execution-policy.ts#L676-L706)は保留状態・段階・現在の参加者を検査する。試行 ID の一致は引数を与えたときの条件。全経路で自動的に古い結果を排除するとはいえない。
3. [確認依頼を明示して審査へ移る経路](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/routes/issues.ts#L5335-L5366)では、エージェントの場合、依頼の作成者と元の実行も照合する。[活動記録を失敗させ、更新と同じトランザクションを使うことを確かめる模擬試験](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/__tests__/issue-execution-policy-routes.test.ts#L660-L708)と[別実行の確認を拒む試験](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/__tests__/issue-execution-policy-routes.test.ts#L709-L751)を対で読める。

**DL への適用案**　開始済みの独立審査に結果を返すときは、その審査の受付 ID を必須にする。同じ担当・同じ SHA でも前の回の結果は履歴に残すだけにする。本人への必須確認には別の依頼 ID・項目・種類・版を使い、審査の承認で代替しない。[SQL の対照例](../execution-comparison.md#同じ担当に古い結果が届く例)も参照。

## 差し戻しが続いた場合

通常の [Skill の返答手順](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/skills/paperclip/SKILL.md#L153-L160)と [実行方針の処理](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/services/issue-execution-policy.ts#L856-L911)を照合した。以下は方針を設定した Issue で、現在の参加者が理由を添えて判断する経路。管理者による上書きなどの特殊経路は省略する。

```mermaid
flowchart TD
    A["現在の審査担当が回答"] --> B{"判断"}
    B -->|承認| C{"後続の段階あり"}
    C -->|あり| D["次の担当へ"]
    C -->|なし| E["手順完了"]
    B -->|エージェントが修正要求| F["回数を加算"]
    F --> G{"上限に到達し相談先あり"}
    G -->|いいえ| H["実装担当へ戻す"]
    H -->|再提出| A
    G -->|はい| I["審査を保留して人に引き渡す"]
    I -->|本人が差し戻す| J["回数をリセット"]
    J --> H
    I -->|本人が承認| C
```

- **何を数えるか**　[既定値は 3](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/services/issue-execution-policy.ts#L63-L70)。[エージェントによる差し戻し](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/services/issue-execution-policy.ts#L921-L969)を数え、実装担当の再提出後も回数を維持する。全レビュー件数や所要時間の上限ではない。[再提出と 3 回目の試験](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/__tests__/issue-execution-policy.test.ts#L2068-L2144)と[上限を 1 にする試験](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/__tests__/issue-execution-policy.test.ts#L2290-L2330)がある。
- **相談先**　[責任者、次に作成ユーザー](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/services/issue-execution-policy.ts#L445-L461)を選ぶ。両方とも不明なら実装担当への差し戻しが続く。[10 回目も戻る対照例](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/__tests__/issue-execution-policy.test.ts#L2272-L2288)がある。
- **どう止めるか**　[人へ引き渡した後の保留](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/services/issue-execution-policy.ts#L787-L825)を無関係な更新で解除させない。[他の参加者の操作を拒む例](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/__tests__/issue-execution-policy.test.ts#L2145-L2197)と[本人の差し戻し・承認で回数を戻す例](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/__tests__/issue-execution-policy.test.ts#L2225-L2269)を分けている。

## 実例　最終段階から最初に戻ってしまう

[Paperclip Issue 7893](https://github.com/paperclipai/paperclip/issues/7893) では、最後の担当が完了を伝えると先頭の審査が再度始まる事象が報告された。[現行の回帰試験](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/__tests__/issue-execution-policy.test.ts#L1305-L1356)は途中の設定更新などで前の段階 ID が現行と合わない例を作る。[判定処理](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/services/issue-execution-policy.ts#L856-L880)は直前に承認した段階より後だけを次の候補として調べる。

DL では同じ問題を「先頭に二度と戻らない」という規則に置き換えない。コード変更や受け入れ条件の改訂があれば、対象の再審査は必要になる。完成済みの段階を再度開くときは、失効した根拠と再確認する範囲を記録する。

## #89・#96 への教訓

[既存の早期相談ルール](../../skills.md#早めに本人に相談する場面)を優先する。たとえば同じ履歴の欠落を巡って、未確認で止めるか自動復元を保証するかで修正が続いたら、実装担当が論点・現在の保証・代替案・費用・推奨をまとめ、合意が必要な操作を保留する。指摘番号の変更や審査回数のリセットに左右されない。連絡先を確認できないときも自動で続行しない。

この資料でいう段階の承認は Paperclip 内の処理。[独立した審査とマージの条件](../../implementation.md)を満たす証拠としては使わない。上記のテストは期待値の照合であり、上流の試験一式を実行した結果ではない。
