# Claude–Codex 橋渡し計画

| 項目 | 内容 |
| --- | --- |
| 状態 | **草案**（レビュー待ち） |
| 作成日 | 2026-12-09 |
| 親 Issue | [#16](https://github.com/Mega-Gorilla/coding-agent-workflows/issues/16) |
| 旧計画 | [docs/archive/](../../archive/README.md) |
| この文書の役割 | 子 Issue を作るための元になる計画。確定した内容は子 Issue と Skill に移す |

## 文書の構成

計画は、次のファイルに分けてある。章の番号は、分ける前のものを保っている。

| ファイル | 内容 | 章 |
| --- | --- | --- |
| この文書 | 全体像、設計方針、段階と子 Issue、決定事項、参考資料 | 1、2、8、12、13 |
| [helper.md](helper.md) | ヘルパーの仕様、Codex への依頼の組み立て、記録の形式 | 3、6、7 |
| [permissions.md](permissions.md) | 権限と作業場所 | 4 |
| [flow.md](flow.md) | 基本フロー | 5 |
| [chats-and-sessions.md](chats-and-sessions.md) | チャットの構成、既存の Skill の扱い | 10、11 |
| [acceptance-tests.md](acceptance-tests.md) | 受け入れ試験 | 9 |
| [verification-log.md](verification-log.md) | 実機試験と確認の記録 | 4.2 から分けた記録 |

## 1. 一枚で分かる全体像

ユーザーは Claude にだけ話しかける。Claude が実装とユーザー対応を担当し、Codex が計画とコードをレビューする。Codex のレビューは 2 つのチャットで行う。プロジェクトのチャットは全体の整合性を見て、PR ごとの一時チャットはコードを見る。複数の PR を同時に進めるときは、Claude 側も、ユーザーと話す親のセッションと、PR ごとの作業セッションに分ける（[10.5](chats-and-sessions.md#105-claude-側のセッション)）。両者をつなぐのは、必要なときだけ起動して終了する小さなヘルパーである。正式な記録は GitHub に置く。

```mermaid
flowchart LR
    U(["ユーザー"])
    subgraph PC["手元の PC"]
        C["Claude Code<br/>実装・ユーザー対応"]
        H["ヘルパー<br/>起動して終了する"]
        XP["Codex<br/>プロジェクトのチャット<br/>整合性の確認"]
        XT["Codex<br/>PR ごとの一時チャット<br/>コードのレビュー"]
    end
    G[("GitHub<br/>Issue・PR・コメント<br/>正式な記録")]

    U <-->|"対話"| C
    C -->|"依頼文を渡す"| H
    H -->|"依頼・再開"| XP
    H -->|"依頼・再開・削除"| XT
    XP -->|"確認の結果"| H
    XT -->|"レビュー結果"| H
    H -->|"そのまま投稿"| G
    C -->|"実装の push・対応の記録"| G
    G -.->|"状態を読み直す"| H
    G -.->|"記録を読む"| C
```

この計画で決めることは 3 つある。

1. ヘルパーが何をして、何をしないか（[3 章](helper.md#3-ヘルパーの仕様)）
2. Codex にどの権限で何を渡すか（[4 章](permissions.md#4-権限と作業場所)、[6 章](helper.md#6-codex-への依頼の組み立て)）
3. どの順に作り、どこで確かめるか（[8 章](#8-段階と子-issue)、[9 章](acceptance-tests.md#9-受け入れ試験)）

## 2. 設計方針

### 2.1 目指す姿

**複雑な管理サーバーを立てず、Claude と Codex の橋渡しだけを行う。** モデルが進化しても、このリポジトリが足かせにならないようにする。

そのために、持つものを 3 つの層に分ける。下の層ほど長く保ち、上の層ほどモデルに任せる。

```mermaid
flowchart TB
    subgraph L3["判断 — モデルに任せる"]
        J["レビューの内容・修正の要否・収束の判断<br/>Skill に目的と守ることだけを書く"]
    end
    subgraph L2["橋渡し — いつでも差し替えられる"]
        B["Codex の起動と停止・出力の投稿・読み直し<br/>状態を持たず、常駐しない"]
    end
    subgraph L1["約束事 — 長く保つ"]
        P["GitHub に残す記録の形式<br/>workflow_id・指摘 ID・判定・対象の版"]
    end
    L3 --> L2 --> L1
```

| 層 | 置き場所 | モデルが進化したとき |
| --- | --- | --- |
| 判断 | `skills/*/SKILL.md` | 記述を減らす |
| 橋渡し | ヘルパー | 公式の機能が出たら置き換える |
| 約束事 | `skills/pr-review/references/protocol.md` | 変えない（変えるときは版を上げる） |

### 2.2 なぜ小さく保つのか

調査した実装は、間に挟んだ層が大きくなるほど保守が難しくなっていた。調査の詳細は [Issue #16 のコメント](https://github.com/Mega-Gorilla/coding-agent-workflows/issues/16#issuecomment-7539755750) にある。

```mermaid
xychart-beta
    title "調査した実装の規模（千行）"
    x-axis ["agent-loop", "oh-my-claudecode", "Spec Kit", "codex-plugin-cc", "Superpowers"]
    y-axis "千行" 0 --> 200
    bar [199, 168, 86, 9.4, 3.4]
```

| 実装 | 規模 | 起きたこと |
| --- | --- | --- |
| wwind123/coding-review-agent-loop | 約 199,000 行 | モデルの失敗を補う仕組みを積み上げて肥大化。Claude Code 用の skill mode は機能が追いつかず削除 |
| Yeachan-Heo/oh-my-claudecode | 約 168,000 行 | 多数のフックと手元の状態を持つ。tmux が必須 |
| github/spec-kit | 約 86,000 行 | ひな形と小さな CLI から、拡張やカタログを持つ基盤へ拡大 |
| openai/codex-plugin-cc | 約 9,400 行 | 保守が止まり、Windows の不具合が未解決のまま残る |
| obra/superpowers | スキル本文 約 3,400 行 | 実行プログラムをほぼ持たず、約 15 種類のツールで同じスキルを使える |

**小さく作ることを優先するが、規模に条件は設けない。** 行数やコマンドの数に上限を置かず、必要な機能を規模を理由に削らない。大きくなりすぎないようにする手段は、[2.3](#23-やらないこと) の「やらないこと」と、3 層の分け方を守ることである。

### 2.3 やらないこと

- 常駐しない。監視や定期実行が必要な場合は、Claude Code や Codex 側の機能を使う。
- ヘルパーはレビュー判断と修正判断をしない。エージェントの出力の補正、言い換え、再質問をしない。
- ヘルパーは Codex への依頼文を組み立てない。依頼文は Skill に従って Claude が書く。
- モデル名や推論の強さを、このリポジトリで固定しない。Claude の側は、Claude Code の設定に従う。Codex の側は、指定がなければ Codex CLI の既定に従い、ユーザーが手元の設定で指定した場合だけ、ヘルパーがその値をそのまま渡す（[4.2](permissions.md#42-実現方法の案最初に実証する)）。
- 対応するツールを広げない。対象は Claude Code と Codex の 2 つに絞る。
- 判定を手元に保存しない。有効かどうかは、毎回 GitHub の記録と現在の版を照合して決める。

## 8. 段階と子 Issue

チャットの 2 層構成（[10 章](chats-and-sessions.md#10-チャットの構成)）は、第 1 段階から使う。チャットの扱いを後の段階に回さない。PR ごとに専用の作業ツリーを使うことも、第 1 段階から行う。Claude 側の作業セッションを同時に動かすこと（[10.5](chats-and-sessions.md#105-claude-側のセッション)）は、第 1 段階の試験運用の後に、第 3 段階として加える。第 2 段階とは依存しない。

```mermaid
flowchart LR
    P0["第 0 段階<br/>計画ドキュメント<br/>（この文書）"]
    A["子 A<br/>権限とチャットの実証<br/>ネイティブ Windows"]
    B["子 B<br/>ヘルパー status"]
    F["子 F<br/>チャットの扱い<br/>作成・再開・削除"]
    C["子 C<br/>ヘルパー review と<br/>入口の Skill dev-cycle"]
    H["子 H<br/>ユーザーの最終確認と<br/>マージ"]
    D["子 D<br/>第 1 段階の試験運用<br/>別リポジトリの実 PR"]
    E["子 E<br/>Issue の事前レビュー<br/>第 2 段階"]
    G["子 G<br/>既存の Skill の更新"]
    I["子 I<br/>作業セッションの同時実行<br/>第 3 段階"]
    L["後続の Issue<br/>表示の切り替え・GitHub App・<br/>自動再開"]

    P0 --> A
    P0 --> B
    A --> F
    A --> C
    B --> C
    F --> C
    C --> H
    H --> D
    C --> G
    D --> E
    D --> I
    E -.-> L
```

| 子 Issue | 内容 | 終わりの条件 |
| --- | --- | --- |
| A. 権限とチャットの実証 | [4.2](permissions.md#42-実現方法の案最初に実証する) と [4.3](permissions.md#43-web-検索) の表、[4.5](permissions.md#45-プロンプト攻撃への対策) の読み取り範囲と指示ファイル、[10.4](chats-and-sessions.md#104-確かめること) のチャットの操作、[10.5](chats-and-sessions.md#105-claude-側のセッション) の作業セッションの操作を、ネイティブ Windows で確かめる。Windows のサンドボックスは、読み取り範囲を限定した MXC を第一候補とし、この PC での実機試験の結果を出発点にする | [4.2](permissions.md#42-実現方法の案最初に実証する) の合格条件をすべて満たす方式を記録する。満たせない場合は、自動起動と自動投稿を有効にせず、子 C 以降に進まない |
| B. `status` | 対象の確定と、記録の読み直し・照合。整理が済んだかどうか、PR が信頼できるかどうか、投稿ごとに信頼できるかどうか、プロジェクトのチャットが登録されているかどうか、整合性の確認が base ブランチの現在の先頭に対して有効かどうか、回答のないユーザーへの依頼が残っているかどうかの判定 | 古い `HEAD`、編集されたコメント、権限のない投稿者を正しく扱う |
| F. チャットの扱い | [10 章](chats-and-sessions.md#10-チャットの構成) のプロジェクトのチャットの登録（`project-chat`）、一時チャットの作成・再開、ID の控え、失われたときの作り直し、マージ後の処理（`close`）、環境の確認（`check`） | 子 A の結果に沿って、2 つのチャットを作成・再開・削除できる。環境の確認で、制限が効いていない状態を検出できる |
| C. `review` と入口の Skill | [3.2](helper.md#32-review-の手順) の手順（依頼と版の照合、依頼識別子を含む）、依頼の種類によるチャットの選択、コードの差分の用意と確認（[6 章](helper.md#6-codex-への依頼の組み立て)）、タイムアウトと子プロセスの停止、片付け（`cleanup`）、[5.5](flow.md#55-ユーザーの対応が必要になったとき) のユーザーの対応が必要になったときの扱いと、[7.3](helper.md#73-ユーザーへの依頼の記録新しく決める) の依頼の記録、Skill `dev-cycle` の作成（PR ごとの専用の作業ツリーを含む）、[5.3](flow.md#53-承認後の整理pr-cleanup) の承認後の整理、[4.3](permissions.md#43-web-検索) の検索の切り替え、[4.4](permissions.md#44-github-に書き込める範囲) の書き込みの範囲、[4.5](permissions.md#45-プロンプト攻撃への対策) の入力の仕分けと出力の検査、`CLAUDE.md` の方針の更新 | [9 章](acceptance-tests.md#9-受け入れ試験) の第 1 段階の試験が通る |
| H. ユーザーの最終確認とマージ | [5.4](flow.md#54-ユーザーの最終確認とマージ) の説明資料、承認の受け方、修正の依頼の記録、承認された SHA に固定したマージ（`pr-merge` の該当部分の更新を含む）、マージ後の処理（`close`）の呼び出しと、資料の削除 | 必須の見出しがそろった資料を示せる。アーティファクトを使えない環境でも確認できる |
| D. 第 1 段階の試験運用 | 別リポジトリの実 PR 1 件で、レビュー・修正・再レビュー・承認後の整理・整合性の確認・必須チェックの確認・ユーザーの最終確認・マージまで通す | 結果と制約を記録する。[5.4](flow.md#54-ユーザーの最終確認とマージ) の確認できていないことの結果を含める |
| E. Issue の事前レビュー | [5.1](flow.md#51-進め方の選び方) の進め方の選び方、[7.2](helper.md#72-issue-の事前レビュー新しく決める) の記録形式の確定、Skill への追加 | 実 Issue 1 件で事前レビューから同じ流れを通す。規模が「小」と「中」の両方を試す |
| G. 既存の Skill の更新 | [11 章](chats-and-sessions.md#11-既存の-skill-の扱い) の `pr-merge`、`startup-status`、watch／loop の Skill の削除。ほかに不要になった Skill の削除。`README.md`、`docs/migration.md`、`VERSION` の更新 | 残す Skill を単独で呼び出して動作する。削除した Skill と代わりの手段が `docs/migration.md` に書かれている。インストーラーで更新できる |
| I. 作業セッションの同時実行 | [10.5](chats-and-sessions.md#105-claude-側のセッション) の親のセッションと作業セッションの分担、作業セッションの開始と報告、マージの順番と取り込み | 実 PR 2 件を同時に進め、作業ツリーとレビューが混ざらずに、マージまで通す |

子 A と子 B は互いに依存しないので、並行して進められる。子 G と子 H も、子 C の後に並行して進められる。

## 12. 決定事項

次の 13 項目は、2026-12-09 にユーザーが決定した。細かい形式の確定が子 Issue に残るものは、その子 Issue を示す。

| # | 決めたこと | 決定 | 理由と補足 |
| --- | --- | --- | --- |
| 1 | ヘルパーを書く言語 | Node.js（外部の依存なし） | Codex CLI が npm で配布されており、Codex がある環境には Node.js がある見込みが高い。Windows のプロセス操作の参考実装（codex-plugin-cc）も Node.js である |
| 2 | 入口の Skill の名前 | `dev-cycle` | Issue の確認からマージまでの 1 周を表す。Issue にも PR にも、特定のエージェントにも偏らない。既存の `pr-*` や `-loop`、Claude Code の組み込みの名前と重ならない |
| 3 | チャットの単位 | 2 層にする。プロジェクトのチャット（必須）と、PR ごとの一時チャット | [10 章](chats-and-sessions.md#10-チャットの構成) を参照 |
| 4 | レビュー中に版が変わったとき、結果を投稿するか | 投稿しない | 古い版への承認を記録に残さないため。出力はログに残し、Claude が参考にできる。新しい版で依頼し直す |
| 5 | watch／loop の Skill を削除するか | `dev-cycle` の出荷と同時に削除する（子 G） | `dev-cycle` が同じ役割を担うので、同じ決まりを 2 系統で保守しない。代わりの手段を `docs/migration.md` に書く。戻す必要が出た場合は、削除前の版を Git の履歴から使う（[11 章](chats-and-sessions.md#11-既存の-skill-の扱い)） |
| 6 | プロジェクトのチャットの記録形式（Issue の事前レビューと、PR の整合性の確認） | [7.2](helper.md#72-issue-の事前レビュー新しく決める) の案で進める | PR の整合性の確認の分は子 C で、Issue の事前レビューの分は子 E で確定する |
| 7 | 規模を判断する目安の内容 | [5.1](flow.md#51-進め方の選び方) の案で始める | 固定の規則にせず、試験運用で判断のぶれを見てから調整する |
| 8 | 整理するものがなかったときの記録 | 短い記録を残す（`coding-agent-cleanup:v1` の `status` に `clean` を加える） | 記録がないと、状態を読み直すたびに整理をやり直してしまう。`pr-cleanup` の定義、例、README を変更する（子 C） |
| 9 | 整理後の再レビューの `workflow_id` | 新しい `workflow_id` にする | 現在のプロトコルは、承認で流れが完了し、その後のレビューは新しい流れになると定めている。プロトコルを変えずに済む。前の流れとは、整理の記録にある整理前後の SHA でつながる |
| 10 | 出力の検査で見る「秘密らしい文字列」の範囲 | 形が決まっているものに限る（GitHub のトークン、主なクラウドのキー、秘密鍵のヘッダーなど） | この検査は、見つけたら投稿しない。誤って検出すると、レビューが止まる。主な守りは読み取りの制限（[4.2](permissions.md#42-実現方法の案最初に実証する)）で、この検査は補助である。ほかのプロジェクトの扱いは下の表にある。試験運用で範囲を調整する |
| 11 | ユーザーの最終確認の結果を GitHub にどう記録するか | 修正の依頼だけを、Claude が対象の SHA をつけて PR のコメントに記録する | 整理の周の区切りには、修正の依頼の記録で足りる。承認はマージそのものが記録になる。PR #17 のレビューでは承認も記録する案が支持されたが、Claude が書いた承認が承認の証明と読み違えられる余地があるので、採らない。再開時にチャットでの承認を確かめられなければ、承認を取り直す（[5.4](flow.md#54-ユーザーの最終確認とマージ)） |
| 12 | 依頼識別子の記録形式 | レビュー記録と同じコメントの末尾に、ヘルパーが別の 1 行として加える | 既存の `coding-agent-review:v1` の項目を変えずに済む。細かい形式は子 C で確定し、既存の読み手が読めることを確かめる（[3.2](helper.md#32-review-の手順)） |
| 13 | Claude 側の作業セッションを何で実現するか | 役割で定義し、手段は環境ごとに選ぶ | デスクトップアプリ、CLI、別のターミナルで、使える手段が違う。手段を 1 つに決めると、使えない環境で同時に進められなくなる。使える手段は子 A で確かめる（[10.5](chats-and-sessions.md#105-claude-側のセッション)） |

**10 の判断に使った調査（2026-12-09）**

ほかのプロジェクトが、秘密の検出の範囲をどう決めているかを調べた。Web の調査はサブエージェントが行い、この計画の作成者は URL を開いて確かめていない。手元に複製がある 2 つは、作成者がコードと文書を直接読んだ。

| プロジェクト | 扱い | 確認の方法 |
| --- | --- | --- |
| [anthropics/claude-code-action](https://github.com/anthropics/claude-code-action/blob/main/src/github/utils/sanitizer.ts) | GitHub のトークンの決まった接頭辞だけを伏せる | サブエージェントの調査 |
| [GitHub の push 保護](https://docs.github.com/en/code-security/secret-scanning/introduction/supported-secret-scanning-patterns) | 既定で止めるのは、提供元ごとの形式だけ。一般的な形式は別に有効にする | サブエージェントの調査 |
| [openai/codex](https://github.com/openai/codex/blob/main/codex-rs/secrets/src/sanitizer.rs) | 決まった形式に加えて、`api_key` や `password` などの名前がついた代入を伏せる | サブエージェントの調査 |
| [gitleaks](https://github.com/gitleaks/gitleaks/blob/master/README.md) | 提供元ごとの規則と、キーワードを条件にした一般的な規則。Git の SHA を誤検出の例に挙げている | サブエージェントの調査 |
| [TruffleHog](https://github.com/trufflesecurity/trufflehog/blob/main/README.md) | 提供元ごとの検出と、見つけた値が実際に有効かどうかの確認 | サブエージェントの調査 |
| [detect-secrets](https://github.com/Yelp/detect-secrets/blob/master/README.md) | ランダムさだけでも検出する。誤検出を人が仕分ける手順が前提 | サブエージェントの調査 |
| oh-my-claudecode | 決まった形式を伏せるのが既定。名前がついた代入の検査は、任意の設定 | 手元の複製（`src/notifications/redact.ts`） |
| wwind123/coding-review-agent-loop | 秘密鍵、AWS のキー、GitHub のトークン、認証ヘッダー、名前がついた代入 | 手元の複製（`docs/local_agent_loop.md`） |

出力を GitHub に投稿する道具で、ランダムさだけを条件に止めるものは見つからなかった。名前がついた代入まで見る道具はあるが、レビューはコードを引用するので、このヘルパーでは誤って止まりやすい。そのため、形が決まっているものから始める。

## 13. 参考資料

- [Issue #16](https://github.com/Mega-Gorilla/coding-agent-workflows/issues/16) — 親 Issue
- [比較調査と判断](https://github.com/Mega-Gorilla/coding-agent-workflows/issues/16#issuecomment-7539755750) — 既存実装との比較、Skill mode 削除の経緯、公式プラグインと人気リポジトリの調査
- [旧計画のアーカイブ](../../archive/README.md)
- [obra/superpowers](https://github.com/obra/superpowers)、[github/spec-kit](https://github.com/github/spec-kit)、[Yeachan-Heo/oh-my-claudecode](https://github.com/Yeachan-Heo/oh-my-claudecode) — 文面の参考（MIT）
- [wwind123/coding-review-agent-loop](https://github.com/wwind123/coding-review-agent-loop)（MIT）、[openai/codex-plugin-cc](https://github.com/openai/codex-plugin-cc)（Apache-2.0） — 設計と失敗例、Codex の呼び出し方の参考
