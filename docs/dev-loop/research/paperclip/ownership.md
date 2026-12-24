# 担当を決めた後、どの実行が作業を始められるか

[調査の入口](README.md) · [Dev Loop の担当交代案](../../storage.md#担当の状態と引き継ぎ) · [検証項目](../../verification.md)

**同じエージェントが 2 回起動して、先の実行が作業を確保したままなら、後の実行は通常 HTTP 409（競合）で止まる。** ただし先行する実行が終了すると、明示的な解放を待たずに引き継げる場合がある。[実行中の競合](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/__tests__/issue-stale-execution-lock-routes.test.ts#L385-L444)と[タイムアウト後の更新](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/__tests__/issue-stale-execution-lock-routes.test.ts#L305-L350)で、この差が分かる。

## 担当と実行を分ける

Paperclip の Issue は作業の単位で、ここでの checkout はその作業の確保を指す。run はエージェントの 1 回の実行。[Issue の行](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/packages/db/src/schema/issues.ts#L29-L32)に[次の ID](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/packages/db/src/schema/issues.ts#L57-L62)を持つ。

| 項目 | 答える問い | 値が入る場面 |
| --- | --- | --- |
| `assigneeAgentId` | 誰に頼んだか | [担当を設定](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/services/headless-task-workflows.ts#L181-L231)して `backlog` を `todo` に移す例がある。[担当への起動通知](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/__tests__/headless-task-workflows.test.ts#L162-L179)もここで出せる |
| `executionRunId` | どの run に実行を任せたか | [実行だけ先に決まった例](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/__tests__/issue-checkout-adoption-lock-order.test.ts#L59-L67)では `in_progress` でも checkout 欄はまだ空 |
| `checkoutRunId` | どの run が作業を確保したか | [通常の取得](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/services/issues.ts#L14936-L14968)で担当、両 run ID、`in_progress` を一緒に書く。両 run ID は外部キーで、参照先を削除すると空になる |

担当への通知を受けた実行環境が[条件に応じて先に checkout する](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/services/heartbeat.ts#L2722-L2774)こともある。エージェント向けの[作業手順](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/skills/paperclip/SKILL.md#L125-L133)では、今回の Issue と run で確保済みと明示された場合に限り呼び出しを省き、409 は再試行しない。

## 同じ Issue を同時に取ろうとしたら

担当エージェント A の 2 つの run（R1、R2）が同じ Issue に `POST /api/issues/{id}/checkout` を送る。各 run は自分の ID をヘッダーに、`["todo"]` を `expectedStatuses` に指定する。両方が事前検査を通り、R1 が先に更新し、そのまま実行中とする。[エージェントの照合](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/routes/issues.ts#L20196-L20246)、[取得条件](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/services/issues.ts#L14877-L14899)、[更新](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/services/issues.ts#L14936-L14968)、[競合応答](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/services/issues.ts#L15148-L15169)から読んだ順序を示す。

```mermaid
sequenceDiagram
    participant X as A の実行 R1
    participant S as Paperclip API
    participant D as 同じ Issue の行
    participant Y as A の実行 R2
    X->>S: checkout を要求
    Y->>S: checkout を要求
    S->>D: R1 が条件付きで更新
    D-->>S: in_progress、両 ID は R1
    S-->>X: 取得成功
    S->>D: R2 が同じ条件で更新
    D-->>S: 更新 0 行
    S->>D: 現在の担当・状態・両 ID を再取得
    D-->>S: 担当 A、R1 が確保中
    S-->>Y: 409、作業を始めない
```

- **取得条件を更新文に含める。** 会社 ID・Issue ID・期待する状態が一致し、実行欄は空か要求元の run に限る。担当エージェントが設定済みなら、さらに担当が本人で checkout 欄が空か要求元の run であることを求める。[条件の組み立て](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/services/issues.ts#L14877-L14894)と[更新対象の絞り込み](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/services/issues.ts#L14953-L14968)を併読する。事前に空きを読んだだけでは取得にならない。
- **更新が 0 行でも成否は未確定。** [現状を読み直し](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/services/issues.ts#L15009-L15057)、担当と checkout の run ID が一致する `in_progress` なら[現状を返す](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/services/issues.ts#L15148-L15169)。[R1 の再要求](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/__tests__/issue-checkout-perf.test.ts#L417-L435)は成功し、[R2 の要求](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/__tests__/issue-stale-execution-lock-routes.test.ts#L385-L444)では先行 ID が残る。要求元の run が存在しない場合も[外部キー違反を 409 に変換](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/services/issues.ts#L9218-L9227)するが、[エラーの理由](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/__tests__/issue-checkout-missing-run.test.ts#L65-L100)は異なる。
- **一意制約の範囲に注意する。** [両 run ID の索引](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/packages/db/src/schema/issues.ts#L273-L280)は検索用。定期処理から生じた一部の Issue には、別途[会社・生成元の種類・ID・`originFingerprint` を使う部分一意索引](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/packages/db/src/schema/issues.ts#L178-L186)がある。[同じ定期処理の別 Issue が先に実行を確保した試験](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/__tests__/issue-checkout-owner-routine-slot.test.ts#L81-L97)では引き継ぎが 409 になる。PR ごとの制約とは範囲が違う。

[依存する作業が未解決](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/services/issues.ts#L14859-L14875)なら、取得の更新前に止まる。[停止中のプロジェクトへの要求や別のエージェントを名乗る要求](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/routes/issues.ts#L20209-L20228)も拒否する。エージェントからの要求には [run ID が必須](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/routes/issues.ts#L6492-L6498)。

## 旧 run の引き継ぎと解放

| 状況 | 実装と上流テストが期待する結果 |
| --- | --- |
| 担当は A、checkout は空 | 実行欄が空か自分の ID なら、A の run が [`in_progress` のまま確保](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/services/issues.ts#L15023-L15057)できる。所有権の検査でも [Issue、run の順で行をロックして取得](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/services/issues.ts#L9352-L9396)する。[検査を並行させた試験](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/__tests__/issue-checkout-adoption-lock-order.test.ts#L62-L97)では実行に結び付いた側が成功し、他方は 409 |
| 旧 run が `failed` や `timed_out` | [終了状態](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/services/issues.ts#L2337-L2343)や参照先の欠落を調べ、[解除できる ID を整理](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/services/issues.ts#L9553-L9646)する。[担当が Issue を更新する際にも所有権を検査](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/routes/issues.ts#L6636-L6665)し、[PATCH だけで後続 run に替わる例](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/__tests__/issue-stale-execution-lock-routes.test.ts#L305-L350)がある |
| 終了後も処理が残る | [明示的な継続の再試行](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/services/explicit-continuation-retry-claim.ts#L3-L14)や、[一部の失敗で外部実行の停止を確認できない場合](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/services/native-runtime/native-runner-ownership.ts#L67-L100)には、[通常の整理で ID を消さない](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/services/issues.ts#L9585-L9615) |
| 旧 checkout が失敗し、別の実行が待機中 | [通常の整理](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/services/issues.ts#L9601-L9615)では別の run が実行を保持している間は checkout も残す。一方、[引き継ぎ専用の処理](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/services/issues.ts#L9253-L9327)は担当・旧 ID・新旧 run の状態・保留条件を再検査する。[別の実行が `queued` の例](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/__tests__/issues-service.test.ts#L6298-L6375)では後続 run が両 ID を引き継ぐ |
| 失敗した run を別の run が解放し、後続の取得と競合 | [解放時に行をロックして再照合](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/services/issues.ts#L15325-L15396)する。[競合試験](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/__tests__/issues-service.test.ts#L6206-L6232)では解放が先に通るか 409 となり、最後は両 ID とも後続 run を指す |

[通常の release](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/routes/issues.ts#L20385-L20422)では[作業中なら `todo` に戻して担当エージェントと両 ID を外す](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/services/issues.ts#L15371-L15396)。完了・取消済みなら担当を残す。ほかに、[担当変更や作業中以外への状態更新で ID を消す処理](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/services/issues.ts#L13777-L13800)と、[ボード利用者による強制解放と履歴記録](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/routes/issues.ts#L20425-L20467)がある。

[古い `executionRunId` を引き継ぐ処理](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/services/issues.ts#L15084-L15142)でも、更新時に期待する状態と旧実行の ID が一致することを求める。[`todo` を指定して `done` を取り直そうとする試験](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/__tests__/issues-service.test.ts#L6234-L6296)では競合し、完了状態を保つ。

## キューから作業を取る場合

[Dev Loop の保存設計](../../storage.md)が参照する [`claim`](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/routes/headless-queues-events.ts#L268-L314) は、キューの作業を期限付きで確保する別の経路。

- 候補から選ぶときは [`FOR UPDATE … SKIP LOCKED`](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/services/headless-task-queue.ts#L686-L718) で他の処理がロック中の行を飛ばす。[10 件の要求が 5 件の作業を取り合う試験](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/__tests__/headless-queues-leases-events.test.ts#L234-L281)では異なる 5 件を取得し、残る 5 件は 204。
- [取得時に世代を進め、トークンのハッシュと期限を保存](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/services/headless-task-queue.ts#L724-L753)する。[延長時](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/services/headless-task-queue.ts#L879-L925)にはトークンと状態を照合し、世代は指定があれば照合する。[期限を過ぎたケースの試験](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/__tests__/headless-queues-leases-events.test.ts#L352-L419)では、失効処理前なら延長でき、処理後は旧トークンでの延長も完了も 409 になる。

## Dev Loop への提案

[1 PR・1 PC・1 実装セッションの方針](../../storage.md#担当の状態と引き継ぎ)に沿って、次の違いを[担当交代の試験](../../verification.md)に残す。

| 観点 | Paperclip から取り入れる点 | Dev Loop での扱い |
| --- | --- | --- |
| 取得 | 対象行の条件付き更新と競合後の再照合 | リポジトリ ID と PR 番号の組を一意にし、担当者・実装エージェント・PC・セッションと世代を一括で確定する。同じ PC の別セッションも競合する |
| 再接続 | 同じ実行の再要求を区別し、古い要求を拒否する | 更新のたびに担当の組・世代・期限を必ず照合する。本人の回答待ち、スリープ、通信断、実行終了だけでは他のセッションに渡さない |
| 交代 | 解放と次の取得を直列化する | [手動解放または期限切れ](../../records.md#担当交代の順序)の後で明示申請を受ける。自動取得と期限内の強制取得は行わない |

例えば PR 42 を PC A のセッション S1 が世代 7 で担当し、投稿結果が分からないまま切断した場合、期限内は同じ PC の S2 も PC B も待つ。S1 が投稿結果を確認し、未共有作業や未回答の必須依頼も解消して明示解放すると、世代 8 は担当なしになる。B が再照合して取得に成功したら世代 9 になる。先に期限が切れた場合も世代 8 になるが、未確定の投稿を次の担当が照合するまで再送できない。遅れて届く S1 の投稿・解放は拒否する。[操作ごとの照合条件](../../records.md#操作ごとの契約)に従う。

## 未検証の範囲

上流の実装と試験の期待値を読んだ。上流テストは実行していない。同時取得の図は、所有権検査やキューの並行試験とは別に、通常の checkout の更新条件から推定した例。checkout 2 件の同時送信や実機 2 台での切断・復帰は未計測。
