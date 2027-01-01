# Dev Loop

**設計中** · [開発計画](docs/dev-loop/README.md) · [技術調査](docs/dev-loop/research.md) · [技術設計](docs/dev-loop/design/architecture.md) · [データと引き継ぎの設計](docs/dev-loop/storage.md) · [Epic #108](https://github.com/Mega-Gorilla/coding-agent-workflows/issues/108)

まず [Windows 1 台の個人利用先行版](docs/dev-loop/design/personal-preview.md)で、既存 PR を手元で修正し、独立した Codex の審査結果を確認できるようにします。作業履歴は PostgreSQL に記録し、別 PC への引き継ぎは後続で扱います。初版は [Node.js＋TypeScript に統一](docs/dev-loop/research.md#開発言語の比較)します。開発先は `dev-loop` です。まだインストールできません。

**現行 CAW を使う方は [main の導入手順](https://github.com/Mega-Gorilla/coding-agent-workflows/tree/main#readme) をご覧ください。** 以下は分岐元の資料です。このブランチに残るインストーラー、Skill、版番号は CAW のものです。

## 分岐元の Coding Agent Workflows

**Claude CodeとCodexで、PRのcleanup・レビュー・修正・再レビュー・承認までを安全に進めるGitHubワークフロー集です。**

[MIT License](LICENSE) · [ワークフロー設計](https://github.com/Mega-Gorilla/coding-agent-workflows/issues/1) · [次期計画](docs/plans/2026-12-09-claude-codex-bridge/README.md) · [移行ガイド](docs/migration.md)

実装担当（現在はClaude Code）が、別のチャットのCodexにレビューを依頼する流れを`dev-cycle`で進められます（試験版、Windowsのみ）。単発のレビューだけでなく、次の更新を待つwatch、承認まで反復するloop、PRが新しく持ち込んだ技術負債を整理するcleanupを提供します。単独で使うSkillはClaude CodeとCodexで同じ名前とPR指定方法を利用できます。

```text
Claude Code: /pr-cleanup 32  → /pr-review-loop 32
Codex:      $pr-cleanup 32   → $pr-review-loop 32
```

## 特長

- **レビューから承認まで継続** — reviewとfollow-upを最新HEADへの承認まで反復できます。
- **指摘を確実に追跡** — `workflow_id`と`F1`、`F2`のような固定IDで、セッションをまたいで状態を引き継ぎます。
- **PR由来の技術負債を整理** — 不要ファイル、dead code、重複、過剰な抽象化、古い文書を最終レビュー前に確認できます。
- **Claude Code／Codex共通** — `dev-cycle`以外は、呼び出し記号だけを変えて同じSkillを使用できます。
- **安全な停止条件** — 承認、権限不足、対立、timeout、最大サイクル到達を明確に区別します。

## 推奨フロー

```mermaid
flowchart LR
    A[実装 / review対応] --> B[pr-cleanup]
    B --> C[pr-review / pr-review-loop]
    C --> D{最新HEADを承認?}
    D -- いいえ --> A
    D -- はい --> E[pr-merge / merge判断]
```

### reviewとfollow-upの協調

```mermaid
sequenceDiagram
    autonumber
    actor U as ユーザー
    participant R as pr-review-loop
    participant G as GitHub PR
    participant F as pr-followup-loop

    U->>R: PR #32のレビューを開始
    R->>G: HEAD H1をレビュー<br/>findings F1, F2を投稿
    F->>G: review結果を取得
    F->>F: 指摘を評価・修正・テスト
    F->>G: 修正HEAD H2と対応結果を投稿
    R->>G: H2を再レビュー

    alt すべて解決
        R->>G: approved(H2)
        F-->>U: 成功終了
    else 追加対応が必要
        R->>G: 未解決findingを再提示
        F->>F: 次の対応サイクル
    else 同じ対立が2往復
        R->>G: blocked
        R-->>U: 必要な判断を報告
    end
```

## 収録Skill

| Skill | 用途 |
| --- | --- |
| `dev-cycle` | Claude Codeが実装、Codexがレビューを担当し、PRのレビュー・修正・cleanup・整合性の確認を進め、ユーザーが承認した版をマージする（試験版） |
| `pr-cleanup` | PRが新しく導入した技術負債を確認し、安全な範囲でcleanup／refactorする |
| `pr-review` | 現在のHEADを一度レビューする |
| `pr-review-watch` | 次のレビュー対象を待ち、最大1回レビューする |
| `pr-review-loop` | 最新HEADの承認または停止条件までレビューを反復する |
| `pr-followup` | レビュー指摘を一度評価し、修正・検証・対応報告を行う |
| `pr-followup-watch` | 次のレビュー指摘を待ち、最大1回対応する |
| `pr-followup-loop` | 最新HEADの承認または停止条件まで対応を反復する |
| `pr-merge` | マージ前確認、マージ、関連Issueの更新を行う |
| `startup-status` | Issue、PR、CI、Git履歴からプロジェクト状況を要約する |

## 使い方

| 操作 | Claude Code | Codex |
| --- | --- | --- |
| PR #32をCodexのレビューで最後まで進める | `/dev-cycle 32` | — |
| 同じことを、1段階ごとに止まって進める | `/dev-cycle 32 1段階ずつ` | — |
| 同じことを、尋ねられずに今のセッションで進める | `/dev-cycle 32 ここで` | — |
| 同じことを、尋ねられずに専用のセッションで進める | `/dev-cycle 32 専用のセッションで` | — |
| PR #32をcleanup | `/pr-cleanup 32` | `$pr-cleanup 32` |
| PR #32を一度レビュー | `/pr-review 32` | `$pr-review 32` |
| 次の変更を一度レビュー | `/pr-review-watch 32` | `$pr-review-watch 32` |
| 承認までレビュー | `/pr-review-loop 32` | `$pr-review-loop 32` |
| 指摘へ一度対応 | `/pr-followup 32` | `$pr-followup 32` |
| 承認まで対応 | `/pr-followup-loop 32` | `$pr-followup-loop 32` |
| PRをマージ | `/pr-merge 32` | `$pr-merge 32` |

次のPR指定形式を共通で利用できます。

```text
32
#32
owner/repository#32
https://github.com/owner/repository/pull/32
```

引数なしの場合は、現在のbranchに対応するPRを解決します。

> Claude Codeの`/review`は組み込みaliasと衝突するため、共通名の`pr-review`を使用してください。

## `dev-cycle`

実装担当のClaude Codeから `/dev-cycle <PR番号>` で実行します。小さなヘルパーがCodexをレビュアーとして起動し、結果をPRに投稿します。2つのセッションを開いて待つ必要はありません。

0.18.0では依頼文と報告に「実装担当」と書きます。Codexからの `$dev-cycle` は引き続き停止します。既存PRをCodexに引き継ぐ機能は[#81](https://github.com/Mega-Gorilla/coding-agent-workflows/issues/81)の次の段階で追加する予定です。

> **試験版です。** デスクトップアプリの自動モード（Auto）では、途中で尋ねずに、最後の判断まで続けて進みます。ユーザーの判断や操作が必要になったときは、止まって尋ねます。ほかの起動方法や権限モードでは、1段階（レビュー、修正など）ごとに結果を報告して止まります。操作が許可されなかったときの動きを、まだ確かめていないためです。

```mermaid
flowchart LR
    A["Codexのレビュー"] --> B{"判定"}
    B -- "指摘あり" --> C["実装担当が修正"] --> A
    B -- "承認" --> D["pr-cleanup<br/>（1回）"]
    D -- "変更あり" --> A
    D -- "変更なし" --> E["整合性の確認"]
    E --> F["最終確認の資料<br/>（PRのコメント）<br/>ユーザーの判断"]
    F -- "チャットで承認" --> G["承認されたSHAで<br/>マージ"]
    F -- "修正の依頼" --> C
```

| 必要なもの | 内容 |
| --- | --- |
| OS | ネイティブWindows（ほかのOSは対象外） |
| プログラム | Node.js、Git、GitHub CLI、Codex CLI（ログイン済み） |
| プロジェクトのチャット | 全体の整合性を見るCodexのチャット。登録がなければ、最初の整合性の確認で自動で作られ、以後も使われる。既存のチャットのIDを登録することもできる |

- ほかの作業にも使っているセッションで実行すると、そのPR専用の新しいセッションで進めることを提案します（デスクトップアプリのみ）。専用のセッションは、新しい文脈と、導入済みの今のSkillで始まります。始めるのは、ユーザーが選んだときだけです。途中の判断や確認の依頼は、元のセッションで尋ねます。専用のセッションは、依頼の記録を投稿しても尋ねず、必須の依頼ではそこで止まります。元のセッションが、記録の冒頭の要点とリンクを示して答えを受け、結果を記録して、専用のセッションに合図を送ります。合図には答えの中身を入れず、専用のセッションは、GitHubの結果の記録と合図を照らし合わせてから続けます。専用のセッションのチャットでも相談はできますが、そこでの発言は答えとして記録しません。最終確認とマージの承認は、今のところ、専用のセッションのチャットで受けます。同じPRの専用のセッションが既にあれば、新しく作らずに、そのセッションが続けます（新しい会話で入力した場合も、先に調べます）。「ここで」と答えた場合と、セッションを作れない環境（ターミナルなど）では、今までどおり、そのセッションで進めます。ただし、同じPRの専用のセッションが作業中なら、「ここで」と指定しても、二重に始めずに、そのことを伝えます。
- Codexは、対象のコードを読み取り専用で確かめます。GitHubの認証情報は渡しません。
- 自動コードレビューは、全差分をUTF-8のテキストで確認できるPRが対象です。画像（PNG、JPEG、GIF、WebP）の変更は、中身の代わりに記録（パス、大きさなど）を差分に入れて進めます。変更した部分が文字として読める場合は、その変更行も記録と一緒に渡します。画像の中身はレビューされないので、最終確認でご覧ください。フォント、3Dモデル、CP932のソースなど、ほかの変更で差分にNULや不正なUTF-8が入ると、[差分の準備](docs/helper.md#差分を読んだことの確認)で停止し、原因のファイル名を示します。
- レビューのたびに、Codexの利用枠を使います。1回に最大30分ほどかかります。
- Codexのモデルと推論の強さは、手元の設定で選べます。普段のCodexの設定は使われません（[設定の方法](docs/helper.md#モデルと推論の強さ)）。
- 状態はGitHubの記録から読み直すので、途中で止まっても`/dev-cycle 32`で続けられます。
- Issueを指定すると（`/dev-cycle 45`）、そのIssueに結び付いたPRを探します。Issueが開いていて、結び付いた開いているPRが1件だけで、そのPRが信頼でき、ほかに止まる理由がなければ、そのPRで続けます。ほかに結び付いたPRがあっても、どれもマージ済みで、Issueの一部だけを実装したもの（`scope: partial`）なら、同じように続けます。マージ済みのPRは、作った後に本文が編集されていても、止まる理由にしません（編集されていることは伝えます）。開いているPRが2件以上あるとき、閉じた未マージのPRや、Issueの全体を実装したマージ済みのPRがほかにあるとき、Issueが閉じているとき、開いているPRがフォークのものや、作った後に本文が編集されたものなどで信頼できないときは、止まって尋ねます。作った後に本文が編集されたPRは、本文を確かめてから、`/dev-cycle <PRの番号>`とPRを指定すれば続けられます。結び付けるのはPRの本文の記録で、`Closes #45`は、本文にもコミットメッセージにも使いません（一部だけを実装するPRのマージで、Issueが閉じないようにするため）。PRがなければ、まだ実装は始めずに止まります（Issueからの実装とPRの作成は、次の版で加えます）。
- 最後に、判断に必要なことをまとめた資料（概要、目的、実装内容、結果、検証、経過、確認点）を、PRのコメントとして投稿して止まります。資料は、図（Mermaid）と表を使い、冒頭だけで結論、決めること、検証の要約が分かるように書きます。詳細は折りたたみます。数値には、確かめた人、対象の版、元の記録へのリンクを添えます。小さな変更と文書だけのPRでも、量を減らして投稿します。
- 資料は、マージの後もPRに残ります。版（`HEAD`、baseの先頭、マージ先のブランチ）か、もとにした記録（レビュー、整合性の確認、修正の依頼）が変わると、前のコメントを編集せずに、新しいコメントを投稿します。新しい資料は、前の資料へリンクし、変わった点を冒頭に書きます。版も、もとにした記録も同じ間は、同じ資料を投稿し直しません。ただし、資料に書いた事実が投稿の後に変わったとき（待っていたチェックが失敗した、など）と、資料に誤りがあったときは、新しい資料で置き換えます。古い資料に1行を加えて使わなくするのは、版も記録も同じ資料が2件以上あるとき（重ねて投稿された場合と、置き換えた場合）だけです。そのときは、最も新しい資料を使います。
- 公開リポジトリでは、資料は誰でも読めます。投稿の前に、PCのユーザー名、ローカルのパス、チャットのID、非公開のリポジトリの情報、認証の情報などがないことを確かめます。公開できない補足と、動く図が要るときだけ、非公開のページ（アーティファクト。使えない環境では、リポジトリの外のHTMLファイル）を作ります。
- コードレビューは毎回、新しいCodexチャットで行います。修正後や整理後も、共通祖先から現在のHEADまでの全差分を読みます。前回の指摘と対応はGitHubから引き継ぎ、マージ後もレビュー用チャットは自動削除しません。
- マージするのは、チャットでユーザーが承認したときだけです。資料のコメントへの返信やリアクションは、承認になりません。資料に示した版（SHA）に固定し、GitHubの側でも照合するので、承認の後にpushされた版はマージされません。マージ先のブランチは、マージの直前に読み直し、変わっていれば承認を取り直します。マージの後は、マージの記録のコメントを投稿して、承認の対象になった資料へリンクし、登録済みのプロジェクトのチャットに報告します。資料のコメントは削除しません。非公開のページを作った場合は、削除します。修正を依頼すると、PRに記録を残し、修正、レビュー、整理、整合性の確認をやり直します。
- 同じ問題が続く、時間を費やしても進まない、実装や保守の負担が膨らむときは、前提を見直します。技術的に解決できても、ユーザーの選択で負担を大幅に減らせる具体案があれば、初回から現行案と代替案の影響、勧めを示します。回答まで関連する修正・push・審査を止めます。時間がかかっても順調なら続行し、ユーザーの判断が不要なら実装担当が方法を見直します。
- ユーザーにしかできない操作が必要になると、PRに依頼の記録を残して止まり、チャットで尋ねます。依頼のコメントは、冒頭に3行の要点（判断なら、決めること、勧める案と理由、その困る点）を置き、チャットではその要点とリンクを示します。中と重い判断では、比較の表と図（Mermaid）を入れ、重い判断では、戻し方と出典も書きます。公開できない部分だけを、非公開のページに分けます。
- ユーザーに確かめてもらった結果は、確かめた項目と版（コミット）と一緒に記録します。その後に`HEAD`が動いたら、変更を調べて、結果がまだ使えるかを見直します。必須の確認が使えなくなったら、確かめ直しを頼みます。方針の選択は、`HEAD`が動いただけでは聞き直しません。この記録は0.15.4から新しい形になったので、使うすべてのPCを先に更新してください（[理由](docs/migration.md#既存のskillからdev-cycleへの移行)）。
- Claude と Codex で、ユーザーに判断を求める基準は共通です。受け入れ条件の緩和・削除、範囲の縮小、機能の先送り、必須試験の省略、互換性や保証内容の変更には事前の明示判断が必要です。レビューの合意だけで条件は変えません。Issue の編集・作成に必要な許可は同時に確認し、同じ対象に有効な回答は聞き直しません。本番・安全などへの影響が大きい場合や合意できない場合も相談します。実装方法の変更や試験追加は条件内で進め、理由を記録します。Codex からの実装起動は引き続き未対応です。
- レビューの判定を投稿するのは、`dev-cycle`だけにしてください。ほかのセッションが判定を投稿すると、止まって、どちらが続けるかを尋ねます。

ヘルパーの詳細は[docs/helper.md](docs/helper.md)にあります。

## watch／loop

- 開始直後に状態を確認し、変更がない間は既定60秒間隔でpollします。
- new HEADの検出後は、対応報告を最大2分待ってからレビューします。
- 進展を確認するたびに、次のサイクル期限として30分を確保します。変化のないpollや無効なイベントでは期限を延長しません。
- watchは最大1サイクル、loopは1回の呼び出しで最大30サイクルです。
- 最新HEADへの承認、`blocked`、`timeout`、`max_cycles`、PRのclose／mergeで終了します。`max_cycles`では新しいmarkerを投稿しないため、次の明示呼び出しで同じworkflowを継続できます。

## `pr-cleanup`

`pr-cleanup`は、PRが新しく導入した技術負債を、承認の後、または最終レビューの前に整理します。`dev-cycle`では、承認の後に1回実行されます。

- 不要ファイル、debug出力、使われていないfixture
- 未使用関数、import、branch、古いcommentやTODO
- 重複処理、不要なwrapper、深すぎるfolder階層
- 複雑なcontrol flow、非効率なI/O、文書と実装の不一致

変更は対象PRとbehavior-preservingな範囲に限定します。所有者が不明なfile、大規模なarchitecture変更、公開contractの変更は自動実行せず、ユーザー判断へ返します。cleanup後のHEADは独立した`pr-review`で確認します。

結果は`clean`、`cleaned`、`partially_cleaned`、`needs_decision`、`blocked`として、別種の`coding-agent-cleanup:v1` markerに記録します。このmarkerはreview／follow-upのworkflowを進めず、承認にもなりません。cleanup不要（`clean`）の場合は、commitせず、済んだことを示す短い記録だけを投稿します。

## 安全性

- review系はコードを変更せず、follow-up／cleanup系は対象PRだけを変更します。
- 完全なHEAD SHA、投稿者の権限、コメントの編集状態を確認します。
- merge、force-push、branch削除、履歴改変は個別の明示依頼が必要です。
- 同じ指摘と反論が新しい根拠なしに2往復した場合は`blocked`で停止します。
- markerはbranch protectionや人間による承認を置き換えません。

## 必要なもの

- [Claude Code](https://code.claude.com/docs/en/overview)またはCodex
- [GitHub CLI (`gh`)](https://cli.github.com/)
- `git`
- GitHub CLIの認証（`gh auth login`）
- `dev-cycle`を使う場合は、[上の表](#dev-cycle)のもの

## インストール

### Windows PowerShell 5.1 / PowerShell 7

```powershell
git clone https://github.com/Mega-Gorilla/coding-agent-workflows.git
cd coding-agent-workflows
./install.ps1
```

### macOS / Linux

```bash
git clone https://github.com/Mega-Gorilla/coding-agent-workflows.git
cd coding-agent-workflows
./install.sh
```

片方だけへインストールする場合:

```powershell
./install.ps1 -Target codex
./install.ps1 -Target claude
```

```bash
./install.sh --target codex
./install.sh --target claude
```

導入後は新しいagent sessionを開始してください。

## 更新・移行

変更せずに予定だけを確認できます。

```powershell
./install.ps1 -MigrateLegacy -WhatIf
```

```bash
./install.sh --migrate-legacy --dry-run
```

確認後、旧commands／Skillsをbackup付きで移行します。

```powershell
./install.ps1 -MigrateLegacy
```

```bash
./install.sh --migrate-legacy
```

復元方法は[移行ガイド](docs/migration.md)を参照してください。

## License

[MIT](LICENSE)
