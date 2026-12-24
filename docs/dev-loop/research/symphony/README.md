# OpenAI Symphony で学ぶ、作業を再開する前の確認

[Dev Loop の計画](../../README.md) · [実行の仕組み](execution.md) · [会話と作業場所](sessions.md) · [Paperclip との比較と SQL 試験](../execution-comparison.md)

**採りたいのは、作業を開始する直前に、その作業がまだ必要か確かめる手順。** Symphony の予約を複数 PC の担当管理に転用すると、別のプロセスが同じ作業を始められる。Dev Loop（DL）では、この再確認と DB 上の担当権の検査を組み合わせる。

2026-12-24 に [openai/symphony の `be10a1b`](https://github.com/openai/symphony/tree/be10a1b79df723d6d7612b5651c8522704dafb2e) を確認した。上流は[信頼できる環境向けの試験版](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/README.md#L8-L30)と説明している。言語に依存しない仕様、同梱の Elixir 実装、特定の運用例を分けて読む。

## 実装前の読みどころ

| 知りたいこと | 手掛かり | DL での使い方 |
| --- | --- | --- |
| どこまでが約束された動作か | [仕様の責務](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/SPEC.md#L38-L84)・[再起動後の復元範囲](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/SPEC.md#L1690-L1705) | プロセス内の進捗、永続記録、GitHub の現況を区別する |
| どんな構成で実行するか | [Elixir、Phoenix LiveView、Req、YAML、Solid](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/mix.exs#L66-L87)・[配分から停止まで](execution.md) | API の条件確認と、CLI のモデル起動を分ける。常駐の巡回は初版の前提にしない |
| 誰が調べ、どの会話を引き継ぐか | [起動、継続、作業場所と権限](sessions.md) | 実装の計画と証拠を再利用する。審査は毎回独立した文脈で行う |
| そのまま GitHub PR を処理できるか | [GitHub Issues 用の仕様](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/README.md#L251-L263)と[変換処理](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/lib/symphony_elixir/github/client.ex#L182-L204) | 同じ一覧に現れる PR は配分対象外。DL ではリポジトリ ID と PR 番号で対象を特定する |

## 1 件の照会を最後まで追う

例として、実行中の GitHub Issue 42 を再確認する。GitHub の一覧には PR も現れるが、この例は通常の Issue を扱う。次の分岐は [ID 指定の取得](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/lib/symphony_elixir/github/client.ex#L136-L167)と[実行中の照合](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/lib/symphony_elixir/orchestrator.ex#L310-L333)を組み合わせたもの。

```mermaid
flowchart TD
    A["実行中の Issue 42 を照会"] --> B{"要求は成功したか"}
    B -->|通信などで失敗| C["この照合では実行を維持"]
    B -->|成功| D{"42 は結果にあるか"}
    D -->|なし| E["実行を止め、作業場所は残す"]
    D -->|あり| F{"終端の状態か"}
    F -->|はい| G["ワーカーの停止を確認して片付け"]
    F -->|いいえ| H{"引き続き対象か"}
    H -->|はい| I["最新状態を保持して続行"]
    H -->|いいえ| E
```

- **照会成功でも不在**　[GitHub アダプターの試験](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/test/symphony_elixir/github_adapter_test.exs#L200-L239)では、ID 指定の 404 を結果から除く。[照合側](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/lib/symphony_elixir/orchestrator.ex#L478-L497)は要求した集合との差を取り、[実行を止めて作業場所を保持する](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/test/symphony_elixir/core_test.exs#L685-L756)。この情報だけで、削除と閲覧不可のどちらかは決められない。
- **終端を確認**　[終了・担当外・非稼働を別扱いにする分岐](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/lib/symphony_elixir/orchestrator.ex#L421-L440)がある。取得に失敗しただけで完了扱いにはしない。停滞を理由にした停止はこの照合より先に走る。
- **DL の判断**　PR を取得できなければ、外部への投稿と新規取得を保留し、対象・最後に確認した版・再照会先を表示する。GitHub で見えないことを、担当解放・マージ成立・作業場所の削除の根拠にしない。

## 過去の変更が示す設計上の注意

| 上流で確認した経緯 | 現在のコードで確かめたこと | DL に持ち帰る案 |
| --- | --- | --- |
| [再試行で予約が残る修正](https://github.com/openai/symphony/commit/0517275cf8a4a01a3f843419d4512c41efb8a27b) | 再試行の照会で対象があり、起動直前に消える場合がある。[最後の照合](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/lib/symphony_elixir/orchestrator.ex#L1181-L1205)で不在なら予約を外し、通信エラーなら再試行を登録。[二度目で消える試験](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/test/symphony_elixir/core_test.exs#L956-L1003)がある | 起動前の再検査は残す。起動中止の記録と実装担当の解放を別操作にする |
| [作業場所の取り違えを防いだ修正](https://github.com/openai/symphony/commit/7cf29df6101706b4348f9194074dc991d51f4fb5) | [ワーカー停止後の片付け](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/test/symphony_elixir/core_test.exs#L541-L617)と[実行時に記録したパスの選択](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/test/symphony_elixir/core_test.exs#L618-L684)を検証する | 作業開始時の対応関係と現在の実体を照合する。設定の再読込後に再計算したパスだけで操作しない |
| [Symphony PR 84](https://github.com/openai/symphony/pull/84) でスレッドのリンクや Linear コメントからの再開を追加し、[同 PR 85](https://github.com/openai/symphony/pull/85) で取り消した | 現在の [App Server 呼び出し](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/lib/symphony_elixir/codex/app_server.ex#L313-L354)ではスレッド開始とターン開始を分ける。当時の機能を前提にできない | PR の説明だけで機能の有無を決めない。対象版での起動処理とテストまで確認する |

取り消しの技術的な理由や、会話再開と新規起動の品質差は、この履歴からは判断できない。上記はソース、試験の期待値、公開履歴の照合結果。Elixir のビルド、実トラッカー、SSH や Codex の起動は今回行っていない。
