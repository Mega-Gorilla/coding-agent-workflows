# 誰が Issue を担当し、止まった後にどう再開するか

[調査の入口](README.md) · [会話と作業場の引き継ぎ](sessions.md)

**ワーカーが正常終了しても、Issue が完了したとは限らない。** Symphony は常駐し、トラッカーの最新状態に応じて次の実行を決める。二重起動を防ぐ予約は、同じスケジューラーが動いている間だけ有効。再起動後に何を続けられるかは、トラッカーと残ったファイルに依存する。

## 何が実行を決めるか

[仕様の役割分担](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/SPEC.md#L16-L42)では、対象の取得・配分はサービスが担い、コメントや状態変更は通常、エージェントがトラッカーのツールを通して行う。下図は Elixir 参照実装の通常経路。複数の Issue を並行して処理しても、配分の判断は 1 か所に集まる。

```mermaid
flowchart TB
    W["WORKFLOW.md<br/>設定と依頼文"] --> S["WorkflowStore<br/>有効な設定を保持"]
    S --> O["Orchestrator<br/>定期実行・終了通知・再試行を処理"]
    O -->|状態別に候補を取得<br/>ID 別に再照合| T["Tracker<br/>サービスごとのアダプター"]
    T -->|正規化した Issue| O
    O -->|1 件ずつ起動・監視| A["Task.Supervisor 配下の AgentRunner"]
    A -->|作業場で起動| C["Codex app-server"]
    C -->|進捗・ツール要求| A
    A -->|指定されたツールを実行| T
    A -->|進捗・終了| O
    O -->|稼働状況| D["ダッシュボード・任意の HTTP API"]
```

| 役割 | 参照実装で確認できること |
| --- | --- |
| 設定と表示 | [Elixir・OTP の起動処理](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/lib/symphony_elixir.ex#L15-L51)が設定、実行系、表示を監督する。[YAML と本文を分離](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/lib/symphony_elixir/workflow.ex#L63-L112)し、[再読込に失敗した場合](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/README.md#L203-L207)は直前の有効な設定を使う。HTTP を有効にすると Phoenix LiveView と JSON API で状況を確認できる |
| 対象の取得 | [Tracker](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/lib/symphony_elixir/tracker.ex#L13-L41)は Linear、GitHub Issues、GitLab、Jira、Asana などの取得方法を共通化する。[配分用 ID と表示用の識別子](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/lib/symphony_elixir/tracker/issue.ex#L1-L10)は別に持つ |
| 並行実行 | [GenServer が保持する状態](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/lib/symphony_elixir/orchestrator.ex#L1-L45)を更新し、[起動したタスク](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/lib/symphony_elixir/orchestrator.ex#L953-L991)のプロセスを監視する。[終了通知](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/lib/symphony_elixir/orchestrator.ex#L128-L147)は監視用の参照から元の Issue に対応付ける |
| エージェントとの接続 | [AgentRunner](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/lib/symphony_elixir/agent_runner.ex#L38-L82)が作業場を用意し、Codex のイベントを配分元に返す。実行先は[ローカルまたは SSH 接続先](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/lib/symphony_elixir/codex/app_server.ex#L192-L219)。[会話の継続条件](sessions.md)は配分とは別に決まる |

**GitHub での対象は Issue。** [GitHub アダプター](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/lib/symphony_elixir/github/client.ex#L182-L204)は設定したリポジトリ内の番号を ID にし、表示名に `GH-` を付ける。Issues API に PR が混ざっても配分対象から外す。[テスト](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/test/symphony_elixir/github_adapter_test.exs#L105-L138)もこの区別を確認する。Dev Loop（DL）が必要とする「リポジトリ ID と PR 番号ごとに実装担当は 1 組」という制約は別途必要になる。

## 定期確認と再試行で何を読み直すか

1. [毎回の照合](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/lib/symphony_elixir/orchestrator.ex#L256-L266)で実行中と入力待ちを先に調べる。設定検査や候補取得が失敗した回は新規配分を見送る。[実行中の状態取得に失敗した場合](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/lib/symphony_elixir/orchestrator.ex#L310-L333)は、すでに停滞で停止したものを除き実行を続ける。
2. [優先度、作成日時、識別子の順](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/SPEC.md#L754-L788)で候補を並べる。[状態と必須ラベルなどの条件](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/lib/symphony_elixir/orchestrator.ex#L853-L874)に加えて、[予約・実行・入力待ちと全体・状態別・実行先の空き枠](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/lib/symphony_elixir/orchestrator.ex#L816-L837)を確認する。[起動直前にも ID で再取得](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/lib/symphony_elixir/orchestrator.ex#L907-L938)し、対象外になったものを見送る。
3. 再試行は別のタイマーで起こす。[予約時に古いタイマーを取り消し、通知の識別子も照合](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/lib/symphony_elixir/orchestrator.ex#L1034-L1091)する。[古い通知を送るテスト](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/test/symphony_elixir/core_test.exs#L1152-L1179)では、新しい予定が残ることを期待している。

```mermaid
flowchart TD
    A["ワーカーの終了通知"] --> B{"入力・承認待ちを検出したか"}
    B -->|はい| C["予約を保持して blocked に記録"]
    B -->|いいえ| D{"終了理由"}
    D -->|正常| E["約 1 秒後に再確認"]
    D -->|異常| F["失敗回数に応じて待つ"]
    E --> G{"ID で再取得"}
    F --> G
    G -->|取得失敗| F
    G -->|終端| H["作業場を片付けて予約を解放"]
    G -->|対象外・該当なし| I["作業場を残して予約を解放"]
    G -->|対象| J{"実行枠はあるか"}
    J -->|なし| F
    J -->|あり| K["直前に再照合し、対象なら新しいワーカーへ"]
```

図は[通常の終了通知からの分岐](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/lib/symphony_elixir/orchestrator.ex#L208-L254)と[再試行時の取得](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/lib/symphony_elixir/orchestrator.ex#L1093-L1136)を示す。実行中の停止やサービス自体の再起動は次の表のように扱う。

| 観測したこと | 次の処理と限界 |
| --- | --- |
| 通常終了、入力待ちなし | `completed` に記録し、同じ ID に `attempt=1` の再確認を予約する。[テスト](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/test/symphony_elixir/core_test.exs#L1051-L1060)では両方が同時に存在する。`completed` から終端状態を推定できない |
| 初回から異常終了が続く | [仕様](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/SPEC.md#L790-L817)では初回 10 秒、次に 20 秒、40 秒と待ち、既定の上限は 5 分。[実装](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/lib/symphony_elixir/orchestrator.ex#L1232-L1243)は指数も 10 で打ち切る。[空き枠不足や直前の通信失敗](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/lib/symphony_elixir/orchestrator.ex#L1181-L1221)でも試行番号が進む |
| 実行中に必須ラベルを失った、または非稼働状態に移った | [タスクを止めて作業場を残す](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/lib/symphony_elixir/orchestrator.ex#L421-L441)。終端なら削除も試みる。[取得は成功したが ID が含まれない場合](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/lib/symphony_elixir/orchestrator.ex#L478-L496)も停止し、作業場を残す。通信失敗とは異なる |
| Codex の更新が途絶えた | [最後のイベント時刻か開始時刻から測る](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/lib/symphony_elixir/orchestrator.ex#L608-L655)。設定時間を超えると、入力待ちを検出した場合を除き、停止して再試行を予約する。判定は定期確認時に行う |
| 入力・承認待ちのまま終了した | 参照実装は [`blocked` と `claimed` を保持](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/lib/symphony_elixir/orchestrator.ex#L757-L779)し、再試行を登録しない。[正常終了でも保留するテスト](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/test/symphony_elixir/orchestrator_status_test.exs#L1158-L1170)がある。対象から外れた場合や終端では[保留を解除する](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/lib/symphony_elixir/orchestrator.ex#L456-L473) |

**再試行の予定だけでは待機を保証できない。** [仕様の予約モデル](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/SPEC.md#L640-L660)では再試行待ちも予約中とみなす。一方、参照実装の停滞時は[停止で予約を外し](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/lib/symphony_elixir/orchestrator.ex#L554-L575)、[再試行の予定だけを書き込む](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/lib/symphony_elixir/orchestrator.ex#L1058-L1073)。通常の候補判定は `retry_attempts` を直接見ない。[停滞テスト](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/test/symphony_elixir/orchestrator_status_test.exs#L929-L972)の Issue には必須の `title` がないため、配分可能な Issue が期限前に再び選ばれるかはこのテストからは分からない。

## 再起動の例と DL への提案

承認を待つ Issue が `In Progress` のままサービスを再起動したとする。[仕様の復旧手順](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/SPEC.md#L1690-L1704)は、終端の作業場を片付け、最新の候補を取得して配分し直す。[参照実装の入力待ち](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/README.md#L33-L36)もメモリ上にしかない。元のタイマーや会話、承認待ちの理由は復元されず、この Issue は再び候補になり得る。

[同じ監督ツリー内](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/lib/symphony_elixir/agent_runtime_supervisor.ex#L15-L33)では Orchestrator と Task.Supervisor を一緒に再起動する。[再起動テスト](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/test/symphony_elixir/core_test.exs#L397-L472)は起動前フックで待つ間に Orchestrator を停止し、旧タスクの終了と新タスクの起動を調べる。別 PC との排他や、停止直前の外部投稿が一度だけ反映されたことまでは示さない。

- **取り入れる候補**　配分と実行を分け、開始直前と再試行時に対象を読み直す。古い通知で新しい予定を消さない。通常終了、入力待ち、取得不能、対象外を別々に記録する。
- **DL で維持する条件**　[担当交代の手順](../../records.md#担当交代の順序)に従い、PostgreSQL に残した担当世代・必須依頼と現 PC の状況を確認する。応答がないだけで他の PC に渡さない。[送信結果が不明な操作](../../records.md#投稿が中断した後)は再送せず GitHub で照合する。
- **未検証**　固定版のコードとテストを読んだ。実際の再起動、配分可能な Issue での停滞時の待ち時間、複数 PC の競合、外部投稿途中の切断は実測していない。
