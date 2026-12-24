# API の入力と出力

[技術設計](architecture.md) · [記録と版](database.md) · [操作の順序](workflows.md)

設計案。例は合成値で、リリース済みの URL ではない。例示する短い ID は実際には API が発行または確認した識別子を使う。

更新 JSON は [共有スキーマ](technology.md#採用範囲とライブラリ候補)で検査する。本文では型変換・既定値の補完・余分なキーの除去を無効にし、未知の項目を拒否する。例えば世代に文字列 `"0"` や `false` が届いたら、数値の 0 として扱わず更新前に止める。URL のパラメーターの解析とは分ける。型が正しくても、本文に書かれた役割や担当名は認証の根拠にならない。

## 最初に表示するもの

`GET /v1/repos/123/pulls/42/status` は読み取り専用。問題が複数なら出典と解除条件をそれぞれ返す。API は許される操作を示す。どの案を選ぶかは実装担当と本人が決める。

```json
{
  "target": {"repo_id": 123, "pr": 42, "target_epoch": 12},
  "owner": {"state": "waiting_user", "generation": 7},
  "blockers": [
    {"code": "declined", "item": "B/V2", "source": "d7", "until": "explicit_answer"},
    {"code": "post_unknown", "post_id": "p4", "until": "single_verified_match"}
  ],
  "allowed": ["inspect", "request_user_decision", "reconcile_post"],
  "blocked": ["start_review", "resend", "release", "merge"]
}
```

実際の表示には対象の完全な SHA、base、最後の照合時刻と権限内の参照先を加える。通信断では最後の情報と未確認を区別する。GET は正式な照合結果を書き換えず、更新には明示操作を使う。

## 操作一覧

以下は上記の `/v1/repos/{repo_id}/pulls/{pr}` 配下の相対パス。更新は POST。実装段階 2 は隔離した試験用の主体・対象を使う。段階 3 の担当取得を組み合わせるまでは通常利用に公開しない。

| 段階 | パス | 入力の要点 → 成功時 |
| --- | --- | --- |
| 2 | `/targets/sync` | Git・GitHub の現況と条件の根拠 → 同一なら版を維持、変更なら新しい対象版と影響 |
| 2 | `/requests` | 種類・項目・必須区分・訂正元 → 依頼 ID と項目版。新規なら未回答 |
| 2 | `/measurements/start`、`/measurements/{id}/result` | 対象項目・手順 → 開始時の版を固定。結果・証拠 → 出典として参照可能な受付 ID |
| 2 | `/answers` | 依頼・項目・回答種別・出典・訂正元 → 当該項目だけを再判定 |
| 2 | `/reviews/start`、`/reviews/{id}/result` | 種別・対象版・参照受付を固定 → 審査 ID。割り当てた審査の結果・根拠 → 投稿照合待ち |
| 2 | `/reviews/{id}/launch`、`/reviews/{id}/interrupt` | 起動前に CLI の起動処理だけが一度限りの許可を取得。未取得の取消し、または起動失敗・終了の証拠 → [判定を伴わない中断](workflows.md#審査と投稿を分ける) |
| 2B | `/reports` | 資料 ID と参照する審査・試験・判断 → 対象版と有効性。実証前は合成データだけで確認 |
| 2 | `GET /receipts/{id}`、`GET /receipts?command_id=…` | 読み取り権限と対象を確認 → 受付時の結果。現在も有効かは status と区別 |
| 3 | `/assignments/claim`、`/assignments/release` | 観測した世代と現況・引き継ぎ確認 → 新しい世代。失敗時は現担当を維持 |
| 3 | `/posts/reserve`、`/posts/{id}/send`、`/posts/{id}/reconcile`、`/posts/{id}/cancel` | 論理依頼・版・許可済みの公開本文を固定して予約。保存した本文の照合・送信開始の確定 → 外部送信。読み戻し → 確定か保留。取消しは未送信を証明できた予約のみ |

## 依頼 B に A の実測を使う例

1. A/V1 の開始時に API が `target_epoch=12`、項目版、手順と開始順を固定する。結果登録後の受付が `m41`。B に同じ項目があってもこの時点では未回答。
2. 本人の指定チャットで B/V1 に使う意思を確認する。許可された経路で `decision_ref` と対応付け、`POST /answers` に次を渡す。

```json
{
  "command_id": "cmd51",
  "restore_id": "R1",
  "generation": 7,
  "target_epoch": 12,
  "request_id": "B",
  "item_id": "V1",
  "item_epoch": 1,
  "kind": "test",
  "answer": "accept_measurement",
  "measurement_receipt": "m41",
  "decision_ref": "d8"
}
```

3. サーバーが本人確認、同じ対象、測定開始時の版・項目・条件・手順、結果、B の有効性を検査する。`decision_ref` は照合用の参照。文字列だけで権限を付与しない。成功例は次のとおり。

```json
{"receipt_id":"a52","applied_to":"B/V1","measurement_receipt":"m41","duplicate":false}
```

B/V2 の辞退は残る。旧実測、別項目、実測元なし、取り下げ済みの依頼は回答として受け付けない。過去の失敗や辞退を別の成功で消さない。辞退の解除には同じ依頼・項目・種類に対する本人の明示的な再回答か、その依頼を特定した取り下げが必要。訂正は対象の受付 ID を指定する。

## 再送と競合

- `command_id` は呼出側が初回に一度だけ発行し、通信再試行でも保持する。受理時の `receipt_id` はサーバーから得る。同一 PR・同一主体・同一操作・同じ内容なら、現時点の参照権限を確認して元の受付を `duplicate=true` で返す。新しい開始や送信を許可しない。失効したセッションには更新結果を開示しない。
- 受付の照合値には対象、版、操作、担当世代、意味を持つ入力を含める。認証トークン・通信時刻を含めない。同じキーで内容が変われば 409。受付済みの論理投稿を別のキーで重ねることも禁止する。
- 応答を失って受付 ID が不明なら対象 PR と同じ `command_id` で受付を照会する。見つからなくても、送信済みか不明な投稿を新規 ID で送り直さない。DB の操作が完了したかと、GitHub が受理したかは別に表示する。外部送信の成否を HTTP エラーだけで決めない。

| 応答案 | 意味 | 次の行動 |
| --- | --- | --- |
| 200 / 201 | 再照会・再送 / 新規受付の確定 | 返った受付 ID で事実を参照 |
| 202 `post_unknown` | 試行は記録済み、外部の成否不明 | 送信せず読み戻す |
| 401 / 403 | 未認証 / 現在の操作権限なし | 認証・割り当てを確認 |
| 409 `stale_source` / `stale_owner` | 実測の版違い / 担当世代違い | 現状を読み直し、必要な再試験または正規の取得へ |
| 409 `conflict` / `busy` | 同 ID で別内容 / 競合する処理が存在 | 元の受付や保留理由を調べる |
| 422 `missing_source` | 必須の出典がない | 対象を明示して回答。推定で補わない |
| 503 `unavailable` | 共有状態や外部の現況を確認できない | 正式更新を止め、回復後に再照会 |

認証した実装担当、審査専用の呼び出し、運用者の復元処理は[許す操作を分ける](security.md)。API にクライアント指定の SQL、任意の GitHub 送信先、ロール名による権限昇格、実証用のマージ経路を設けない。
