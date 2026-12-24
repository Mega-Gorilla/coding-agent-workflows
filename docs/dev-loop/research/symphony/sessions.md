# エージェントはどこから続きを始めるか

[調査の入口](README.md) · [担当の管理と再試行](execution.md)

**Elixir 参照実装では、同じワーカーの次のターンは同じ会話、次のワーカーは新しい会話になる。** 同じ Issue のファイルが残っていても、前回の会話や承認を復元したとは判断できない。

## 起動から次のターンまで

[仕様](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/SPEC.md#L985-L1011)はスレッドの作成と再開の両方を許し、ワーカー内の続きは同じスレッドで処理するよう定める。下図は参照実装で 2 ターン続いた後も対象に残り、再配分された例。説明用に上限を 2 とした。[実装の既定値](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/lib/symphony_elixir/config/schema.ex#L151-L155)は 20。

```mermaid
sequenceDiagram
    participant O as Orchestrator
    participant W as AgentRunner
    participant C as Codex app-server
    participant T as トラッカー
    O->>W: Issue を渡して起動
    W->>W: 作業場を作成または再利用
    W->>C: 作業場で起動し初期化
    W->>C: thread/start
    C-->>W: スレッド A
    W->>C: turn/start で依頼文全体を送信
    C-->>W: ターン 1 正常終了
    W->>T: ID で再取得
    T-->>W: 引き続き対象
    W->>C: スレッド A へ続行の指示
    C-->>W: ターン 2 正常終了
    W->>T: ID で再取得
    T-->>W: 引き続き対象
    W->>C: 上限到達で接続を終了
    W-->>O: ワーカーが正常終了
    O->>T: 約 1 秒後に再確認
    O->>W: 対象と空き枠を確認し別のワーカーを起動
    W->>C: 再度起動し thread/start
    C-->>W: スレッド B
    W->>C: 今回の依頼文全体を送信
```

| 境目 | 参照実装が渡すもの | 読み違えやすい点 |
| --- | --- | --- |
| 最初のターン | 作業場を起点に [`bash -lc` から設定したコマンドを実行](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/lib/symphony_elixir/codex/app_server.ex#L192-L228)。[初期化](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/lib/symphony_elixir/codex/app_server.ex#L275-L297)後、[`thread/start` で作業場・承認方針・ツールを登録し、`turn/start` で本文を渡す](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/lib/symphony_elixir/codex/app_server.ex#L307-L365) | [Solid で本文を展開](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/lib/symphony_elixir/prompt_builder.ex#L8-L25)する際に `issue` と `attempt` を使い、未定義の変数やフィルターを検査する。Issue 本文の正しさや操作権限までは検査しない |
| 同じワーカー内 | [正常終了のたびに状態・配分条件を照合](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/lib/symphony_elixir/agent_runner.ex#L113-L169)。対象で上限未満なら同じスレッドに短い続行指示を送る | 更新後の Issue 本文全体は再送しない。[監視用の `session_id`](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/lib/symphony_elixir/codex/app_server.ex#L94-L108) はスレッド ID とターン ID の組なので、同じ会話でもターンごとに変わる |
| 上限到達や失敗の後 | [接続を閉じ、次のワーカーで新しいセッションを開始](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/lib/symphony_elixir/agent_runner.ex#L88-L110)。[開始処理](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/lib/symphony_elixir/codex/app_server.ex#L307-L335)は毎回 `thread/start` を使う | `max_turns` は 1 ワーカーの上限。[`attempt`](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/SPEC.md#L1341-L1350) は初回は空、以後は継続や失敗時の番号であり、値だけでは理由を判別できない |
| サービス再起動 | [対象を再取得して新しく配分](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/SPEC.md#L1690-L1704)。同じ場所に残る作業ファイルは利用できる | 前回の試行番号、タイマー、入力待ちや会話の復元を前提にできない |

[模擬 app-server を使うテスト](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/test/symphony_elixir/core_test.exs#L1871-L1905)では、状態取得が 2 回、プロセス起動と `thread/start` が各 1 回、`turn/start` が 2 回。2 回目の本文に最初の依頼文を再掲しないことも確認する。[上限で終了するテスト](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/test/symphony_elixir/core_test.exs#L1989-L2003)と併せて読むと、会話の続きと[再配分](execution.md)を区別できる。

## 作業場に残るもの

[仕様](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/SPEC.md#L888-L926)では Git の初期化方法を運用側に委ねている。同梱例は [`after_create` で clone](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/WORKFLOW.md#L20-L29)する。フックを指定しない場合は[空のディレクトリから開始するテスト](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/test/symphony_elixir/workspace_and_config_test.exs#L356-L376)がある。

| 場面 | ローカルでの処理 | 続きへの影響 |
| --- | --- | --- |
| 作成 | [表示用識別子をファイル名に変換](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/lib/symphony_elixir/workspace.ex#L265-L287)し、変換した場合は短いハッシュも付ける。[実パスがルートそのもの、または範囲外なら拒否](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/lib/symphony_elixir/workspace.ex#L483-L505)する | 新規作成時だけ `after_create` を実行する。[初期化失敗後に再作成するテスト](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/test/symphony_elixir/workspace_and_config_test.exs#L303-L329)がある |
| 再利用 | [既存ディレクトリを使う](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/lib/symphony_elixir/workspace.ex#L15-L51)。[毎試行の前後](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/lib/symphony_elixir/agent_runner.ex#L38-L55)に `before_run` と `after_run` を呼ぶ。前者の失敗で試行を中止する | [再利用テスト](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/test/symphony_elixir/workspace_and_config_test.exs#L112-L142)では変更済みファイル、一時ファイル、ビルド結果が残る。新規スレッドでも古い変更を読み得る |
| 終了・削除 | [正常終了だけなら保存](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/SPEC.md#L1163-L1177)。[終端に移った時は削除、対象外になっただけなら保存](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/lib/symphony_elixir/orchestrator.ex#L421-L441)する | `after_run` と `before_remove` の失敗は処理を止めない。[削除前フックが失敗しても削除するテスト](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/test/symphony_elixir/workspace_and_config_test.exs#L903-L923)がある。未共有作業の保全をこのフックだけに任せられない |

## トラッカーのツールと外部情報をどこまで信頼するか

```mermaid
flowchart LR
    I["Issue 本文・PR コメント・リポジトリ"] -->|判断材料| C["Codex"]
    C -->|ツール名と引数| H["Symphony ホスト<br/>選択したアダプター"]
    K["ホスト側の認証情報"] --> H
    H -->|参照・更新| T["Linear や GitHub"]
    T -->|応答| H
    H -->|ツール結果| C
```

- **秘密情報と操作権限**　[アダプターと設定はセッション開始時に固定](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/lib/symphony_elixir/tracker.ex#L43-L74)し、[宣言された秘密の環境変数は子プロセスから除く](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/lib/symphony_elixir/codex/app_server.ex#L221-L252)。[設定変更後も元のツールを使うテスト](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/test/symphony_elixir/dynamic_tool_test.exs#L46-L75)と[子に値を渡さないテスト](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/test/symphony_elixir/app_server_test.exs#L1473-L1493)がある。一方でホストは [`item/tool/call` の引数で実際にツールを呼ぶ](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/lib/symphony_elixir/codex/app_server.ex#L587-L619)。
- **候補の範囲と操作の範囲**　[Linear のプロジェクト指定](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/README.md#L226-L235)や [GitHub のリポジトリ指定](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/README.md#L253-L263)は取得対象を絞る。ツールが操作できる範囲は認証情報の権限に依存する。[`github_api` の引数検査](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/lib/symphony_elixir/github/agent_tool.ex#L57-L103)を通ると、[コメント投稿のテスト](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/test/symphony_elixir/github_adapter_test.exs#L241-L265)のように書き込みを要求できる。
- **設定と外部の文章**　[仕様](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/SPEC.md#L1760-L1794)ではシェルを実行するフックを信頼済み設定として扱う一方、Issue、リポジトリの内容、ツール引数を無条件に信頼しないよう勧めている。[既定の拒否設定](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/lib/symphony_elixir/config/schema.ex#L180-L194)に対し、[同梱例](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/WORKFLOW.md#L33-L39)は `never` とネットワーク許可を明示し、[実装は `never` で特定の要求への自動承認を有効にする](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/lib/symphony_elixir/codex/app_server.ex#L39-L62)。この設定を DL の本人承認には使えない。

## Research と Plan はどう進むか

[同梱の Linear 用手順](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/WORKFLOW.md#L79-L88)では、調査と計画を一つの Issue の作業としてエージェントに依頼する。仕様に Research 専用の検索ジョブや Plan 専用の別エージェントを起動する段階はない。ネットワークが許可されていても Web 検索の実施や出典の確認までは分からない。

1. **計画と再現**　[継続して編集するコメント（Workpad）を 1 件選び](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/WORKFLOW.md#L140-L164)、計画、受け入れ条件、検証項目を書き、計画を自分で見直す。コードを変える前に再現結果を記録する。
2. **実装と見直し**　[ブランチ・HEAD と Workpad を確認](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/WORKFLOW.md#L199-L217)し、試験や変更の後に更新する。[PR の通常コメント・行ごとの指摘・レビュー](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/WORKFLOW.md#L171-L185)を調べ、対応や反論を計画に反映する。
3. **引き渡しと差し戻し**　[Human Review に移す前の確認](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/WORKFLOW.md#L230-L242)を経て人の判断を待つ。[Rework の指示](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/WORKFLOW.md#L253-L263)は既存 PR を閉じ、Workpad を削除し、新しいブランチと計画でやり直す。コメント 1 件に判断の履歴が残り続けるとは限らない。

**DL への提案**　再現結果、参照元、計画、検証を対応付け、再開時に現物と見比べる方法を取り入れる。外部の文章は判断材料として扱い、[担当と操作権限](../../skills.md#どこまで進めるか)を毎回確認する。計画の自己点検に加え独立審査を維持し、[判断と訂正の記録](../../records.md#保存する事実と操作のたびに調べる事実)は差し戻し後も残す。公開先には端末名や作業場の絶対パスを載せない。

**未検証**　仕様、参照実装、同梱の指示とテストを読んだ。実際の Codex の会話内容、外部検索や API の実行結果、SSH 先のファイル保持、モデルが手順を守る割合は確認していない。
