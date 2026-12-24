# 起動要求が重なるとき、前の会話はどうなるか

[調査の入口](README.md) · [作業の確保と競合](ownership.md) · [Dev Loop の引き継ぎ条件](../../storage.md#担当の状態と引き継ぎ)

**新しい実行でも、前の会話を再開できる。** 作業中に届いた 2 件のコメントをまとめて次の実行に回し、前の会話が有効ならその続きを処理できる。同じ Issue でも、新たな担当割り当てで起動すると通常は新規の会話から始める。

ここでは heartbeat の起動要求（wake）、サーバーが記録する実行（run）、モデルとの会話（session）を区別する。会話の再開については、[ローカルアダプター](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/__tests__/heartbeat-direct-adapter-native-isolation.test.ts#L39-L43)の `codex_local` と `claude_local` を[直接呼び出す経路](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/__tests__/heartbeat-direct-adapter-native-isolation.test.ts#L159-L182)を調べた。Paperclip Runner やリモート環境でのプロセス管理は対象外とする。

## 何をきっかけに、何回実行するか

[担当割り当て](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/services/issue-assignment-wakeup.ts#L53-L77)、[タイマー](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/services/heartbeat/scheduling.ts#L1407-L1426)、[手動の API 呼び出し](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/routes/agents.ts#L7413-L7427)などから起動を要求できる。サーバーは[起動理由、対象、コメント ID を整理](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/services/heartbeat/run-preparation.ts#L1817-L1876)する。新たに実行を受け付けた場合は[要求と実行を関連付ける](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/services/heartbeat/queue.ts#L6918-L6972)。実行条件がそろうと [run ID を指定して開始](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/services/heartbeat/queue.ts#L3558-L3572)し、[今回の入力と再開情報をアダプターに渡す](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/services/heartbeat/runtime-execution.ts#L1040-L1055)。

同じ Issue に先行する run があるときの代表例を示す。[判定条件](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/modules/wake-queue/domain/policy.ts#L19-L64)と[要求を統合・保留する処理](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/modules/wake-queue/application/use-cases.ts#L887-L970)では、実行中のエージェント、依頼元、追加入力の有無、統合の可否を調べる。

| 起動要求が届いたときの状況 | サーバーの動作 |
| --- | --- |
| 同じ担当へ追加入力のない通知 | 統合できれば既存の run に結び付ける（`coalesce`）。[コメント ID も回答もない場合の試験](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/__tests__/heartbeat-running-followup.test.ts#L4-L21) |
| 実行中の担当へ、新しいコメントや質問への回答 | 次に処理するため保留する（`defer`）。コメントは同じ Issue の保留分にまとめる場合もある。[後続実行の条件](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/services/heartbeat/queue.ts#L765-L802)・[保留分の更新](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/modules/wake-queue/application/use-cases.ts#L969-L1010) |
| 実行中に別の担当宛ての要求や、利用者の手動起動が届く | 今の実行に混ぜず、先行する実行が終わるのを待つ。[手動起動の判定](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/modules/wake-queue/application/use-cases.ts#L881-L909)・[別の担当の試験](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/modules/wake-queue/application/use-cases.test.ts#L1382-L1395) |
| 同じ担当への通常通知で、稼働中の統合先が見つからない例 | 通常のキューに進む（`proceed`）。[先行する実行の停止を検知した例](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/modules/wake-queue/application/use-cases.test.ts#L1396-L1409) |

[テスト用ゲートウェイ](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/__tests__/heartbeat-comment-wake-batching.test.ts#L563-L577)を使った[試験](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/__tests__/heartbeat-comment-wake-batching.test.ts#L621-L722)では 1 件目の処理中に 2 件目と 3 件目が到着する。サーバーはどちらの要求にもその場では run を返さず、1 件目の処理が終わってから 2 件目と 3 件目を順にまとめて次の run に渡す。新着一覧と差分の Markdown に含まれるのは 2・3 件目だけ。新規ゲートウェイに送るメッセージには、文脈として 1 件目も含まれる。[保留した唯一のコメントが削除された例](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/__tests__/heartbeat-comment-wake-batching.test.ts#L818-L839)では後続実行を取り消す。

[起動要求の一意制約](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/packages/db/src/schema/agent_wakeup_requests.ts#L48-L84)も用途ごとに異なる。`task-retry:` で始まるキーは会社ごとに一意で、`question-response:` では失敗・取消・スキップを一意制約の対象から除く。起動をまとめられても、外部への投稿が一度で済む保証にはならない。

[Issue の実行を待つ経路以外](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/services/heartbeat/queue.ts#L6775-L6863)でも、同じ会社・エージェント・タスク範囲の実行を探す。統合可能ならキュー待ち、再試行待ち、実行中の順で候補を選び、要求に `coalesced` と既存の run ID を残す。手動起動や統合禁止の要求を除く。

## サーバーが再開候補を探す範囲

[保存先の `agent_task_sessions`](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/packages/db/src/schema/agent_task_sessions.ts#L16-L45) では **会社 ID・エージェント ID・アダプター種別・タスクキー** の組が一意。タスクキーを決めたら[この組で検索する](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/services/heartbeat.ts#L2445-L2452)。同じ担当でも Issue が違えば通常は別の行になり、同じ Issue で Codex から Claude に切り替えても前の行は選ばれない。

- [キーの決め方](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/services/heartbeat/run-preparation.ts#L1706-L1719)は実行の文脈にある `taskKey`、`taskId`、`issueId` の順。どれもなければ要求のデータを同じ順で見る。
- [タスク指定のないタイマー](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/services/heartbeat/run-state.ts#L1058-L1109)には保存用のキー `__heartbeat__` がある。ただし `heartbeat_timer` で対象未指定なら新規の会話から始める。[Issue を指定した場合](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/__tests__/heartbeat-timer-wake-session-reset-pf4.test.ts#L11-L31)は再開候補を残す。
- [エージェント単位の直近 ID](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/services/heartbeat/session-preparation.ts#L298-L329)を補えるのは、タスクキーがなくリセットもない場合。タスクを指定して保存情報が見つからなければ、他のタスクの直近 ID は使わない。
- [終了処理](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/services/heartbeat/run-completion.ts#L744-L784)は再開用パラメーター、表示用 ID、最終 run ID とエラーを更新する。`clearSession` が真か、次に使うパラメーターと表示用 ID が両方なければ該当行の削除を要求する。
- **古い実行の書き戻し**　タスクキーが UUID の会話用 Issue では、キャンセル済みの実行や会話世代がずれた実行による[更新](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/services/heartbeat/run-state.ts#L1952-L1964)を拒み、実行 ID を指定した[削除](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/services/heartbeat/run-state.ts#L2041-L2052)も拒む。[両操作の試験](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/services/heartbeat/run-state.test.ts#L659-L684)がある。通常の Issue を含む全経路で担当世代を検査する仕組みとは区別する。

### 起動理由ごとの違い

| 条件 | 保存済みのタスクの会話を使うか |
| --- | --- |
| 新しい割り当て（`issue_assigned`）、承認依頼、レビュー参加者の復旧、`forceFreshSession` | [保存した会話を外す](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/services/heartbeat/run-state.ts#L1091-L1110) |
| コメント、手動起動、レビュー依頼、修正依頼 | [その理由だけでは外さない](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/__tests__/heartbeat-workspace-session.test.ts#L2213-L2241)。[コメントの試験](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/__tests__/heartbeat-workspace-session.test.ts#L2274-L2285)も同じ |
| 作業場所の選び直し、前回の実行内容の削除、互換性を失う設定変更 | [事前判定](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/services/heartbeat/session-preparation.ts#L85-L99)と[設定・削除の確認](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/services/heartbeat/session-preparation.ts#L208-L226)で候補を外す。[モデル変更や設定の比較](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/services/heartbeat/workspaces.ts#L3309-L3363)も行う |

失敗した run を指定して再開する場合は、[明示した候補が優先](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/services/heartbeat/session-preparation.ts#L239-L254)される。[Codex の試験](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/__tests__/heartbeat-workspace-session.test.ts#L3144-L3191)では、タスクの最終 run が一致すれば作業ディレクトリも渡す。別の run の記録なら、指定した run 側の会話 ID を使う。

## Codex と Claude のローカル実行

[Codex](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/packages/adapters/codex-local/src/server/acp.ts#L79-L115) と [Claude](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/packages/adapters/claude-local/src/server/acp.ts#L99-L128) は、どちらも `engine` 未指定時に ACP（Agent Client Protocol）を選ぶ。ACP を利用できないときは理由を返す。CLI を使う設定は `engine: cli`。

**ローカルの ACP は、毎回ランタイムを閉じても会話を続けられる。** 実行ごとの認証情報を持ち越さないため、[ランタイムを次回用に保持しない](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/packages/adapter-utils/src/acpx-engine/execute.ts#L5962-L5999)。[同じ設定で 2 回呼ぶ試験](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/packages/adapter-utils/src/acpx-engine/execute.test.ts#L7132-L7181)でも 2 回目に別のランタイムを作る。

```mermaid
flowchart TD
  A["次の run で ACP を起動"] --> B{"保存済みの再開情報が有効で<br/>今回の設定と一致するか"}
  B -->|いいえ| F["新規の会話を準備"]
  B -->|はい| C["保存した acpSessionId を指定"]
  C --> D{"前の会話を開けたか"}
  D -->|同じ ID で再開| R["今回の依頼や新着分を渡す"]
  D -->|再開失敗と判定| F
  D -->|別の ID が返る| H
  D -->|その他のエラー| E["エラーを返す"]
  F --> H["担当作業と今回の依頼を渡す<br/>取得できれば過去の要点も補う"]
```

[再開の判定](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/packages/adapter-utils/src/acpx-engine/execute.ts#L1631-L1661)では、設定の照合値、[会社・エージェント・タスク・設定から作るキー](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/packages/adapter-utils/src/acpx-engine/execute.ts#L607-L611)、エージェント、実行モード、作業場所、実行先を確かめる。[一致した場合の ID 選択](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/packages/adapter-utils/src/acpx-engine/execute.ts#L4695-L4705)と[再開の試行](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/packages/adapter-utils/src/acpx-engine/execute.ts#L4892-L4959)を経て、[要求と異なる ID が返れば新規扱い](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/packages/adapter-utils/src/acpx-engine/execute.ts#L4977-L4988)にする。

| 経路 | 再開方法 | 会話を見つけられない場合 |
| --- | --- | --- |
| ACP 共通 | [Codex](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/packages/adapters/codex-local/src/server/acp.test.ts#L1484-L1508)・[Claude](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/packages/adapters/claude-local/src/server/acp.test.ts#L1883-L1907) の試験では 2 回目に `acp-1` を指定 | [再開失敗と判定した場合](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/packages/adapter-utils/src/acpx-engine/execute.ts#L3894-L3897)は、開始時に ID なしで再試行。[成功しても `clearSession` を返す例](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/packages/adapter-utils/src/acpx-engine/execute.test.ts#L9764-L9782)があり、[次回用の状態を消す指示が優先](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/services/heartbeat/run-state.ts#L1206-L1230)される |
| Codex CLI | [保存した作業場所や実行先を確認](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/packages/adapters/codex-local/src/server/execute.ts#L1220-L1231)し、[`codex exec` に `resume <ID> -` を追加](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/packages/adapters/codex-local/src/server/codex-args.ts#L47-L75) | [不明なセッションで異常終了し、応答にセッション ID がなく、時間切れやシグナル終了でもない場合](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/packages/adapters/codex-local/src/server/execute.ts#L1737-L1758)に新規で再試行 |
| Claude CLI | [UUID、指示一式の識別子、作業場所、実行先を確認](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/packages/adapters/claude-local/src/server/execute.ts#L812-L839)し、[`--resume <ID>` を追加](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/packages/adapters/claude-local/src/server/execute.ts#L892-L918) | [時間切れを除き、会話の欠落や履歴の破損などを判定](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/packages/adapters/claude-local/src/server/execute.ts#L1484-L1536)して新規で再試行。[再試行で新しい ID を返す例](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/__tests__/claude-local-execute.test.ts#L680-L708)もある |

### 新規の会話にも渡る情報

[Claude の ACP 試験](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/packages/adapters/claude-local/src/server/acp.test.ts#L1763-L1806)では、再開失敗後に短縮版から担当作業の全文に戻し、新着コメントを残す。[Codex の CLI 試験](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/packages/adapters/codex-local/src/server/execute.remote.test.ts#L843-L909)でも初回用の指示とコメントの順序を確認している。

[新規の会話を準備する処理](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/services/heartbeat/session-preparation.ts#L235-L259)は、[担当中の Issue を確認](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/services/native-runtime/native-session-handoff.ts#L53-L85)できれば、[24,000 バイトを上限にした引き継ぎ文](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/services/native-runtime/native-session-handoff.ts#L10-L50)を作れる。履歴に省略があれば明示し、過去の記述を新たな許可と解釈しないよう指示する。

ここで引用した模擬試験は再開要求や入力の内容を確認している。実モデルが過去の判断を漏れなく参照できるかは未確認。

## Dev Loop での採否

- **受付、実行、会話の識別子を分ける。** 複数の通知で実行をまとめても、[依頼 ID と回答の出典](../../records.md)は個別に残す。再開時に対象版、未解決事項、投稿結果を読み直す。
- **実装セッションの自動交代は採らない。** 会話を復元できなければ、同じ PC でも新規セッションでの書き込みは止める。[担当の状態と引き継ぎ](../../storage.md#担当の状態と引き継ぎ)を確認し、結果不明の投稿を再送しない。
- **コード審査には毎回新規の会話を使う。** Paperclip ではレビュー依頼だけで会話は初期化されない。Dev Loop は[審査対象の全差分と条件を渡す](../../implementation.md)際に実装担当の会話や前回の審査セッションを再開しない。
