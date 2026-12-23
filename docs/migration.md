# 旧Claude Code commands／旧Skillsからの移行

このリポジトリは、Claude CodeとCodexで同じ名前を使うSkillsを主形式とします。旧`commands/*.md`は通常配布から外し、履歴参照用に`legacy/claude-commands/`へ移しました。

## 名前の対応

| 旧形式 | 新Skill |
| --- | --- |
| Claude Code `/review`、Codex `$review` | `pr-review` |
| Claude Code `/pr_review`、旧`/pr-review`、Codex旧`$pr-review` | 新しい`pr-review` |
| `/pr_re_review`、`pr-re-review` | `pr-review`の再レビュー動作へ統合 |
| `/review_followup`、`review-followup` | `pr-followup` |
| `pr_merge.md`、`pr-merge` | `pr-merge` |
| `startup_status.md`、`startup-status` | `startup-status` |

Codexの旧custom promptsは`/prompts:pr_review`のように呼び出されます。`prompts/pr_review.md`、`prompts/pr_re_review.md`、`prompts/review_followup.md`、`prompts/pr_merge.md`、`prompts/startup_status.md`も上表と同じ新Skillへ移行します。

`pr-review-watch`、`pr-followup-watch`、`pr-review-loop`、`pr-followup-loop`には旧形式がなく、package 0.3.0以降の通常更新で追加されます。4つは明示呼び出し専用で、対応する単発Skillも同時に必要です。

`pr-cleanup`にも旧形式はなく、package 0.4.0以降の通常更新で他のSkillと同様に追加されます。移行対象の旧ファイルはありません。

`dev-cycle`にも旧形式はなく、package 0.5.0以降の通常更新で追加されます。移行対象の旧ファイルはありません。

Claude Codeの`/review`は組み込みの`code-review` aliasが優先されるため、新しいSkill名には採用しません。

## 移行対象

インストーラーは次を確認します。

- Claude Codeの`commands/`: `review.md`、`pr_review.md`、`pr_re_review.md`、`review_followup.md`、`pr_merge.md`、`startup_status.md`
- Claude Codeの`skills/`: 旧`review`、`pr-review`、`pr-re-review`、`review-followup`、`pr-merge`、`startup-status`
- Codexの`prompts/`: `pr_review.md`、`pr_re_review.md`、`review_followup.md`、`pr_merge.md`、`startup_status.md`
- Codexの`skills/`: 同じ旧Skill一式

現在のpackageと内容が一致するSkillはlegacyとして扱いません。

## 1. Dry-run確認

何も変更しないdry-runで、移行を含めた予定操作を確認します。

```powershell
./install.ps1 -MigrateLegacy -WhatIf
```

```bash
./install.sh --migrate-legacy --dry-run
```

検出した旧ファイルごとにpath、SHA-256、移行先と予定backup先を表示し、導入・更新・skipされるSkillを`Would ...`として表示します。dry-runではbackup、Skill、manifestを含め、agent root内のファイルを一切作成・変更・移動しません。

通常実行（`-WhatIf` / `--dry-run`なし、`-MigrateLegacy` / `--migrate-legacy`なし）でも旧ファイルは削除・移動しませんが、新Skillの導入・更新とmanifestの書き込みは行われます。同名の旧`pr-review`などが存在する場合、新Skillは保護のためskipされます。

## 2. Backup付き移行

一覧を確認した後、dry-runを外して明示optionを指定します。

```powershell
./install.ps1 -MigrateLegacy
```

```bash
./install.sh --migrate-legacy
```

旧ファイルはagent root内の次の場所へ移動されます。

```text
coding-agent-workflows/backups/YYYYMMDD-HHMMSS/
├── commands/
├── prompts/
└── skills/
```

元の相対pathを保持するため、必要なファイルを元の`commands/`、`prompts/`、または`skills/`へ戻せます。移行後、新しいSkillsが導入されます。

## Manifest

各agent rootに次を作成します。

```text
coding-agent-workflows/install-manifest.json
```

記録内容:

- package version
- インストール日時
- 管理対象ファイルとSHA-256
- 今回の移行元、backup先、旧hash、移行先Skill

次回の通常更新では、manifest記録時から変更されていない管理対象Skillだけを安全に更新します。ユーザー変更済みまたは未管理の同名Skillはskipします。内容を確認して上書きする場合だけ`-Force` / `--force`を使用してください。

`-Force` / `--force`はlegacy移行の確認を省略しません。旧Skillとして検出された同名pathを置き換える場合は、必ず`-MigrateLegacy` / `--migrate-legacy`でbackupを作成してください。

### Package versionの確認

