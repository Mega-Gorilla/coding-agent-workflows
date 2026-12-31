# 技術選定とコードの配置

[技術設計](architecture.md) · [比較した実装と根拠](../research.md) · [段階ごとの試験](testing.md)

**Dev Loop の初版は Node.js（LTS）と TypeScript に統一する。作業履歴には PostgreSQL を使う。** [比較試験](../research/prototypes.md#同じ-sql-を-http-で呼ぶ試験)では Go が処理速度と固有メモリで優位だった。最初に重視するのは、Windows 1 台で API・CLI・試験を同じ手順で構築し、入力から判定までを追えること。新たに Go のサービスや Python の実行環境は配布しない。

## 採用範囲とライブラリ候補

専用 API、CLI、判定処理、GitHub・エージェントとの接続、移行の実行処理、自動試験の新規コードを TypeScript で書く。SQL と Skill の Markdown はそのまま扱う。初回検証は [Node.js 26 LTS](https://github.com/nodejs/Release#release-schedule) を使い、実際の版と依存を記録する。下表のライブラリは段階 2A から検証する候補。

| 部分 | 候補 | 検証すること |
| --- | --- | --- |
| 通信契約 | Fastify、TypeBox、[型プロバイダー](https://fastify.dev/docs/latest/Reference/Type-Providers/)、[OpenAPI 生成](https://github.com/fastify/fastify-swagger) | 入出力のスキーマから型と公開仕様を得る。更新 JSON は厳密に検査し、権限と業務規則は API が別に確認する |
| DB 操作 | PostgreSQL 17 系、`pg` のプール、明示 SQL | 受付・履歴・現在値を[同一接続で更新](https://node-postgres.com/features/transactions)し、競合・確定不明を試す |
| 詳細ログ | Node.js 標準の `node:zlib` とストリーム | 実行ごとの [JSONL を gzip 圧縮](../storage.md#どの情報をどこで確かめるか)し、全体を一度にメモリに載せずに保存・展開・照合できることを確認する |
| 移行 | [node-pg-migrate](https://salsita.github.io/node-pg-migrate/)、SQL | 初期化と変更順序を管理する。実行者の権限を分け、中断と再実行を Windows で確認する |
| CLI | `util.parseArgs`、`fetch`、非同期の [child_process](https://nodejs.org/api/child_process.html) | 照会・1 操作・JSON 出力を先に通す。DB 接続を配らず、判定を複製しない |
| 試験 | `node:test`、Fastify の `inject`、隔離した実 PostgreSQL | 同じ例を入力検査、並行更新、実プロセスの確認で使い分ける |

### 実装セッションの存続

実装クライアントは取得前に、専用の接続、Codex の `thread.id`、Dev Loop の実装セッションを[一つの利用期間](../../../dev-loop/src/cli/session-heartbeat.ts)に結ぶ。Codex の [sessionId](https://github.com/openai/codex/blob/cc8ab2ea5654c15673ca3095fee461c88429a0c3/codex-rs/app-server-protocol/src/protocol/v2/thread_data.rs#L217-L218) は同じツリーで共有される。監視のために会話を起動・再開・購読しない。

既存の [Heartbeat](../storage.md#heartbeat-と自動失効) が各操作を始める前に、同じ接続で `thread/read` を使って対象だけを照合する。応答待ちは最長 5 秒。実装側が使い続けている間は `active` と `idle` を認め、本人待ちや長い試験で出力がなくても更新する。利用終了時は購読解除より先に送信を止める。[解放までの猶予](https://github.com/openai/codex/blob/cc8ab2ea5654c15673ca3095fee461c88429a0c3/codex-rs/app-server/src/request_processors/thread_lifecycle.rs#L75-L97)があり、終了後もしばらく `idle` と読めるためである。

接続を失ったり対象を識別できなかったりした場合もその送信器は止まる。担当 API だけの通信断には、従来どおり期限内の再照合と再接続を使う。DB の確定直前には同期的に存続を再検査する。[Windows の試験](testing/records.md#段階-3a-6d-の実装セッション)は専用クライアントの内部経路を対象とする。既存の Desktop チャットへの接続と実モデルでの検証は含まない。

TypeScript は `strict`、モジュールは ESM。`tsc --noEmit` で型を検査し、配布用 JavaScript をビルドして Windows で実行する。[Node.js の型構文の除去](https://nodejs.org/api/typescript.html#type-stripping)だけでは型検査を担えない。CAW の既存 `.mjs` を転用するときは、必要な部分だけを分離し、JSDoc と `checkJs` で境界を確認する。

## Codex と GitHub への接続

実装担当は [Dev Loop の Skill](../skills.md) を通じて CLI を呼ぶ。CLI のうち、審査の起動と終了を扱う部分を分ける。初期案は[分岐元の起動処理](../../../skills/dev-cycle/scripts/lib/chats.mjs)と [Codex の非対話実行](https://learn.chatgpt.com/docs/non-interactive-mode)を参考にする。以下は動作試験前の候補で、実行に必要な全引数を示したコマンドではない。

| 操作 | 候補と確認点 |
| --- | --- |
| コード審査 | 毎回新規の `codex exec`。履歴を残さない `--ephemeral` と最終結果の `--output-schema` を試す。起動側が固定した対象版、全差分の範囲と、モデルが返した判定・指摘・確認範囲・未確認を照合する |
| 整合性確認 | [App Server](https://learn.chatgpt.com/docs/app-server) の `thread/read` で登録先を照合し、必要な履歴を別途確認する。`codex exec resume` に確定した ID を指定する案。再開時も作業場所と実効権限を試験する。最新チャットやタイトルで自動代用しない |
| 正式投稿 | API 側の GitHub REST クライアントだけが [PR 会話への投稿と読み戻し](https://docs.github.com/en/rest/issues/comments)を行う。認証情報をモデルに渡さない。書き込み要求の自動再試行を切り、[成否不明時の手順](workflows.md#審査と投稿を分ける)を使う |

起動時に利用する CLI の版と対応機能を確認する。審査 ID、対象版、許可した読み取り先、一時領域、出力先を起動側で固定する。出力欠落・差分の途中打ち切り・中断なら未確認範囲を返し、承認を投稿しない。履歴を残さない設定だけで権限の分離や審査の独立性を判定しない。

## 最初に設計を確かめる経路

空の DB に移行を適用し、合成セッションで **依頼の登録 → 実測の登録 → 明示回答 → API 再起動 → 状況照会** を通す。Windows の新しい作業場所から同じ手順を再現し、構築時間、手順数、必要な権限、配布サイズ、失敗箇所を残す。出典が見えない、DB の認証情報をクライアントに配る必要がある、CAW の環境と衝突する場合は構成を見直す。

生成した OpenAPI と実際に受理・拒否する例を照合し、Markdown には設計理由と状態の変化を残す。大きな差分の処理では [イベントループ](https://nodejs.org/en/learn/asynchronous-work/dont-block-the-event-loop) の遅延も測る。接続待ち、ロック待ち、外部通信を分けて計測し、運用で合意した応答時間・メモリ・配布条件を満たせない場合に限り、原因を示して API の Go 化などを本人と再検討する。

## 配置案

```text
dev-loop/
  package.json            API と CLI の入口、検査・ビルド・試験の手順
  package-lock.json       専用の依存と解決した版
  tsconfig.json           厳密な型検査と ESM 出力
  src/
    contracts/            入出力のスキーマと型。認証情報、DB 操作を含めない
    api/                  HTTP、入力・応答、権限の注入
    operations/           登録、審査、担当、投稿。トランザクションの開始と終了
    rules/                版照合、有効性、停止理由。外部通信なし
    adapters/             PostgreSQL、GitHub、認証の接続先
    cli/                  対象の解決、API 呼び出し、表示、審査用プロセスの起動
  migrations/             初期スキーマと後続の変更
  skills/dev-loop/        共通の進め方とエージェント別の起動手順
  tests/                  共有入力、規則、API、実 DB、手動実証
tests/dev-loop-db/         #113 の独立した比較用試作。製品から import しない
```

段階 2A で [専用パッケージ](../../../dev-loop/README.md)を作成した。Skill など後続段階の空フォルダーは作らない。配布先・版・設定・ログは現行 CAW から分ける。[分岐元の開発規則](../../../CLAUDE.md)でも配置先を区別する。比較試作の `jobs.body` を読み書きする処理は持ち込まず、[出典を判定する例](../../../tests/dev-loop-db/decisions_test.py)の期待値を実 API で確認する。

## 段階 2A で確かめた構成

Windows で Node.js 26.15.1、npm 10.9.9、TypeScript 6.0.3、PostgreSQL 17.12、pg 8.23.1 を使用した。Fastify 5.12.10、TypeBox 1.4.12、型プロバイダー 6.3.1、Swagger 9.10.0 で 8 経路の入力・応答と OpenAPI を照合した。[依存の固定版](../../../dev-loop/package-lock.json)と[再現手順](../../../dev-loop/README.md#windows-で再現する)を参照。

移行は同じ接続で SQL、適用履歴、構造を一括確定し、API の起動時にも同じ照合を行うため、`pg` と連番 SQL で実装した。`node-pg-migrate` は追加していない。短い合成ログの gzip 処理はバッファー単位。長大なログのストリーム処理や運用時の性能はこの試験で保証しない。

空 DB から別プロセスの API と CLI を使い、再起動後も 1 実測・2 回答と未回答 1 項目を確認した。開発中に回答の外部キーが実測 ID と完了受付 ID を取り違える不具合を検出し、参照列を明示して空 DB から再試験した。外部サービスと本人確認は合成データで、実際の投稿・権限委譲・復元の実証は後続段階で扱う。

Windows の新しいフォルダーで、追跡対象のファイルだけを使った初回の記録を示す。単一 PC の 1 回の結果で、性能の合格基準にはしない。

| 手順 | 所要時間 | 結果 |
| --- | ---: | --- |
| 依存の取得 | 9.9 秒 | 75 パッケージ |
| 厳密な型検査 | 68.6 秒 | エラーなし |
| ビルドと SQL 同梱 | 79.8 秒 | 実行用 JS 48,963 バイト、SQL 8,154 バイト。開発用を含む依存は別に 39,582,783 バイト |
| 段階 2A の試験 | 23.3 秒 | 24 件成功、失敗・スキップなし。並列実行のうち API 再起動を含む通し試験は 21.7 秒 |

この試験で誤った回答の採用や正しい回答の拒否はなかった。移行中の接続終了後、再試行と同一移行の再送、権限検査を合わせて 0.36 秒。DB 確定後に応答を失う試験では、別接続で同じ受付を取得した。手動での復旧時間は未計測。

## 依存の向き

- API は認証した呼び出し元と検証済み入力を操作に渡す。HTTP 例外を判定ロジックに持ち込まない。
- 操作は必要な記録を読み、規則を評価し、履歴と現在の状態を同じ接続で更新する。CLI、Skill、DB トリガーに同じ判定を複製しない。
- モデルの呼び出しと方針判断はエージェントに残す。GitHub への正式投稿は専用の操作が担い、ネットワークの待機中は DB の行ロックを保持しない。
- 本番と試験で同じ規則を通す。切り替えるのは認証・GitHub などの接続先。段階 2 の合成担当は試験からのみ作り、製品の権限検査を無効にする設定は設けない。
