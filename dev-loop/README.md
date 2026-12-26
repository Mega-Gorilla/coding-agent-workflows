# Dev Loop の記録 API と CLI

[Issue #98](https://github.com/Mega-Gorilla/coding-agent-workflows/issues/98) の[段階 2A〜2B-2](../docs/dev-loop/design/testing.md)を Windows 1 台で検証する。**同じ試験に成功していても、別の依頼に自動で回答しない。** 実測と、それをどこに使うかという本人の判断を分け、再起動後も両方の出典をたどれるようにする。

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
$env:DL_TMP = (New-Item -ItemType Directory -Force -Path '../.local-work/tmp/pg-2b2').FullName
npm ci --ignore-scripts --no-audit --no-fund
npm run check
npm run build
npm test
```

各コマンドが成功してから次に進む。変更中に通し試験だけを再実行する場合はビルド後に `node --test dist/tests/windows.test.js` を使う。試験は [専用クラスタ](tests/postgres.ts) を一時領域に作り、ランダムな資格とループバックの空きポートを使う。終了時に停止して作成したクラスタを消す。中断した場合は、今回の一時領域内の該当データディレクトリを特定し、`pg_ctl status -D <data>` で確認する。稼働中なら同じ場所を指定して停止し、他の作業が使っていないことを確かめてから片付ける。

## 通し試験で何を確かめるか

[実行例](tests/windows.test.ts)で API と CLI を別プロセスにする。実際の PostgreSQL と HTTP を使い、GitHub の現況、セッション、担当、本人確認は[試験用の接続先](tests/fixtures.ts)で代替する。実行中に API が返した ID と版を使い、本人の判断を試験親プロセスから登録する。製品の公開ルートに本人判断の作成機能はない。

再起動時に試験親プロセスから対象の観測情報と本人判断の照合先を引き継ぐ。回答と実測は DB から読み、元の判断にアクセスできない場合は照会・再送を保留する。

### 旧回答や再送をどう扱うか

- **対象版**　同期前に head・base の所属、参照名、SHA、共通祖先、条件や本人判断の版と照合時刻を検査する。不足時は 503 で保存しない。信頼する情報源が PR ごとの変更を観測するたびに別の `source_revision` を発行する。A → B → A でも旧回答は復活しない。`status` は DB を更新せず、受付の照会では過去の結果を確認できる。情報源でも観測できなかった変更の復元は対象外。
- **受付と確定**　担当権限を新規受付の確定直前にも確認する。期限切れなら途中の書き込みも取り消す。操作と対象を確認した後の業務上の拒否は、初回同期が済んでいない場合も記録する。同じ依頼の再送には元の結果を返す。同期後に改めて依頼するには別の ID を使う。
- **作業と実行**　最初に関連付けが成功した PR が作業の所属先になる。別の PR は明示した調査の実行 ID だけを参照し、再実行の結果を自動で共有しない。

| CLI の `--op` | 受付と次の確認 |
| --- | --- |
| `sync` → `request` | マージ先リポジトリ ID と PR 番号を指定。同期の照合時刻と対象版を記録し、依頼 ID と各項目の版を得る |
| `start` → `result --id <measurement_id>` | 開始時の版と手順を参照して結果を一度だけ確定。成功だけでは未回答 |
| `answer` | 利用先の依頼・項目・版、実測完了の受付、本人判断の参照を照合。すべて合った項目だけを回答済みにする |
| `receipt --command <command_id>` または `receipt --id <receipt_id>` | その操作の結果を確認。照会と同一再送は HTTP 200。元が拒否なら `outcome: rejected` と拒否理由を維持 |
| `status` | 回答から開始・完了・本人判断をたどり、未回答の項目、停止理由、次にできる操作を確認 |

[CLI](src/cli/index.ts) は `--repo`、`--pr`、`--op`、環境変数 `DL_URL`（ループバック）と `DL_TOKEN` を使う。更新時は標準入力に [JSON](src/contracts/index.ts) を渡す。初回送信前に標準エラーへ `command_id`、結果は標準出力へ JSON で返す。通信断では同じ ID を照会する。成否不明時は別 ID で再送しない。呼び出し側指定の ID で通信断になった場合、照会だけでは元の入力との一致を証明できないため終了コードを失敗にする。CLI に DB 資格は渡さない。

## 条件が変わったとき

`status` で確定済みの対象版と基準受付 `basis_receipt` を確認する。初回と変更なしの `sync` は従来の入力でよい。変更を反映するときは、基準受付と信頼する照合先の `change_ref` を[組にして送る](../docs/dev-loop/design/api.md#条件変更を同期する)。通常の同期や照会だけで変更を確定しない。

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

## 移行と停止

- [移行](src/adapters/migrations.ts)は `dl_migrator`、API は `dl_api`、保全用の読み取りは `dl_backup`。移行前に API と自動再起動を停止する。更新時は先に DB と配布版を保全する。空 DB または検証済みの途中版だけを移行する。
- [004](migrations/004-revisions.sql) は 001〜003 の台帳、入力の照合値、受付 JSON を維持する。旧回答・辞退には改訂案がない。移行途中の失敗は一括で取り消し、原因を直して再試行する。確定後の切り戻しは書き込みを止め、差分を保全し、別 DB に復元する。整合性・復元 ID・未照合の操作を確認し、復元先に適合する配布版で再開する。
- SQL、適用履歴、構造の照合を一括で確定する。競合や切断では別接続で最初から照合する。未知版や構造差は自動修復しない。互換性が不明な場合は書き込みを止め、原因修正か隔離復元を選ぶ。API は最新版の照合後に待ち受け、移行を防ぐ共有ロックの接続を失えば終了する。
- SQL は UTF-8、BOM なし、LF。通常のビルドで[固定一覧](src/adapters/manifest.ts)を再生成しない。新しい連番の SQL を追加する保守時のみ、上記の試験環境で `node node_modules/typescript/bin/tsc`、`node dist/tools/manifest.js`、`npm run build` の順に実行し、既存の版が変わっていないことを差分で確認する。

## 検証の範囲

| 区分 | 試験 |
| --- | --- |
| [M](tests/migrations.test.ts) | 空 DB、2A の回答・2B-1 の辞退の移行と再送、移行中のエラーと接続終了、再実行、履歴・構造の不一致、権限、API と移行の排他 |
| [C](tests/contract.test.ts) | HTTP 8 経路の OpenAPI、型・余分な項目の拒否、応答の制限、CLI の通信断 |
| [A・R・P](tests/records.test.ts) | 実測と本人判断を個別に照合。並行再送、確定応答の消失、権限の失効、要件と参考の区別 |
| [L](tests/history.test.ts) | Issue と PR の双方向照会、PR 前調査の関連付け、短い合成ログと成果物の実ファイルを照合。試験用の期限は 1 日 |
| [試験 01〜03](tests/decisions.test.ts) | PR 単体・要件連携 PR・Issue 所属の 3 経路で実測元と改訂・再送を入れ替える。辞退と訂正、旧回答の有無、方針辞退後の別種の回答も比較 |
| [W](tests/windows.test.ts) | 空 DB から API 再起動まで。1 実測・2 回答に加えて B の V2 が未回答から辞退に変わり、その出典も維持される |

段階 2A の Windows 環境と実測は[技術選定](../docs/dev-loop/design/technology.md)に記載。調査履歴の操作は試験用アダプターから操作層を呼ぶ。実 GitHub との連携、実モデル、長大なログの処理、保全先からの復元、複数 PC、投稿・マージは未検証。

2B-2 の[試験 01・02](../docs/dev-loop/verification.md#試験-01-と-02-の判定範囲)は実測・回答・辞退と出典まで。審査・整合性確認・最終資料の有効性は 2B-3 で扱う。2B-2 では `review`・`post`・`merge` を許可しない。
