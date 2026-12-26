# Windows での開発言語比較と SQL の検証

[採用理由と調査の範囲](../research.md#開発言語の比較) · [DB の選定結果](../verification.md#保存方式の選定結果) · [製品で確認する条件](../design/testing.md)

## 同じ SQL を HTTP で呼ぶ試験

Windows x64 の同一 PC に PostgreSQL 17.12 と各 API を 1 つずつ起動した。Python 3.13.5（FastAPI 0.168.4、psycopg 3.3.11）、Node.js 22.17.0（TypeScript 5.9.3 を事前コンパイル、Fastify 5.12.10、pg 8.23.1）、Go 1.27.5（Huma 2.41.0、pgx 5.13.0）を比較した。DB ドライバーの既定動作も含む値で、[#113 の Python 直接呼び出し](../verification.md#保存方式の選定結果)とは別の試験。

- 1,000 PR に各 1 件または 1,000 件の受付を準備。担当取得では PR 行をロックし、PR と操作 ID をキーに受付を検索。新規なら担当・世代の更新と受付の追加を同時に確定する。現在値の照会は履歴を走査しない。
- 接続プール上限 4、HTTP/1.1 接続を再利用し、同じクライアントから 16 並列で要求。実行順を入れ替えて 3 回測定。計 60,480 件で HTTP エラーと確認対象の応答不一致は 0 件。各欄は **毎秒の処理件数 / 応答時間 p95（ミリ秒）** の各回の中央値。

| 受付件数 | 操作 | 1 回の件数 | Python | Node.js＋TS | Go |
| --- | --- | ---: | ---: | ---: | ---: |
| 1,000 | 複数 PR へ再送 | 1,280 | 686 / 28.7 | 1,555 / 14.5 | 4,263 / 5.2 |
| 100 万 | 複数 PR へ再送 | 1,280 | 713 / 26.9 | 1,254 / 17.8 | 4,117 / 5.3 |
| 100 万 | 現在の担当・世代を照会 | 1,920 | 979 / 20.1 | 2,811 / 8.1 | 5,805 / 3.6 |
| 100 万 | 1 PR の同一操作に再送を集中 | 640 | 651 / 27.2 | 1,068 / 18.3 | 2,075 / 9.1 |
| 100 万 | 照会 80% ＋ 新規取得 20% | 1,600 | 805 / 26.8 | 2,597 / 10.6 | 5,250 / 4.5 |

| 100 万件での観測 | Python | Node.js＋TS | Go |
| --- | ---: | ---: | ---: |
| 最初の照会後 → 混合試験終了 0.7 秒後の USS（MiB） | 46.50 → 51.32 | 36.75 → 56.62 | 3.95 → 13.34 |
| 別試験の 20 秒連続再送（件/秒） | 766 | 2,340 | 4,517 |
| 同じ連続再送の p95 / p99（ミリ秒） | 25.2 / 28.3 | 8.5 / 9.7 | 4.6 / 5.4 |

[USS](https://psutil.readthedocs.io/stable/#psutil.Process.memory_full_info) は API とその子プロセスに固有の物理メモリの合計の 3 回中央値。DB、負荷生成側、エディター、モデルは含めない。連続再送は別に各 1 回、16 並列で既存の受付を広く照合し、全件が再送扱いになった。新規書き込みはない。

Go はすべての負荷で速く、固有メモリが最小だった。Node.js の負荷後の USS は Python も上回った。いずれも短時間の合成負荷であり、長期常駐、複数 PC、全文検索、実際の審査の処理時間は分からない。API の応答やメモリが運用の制約になったら、[再比較の条件](../design/technology.md#最初に設計を確かめる経路)に従う。

## Node.js だけで API と CLI を動かす試験

Windows 1 台で Node.js 26.15.1、Fastify 5.12.10、TypeBox 0.34.52、pg 8.23.1 と一時 PostgreSQL 17.12 を使用。試作は ESM JavaScript で、API と CLI に `tsc --allowJs --checkJs --strict --noEmit` を適用した。上の TypeScript 版と実行環境が違うため、速度は比較しない。

| `node:test` の 5 組 | 観測結果 |
| --- | --- |
| 同じ PR の取得を独立した API 2 プロセスで競合 | 20 組すべてで成功 1・競合 1。受付計 20 件。各 PR の担当は成功側と一致 |
| CLI から A が取得、解放、B が取得 | 世代 1 → 2 → 3。A の担当中は B を拒否。B の取得後は A の古い解放を拒否 |
| API を再起動して再送 | 同じ要求は受付を再利用。同じ操作 ID で内容を変えると競合 |
| 受付の挿入時に DB 制約違反 | 担当・世代の更新も取り消し。次の正常な取得は成功 |
| 更新 JSON に真偽値・文字列・余分なキー・null・負数 | 型変換と余分なキーの除去を無効化し、5 例を拒否。状態は未取得のまま |

競合を防いだのは PostgreSQL の行ロック、世代照合、同一トランザクション内の受付である。本人・端末の認証は模擬。実機間の引き継ぎ、DB の復元、実 GitHub・実モデルは未検証。ここでは手元の試作結果を要約した。製品コードと計測用スクリプトはこの文書に含めず、段階 2・3 で製品の TypeScript 版を改めて試す。

## 追加検証

**条件が元に戻る場合と未送信の予約**

[PR #113 の再レビュー](https://github.com/Mega-Gorilla/coding-agent-workflows/pull/113#issuecomment-8003367996)と[前回の停止例](https://github.com/Mega-Gorilla/coding-agent-workflows/pull/113#issuecomment-8003166018)を受け、Windows の使い捨て PostgreSQL 17.12 で下記 SQL を実行した。製品 API の合格件数には含めない。

| 確認したいこと | 観測した結果 | 設計への提案 |
| --- | --- | --- |
| 同じ SHA で条件 A→B→A。最初の A を最後の A に使えるか | 時系列に沿う 6 組のうち 1→3 だけで、内容一致と版番号一致の判定が分かれた | 変更のたびに新しい版番号を採番し、元に戻っても新規依頼への流用を避ける。[本人の決定（A 案）](../design/database.md#版を元に戻したとき) |
| 予約状態と送信開始済みが各 1 件。条件が変わった | 取消しは p1 のみ。次の送信開始は 0 件。p2 は送信開始済みのまま | 送信開始前の確証がある予約だけ取り消す。開始済みは読み戻す |

```sql
BEGIN;
CREATE TEMP TABLE versions (
  epoch int PRIMARY KEY, conditions text NOT NULL
);
INSERT INTO versions VALUES (1,'A'),(2,'B'),(3,'A');
-- 同じ PR・同じ SHA・同一項目。実測時点と回答時点だけを変える。
WITH cases AS (
  SELECT m.epoch AS measured, r.epoch AS answered,
         m.conditions = r.conditions AS same_content,
         m.epoch = r.epoch AS same_epoch
  FROM versions m CROSS JOIN versions r
  WHERE m.epoch <= r.epoch
)
SELECT * FROM cases ORDER BY measured, answered;

CREATE TEMP TABLE posts (
  request_id text PRIMARY KEY, phase text NOT NULL
);
INSERT INTO posts VALUES ('p1','reserved'),('p2','sending');
-- 条件変更時は送信開始を記録する前のものだけ取り消す。
UPDATE posts SET phase='cancelled'
WHERE phase='reserved' RETURNING request_id;
UPDATE posts SET phase='sending'
WHERE phase='reserved' RETURNING request_id;
SELECT * FROM posts ORDER BY request_id;
ROLLBACK;
```

これは SQL の順序を固定した対照。競合する接続、実際の HTTP 送信、クラッシュ復帰はこの SQL では検証していない。予約取消しと送信開始の同時実行は段階 3 の課題。
