# Dev Loop の記録 API と CLI

**個人利用先行版**　[合成注文の試験用 PR #149](https://github.com/Mega-Gorilla/coding-agent-workflows/pull/149) だけを扱う。[A-1 の準備と単発確認](../docs/dev-loop/design/testing/agents.md#個人利用先行版-a-1)に続き、[A-2a の起案と独立計画審査](../docs/dev-loop/design/testing/agents.md#個人利用先行版-a-2a)では送信ごとに本人が許可する。計画承認で止まり、編集・投稿しない。[試用記録の移行と復元](../docs/dev-loop/design/testing/records.md#個人利用先行版-a-1-の移行と復元)を参照。通常の `npm test` からはモデルに送信しない。

[Issue #98](https://github.com/Mega-Gorilla/coding-agent-workflows/issues/98) の[段階 2 の記録](../docs/dev-loop/design/testing.md)と[段階 3A の担当](../docs/dev-loop/design/database.md#担当の移行-008)を Windows 1 台で検証する。**同じ試験に成功していても、別の依頼に自動で回答しない。** 実測と、それをどこに使うかという本人の判断を分け、再起動後も両方の出典をたどれるようにする。[計画](#計画レビューを記録する)・[両審査](#コード審査と整合性確認を記録する)・[最終資料](#最終資料を登録する)は、過去の受付と今の対象に使えるかを分けて確認する。

**段階 3A は Windows での隔離試験専用。** 既存の API と CLI は、PostgreSQL の担当と期限を参照する。[担当取得・延長・解放](src/operations/assignments.ts)は内部操作に限る。利用者の接続や外部投稿は開始しない。 [個人利用先行版の計画](../docs/dev-loop/design/personal-preview.md)では、この試験用の資格や模擬応答を利用者向けに転用しない。

担当期限が切れ、実測や審査の結果が残っていない場合は、[未完の全試行の終了を確認して再申請](../docs/dev-loop/design/testing/records.md#未完の試行を残した失効)する。履歴では実測・計画も `state=interrupted` で検索できる。元の開始や依頼の受付から中断をたどり、現在の必須回答・未解決指摘・許可された操作を `status` で確かめる。中断した試行への結果の後付けはできない。必要なら新しい ID でやり直す。

```mermaid
flowchart LR
  A["依頼 A の V1"] --> S["実測開始<br/>対象版・手順を固定"]
  S --> M["成功の受付は 1 件"]
  M --> X["A / V1 の回答"]
  M --> Y["B / V1 の回答"]
  U["A / V1 の本人判断"] --> X
  V["B / V1 の本人判断"] --> Y
  B["依頼 B"] --> Y
  B --> Z["B / V2 は未回答"]
```

## Windows で再現する

リポジトリのルートから PowerShell で実行する。Node.js 26 と npm を用意し、PostgreSQL 17 の `initdb.exe`、`pg_ctl.exe`、`postgres.exe` がある場所に合わせて下の例を変更する。作業フォルダーに書き込める一般ユーザーで実行する。既存 DB の資格や Windows サービスの登録は不要。ループバックでの待ち受け、子プロセスの起動、初回の依存取得が必要。

```powershell
Set-Location dev-loop
$env:DL_PG_BIN = 'C:\Program Files\PostgreSQL\17\bin'
$env:DL_TMP = (New-Item -ItemType Directory -Path "../.local-work/tmp/pg-$([guid]::NewGuid())").FullName
npm ci --ignore-scripts --no-audit --no-fund
npm run check
npm run build
node --test --test-concurrency=1 --test-timeout=360000 'dist/tests/*.test.js'
```

各コマンドが成功してから次に進む。変更中に通し試験だけを再実行する場合はビルド後に `node --test dist/tests/windows.test.js` を使う。試験は [専用クラスタ](tests/postgres.ts) を一時領域に作り、ランダムな資格とループバックの空きポートを使う。終了時に停止して作成したクラスタを消す。中断した場合は、今回の一時領域内の該当データディレクトリを特定し、`pg_ctl status -D <data>` で確認する。稼働中なら同じ場所を指定して停止し、他の作業が使っていないことを確かめてから片付ける。

通常の全件試験の後、[担当と 007 → 008 → 009 の移行・復元](../docs/dev-loop/design/deployment.md#3a-2a-の再現手順)、[固定版 006 → 007 の復元](../docs/dev-loop/design/deployment.md#2d-の再現手順)を順に実行する。専用試験は別々に集計する。低優先度で一つずつ動かし、CLI の反復起動は 2 秒以上空ける。

## 通し試験で何を確かめるか

[実行例](tests/windows.test.ts)で API と CLI を別プロセスにする。実際の PostgreSQL と HTTP を使い、GitHub の現況、セッション、認証、引き継ぎと本人確認は[試験用の接続先](tests/fixtures.ts)で代替する。実行中に API が返した ID と版を使い、本人の判断を試験親プロセスから登録する。製品の公開ルートに本人判断の作成機能はない。

再起動時に試験親プロセスから対象の観測情報と本人判断の照合先を引き継ぐ。回答と実測は DB から読み、元の判断にアクセスできない場合は照会・再送を保留する。

### 旧回答や再送をどう扱うか

- **対象版**　同期前に head・base の所属、参照名、SHA、共通祖先、条件や本人判断の版と照合時刻を検査する。不足時は 503 で保存しない。信頼する情報源が PR ごとの変更を観測するたびに別の `source_revision` を発行する。A → B → A でも旧回答は復活しない。`status` は DB を更新せず、受付の照会では過去の結果を確認できる。情報源でも観測できなかった変更の復元は対象外。
- **受付と確定**　担当権限を新規受付の確定直前にも確認する。期限切れなら途中の書き込みも取り消す。担当資格の不足で受け付けなかった新規操作に、業務の受付は作らない。閲覧できる受付の同一再送は過去の結果を返す。担当の取得・延長や新規実行は起きない。
- **作業と実行**　最初に関連付けが成功した PR が作業の所属先になる。別の PR は明示した調査の実行 ID だけを参照し、再実行の結果を自動で共有しない。

| CLI の `--op` | 受付と次の確認 |
| --- | --- |
| 初回 `sync` → 内部で担当取得 → `request` | マージ先リポジトリ ID と PR 番号を指定。同期後に試験側で担当を取得し、取得に対応する資格で依頼を登録する |
| `start` → `result --id <measurement_id>` | 開始時の版と手順を参照して結果を一度だけ確定。成功だけでは未回答 |
| `answer` | 利用先の依頼・項目・版、実測完了の受付、本人判断の参照を照合。すべて合った項目だけを回答済みにする |
| `plan` | 計画の登録・レビュー依頼・判定の返却・承認の適用を `action` で指定。現在の扱いは `status.plan` で確認 |
| `review_start` | 現担当が `code` または `consistency` を指定。開始受付の ID が `review_id` |
| `review_launch --id <review_id>` → `review_result --id <review_id>` | 登録した起動処理が許可を取得し、割当先が同じ試行の判定を返す。投稿の照合状況は `status.reviews` で確認 |
| `review_interrupt --id <review_id>` | 許可取得前は現担当が取消し、取得後は起動処理が終了の証拠を返す |
| `report` | 現担当が合成した最終資料の固定参照を登録。現在の有効性は `status.report` で確認 |
| `receipt --command <command_id>` または `receipt --id <receipt_id>` | その操作の結果を確認。照会と同一再送は HTTP 200。元が拒否なら `outcome: rejected` と拒否理由を維持 |
| `status` | 回答から開始・完了・本人判断をたどり、未回答の項目、停止理由、次にできる操作を確認 |

[CLI](src/cli/index.ts) は `--repo`、`--op`、PR 単位の操作では `--pr`、環境変数 `DL_URL`（ループバック）と `DL_TOKEN` を使う。更新時は標準入力に [JSON](src/contracts/index.ts) を渡す。初回送信前に標準エラーへ `command_id`、結果は標準出力へ JSON で返す。通信断では同じ ID を照会する。成否不明時は別 ID で再送しない。呼び出し側指定の ID で通信断になった場合、照会だけでは元の入力との一致を証明できないため終了コードを失敗にする。CLI に DB 資格は渡さない。

## 過去の判断を調べ、必要なログだけを開く

[試験用サーバー](tests/server.ts)が照合元と非公開のファイル領域を設定する。単独で本番環境に接続する機能はない。下の合成例は、起動側が `DL_URL` と `DL_TOKEN` を渡した Windows の CLI で使う。

```powershell
# 当時の辞退と、訂正後も有効な辞退を区別する
node dist/src/cli/index.js --op history --repo 123 --pr 42 --answer decline
node dist/src/cli/index.js --op history --repo 123 --pr 42 --answer decline --state declined
# PR 作成前に Issue 7 で行った調査も対象にできる
node dist/src/cli/index.js --op history --repo 123 --issue 7 --kind research --limit 20
```

一覧の `total` は閲覧できる一致件数。`next` があれば同じ条件に `--after` を加える。対象が変わり `restart_search` が返ったら先頭から読み直す。現在の実行可否は `status` で確認する。

ログの取得には同じ調査結果の `run_id`・`result_receipt`・許可された `file_ids` の一つを使う。PR から参照するときは同じ `--pr` も指定する。次は呼び出し元が各変数を設定し、PowerShell 7.7 でバイト列を受け取って長さを表示する例。

```powershell
node dist/src/cli/index.js --op file --repo 123 --issue 7 --run-id $run --receipt $receipt --file $id |
  node -e "let n=0; process.stdin.on('data', b => n+=b.length).on('end', () => console.log(n))"
```

ファイルは検証後にのみ出力する。対話端末への直接出力は拒否する。失敗時は標準エラーと終了コードを確認する。取得できなくても任意ログの欠落で本人の回答を変えない。[入力とエラー](../docs/dev-loop/design/api.md#履歴検索とログ取得)・[Windows の測定](../docs/dev-loop/design/testing/records.md#段階-2c-の測定)を参照。

## 条件が変わったとき

`status` で確定済みの対象版と基準受付 `basis_receipt` を確認する。未同期なら `status` は 404。初回だけ専用資格で `target_epoch=0`、`generation=0`、変更参照なしの `sync` を行う。取得前の `owner` は `null`。`basis_revision` は同期済みの版、`observed_revision` は照合先で観測した版を示す。取得後は今回の取得受付に結び付いた資格と、実際の世代（以下の例では 7）を使う。変更を反映するときは、基準受付と信頼する照合先の `change_ref` を[組にして送る](../docs/dev-loop/design/api.md#条件変更を同期する)。通常の同期や照会だけで変更を確定しない。

初回取得前や手動解放後に Git の版だけが進んだ場合は、[内部の再同期](../docs/dev-loop/design/api.md#無担当時の再同期)を独立に検証している。公開 CLI からは呼び出せない。

| 変更 | 再試験の範囲 |
| --- | --- |
| B/V1 の条件だけを改訂 | 受諾した B/V1 だけ項目版を進める。改訂の受付後に開始した実測を本人が採用するまで未回答。元の測定が B/V1 でも、A/V1 での採用と B/V2 の回答は維持する |
| PR 全体の条件が元に戻った | [本人が選んだ A 案](../docs/dev-loop/design/database.md#版を元に戻したとき)では、往復を観測したら同じ SHA でも対象版は 1 → 2 → 3。版 3 で新設した依頼 C にも版 1 の実測は使えない。版 3 で取り直した実測は条件が合えば本人が利用先ごとに指定して共有できる |

## 辞退と訂正を追跡する

たとえば B の V2 を本人が辞退すると、`status.declines` に辞退理由、回答の受付 ID、本人判断の参照が残る。V1 の成功を再送しても、V2 の測定に成功しても、V2 は辞退のまま。必須項目は `blockers` に解除方法を示し、任意項目の辞退は記録だけ残す。

| 操作 | 指定するもの | 結果 |
| --- | --- | --- |
| 辞退 | `answer` で依頼・項目・版・種類、`answer=decline`、`reason_code=user_declined` と本人の `decision_ref` | 元の受付を履歴に残す。すでに有効な回答があれば、その受付も `corrects_receipt` で指定する |
| 試験の改訂案を辞退 | 辞退に案の `proposal_ref` を加える | 項目版を維持。再考して同じ案を受諾するときは、辞退受付を指定した新しい本人判断を同期する。通常の試験辞退はこの同期で解除しない |
| 本人が再回答 | 同じ項目の**回答**の受付 ID を `corrects_receipt` に指定し、新しい本人出典を付ける。全体変更で旧回答が失効した場合は `status.requests[].items[].corrects_receipt` を使う | 試験なら `accept_measurement` と成功の測定元、操作なら `complete_operation`、方針なら `acknowledge` を照合。その項目だけ再判定する |
| 依頼 ID を訂正 | `request` に元と同じ種類と項目一式、**依頼の登録**受付 ID を `corrects_receipt` に指定し、`expected_seq` と本人出典を付ける | 旧依頼を閉じる。後継には辞退とその出典を引き継ぐ。肯定回答を転用せず、本人の再回答を求める |
| 依頼全体を取り下げ | `request` に `action=withdraw`、登録受付 ID、`expected_seq`、本人出典を指定する | 後継を作らずに閉じる。試験成功や許可を記録しない |

`status.requests` の `receipt_id` と `expected_seq` が現在の登録受付と依頼内の最終受理順。取得後に回答や測定が進んだ場合、古い順番を使った再発行・取り下げは 409 で拒否する。`status.closures` から旧依頼と後継をたどれる。閉鎖後も過去の受付はその時の内容で照会できる。旧形式の回答や不要な入力は 400、本人判断・測定元の不足は 422。保存済みの必要な出典を照合できなければ 503 で保留する。

## 計画レビューを記録する

段階 2B-3 ① では、初回同期済みの既存 PR ごとに計画を非公開で管理する。以下は `--op plan`（[POST /plans](../docs/dev-loop/design/api.md#計画レビューの受付)）に 1 件ずつ渡す JSON の例。短い ID は例示用。実際には API の受付 ID と、試験用の照合先が発行する参照を使う。資格・割当・返却の証拠・本人判断・外部の観測は試験側で用意し、モデルは起動しない。

**登録**　現担当が同期の基準受付 `s1` と計画の参照を送る。初回だけ両方の履歴参照を `null` にする。改訂時は `expected_plan` に直前に成功した計画操作の受付 ID、`previous_plan_id` に直前の登録 ID を指定する。

```json
{
  "action": "register", "command_id": "c1", "restore_id": "R1", "generation": 7, "target_epoch": 1,
  "expected_plan": null, "basis_receipt": "s1", "plan_ref": "draft1", "previous_plan_id": null
}
```

**依頼**　登録の受付 ID が `p1` なら、現担当が未使用の割当を指定して計画全体の確認を依頼する。

```json
{
  "action": "request", "command_id": "c2", "restore_id": "R1", "generation": 7, "target_epoch": 1,
  "expected_plan": "p1", "plan_id": "p1", "assignment_ref": "slot1"
}
```

**判定の返却**　依頼の受付 ID が `r1` なら、登録済みの起動処理が返却専用資格で、独立した Codex の結果を示す参照を送る。現担当による代理入力や本文での承認指定はできない。

```json
{
  "action": "result", "command_id": "c3", "restore_id": "R1", "generation": 7, "target_epoch": 1,
  "expected_plan": "r1", "plan_id": "p1", "review_request_id": "r1", "result_ref": "result1"
}
```

**承認の適用**　承認の受付 ID が `a1` で、予定した push を同期して対象版 2、基準受付 `s2` になったとする。現担当が変更内容を計画と照合し、計画内と判断した根拠を追記する。元の承認は変わらない。前提が変わった場合は新版を登録して再依頼する。

```json
{
  "action": "apply", "command_id": "c4", "restore_id": "R1", "generation": 7, "target_epoch": 2,
  "expected_plan": "a1", "basis_receipt": "s2", "plan_id": "p1",
  "approval_receipt": "a1", "applicability_ref": "changes1"
}
```

## コード審査と整合性確認を記録する

上の適用受付が `ap1` で、必須項目に未回答や辞退がないとする。現担当は `status` で同期基準・対象版・`plan.expected_plan` を確認し、`--op review_start` に次の JSON を渡す。`expected_review` には同種の最新開始 ID を指定し、初回だけ明示的に `null` とする。

```json
{
  "command_id": "c5", "restore_id": "R1", "generation": 7, "target_epoch": 2,
  "kind": "code", "expected_review": null, "expected_plan": "ap1",
  "basis_receipt": "s2", "assignment_ref": "code-slot1"
}
```

開始 ID が `r2` なら、起動処理は `--op review_launch --id r2`、審査担当は `--op review_result --id r2` にそれぞれ次の入力を使う。資格と参照先は試験側で用意する。判定を本文に書き込むことはできない。

```json
{
  "command_id": "c6", "restore_id": "R1", "generation": 7, "target_epoch": 2,
  "attempt_id": "try1", "launch_ref": "launch1"
}
```

```json
{
  "command_id": "c7", "restore_id": "R1", "generation": 7, "target_epoch": 2,
  "attempt_id": "try1", "result_ref": "code-result1"
}
```

**判定後**　`status.reviews.code` の `verdict` と `usable` を確認する。承認でも投稿を照合できるまでは使えない。照合後、整理で差分が変わらなければ、新しいコマンドと割当で `kind=consistency`、`code_review_id=r2` を指定して開始する。`expected_review` は整合性確認側の最新 ID。コードを再審査すると、同じ SHA でも r2 に依存した整合性確認は使えなくなる。

**通信断や中断**　[起動処理](src/cli/index.ts)は許可の初回 POST に直接届いた 201 と対象・試行の一致を確認したときだけ、標準エラーに `{"review_launch":"simulated"}` を出す。受付の照会、再送の 200、終了コードから起動しない。許可取得後に結果が届かないときは、[中断の条件](../docs/dev-loop/design/api.md#コード審査と整合性確認の受付)を満たす終了記録を確認する。新しい試行で同じ回を起動し直さない。

## 最終資料を登録する

コード審査 `r2` と、それを参照する整合性確認 `c1-review` がともに承認・投稿照合済みとする。現行版の必須チェックと当該段階の全件試験が成功し、`status.allowed` に `report` があれば、現担当は `--op report` に次の JSON を渡す。`--id` は付けない。

```json
{
  "command_id": "c11", "restore_id": "R1", "generation": 7, "target_epoch": 2,
  "expected_report": null, "expected_plan": "ap1", "basis_receipt": "s2",
  "code_review_id": "r2", "consistency_review_id": "c1-review",
  "report_ref": "95ccb481c4dda58fa62597a9856297d172ec34ea178f8a860870d09625be12d1"
}
```

`report_ref` は試験用の照合先が資料の版・本文照合値・根拠をまとめた記録から発行する SHA-256 値。例の値は架空。初回だけ `expected_report` に `null` を指定する。成功すると受付 ID が `report_id` になる。次の資料には、前の資料が失効していても最新の成功 ID と新しい固定参照を使う。

**今も使えるか**　[`status.report`](../docs/dev-loop/design/api.md#最終資料の受付) の `usable` と `blockers` を見る。審査の投稿を一時的に読めなければ、同じ証拠を復旧して再照会する。必須の B/V1 の改訂が確定したら、[影響を受けた試験と審査](../docs/dev-loop/design/workflows.md#最終資料を再確認する)をやり直し、新しい資料を登録する。

## 移行と停止

- [移行](src/adapters/migrations.ts)は `dl_migrator`、API は `dl_api`、保全用の読み取りは `dl_backup`。移行前に API と自動再起動を停止する。更新時は先に DB と配布版を保全する。空 DB または検証済みの途中版だけを移行する。
- [004](migrations/004-revisions.sql) より前の回答・辞退には改訂案がない。[005](migrations/005-plans.sql) は 001〜004 の台帳、入力の照合値、受付 JSON を維持し、計画の履歴用に 4 表を追加する。
- [006](migrations/006-reviews.sql) は審査用の [5 表](../docs/dev-loop/design/database.md#コード審査と整合性確認の履歴)を追加する。001〜005 の SQL と構造の照合値、既存の受付と計画 4 表を維持する。切り戻し時も未照合の実行や投稿を再発行しない。
- [007](migrations/007-reports.sql) は[最終資料と入力の 2 表](../docs/dev-loop/design/database.md#最終資料の履歴)を追加する。007 対応版は 006 の DB では起動できない。[切り戻しの隔離試験](../docs/dev-loop/design/testing.md#最終資料の対照試験)には移行前に保全した 006 の DB と対応する配布版を使う。
- [008](migrations/008-assignments.sql) は既存 PR を世代 0、担当なしで引き継ぐ。007 と 008 の API はそれぞれ同じ版の DB だけで起動する。旧試験用 SQL を追加した 007 は移行せず、試験環境を作り直す。
- [009](migrations/009-preview.sql) は試用専用表と `dl_preview` の列権限を追加する。008 の配布物を 009 に接続しない。
- 移行途中の失敗は一括で取り消し、原因を直して再試行する。確定後の切り戻しは書き込みを止め、差分を保全し、別 DB に復元する。復元先は新しい `restore_id` で全体を保留し、旧資格を無効にする。整合性と未照合の操作を確認し、復元先に適合する配布版で再開する。
- SQL、適用履歴、構造の照合を一括で確定する。競合や切断では別接続で最初から照合する。未知版や構造差は自動修復しない。互換性が不明な場合は書き込みを止め、原因修正か隔離復元を選ぶ。API は最新版の照合後に待ち受け、移行を防ぐ共有ロックの接続を失えば終了する。
- SQL は UTF-8、BOM なし、LF。通常のビルドで[固定一覧](src/adapters/manifest.ts)を再生成しない。新しい連番の SQL を追加する保守時のみ、上記の試験環境で `node node_modules/typescript/bin/tsc`、`node dist/tools/manifest.js`、`npm run build` の順に実行し、既存の版が変わっていないことを差分で確認する。

## 検証の範囲

| 区分 | 試験 |
| --- | --- |
| [M](tests/migrations.test.ts) | 空 DB と履歴入りの旧版から 009 への移行、旧受付の照会と再送、途中失敗、再実行、未知版・構造差、権限、別 PR の参照拒否、API と移行の排他 |
| [C](tests/contract.test.ts) | 既存 14 経路と検索・取得の計 16 経路の OpenAPI、型・余分な項目の拒否、応答の制限、CLI の通信断 |
| [A・R・P](tests/records.test.ts) | 実測と本人判断を個別に照合。並行再送、確定応答の消失、権限の失効、要件と参考の区別 |
| [L](tests/history.test.ts) | Issue と PR の双方向照会、PR 前調査の関連付け、短い合成ログと成果物の実ファイルを照合。試験用の期限は 1 日 |
| H1〜H6 | [履歴・共有と取得](tests/browse.test.ts)、[PR の判断・訂正](tests/pr-history.test.ts)、[ログと成果物](tests/files.test.ts)。既存の契約・競合・再起動試験を共用 |
| [試験 01〜03](tests/decisions.test.ts) | PR 単体・要件連携 PR・Issue 所属の 3 経路で実測元と改訂・再送を入れ替える。辞退と訂正、旧回答の有無、方針辞退後の別種の回答も比較 |
| [計画レビュー](tests/plans.test.ts) | 最新依頼への独立判定、所見・本人判断の引き継ぎ、再依頼と旧結果の競合、出典の変更と適用、返却資格の範囲 |
| [コード審査・整合性確認](../docs/dev-loop/design/testing.md#コード審査と整合性確認の対照試験) | 開始・起動・結果・中断の競合、参照する版と本人判断の変更、投稿の照合、未解決指摘の引き継ぎ |
| [最終資料](tests/reports.test.ts) | 根拠の欠落と復旧、条件変更、登録の競合。[試験 01・02](../docs/dev-loop/verification.md#試験-01-と-02-の判定範囲)でも両審査と資料の有効性を追う |
| [W](tests/windows.test.ts) | 空 DB から API 再起動まで。1 実測・2 回答と B の V2 の辞退、計画の適用先、起動許可の応答消失と再送、両審査と資料の再照合 |

段階 2A の Windows 環境と実測は[技術選定](../docs/dev-loop/design/technology.md)に記載。調査の登録は試験用アダプターから操作層を呼ぶ。実 GitHub との連携、実モデル、本番規模の負荷、実環境の復元、複数 PC、投稿・マージは未検証。

2B-3 ② の起動は試験用。③ までの投稿、最終資料と照合用の実行結果は合成記録に限る。資料が有効でも編集・push・担当解放の権限は得られず、実運用の `review`・`post`・`merge` も無効のまま。[投稿予約と復元後の外部照合は 3B、資料公開と本人評価は 4](../docs/dev-loop/design/testing.md#小さく通す順序)で扱う。
