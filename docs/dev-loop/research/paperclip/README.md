# Paperclip で学ぶ、担当・実行・判断を分ける設計

[Dev Loop の計画](../../README.md) · [担当の確保](ownership.md) · [起動と会話](sessions.md) · [レビューと本人判断](decisions.md) · [Symphony との比較と SQL 試験](../execution-comparison.md)

**同じ担当者でも、前回の実行が今回の作業を更新してよいとは限らない。** Paperclip は作業を割り当てた人やエージェント、実際に動いている実行、後続の会話に使う情報を分けて記録する。Dev Loop（DL）ではさらに、どの PR のどの版に対する判断かを検査する。

2026-12-24 に [paperclipai/paperclip の `94c7ee2`](https://github.com/paperclipai/paperclip/tree/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f) を調査した。以下は通常の Issue 操作を追うための読み方。上流の Issue は Paperclip 内の作業項目を指す。GitHub の Issue や PR との対応は DL 側で決める。

## 入口から DB まで

```mermaid
flowchart LR
    UI["React の操作画面"] --> API["Express API"]
    AG["実行中のエージェント"] --> API
    API --> ACT["利用者・企業・実行の照合"]
    ACT --> V["経路別の認可と入力検査"]
    V --> I["Issue サービス"]
    I --> DB[("PostgreSQL")]
    H["Heartbeat<br/>起動要求と実行の管理"] <--> DB
    H --> AD["実行アダプター"]
    AD --> AG
    DB -.-> L["判定、活動記録、実行結果"]
```

| 層 | 実装の手掛かり | DL での判断 |
| --- | --- | --- |
| 開発環境 | [ルートの package.json](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/package.json#L100-L115) は TypeScript、Vitest、Node.js 24.11 以上、pnpm を指定。[UI](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/ui/package.json#L70-L110) は React・Vite | 型と試験入力の共有を参考にする。専用 UI や上流の依存一式は単一 PC 実証の要件に加えない |
| HTTP | [サーバー依存関係](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/package.json#L97-L127)に Express 5 と Zod。[主体の設定](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/app.ts#L752-L775)、[Issue 経路の登録](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/app.ts#L1114-L1127)、[API のマウント](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/app.ts#L1273-L1280)を順に読む | コマンドの型検査と、今の担当が行える操作の検査を分ける。DL のフレームワーク選定は変えない |
| SQL | [DB パッケージ](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/packages/db/package.json#L50-L66)の Drizzle ORM と postgres.js。[クライアント生成](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/packages/db/src/client.ts#L731-L753)では切断の文言だけで更新を再実行できないと説明 | 同じ受付の照会を先に行う。DB 確定と GitHub 受理を区別する |
| 設置・移行 | [ローカル起動例](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/README.md#L425-L443)は組み込み PostgreSQL。[移行処理](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/packages/db/src/client.ts#L1142-L1167)は同時実行を専用のロックで調整し、移行履歴とファイルを確認する。[解放処理](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/packages/db/src/client.ts#L1226-L1238)もある | DB の初期化を直列化することと、個々の PR の担当権を守ることは別。初版の試験は空 DB・中断・再実行から始める |

## 1 回の担当取得を追う

1. **依頼を受ける。** [Skill の手順](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/skills/paperclip/SKILL.md#L114-L137)では、現在の実行が対象を確保したという実行環境からの明示がなければ作業前に checkout する。ここでいう checkout はタスクの確保で、Git のブランチ切替とは別の操作。
2. **呼び出し元を照合する。** ローカルエージェントの JWT 経路では[トークンを検証](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/middleware/auth.ts#L459-L464)し、[実行 ID・会社 ID・エージェント ID](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/middleware/agent-run-authentication.ts#L9-L29)で参照する。[署名済み ID と異なる実行ヘッダー](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/middleware/auth.ts#L511-L565)は拒否する。これは当該認証経路の説明。他の認証方式にも同じ条件が必須とは言えない。
3. **対象を検査する。** [入力の定義](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/packages/shared/src/validators/issue.ts#L1196-L1201)と[checkout ルート](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/server/src/routes/issues.ts#L20197-L20246)を照合すると、形が正しい要求でもプロジェクトの停止やエージェントの不一致で実行できない。
4. **同時更新を防ぐ。** サービスで確保条件を検査する。[担当の確保と解放](ownership.md)では、同一エージェント・別実行の競合、古い実行の引き継ぎ、別方式の headless 用キューを比較した。

## どの記録から何が分かるか

| 確かめたい事実 | 正規の参照先 | それだけでは分からないこと |
| --- | --- | --- |
| 担当と実行の結び付き | [issues](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/packages/db/src/schema/issues.ts#L54-L64) の `assigneeAgentId`、`checkoutRunId`、`executionRunId` | 実行が完了したか、前の PC が停止したか |
| 起動要求と実行 | [agent_wakeup_requests](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/packages/db/src/schema/agent_wakeup_requests.ts#L15-L40) の理由、集約数、キー、runId と [heartbeat_runs](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/packages/db/src/schema/heartbeat_runs.ts#L39-L59) の状態 | 起動要求の数だけモデルが動いたか。集約の有無を調べる必要がある |
| 作業の継続 | [agent_task_sessions](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/packages/db/src/schema/agent_task_sessions.ts#L16-L46) の会社・担当・アダプター・タスクキーと最後の実行、[実行前後の会話 ID](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/packages/db/src/schema/heartbeat_runs.ts#L84-L92) | その会話が独立したレビューに使えるか。[アダプターごとの挙動](sessions.md)も要確認 |
| 指摘と判断 | [issue_execution_decisions](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/packages/db/src/schema/issue_execution_decisions.ts#L7-L26) の段階・判断者・結果・実行、[activity_log](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/packages/db/src/schema/activity_log.ts#L7-L37) の主体・対象・時刻 | GitHub が特定版への正式投稿を受理したか。DL では投稿先・内容・投稿 ID を別途照合する |

表は論理的に追うための対応を示す。すべての ID に参照制約があるとは仮定しない。たとえば [Issue が参照する実行の削除時](https://github.com/paperclipai/paperclip/blob/94c7ee2efa185292fb4ed0aa227ddea6e5750a1f/packages/db/src/schema/issues.ts#L57-L61)には参照が `NULL` になり得る。参照の欠落から正常終了や許可を推測しない。

## 調査範囲

通常の Issue、ローカルエージェント、関連するサーバー・DB・Skill と回帰試験を読んだ。Paperclip 一式の導入、実サービスの起動、Vitest、実モデル、複数 PC、負荷・費用の計測は行っていない。[比較用の SQL](../execution-comparison.md) は DL の判断条件を切り分ける独自の試験である。