インストーラーは変更を始める前に、対象となる全agent rootのmanifestの`packageVersion`と、実行するpackageの`VERSION`を比較します。packageの方が古い場合、またはmanifestが存在するのに`packageVersion`を読めない場合（欠落・空・形式不正・読取失敗）は、どのagent rootも変更せずに停止します。manifestが存在しないagent rootは新規導入として扱います。

既存manifestは、バージョン比較の前に「管理記録を安全に読んで保持できるか」も確認します。両インストーラーは、自身が書き出す行形式（先頭が`{`、末尾が`}`、`packageVersion`・`files`・`migrations`が各1回、それ以外はファイル記録と移行記録の行だけ）に一致しないmanifestを停止対象にします。PowerShell版はさらにJSONとして読めることも必須にします。途中に不明な行がある、末尾にゴミがある、途中で切れているmanifestは、`packageVersion`の行を読めても停止します。`-AllowDowngrade` / `--allow-downgrade`で続行した場合、そのmanifestの管理記録は失われる可能性があります。

`VERSION`とmanifestの`packageVersion`は、1〜4個のドット区切り数値要素（各1〜9桁のASCII数字）だけを受け付けます。PowerShell版とPOSIX版は同じ規則で判定し、packageの`VERSION`が不正な場合は`-AllowDowngrade` / `--allow-downgrade`があっても常に停止します。

- 古いcheckoutや別worktreeのインストーラーを誤って実行しても、新しいSkillは巻き戻らず、manifestも書き換わりません。
- 意図して古いpackageへ戻す場合だけ、内容を確認してから`-AllowDowngrade` / `--allow-downgrade`を指定します。
- 実行したpackageに含まれない管理対象Skillのmanifest記録は、そのディレクトリが残っている限り保持します。後で新しいpackageを導入すると、通常の管理対象Skillとして更新されます。

## 旧commandsを残す場合

`-LegacyClaudeCommands` / `--legacy-claude-commands`はdeprecatedですが、履歴検証用に残しています。このmodeは旧commandsのみをClaude Codeへ導入し、新しいClaude Code workflow Skillsとは併用しません。

通常利用では新Skillsへ移行してください。

## 既存のSkillから`dev-cycle`への移行

