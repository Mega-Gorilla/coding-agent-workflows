# リポジトリ、Issue、PR、実行をどう関連付けるか

[DB 設計の 5 原則](../storage.md#db-設計の-5-原則) · [関係図と制約](../design/database.md#関係図) · [段階別の試験](../design/testing/records.md#関連付けと開発知識の試験)

**一つの Issue を二つの PR に分けるとき、設計の理由は共有できる。承認は両方の PR で個別に必要になる。** この区別を、共通の PostgreSQL でどこまで表現できるかを調べた。DB を分割した場合の速度や費用は測っていない。

## 他プロジェクトから採る考え方

| 参照した実装 | 確認した点 | Dev Loop への適用 |
| --- | --- | --- |
| [Gitea の Issue](https://github.com/go-gitea/gitea/blob/63ddd016de4a3c271ea28f26a2213526a15e529d/models/issues/issue.go#L57-L85) | 内部 ID と、リポジトリ内で使う番号を分ける | 表示名や番号だけで別のリポジトリを検索しない |
| [Vibe Kanban の移行 SQL](https://github.com/BloopAI/vibe-kanban/blob/09576b3e6589abe3ee11d090fc1abd506bc39272/crates/remote/migrations/20260316000000_pull_request_issues.sql#L1-L28) | PR と Issue の対応を中間テーブルに移す | 一方を複数に分けても元の調査を残す。初版の正式な対応は同じリポジトリ内に限る |
| [GitLab の MR と Issue の関係](https://github.com/gitlabhq/gitlabhq/blob/d7b9a6176ab4e279465ba3ee09922cde2b74de47/app/models/merge_request_issue.rb#L3-L23) | 閉じる対象・言及・関連を区別する | 関係に役割を持たせる。要件と参考を分け、クローズの可否は別に確認する |
| [Paperclip の実行イベント](https://github.com/paperclipai/paperclip/blob/9b62b0f7d05e899803211d02efa45175b66363d5/packages/db/src/schema/heartbeat_run_events.ts#L27-L54) | 実行 ID と実行内の順序を組にする | 実行中の出力順と、PR に対する判断の受付順を区別する |
| [roborev の CI 履歴](https://github.com/kenn-io/roborev/blob/afdb9fb67e0dbf7a9709e23007b9bfc5b3451fa6/internal/storage/ci_panel_history.go#L49-L53) | `retired_at IS NULL` の行だけ、対象リポジトリ・PR 番号・HEAD SHA の組を一意にする | 審査には版を含める。担当の排他は push 後も維持するため SHA を含めない |

## PostgreSQL での予備試験

Windows 11、PostgreSQL 17.12、Python 3.13.5、psycopg 3.3.11。[比較用の隔離環境](../../../tests/dev-loop-db/lab.py)で一時テーブルを作り、単一接続で順に実行した。合成したリポジトリ A・B に Issue 計 4 件、PR 計 4 件を用意した。送信元は別の仮 ID で表した。以下の番号は試験専用で、実在の Issue や PR の関係を示さない。

- A の Issue 98 を A の PR 113・114 の要件に、A の Issue 81 を PR 114 の参考にする。A の Issue 108 と PR 115 は未連携にする。
- B の Issue 98 を B の PR 114 の要件にする。A の PR 114 の審査 1・版 3 にだけ承認を登録する。
- A の PR 114 に作業中の担当を置く。別の PR から同じ送信元ブランチを指定し、同名の別フォークを使う場合や、解放後に元の組を取り直す場合と比較する。

| 観点 | 期待した結果 | 一致 |
| --- | --- | ---: |
| 番号 | A・B の同番号の PR と Issue をそれぞれ識別。同一リポジトリでの PR 番号重複は拒否 | 3/3 |
| 対応 | 両方向の複数対応、Issue だけ、PR だけを取得。重複と別リポジトリへの対応は拒否 | 6/6 |
| 審査 | 別 PR や未登録版を指す承認は拒否。要件だけを検索すると参考の Issue から承認は出ない | 3/3 |
| 担当 | 同一 PR の二重取得と、異なるマージ先でも同じ送信元ブランチの二重取得は拒否。別の送信元の同名ブランチと解放後の取得は許可 | 4/4 |

**全 16 項目が初回・再実行とも期待と一致。** 内訳は検索 7 件、制約で拒否 7 件（一意性 4 件、外部キー 3 件）、登録成功 2 件。参考の除外は検索条件で確認した。外部キーが保証するのは登録済みの組との対応までで、古い版の失効や本人の許可は判定しない。

実行ごとの保存、開発知識の訂正・権限失効、同時更新、GitHub との照合はこの試験に含めていない。送信元の仮 ID も実在確認を省いた。段階 2・3 の API 試験と実機での引き継ぎを別に行う。[詳細ログの保存比較](log-storage.md)と今回の 16 項目は目的が異なる。
