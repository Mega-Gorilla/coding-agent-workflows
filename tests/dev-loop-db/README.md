# Dev Loop 共通 API の DB 比較試作

[実装計画の段階 1](../../docs/dev-loop/implementation.md#作業を分ける順序) で使う隔離試験。Windows 1 台で同じ Python API に同じ合成入力を渡す。CAW のインストーラーや Skill は呼び出さない。GitHub・モデル・ユーザーの認証と権限の取得は模擬する。試験用サーバーへの外部接続先を渡すオプションはない。

[段階 1 の選定結果](../../docs/dev-loop/verification.md#保存方式の選定結果)に基づき PostgreSQL を採用した。ここにある Python コードは比較専用。後続の[製品実装は Node.js＋TypeScript に統一](../../docs/dev-loop/design/technology.md)し、判定例と期待結果を引き継ぐ。

## 実行

Python 3.13、[PostgreSQL 17 の Windows 用バイナリ](https://www.enterprisedb.com/download-postgresql-binaries) の展開先、専用の仮想環境を用意する。計測した環境は PostgreSQL 17.12、Python 3.13.5、SQLite 3.49.1、psycopg 3.3.11。SQLite は Python 付属、PostgreSQL は同じ配布物の initdb・pg_ctl・pg_dump・createdb・pg_restore を使う。PowerShell でリポジトリのルートから、空の作業場所と実際の展開先を指定する。

```powershell
$trial = Join-Path ([IO.Path]::GetTempPath()) ([guid]::NewGuid().ToString())
$bin = 'C:\path\to\pgsql\bin'
python -m venv $trial
$python = Join-Path $trial 'Scripts/python.exe'
& $python -m pip install --only-binary=:all: 'psycopg[binary]==3.3.11'
& $python -B -X utf8 tests/dev-loop-db/compare.py --pg-bin $bin --trials 10 --output (Join-Path $trial 'result.json')
```

一時クラスタは 127.0.0.1 の空きポートで起動する。SCRAM認証用のパスワードは毎回生成し、外部の DB や既存の接続先は使わない。生成する SQLite ファイルはローカルの一時ディレクトリに置く。試験が終了したらサーバー停止を確認する。結果ファイルは新規作成に限る。実験用の仮想環境と結果はリポジトリに含めない。

## 比較範囲

- `api.py` の `API.call` が共通の入口。1 接続を 1 クライアントが使用する。PR ごとの現在値と受付履歴を同一トランザクションで更新する。試作は JSON をテキスト列に保存する。PostgreSQL は対象行を `FOR UPDATE` でロックし、SQLite は WAL と `BEGIN IMMEDIATE` を使う。
- `decisions_test.py` は [試験表](../../docs/dev-loop/verification.md) の 01〜03 を検証する。実測時に API から返った受付 ID を回答時に明示し、出典なし、別項目、条件変更前の実測も試す。旧版の 30 通りの論点を型付き入力で再構成した。PR 単体・Issue 連携 PR・関連 Issue は経路ラベルで、実際の GitHub イベントの解決は行わない。
- `scenarios.py` は 04〜08・10 の代表例を試す。承認と整合性は合成した判定を入力し、投稿の成否とは別に試験する。担当・投稿の競合は別々の接続を開いて同期し、取得・引き継ぎ、解放と必須依頼、解放と投稿確保を競合させる。競合の勝者は固定しない。順序を固定した対照も試す。
- `compare.py` は送信開始の記録中、確定後、模擬受理後、読み戻し時に専用の子プロセスだけを終了する。再接続し、未確定の再送を拒否し、照合できた投稿 ID のみ確定する。09 ではバックアップ時点から試行が 2 件進んだ状況を作る。SQLite backup、PostgreSQL の論理ダンプと別 DB への復元を実行し、復元先全体を外部照合まで手動で保留する。保留が再接続後も残ることを確認する。
- `lab.py` は Windows の一時クラスタを扱う。復元時の隔離を解除する運用、別 PC、GitHub API、実モデルの評価、チャットの本人確認、実マージ、Hasura は対象外。実データを入れない。

## 条件の変更と再送

- 受付 ID は呼び出し時に指定したキーで、初回と同一内容の再送に `receipt_id` として返す。現在の状態は後続の操作を含む。失敗した実測を再送しても、後から届いた成功の ID には変わらない。
- 試験開始前の応答から対象版 `revision` とその時点の `version` を控え、結果と一緒に渡す。実測の登録時と回答時に、対象版の一致と項目ごとの有効期間を照合する。版が不明な結果や、条件変更前に測って変更後に届いた結果は採用しない。
- `sync` は PR 全体の対象版を置き換える。HEAD・base・共通祖先・条件版のどれかが変わると、有効な依頼の必須試験を再確認する。個々の依頼の `change` は該当項目だけを再確認する。過去の実測元は保持し、現在の未回答は `pending` で確認する。
- この試作の正式投稿は PR 内で依頼ごとに 1 件。確定後も、操作 ID を替えた同じ依頼の再送は拒否し、内容が違えば競合として扱う。新しい審査には別の依頼 ID を使う。

## 試作で扱わない境界

呼び出し元の権限、実装セッション、ユーザーの判断と GitHub の照会結果は試験が与える。通信の認証、差分取得、通常コメントの選別、実際のマージ可否は確認していない。依頼・審査・投稿を個別に検証する範囲で、実際の投稿が確認されるまで審査の効力を与えない一連の処理は後続で結合して試す。復元後は保留を検証した時点で終了する。再認証や保留解除をこの結果から判断しない。

投稿確保から送信開始までに対象版が変わると、試作は送信を保留し、再予約・担当解放・審査も止める。未送信を確認して古い予約を取り消す手順は段階 3 で検証する。

## 結果の読み方

- `groups` は合格したケース群。失敗時は例外で停止する。初回計測の 49 群に実測の再送と条件変更の試験を 1 群追加した。段階 2〜4 の完了は別に確認する。
- `inputs_sha256` と `outputs_sha256` は `Run.invoke` の逐次照合部分に限った入力・結果の一致を検査する。競合の勝者や DB 固有の時間は含めない。`requests` はこの部分の読み取り・更新・拒否を含む経過時間。接続の作成は除く。
- `concurrent_pairs` は 2 操作のうち遅い方の時間。別に `locks` では、PR 1 の書き込みを意図的に保持し、同じ PR・別 PR を別接続から更新する。待ち時間設定は両方 150 ms。待たされた場合は解放後に再試行する。
- `backup_restore_ms` は退避と別の DB への復元の合計。SQLite は組み込み API、PostgreSQL は外部ツール 3 個の起動も含む。容量はバックアップ形式が異なる。小さな合成データでの時間・容量から本番の処理性能を推定しない。