package 0.5.0で、Claude Codeが実装し、Codexがレビューする流れを、`dev-cycle`から進められるようになりました。ネイティブWindowsのClaude Codeで使います。まだ試験版です。package 0.7.0からは、デスクトップアプリの自動モードでは、途中で尋ねずに最後の判断まで続けて進みます。ほかの場合は、以前のpackageと同じように1段階ごとに止まって、ユーザーの合図を待ちます（[理由](../README.md#dev-cycle)）。既存のSkillは、これまでと同じ名前で使えます。

| これまで | `dev-cycle` |
| --- | --- |
| Claude Codeで`/pr-followup-loop 32`、Codexで`$pr-review-loop 32`を、別々に開いて待つ | Claude Codeで`/dev-cycle 32`だけを実行する。Codexは自動で起動される |
| 承認の後に、`pr-cleanup`と再レビューを手動で依頼する | 承認の後に1回、流れの中で行う |
| 同じPRに、watch／loopと併用する | 併用しない。同じレビューに二重に対応するため |
| 同じPRを、別のセッションの`pr-review`でも確認する | 確認はできる。結果は投稿させずに受け取り、Claude Codeに渡す。判定を投稿するのは、`dev-cycle`だけにする |

進行中の PR でも GitHub の履歴を引き継げます。すでに `dev-cycle` を使っている場合は、先に[0.19.0 への更新手順](#0190-への更新手順)を確認してください。

最初に行うこと:

1. 通常の更新を実行し、新しいagent sessionを開始します。
2. `/dev-cycle <PR>`を実行します。Node.jsとCodex CLIを使えるかどうかが確かめられます。
3. プロジェクトのチャットは、準備しなくてかまいません。登録がなければ、最初の整合性の確認で専用のチャットが作られ、登録されます。既存のチャットを使いたい場合は、そのIDを登録できます。ただし、Codexのアプリで開いているチャットは、アプリが使っている間、確認に使えません。IDは手元（`~/.coding-agent-bridge/`）にだけ保存され、GitHubには載りません。

### 0.19.0 への更新手順

単一 PC で旧版から新版へ切り替えます。新旧ヘルパーの混在運用と、旧版の承認状態の自動復元はサポートしません。GitHub の過去のコメントやチャットの登録はそのまま残します。

1. 旧ヘルパーの利用を終え、実行中の審査と成否不明の送信が残っていないこと、必要な本人判断が記録されていることを確認します。`~/.coding-agent-bridge/`（変更した場合は `CODING_AGENT_BRIDGE_HOME`）で、全段階にハッシュを付ける前の確認途中の試行も点検します。不明な点があれば、更新前に本人に相談します。ログは同じ場所に残します。
2. 通常の更新で Skill とヘルパーを一緒に更新します。新しいセッションで `status` の `skill.version` と導入した版を照合します。専用セッションを使う場合は元のセッションも同じ版にそろえます。
3. 対象 PR の `status` を読み直し、[関連 Issue の条件](helper.md#issue-が結び付いた-pr-の審査)と GitHub の原文を照合します。必須の判断を確認できなければ、以前の許可に戻らず本人に再回答を依頼します。審査の裏付けを失った場合は、未解決の指摘と返答を引き継ぎ、必要な範囲を[再審査](helper.md#審査記録が破損したときの手動復旧)します。

切り替え後は[試行記録](helper.md#投稿の記録)のうち、手元の `version: 1` と識別できたものだけを判定から外します。変換・削除は不要です。`version: 2` では全段階に `checked_hash` が必要です。版が不明な記録や破損を見つけたら、原本を保ち、対象 PR の自動処理を止めて相談します。

GitHub では `coding-agent-user-request:v1` の旧回答（`answered`・`declined`・`withdrawn`）だけを進行の根拠から外します。`state: waiting` の v1 依頼、v2 の依頼・回答、他の v1 記録は引き続き使えます。

`status` の `diagnostics` に `legacy_user_result` が出たら該当する投稿を確認します。旧回答に依存する必須判断は保留し、指定のチャットで本人に確認して、元の `request_id` で [v2 の回答](helper.md#ユーザーへの依頼の記録)（`answer_kind: decision`）を別のコメントに記録します。以前の許可・承認・最終資料に戻りません。対応を確認できなければ保留を続けます。旧回答の自動変換や復旧は行いません。

最新参照 `latest`、実行結果 `result.json`（現行でも `review:v1`）の照合は続けます。過去の結果でも送信済みなら繰り返さず、成否が分からなければ確認まで再送を保留します。

### 版ごとの変更

- `pr-cleanup`は、整理するものがなかった場合も、短い記録（`status: clean`）をPRに投稿します。以前は投稿しませんでした。
- `pr-review`、`pr-followup`、`pr-cleanup`は、Web検索で確かめた場合に、根拠のURLを記録に書きます。
- package 0.14.0から、PRの本文に、実装するIssueを示す記録（`coding-agent-issue-link:v1`）を書きます。Issueを指定した`/dev-cycle 45`は、この記録からPRを探します。記録のない進行中のPRも、`/dev-cycle <PR>`でそのまま続けられます。マージの後は、これまでどおり、名前を挙げたIssueが完全に解決したときに閉じます。
- package 0.15.0から、`dev-cycle`は、最終確認の資料をPRのコメントとして投稿し、マージの後も残します。以前は、本人だけが見られるページで示し、マージの後に削除していました。小さな変更と文書だけのPRでも、チャットに書くだけでなく、コメントを投稿します。資料のコメントには記録（`coding-agent-final-report:v1`）が付き、`status`は、資料を回答や判定として扱わず、今の版の資料がすでにあるかを`final_reports`に返します。承認は、今までどおり、チャットでの発言だけから受けます。公開リポジトリでは、資料は誰でも読めます。0.14.0までの資料のページと、記録のない資料のコメントは、そのまま残ります。記録のない資料のコメントは、ふつうのコメントとして扱われます。
- package 0.15.1から、`dev-cycle`の見直しの案に書くIssueの版は、Issueを対象にした`status`が返す版（`target.issue_version`）です。案には、同じ`status`が返す、本文を除いた版（`target.issue_version_without_body`。package 0.15.1で加わりました）も書きます。以前は、本文を最後に編集した日時と、最新のコメントでした。タイトルだけの変更と、実装方針の記録の編集でも、合意の後なら案を出し直します。記録のないコメントが加わっただけでは、版は変わりません。Claudeがコメントを読んで、続けるか、案を出し直すかを判断します。版が同じでも、Issueが閉じている場合と、必須の依頼が回答待ちか断られた場合は、止まります。進行中のPRで、以前の形の版を書いた案に合意が付いている場合は、版を照らせないので、Issueを編集せずに、案を出し直します。
- package 0.15.2から、`dev-cycle`のコードレビューの依頼文は、レビュアーに、変更に関わるテストを先に実行するよう伝えます。関わるテストは、Claudeが依頼文の「変更に関わるテスト」に挙げます。全件の実行は、要る場合だけです。Node.jsのテストが、始まる前に`EPERM`で止まる場合は、`node`に`--preserve-symlinks --preserve-symlinks-main`を付けて、1回だけ実行し直すよう伝えます。以前は、動かないテストはコードを読んで確かめるよう伝えるだけで、レビュアーは毎回同じところで止まっていました。指定を付けても、制限のために動かないテストは残ります。レビュアーは、それを未確認事項に書き、実装側の結果があれば、それだけを理由に指摘にはしません。制限によると言えない失敗は、実装側の結果があっても、指摘にします。レビューの「検証」には、コマンド、終了コード、成功と失敗の件数が書かれます。レビュアーの権限とヘルパーは、変えていません。進行中のPRは、次の依頼文から新しい文になります。
- package 0.15.3から、Issueを指定した`/dev-cycle 45`は、結び付いたPRが2件以上あっても、開いているPRが1件以下で、ほかのPRがどれも「マージ済みの一部」なら、止まらずに進みます。マージ済みの一部は、マージ済みで、結び付きの記録の`scope`が`partial`で、信頼できるPRです。マージ済みのPRは、作った後に本文が編集されていても、ほかに信頼できない理由がなければ、マージ済みの一部に数えます。編集されていることは、`status`が返し、`dev-cycle`が伝えます。開いているPRがあり、そのPR自体が信頼できれば、そのPRで続けます。開いているPRがなければ、1件のときと同じに、済んだ範囲と残りを確かめる段階（`start`）に進みます。以前は、状態にかかわらず、2件以上で止まっていました。Issueを複数のPRに分けると、2件目のPRを開いた後に、Issueの番号で再開するたびに止まるためです。開いているPRが2件以上あるときと、閉じた未マージのPR、`scope`が`full`か`plan`のマージ済みのPR、本文の編集のほかの理由で信頼できないマージ済みのPR（フォークのものなど）がほかにあるときは、今までどおり止まります（`multiple_pull_requests`）。その場合は、`/dev-cycle <PRの番号>`とPRを指定すれば続けられます。`status`の出力の形と、理由の名前は変わりません。
- package 0.15.4から、ユーザーへの依頼と結果の記録に、回答の種類、確かめた項目、確かめた版を書きます（`coding-agent-user-request:v2`）。確かめる項目がある依頼と、すべての結果が、この形です。方針の選択や操作の依頼は、今までの形（`v1`）のままです。`status`は、確かめた版が今の`HEAD`と同じかどうかを返し、`dev-cycle`は、`HEAD`が動いた後も回答が使えるかを見直します。必須の確認が使えなくなったら、確かめ直しを頼んで止まります。`HEAD`が動いたことだけでは止まらず、方針の選択も聞き直しません。必須の依頼への回答に、確かめていない項目が残る間は、止まったままになります。[0.19.0への更新](#0190-への更新手順)でv1の結果への対応を終了します。更新の前に出した依頼（`v1`）に、更新の後で一部だけ回答があった場合は、`dev-cycle`が残りを新しい依頼として先に記録するので、必須の依頼の待ちは途切れません。
  - **`dev-cycle`を使うすべてのPCを、先に0.15.4以降へ更新してください。** 0.15.3までのヘルパーには、新しい形の依頼が見えず、必須の確認を待たずに次へ進みます（`diagnostics`に`unknown_record`と出るだけです）。問題になるのは、更新していないPCで、同じPRの続きを行う場合です。方針の選択や操作の依頼は、形が変わらないので、更新していないPCでも止まります。それへの新しい形の結果も、回答済みとは読まれず、依頼は待ちのままになります。
- package 0.16.0から、ほかの作業にも使っているセッションで`/dev-cycle 32`を実行すると、`dev-cycle`は、そのPR専用の新しいセッションで進めることを提案します（デスクトップアプリのみ）。以前は、長く使ったセッションでも、そのまま進めていました。選ぶと、新しい文脈のセッションが、短い指示とGitHubの記録から始めます。そのセッションで`/dev-cycle`を入力し直す必要はありません。途中の判断とマージの承認は、そのセッションのチャットで受けます。元のセッションで答えても、記録されず、答える場所を案内します。今のセッションで進めたいときは、「ここで」と答えるか、`/dev-cycle 32 ここで`と入力してください。セッションを作れない環境では、今までどおりです。進行中のPRと、GitHubの記録の形には、影響しません。
  - Skillの文面に版（`Skill version`）が入り、`status`と`check`が、導入済みの文面の版を返します。更新の前から続いているセッションと、会話が要約されたセッションは、Skillを読み直してから続けます。
  - **更新した後は、新しいセッションを始めるか、続けるセッションで`/dev-cycle 32`を入力し直してください。** 0.15.4までの文面には版の行がないので、気付く手がかりは、`status`が返す1文だけです。

- package 0.17.0から、専用のセッションで進める場合、途中の判断や確認の依頼は、元のセッション（`/dev-cycle`を入力したセッション）で尋ねます。以前は、専用のセッションのチャットで答えていました。専用のセッションは、依頼の記録を投稿しても尋ねず、必須の依頼ではそこで止まります。任意の依頼では、止まらずに続けます。元のセッションが、記録の冒頭の要点とリンクを示して答えを受け、結果を記録してから、専用のセッションに合図を送ります。専用のセッションは、結果の記録と合図がそろい、照らし合わせて合ったときだけ続けます。専用のセッションのチャットでの発言は、答えとして記録されません。最終確認とマージの承認は、今までどおり、専用のセッションのチャットで受けます。1つのセッションで進める場合は、今までどおりです。
  - 依頼のコメントの冒頭に、3行の要点が加わります。中と重い判断では、比較の表と図を入れます。非公開のページは、判断の重さではなく、公開できない部分があるときだけ使います。
  - 記録の形とヘルパーは、変わりません。0.16.0のセッションが投稿した要点のない依頼も、そのまま使えます。元のセッションは、要点がないことを伝えて、リンクを示します。
  - **元のセッションと専用のセッションは、どちらも0.17.0の文面で動かしてください。** 0.16.0の文面を読んだ専用のセッションは、自分のチャットで尋ねます。`status`が返す版で気付き、読み直します。

- package 0.17.1から、記録の一覧（`finding_statuses`、`cleanup_items`、`checks`、`items`、依頼の`carried_findings`）のひな形と決まりに、カンマの後に空白を入れないことを書き、例を2件以上にしました。以前は、Codexが`F1=open, F2=open`のように空白を入れると、ヘルパーが答えを受け付けず（`invalid_output`、`malformed_record`）、レビューが止まりました。ヘルパーと記録の形は、変わりません。空白のある一覧は、今までどおり受け付けません。
  - 導入済みの`request.md`を手で直した場合、通常の更新では変更済みの`dev-cycle`がスキップされます。強制更新は他のSkillもディレクトリごと置き換えることがあります。既定の対象はClaudeとCodexの両方です。
  - 必要な変更は導入先の外に退避し、`-Force -WhatIf`（`--force --dry-run`）で更新対象を確認してください。Claudeだけを更新する場合は、確認時と実行時の両方で`-Target claude`（`--target claude`）を指定します。この場合もClaude側の他のSkillが対象になります。
  - 表示された更新対象をすべて上書きしてよい場合に限り、対象の指定はそのままで`-WhatIf`（`--dry-run`）だけを外して実行してください。

- package 0.18.0では、コードレビューは毎回、新しいチャットでPR全体の差分を読みます。以前のPR用チャットは再開も削除もしません。登録済みのプロジェクトのチャットと過去のGitHub記録はそのまま使えます。手動の移行は不要です。`review`の`diff.required`は常に`full`、`close`の`temporary_chat.result`は常に`skipped`です。
- package 0.17.2で、`dev-cycle`の依頼文と報告の「Claudeが決めたこと」を「実装担当が決めたこと」に変えました。コメントには実際の担当名を書きます。過去のコメントや登録の移行は不要です。実装を開始できるのは引き続きClaude Codeだけです。

- package 0.19.0から、開いているPRの本文に`coding-agent-issue-link:v1`がある場合、[結び付いたIssueも含めて審査の前提を確認します](helper.md#issue-が結び付いた-pr-の審査)。実装の起動は引き続きClaude Codeだけです。
  - 更新後は`status`を読み直し、コードレビューと整合性の確認の両方で、依頼の先頭に`request.review_basis`の値を`review_basis`として写します。`null`なら必須の回答待ちや拒否、記録の不足などを確認し、解消まで依頼を止めます。Issue 未連携でも PR 上の必須の判断への回答があれば、この欄が必要です。項目のないPRでは従来どおりです。
  - 整合性確認が `blocked` で止まり、ユーザーが再開を指示したときは、Issue の有無によらず `request.resume_from` を依頼の先頭に写します。更新前に作成した再開依頼は作り直し、停止元が変わった場合は再度ユーザーに確認します。

watch／loopの4つのSkillは、`dev-cycle`が試験版でなくなるときに削除する予定です。それまでは、これまでどおり使えます。

## 公式資料

- [OpenAI: Build skills](https://developers.openai.com/plugins/build/skills)
- [Claude Code: Skills](https://code.claude.com/docs/en/skills)
