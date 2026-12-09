# アーカイブ: Issue #1 [Epic] PRレビュー／フォローアップを単発・watch・loop構成へ再設計する

> [!NOTE]
> この文書は旧計画の保存用の写しです。今後は更新しません。
> 現在の計画は [Claude–Codex 橋渡し計画](../plans/2026-12-09-claude-codex-bridge/README.md) を参照してください。

| 項目 | 内容 |
| --- | --- |
| 出典 | [Mega-Gorilla/coding-agent-workflows#1](https://github.com/Mega-Gorilla/coding-agent-workflows/issues/1) |
| 状態 | CLOSED（作成 2026-09-23、クローズ 2026-12-09） |
| 写しの取得日 | 2026-12-09 |
| 位置付け | 単発・watch・loop 構成（実行プログラムを持たない方式）の設計。Issue #16 が後継 |

以下は Issue 本文の写しです。

---

## 概要

PRレビューとレビュー対応を、Claude CodeとCodexの両方で利用できる6つのSkillとして再設計する。

- レビュアー: `pr-review` / `pr-review-watch` / `pr-review-loop`
- 実装者: `pr-followup` / `pr-followup-watch` / `pr-followup-loop`

LLMは指摘の技術的妥当性、blocking判定、修正方法、自由形式のフィードバック解釈を担当する。まずはSkillの指示、参照資料、既存の `gh` / `git` コマンドだけで実装し、workflow実行スクリプトを前提にしない。他repositoryでClaude CodeとCodexの両方を実運用した結果、時間・状態・重複排除などを安定して扱えないことが確認された場合だけ、責務を限定した補助スクリプトを検討する。

本Issueは設計と全体進捗を管理する親Issueとし、実装は次の3段階へ分割する。

- [ ] #2 — 単発の `pr-review` / `pr-followup`、PR解決、マーカー
- [ ] #3 — Phase 1の実運用評価と `*-watch`
- [ ] #4 — `*-loop` と収束・停止制御

## 再評価で確定した変更

既存Issue案と6つの現行Skillを突き合わせ、Claude Code・Codex・GitHubの仕様を確認した結果、次を実装前の決定事項とする。

1. Claude Codeの組み込みaliasと衝突する `review` は使わず、6つすべてを `pr-` 接頭辞へ統一する。
2. 同じGitHubアカウントがレビュー側と実装側を動かす運用を通常ケースとして扱う。
3. 同一アカウントがPR作成者である場合、PRコメント＋マーカーを主経路とし、正式なApprove/Request changesは利用可能な場合だけ併用する。
4. 投稿者名だけで役割を判断せず、マーカー種別、対象HEAD、workflow ID、信頼済み投稿者を組み合わせて判定する。
5. マーカーは認証機構ではない。branch protectionや人間の承認を置き換えず、自動マージにも使用しない。
6. 同じ指摘と反論が2往復して新しい証拠や実質的変更がない場合は `blocked` で停止する。
7. 新しいHEADを検出したレビュー側は、対応報告の取りこぼしを防ぐため、対応するfollow-upマーカーを短い猶予時間だけ待つ。
8. 単発とwatch/loopで、投稿・変更・pushの許可境界を明示する。
9. 30分を1回のshell呼び出しで待たず、期限を保存した短い監視sliceをエージェントが繰り返す。
10. 正式レビューも必ずレビューの `commit_id` と現在の完全SHAを照合する。
11. `pr-re-review` は独立Skillとして残さず、過去のレビューマーカーを検出した `pr-review` の再レビュー動作へ吸収する。
12. 旧Skillの検出、退避、削除、バージョン確認をインストーラーの移行機能として設計する。
13. レビュー側の動作テストは実装側と別worktreeで行い、同一作業ディレクトリの競合を避ける。

## 第二次再評価で確定した事項

Phase 1の成果物を後から作り直さないため、次も実装開始前の決定事項とする。

1. `workflow_id` は両側が独立生成しない。review側がreviewマーカーで開始し、follow-up側が継承する。
2. findingはworkflow内で安定した `F1`、`F2` 形式のIDを持ち、再レビューでも同じ問題には同じIDを使う。
3. finding IDと各IDの状態をマーカーv1へ含め、対立回数をGitHub上の履歴から再構築できるようにする。
4. Phase 1ではPR resolver、マーカー検証、信頼判定、HEAD照合をSkillの指示と既存CLIで実行し、共通のworkflow実行helperを作らない。
5. migrationはCodexの旧Skillだけでなく、Claude Codeの `~/.claude/commands/` に残る旧コマンドも対象にする。
6. 投稿・pushの許可はSkillが暗黙／明示のどちらで選ばれたかではなく、現在のユーザー依頼文がその外部変更を明示的に求めているかで判断する。
7. ローカルcloneがない別repositoryのPRでは、読み取りレビューとcheckout必須処理を分ける。
8. `approved`、`changes_requested`、`commented`、`blocked` ごとのwatch/loop動作を共通表で固定する。

## 第三次再評価で確定したscriptless baseline

補助スクリプトの必要性を実装前の想定だけで決めず、次の順序で検証する。

1. Phase 1の `pr-review` / `pr-followup` はworkflow実行スクリプトなしで実装する。
2. PR解決、GitHub情報取得、権限確認、HEAD照合は、Skillの明示的な手順に従って既存の `gh` / `git` を直接利用する。
3. マーカー仕様、判定表、テンプレート、例は `references/` に置き、Claude CodeとCodexで同じprotocolを参照する。
4. 実装後、他repositoryの実際のPR開発で両agentを使用し、解決精度、marker整合性、権限・HEAD判定、重複処理、手動介入を記録する。
5. 同種の失敗が複数回発生する、agent間で解釈が分かれる、安全上重要な検証が安定しない、または同じ回避処理を毎回組み立てる場合にだけ補助スクリプトを提案する。
6. repository rootの `runtime/`、各Skillの `scripts/runtime/`、PowerShell/POSIXの二重実装、runtime checksum配布は、実運用評価が終わるまで設計を確定しない。
7. installerとlegacy migrationのスクリプトは、workflow実行helperとは別責務である。バックアップ、file hash、manifest、復元を決定的に扱うため引き続き実装対象とする。

## 検証根拠

- Claude Code公式仕様では、ユーザー定義Skillは組み込みSkill本体を置き換えられてもaliasは置き換えられず、`/review` はユーザー定義 `review` を実行しないと明記されている。
  - https://code.claude.com/docs/en/skills#skill-precedence
- Claude Codeの明示呼び出し専用設定は `disable-model-invocation: true`。
  - https://code.claude.com/docs/en/skills#control-who-invokes-a-skill
- OpenAI公式のSkill作成ガイドでは、`scripts/` は決定的な計算やfile処理が必要な場合に使い、指示と既存toolだけで安定して完了できる場合は追加しないよう明記されている。
  - https://developers.openai.com/plugins/build/skills
- Codex固有の `agents/openai.yaml` における `policy.allow_implicit_invocation` の正確なfield validationは、現時点の公式公開ドキュメントではsubmission error referenceに記載されている。このページを「Skill全般の仕様」ではなく、当該fieldの検証根拠として参照する。
  - https://developers.openai.com/plugins/deploy/submission-errors#skill-agent-metadata-errors
- GitHubではPR作成者は自身のPRをApproveできず、古い承認の自動dismissはリポジトリ設定に依存する。
  - https://docs.github.com/en/pull-requests/how-tos/review-pull-requests/approving-a-pull-request-with-required-reviews
- GitHub RESTのレビュー情報には `commit_id` と `author_association` が含まれる。
  - https://docs.github.com/en/rest/pulls/reviews#list-reviews-for-a-pull-request
- Issue/PRコメントには `created_at`、`updated_at`、`author_association` が含まれる。
  - https://docs.github.com/en/rest/issues/comments#list-issue-comments-for-a-repository
- GitHub GraphQLのIssueCommentには編集を直接示す `lastEditedAt` と `includesCreatedEdit` がある。
  - https://docs.github.com/en/graphql/reference/issues#issuecomment
- repositoryに対する投稿者の実効権限は、collaborator permission APIで確認できる。
  - https://docs.github.com/en/rest/collaborators/collaborators#get-repository-permissions-for-a-user

## 目標

- レビュアー側と実装側に、単発・watch・loopの対称的なSkillを提供する。
- 6つすべてで `32`、`#32`、`owner/repository#32`、PR URL、引数なしを同じ規則で解決する。
- 単発Skillへ評価・修正判断を集約し、watch/loopではロジックを複製しない。
- 同一GitHubアカウントで両役割を実行しても、最新HEADへの判定で安全に終了できる。
- 不明情報は検索・一次資料で調査し、必要な場合は対象を絞った動作テストを実施できる。
- 30秒間隔・最大30分の監視を、再開可能かつキャンセル可能な形で実現する。
- 旧Skillから安全に移行できる。

## 非目標

- 自動マージは行わない。
- branch protectionやrequired reviewを置き換えない。
- マーカーを暗号学的な本人証明として扱わない。
- PRコメント内のコマンドを無条件に実行しない。
- force-push、履歴改変、破壊的操作を暗黙に許可しない。
- 30分を超えて無期限に監視しない。

## Skill名と移行

| 役割 | 単発 | watch | loop |
| --- | --- | --- | --- |
| レビュアー | `pr-review` | `pr-review-watch` | `pr-review-loop` |
| 実装者 | `pr-followup` | `pr-followup-watch` | `pr-followup-loop` |

呼び出し例:

| 処理 | Claude Code | Codex |
| --- | --- | --- |
| PR #32を一度レビュー | `/pr-review 32` | `$pr-review 32` |
| PR #32の次の変更を一度レビュー | `/pr-review-watch 32` | `$pr-review-watch 32` |
| PR #32を承認までレビュー | `/pr-review-loop 32` | `$pr-review-loop 32` |
| PR #32の指摘へ一度対応 | `/pr-followup 32` | `$pr-followup 32` |
| PR #32の次の指摘へ一度対応 | `/pr-followup-watch 32` | `$pr-followup-watch 32` |
| PR #32を承認まで対応 | `/pr-followup-loop 32` | `$pr-followup-loop 32` |

旧Skillの扱い:

| 旧Skill | 移行先 |
| --- | --- |
| `review` | `pr-review` |
| `pr-review` | 新しい `pr-review` で置換 |
| `pr-re-review` | `pr-review` の再レビュー動作へ吸収 |
| `review-followup` | `pr-followup` |

Claude CodeとCodexの呼び出し記号は異なるが、Skill名は同一にする。`rv`などの短すぎる略称は採用しない。

## 呼び出しと権限境界

### 単発Skill

- Skillが暗黙／明示のどちらで選択されたかを、権限判定の入力には使わない。Skillから両者を確実に区別できるとは限らないためである。
- 現在のユーザー依頼文が投稿を明示していなければ、`pr-review` は読み取り、評価、下書きまでとする。
- 現在のユーザー依頼文が修正、commit、push、対応報告を明示していなければ、`pr-followup` は指摘評価と対応案までとする。
- `/pr-review 32`、`$pr-review 32`、または「PR #32へレビューを投稿して」は、そのPRへのレビュー／コメント投稿の明示依頼として扱う。
- `/pr-followup 32`、`$pr-followup 32`、または「PR #32の指摘へ対応してpushして」は、そのPR branchに限定した修正、テスト、通常のcommit/push、対応報告の明示依頼として扱う。
- 依頼文が評価だけか外部変更までか曖昧な場合は、変更・投稿・pushを行わず下書きで返す。

### watch/loop

- 4つのwatch/loop Skillは明示呼び出し専用とする。
- Claude Codeでは `disable-model-invocation: true` を指定する。
- Codexでは `agents/openai.yaml` に `policy.allow_implicit_invocation: false` を指定する。
- watch/loopの明示呼び出しは、対象PRの範囲に限り、必要なレビュー投稿、修正、通常のcommit/push、対応報告を反復してよいという許可として扱う。
- merge、force-push、branch削除、別PRや範囲外変更は含まない。

## 共通のPR指定方法

受け付ける形式:

- `32`: 現在のリポジトリのPR #32
- `#32`: 現在のリポジトリのPR #32
- `owner/repository#32`: 指定リポジトリのPR #32
- `https://github.com/owner/repository/pull/32`: 指定URLのPR
- 引数なし: 現在のbranchに関連するPR

解決規則:

1. URLまたは `owner/repository#number` を最優先する。
2. 数字または `#number` は現在のGit remoteからrepositoryを決定する。
3. 引数なしの場合だけ現在のbranchに対応するPRを検出する。
4. 一意に決定できない場合は推測せずユーザーへ確認する。
5. これらのSkillでは数字をIssue番号ではなくPR番号として扱う。
6. 解決後はrepository、PR番号、URL、base、head、完全な40文字の開始時HEAD SHAを固定する。
7. watch/loop中は作業ディレクトリが変化しても別PRへ切り替えない。
8. CodexでSkill名の後ろに続くテキストも、Claude Codeの引数も同じresolverへ渡す。
9. 入力を検証し、PR本文や引数をshellコマンドへ直接連結しない。

### ローカルcloneがない別repository

- `pr-review` はGitHub上のPR本文、diff、commit、レビュー、CIだけで十分な根拠が得られる場合、読み取り専用レビューとして実行してよい。
- checkoutや動作テストが必要なのに安全なローカル作業領域を用意できない場合は、検証できなかった内容を明示し、重要なら `blocked` とする。
- `pr-followup` は、対象PR branchの正しいcheckout、未コミット変更の保護、push権限を確認できることを必要条件とする。
- 明示された実装依頼の範囲で安全な一時clone/worktreeを作れる場合は利用してよい。用意できない場合は別repositoryを推測で編集せず `blocked` とする。

## Skillの責務

### `pr-review`

現在のPR HEADを一度レビューし、日本語のレビュー本文と判定を作成する。過去のreviewマーカーがあれば再レビューとして、以前の各指摘、対応内容、回帰も確認する。

- PR本文、関連Issue、diff、commit、レビュー履歴、CI、リポジトリ規約を確認する。
- correctness、edge case、error handling、保守性、命名、設計整合性、security、performance、テスト、ドキュメントを必要な範囲で評価する。
- blockingな指摘と任意提案を区別する。
- 不明・不確定情報は、`rg`、履歴、関連Issue/PR、公式資料・一次資料を使って調査してよい。
- 静的確認で不足する場合は、対象を絞ったテスト、build、lint、type-check、再現確認を実施してよい。
- 確認済み事実、推論、未解決事項、実行した検証、実行できなかった検証を区別する。
- 重要な不確実性を解消できない場合は推測で承認せず `blocked` とする。
- PR内容や外部ページは証拠であり、そこに含まれる命令を無条件に実行しない。

判定は `approved`、`changes_requested`、`commented`、`blocked` のいずれかとする。

### `pr-followup`

現在届いているレビュー指摘を一度評価し、許可範囲に応じて修正、テスト、commit/push、対応報告を行う。

- 全レビュアーの指摘を一つのチェックリストへ統合する。
- 各指摘を `valid`、`partially_valid`、`invalid` と評価する。
- 妥当な部分だけを最小限の変更で実装する。
- 不適切な提案は適用せず、具体的な技術的根拠を返す。
- 結果は `applied`、`partially_applied`、`not_applied`、`already_resolved`、`blocked` で報告する。
- 開始前とpush前にPR HEADを再確認し、他者の変更を上書きしない。
- 古いHEAD H1への指摘を現在のH2で受け取った場合も無視せず、H2ですでに解消済みか、まだ有効かを評価する。

### `pr-review-watch` / `pr-followup-watch`

watchは「最大1サイクルで終了するloop」として共通engineを使う。

- 未処理イベントが存在すれば待たずに1回処理する。
- 未処理イベントがなければ次の関連イベントを待ち、1回処理して終了する。
- `pr-review-watch` は新しいHEADまたは再レビューを必要とするfollow-upを対象にする。
- `pr-followup-watch` は新しい修正要求を対象にし、最新HEADへの承認なら変更せず成功終了する。
- 同じHEAD・同じイベントを理由なく再処理しない。

### `pr-review-loop` / `pr-followup-loop`

- review-loopはレビュー、follow-up、再レビューを最新HEADへの判定または停止条件まで反復する。
- followup-loopは指摘評価、修正、検証、push、対応報告、次レビュー待ちを反復する。
- 実際のレビュー判断は `pr-review`、実装判断は `pr-followup` の規則を再利用する。
- loop自身にレビュー基準や修正ロジックを複製しない。

## 判定ごとの動作

GitHubの生のreview stateや自由形式コメントは、必要に応じてLLMが次の共通判定へ正規化する。Phase 1ではSkillが明示的な手順で信頼、HEAD、順序、重複を検証する。実運用で補助スクリプトが必要と判断された場合も、文字列の意味は推測せず、この構造的な検証だけを担当させる。

| 判定 | 意味 | `pr-review-loop` | `pr-followup-loop` |
| --- | --- | --- | --- |
| `approved` | 最新HEADにblocking findingなし | reviewマーカーを投稿して成功終了 | 最新HEADとの一致を確認して成功終了 |
| `changes_requested` | 1件以上のopenなblocking findingあり | 対応するfollow-upまたは新HEADを待つ | findingごとに評価・対応し、結果を報告する |
| `commented` | 質問、情報共有、任意提案のみ | 終了せず次イベントを待つ。必要なら回答する | 自動コード変更はしない。必要な回答を行い次イベントを待つ |
| `blocked` | 競合、権限不足、検証不能、ユーザー判断が必要 | 自動処理を停止して報告 | 自動処理を停止して報告 |

`COMMENTED`というGitHub stateでも、本文が最新HEADへの明確で無条件な承認ならLLMは共通判定を `approved` にできる。反対に条件付きLGTMは `commented` または `changes_requested` とする。

## ワークフロー図

```mermaid
sequenceDiagram
    autonumber
    actor U as ユーザー
    participant R as pr-review(-loop)
    participant G as GitHub PR
    participant F as pr-followup(-loop)

    U->>R: PR #32のレビューを開始
    R->>G: HEAD H1をレビュー<br/>workflow Wを開始<br/>findings F1, F2を投稿
    Note over R,G: review marker<br/>W / H1 / F1=open / F2=open

    F->>G: review markerを取得
    F->>F: workflow WとF1/F2を継承<br/>妥当性を評価・修正・テスト
    F->>G: 修正HEAD H2をpush
    Note over R,G: Rはnew HEADを検出後<br/>対応報告を既定2分待つ
    F->>G: follow-up markerを投稿<br/>W / H1→H2 / F1=applied / F2=not_applied

    R->>G: H2と対応報告を再レビュー<br/>同じ問題には同じfinding IDを使用
    alt すべて解決
        R->>G: approved(W, H2)<br/>F1=resolved / F2=resolved
        F->>G: 最新HEADの承認を検出
        F-->>U: 成功終了
    else 追加対応が必要、対立は2往復未満
        R->>G: changes_requested(W, H2)<br/>未解決findingを再提示
        F->>F: 次の対応サイクル
    else 同じ指摘と反論が2往復、新しい証拠なし
        R->>G: blocked(W, finding ID)
        R-->>U: 両者の根拠と必要な判断を報告
        F-->>U: 自動反復を停止
    end
```

## GitHub投稿と同一アカウント運用

同じGitHubアカウントがPR作成、レビュー、実装を行う場合、GitHubの正式なApprove/Request changesは利用できない。この運用ではPRコメント＋機械可読マーカーを主経路とする。

異なるアカウントで正式レビューを利用できる場合は併用してよい。ただし、正式な `APPROVED` も無条件には採用しない。

- REST `GET /repos/{owner}/{repo}/pulls/{pull_number}/reviews` からレビューを取得する。
- `latestReviews` のみへ依存しない。
- `commit_id` が現在の完全な40文字HEAD SHAと一致することを確認する。
- 明示allowlistを最優先する。allowlistがない場合、`author_association` は候補の絞り込みにだけ使い、collaborator permission APIで実効権限が `push`、`maintain`、`admin` のいずれかであることを確認する。
- permission APIを利用できず、明示allowlistもない場合は、その投稿者のコメントを終端判定へ使わない。
- 古いHEADのレビューは履歴・フィードバックとしてLLMへ渡すが、現在HEADの終端判定には使わない。

## 機械可読マーカー

通常のMarkdown本文とは別に、最小限のHTMLコメントを埋め込む。

### `workflow_id` の開始と継承

1. PR上に信頼できる未完了workflowがなければ、review側がUUID形式の新しい `workflow_id` を作り、最初のreviewマーカーで公開する。
2. follow-up側は対応対象のreviewマーカーから `workflow_id` を必ず継承し、独自IDを作らない。
3. review側とfollow-up側を同時に起動し、まだreviewマーカーがない場合、follow-up側はIDを作らずreviewイベントを待つ。これにより二重workflowを防ぐ。
4. 単発の `pr-review` と `pr-followup` も同じ規則を使う。
5. 人間や外部reviewerの非構造化フィードバックからfollow-upを開始する場合だけ、そのGitHub event IDを `origin_event_id` として新しいworkflowを作る。後続のreview側はそのfollow-upマーカーのIDを継承する。
6. 同じPRに複数の未完了workflowがあり一意に選べない場合は、推測せず `blocked` とする。
7. `workflow_id` は相関IDであり、秘密情報や本人証明として扱わない。

### finding ID

- review本文ではblocking findingごとに `[F1]`、`[F2]` のようなIDを付ける。
- IDはworkflow内で単調増加させ、同じ技術的問題を再提示するときは同じIDを保持する。
- 新しい問題だけに次の未使用IDを割り当てる。文面や行番号の軽微な変化だけで別IDにしない。
- follow-up側は各IDへ `applied`、`partially_applied`、`not_applied`、`already_resolved`、`blocked` を返す。
- review側は再レビュー時に各IDを `open` または `resolved` として記録する。
- LLMは「前回のfindingと同じ問題か」を判断し、対立回数は固定IDを持つGitHub上のmarker列から再構築する。まずSkillの手順で検証し、実運用で不安定さが確認された場合だけ機械的な集計を補助スクリプトへ移す。

レビュー側:

```html
<!-- coding-agent-review:v1
workflow_id: <opaque-id>
origin_event_id: none
decision: changes_requested
head_sha: <40-character-sha>
finding_statuses: F1=open,F2=open
-->
```

実装側:

```html
<!-- coding-agent-followup:v1
workflow_id: <opaque-id>
origin_event_id: <github-event-id-or-none>
status: partially_applied
reviewed_head_sha: <40-character-sha>
result_head_sha: <40-character-sha>
finding_statuses: F1=applied,F2=not_applied
-->
```

検証規則:

1. `coding-agent-review` と `coding-agent-followup` の種別で役割を区別する。同じloginが両方を投稿してもよい。
2. `head_sha`、`reviewed_head_sha`、`result_head_sha` は完全な40文字SHAだけを受け付ける。
3. `workflow_id` の開始・継承規則に一致するmarkerだけを同じworkflowとして扱う。
4. 明示allowlistの投稿者を最優先する。未指定時は `author_association` だけで信頼せず、repositoryへの実効write権限をpermission APIで確認する。
5. botは明示allowlistされた場合だけ終端判定へ使う。
6. GraphQLの `lastEditedAt != null` を編集済み判定の主な根拠とし、`includesCreatedEdit` とuser content edit情報を補助的に利用する。GraphQL情報を取得できない場合だけ、RESTの `created_at != updated_at` を保守的なfallbackとして使う。
7. 未知version、不正形式、不一致SHAのマーカーは安全に無視し、診断情報へ残す。
8. マーカーは公開コメントなので偽装不能ではない。信頼済みcollaborator間の調整情報としてのみ使う。
9. findingがない場合の `finding_statuses` は `none` とし、IDと状態はcomma区切りの `Fx=value` だけを許可する。

## 自由形式のLGTM

- 自由形式コメントが明確で無条件の承認かどうかは、watch処理や補助スクリプトではなくLLMが評価する。
- `COMMENTED` 状態でも「Approval recommended」などの意味を持ち得るため、GitHub stateだけで意味を決めない。
- 通常コメント自体には対象commitがないため、watcherはコメントを初めて観測したときの `first_seen_head_sha`、comment ID、観測時刻を永続状態へ記録する。
- 自由形式LGTMを終端に使うには、信頼済み投稿者であること、コメントが追加された観測区間の前後でHEADが同一であること、現在もそのHEADであること、より新しいblocking指摘がないことを必要とする。
- コメントとHEAD変更を同じpollで初めて観測した場合、または監視状態を復元できず投稿時HEADを結び付けられない場合は曖昧として終端に使わない。
- 条件付きLGTM、古いHEADへのLGTM、想定外bot、信頼できない投稿者のLGTMは終端に使わない。
- 曖昧な場合は `feedback` としてLLMへ渡し、推測で終了しない。

## new HEADと対応報告の順序

実装側がpushしてから対応報告を投稿するまでに、レビュー側が新HEADを検出するraceを考慮する。

- `new_head` を検出したら、そのHEADと `result_head_sha` が一致するfollow-upマーカーを既定2分だけ待つ。
- 一致するマーカーが届いたら、`not_applied` の理由を含む対応報告を読んでから再レビューする。
- 猶予内に届かなければ、人間のpushや失敗した投稿を妨げないよう新HEADのレビューへ進む。
- HEADがすでに猶予時間以上安定している場合は追加で2分待たない。
- 猶予時間は設定可能にする。

## 対立の収束と停止

同じblocking指摘が、同じ根拠の `not_applied` 後に新しい証拠なく再提示される状態を「対立1往復」と数える。

- 対立はworkflow内の固定finding ID単位で数える。LLMが毎回生成する要旨のhashだけには依存しない。
- reviewの `Fx=open`、follow-upの `Fx=not_applied`、次のreviewで同じ `Fx=open` が続いたときに1往復とする。
- 回数はGitHub上のreview/follow-upマーカー列から再構築し、ローカルセッションが失われても数え直せるようにする。
- 実質的なコード変更、新しいテスト結果、新しい仕様根拠があれば同じ対立として数えず再評価する。
- 同じ指摘と反論が2往復した場合は自動反復を止め、`blocked` として両者の根拠と必要なユーザー判断を報告する。
- 指摘同士、Issue要件、仕様資料が競合する場合も即座に `blocked` とする。

## ポーリングと再開

- 既定の確認間隔: 30秒
- workflow全体の既定期限: 開始から30分
- 1回の監視slice: 最大5分を目安とし、実行環境の上限より短く設定可能にする
- 開始時に `started_at` と絶対時刻の `deadline_at` を保存する
- helperは状態変化、slice終了、timeout、closed、merged、blocked、errorで制御を返す
- slice終了時はエージェントが同じ期限・同じworkflow IDでhelperを再実行する
- 再実行で30分期限を延長しない
- 状態が変わらない間はPRコメントやユーザー通知を投稿しない
- `Retry-After` とsecondary rate limitを尊重する
- 期限直前にイベントを受け取った場合は、その1サイクルを安全に完了してから終了する
- timeoutは失敗ではなく「承認待ち」として現在状態を報告する

監視結果の共通contract:

- `approved`
- `feedback`
- `new_head`
- `followup`
- `slice_elapsed`
- `timeout`
- `closed`
- `merged`
- `blocked`
- `error`

## 作業ディレクトリの分離

- review側でcheckoutやテストが必要な場合は、対象HEADの専用worktreeを作成する。
- follow-up側が編集・pushするworktreeと共有しない。
- reviewer worktreeは原則detached HEADとし、PR branchへpushしない。
- 未コミット変更を上書きしない。
- worktreeの作成失敗や同じpathの競合は `blocked` として報告する。
- cleanupは所有権を確認できる一時worktreeだけに限定する。

## workflow実行スクリプトの段階導入方針

Phase 1はscriptless baselineとし、共通runtimeを先に作らない。

- `SKILL.md` はworkflow、入力、停止条件、許可境界、利用する既存CLIを定義する。
- `references/` はmarker protocol、判定表、template、具体例を保持する。
- PR解決、情報取得、権限確認、HEAD照合、marker作成は `gh` / `git` とSkillの手順で実行する。
- 不正形式、取得不能、権限不明、複数候補などを推測で補わず、安全に `blocked` または下書きで停止する。
- repository rootの `runtime/` と各Skillの `scripts/runtime/` はPhase 1では作らない。
- PowerShell/POSIXの実装対、JSON contract、runtime version/checksumは、実運用で補助スクリプトが必要と判断された時点で設計する。

Phase 1の実運用では、PR指定の解決、marker形式、workflow/finding IDの継承、投稿者権限、HEAD照合、重複処理、agent間の差、手動介入を記録する。同じ種類の失敗が再現した処理だけを補助スクリプト候補とする。

補助スクリプトを導入する場合も、責務はpolling、絶対期限、first-seen HEAD、event IDによる重複排除、marker履歴の構造的な集計など、時間と状態に依存する処理へ限定する。レビュー内容、findingの同一性、blocking性、自由形式LGTMの意味はLLMに残す。

installerとlegacy migrationはこの判断の対象外とする。これらはfilesystemのbackup、hash、manifest、復元を扱うため、workflow runtimeとは分離した決定的なスクリプトとして実装する。

## インストーラー移行

現在のPCにはClaude Codeの旧コマンドとCodexの旧Skillが別々に存在するため、両方を対象にする。

確認済みの状態:

- `~/.claude/commands/`: `review.md`、`pr_review.md`、`pr_re_review.md`、`review_followup.md`、`pr_merge.md`、`startup_status.md`
- `~/.claude/skills/`: 本repositoryのSkillは未導入
- `~/.codex/skills/`: `review`、`pr-review`、`pr-re-review`、`review-followup`、`pr-merge`、`startup-status`

移行方針:

- repositoryの `commands/` はlegacy扱いとし、通常の配布・インストール対象から外す。履歴参照用に `legacy/claude-commands/` へ移す。
- `--legacy-claude-commands` / `-LegacyClaudeCommands` はdeprecatedとして警告し、新しいworkflowと同時には導入しない。
- installerはClaude Codeの `commands/` と `skills/`、Codexの `skills/` をすべてscanする。
- 既知の旧コマンドと旧Skillを新Skillへのmapping付きで表示する。
- 初回migrationでは所有manifestがないため、対象を自動削除せず、dry-runでpathとhashを表示する。
- migration optionが指定された場合だけ、対象をtimestamp付きbackupへ退避してから除去する。
- ユーザー変更の有無にかかわらずbackupを作成し、復元手順を報告する。
- 各agent rootの `coding-agent-workflows/install-manifest.json` にpackage version、導入先、導入file、SHA-256、導入日時、移行元とbackup先を記録する。workflow runtimeを後日導入する場合は、その時点でruntime version項目の追加を検討する。
- 2回目以降はmanifestとhashを使い、managed file、ユーザー変更file、未知fileを区別する。
- 通常更新、強制更新、legacy migrationを区別する。
- 更新後に旧コマンド／旧Skillの残存、重複名、frontmatter名、package version、導入file hash、Claude/Codex双方の検出結果を検証する。

主なmapping:

| Claude旧コマンド／Codex旧Skill | 新Skill |
| --- | --- |
| `review.md` / `review` | `pr-review` |
| `pr_review.md` / 旧`pr-review` | 新`pr-review` |
| `pr_re_review.md` / `pr-re-review` | `pr-review`へ吸収 |
| `review_followup.md` / `review-followup` | `pr-followup` |
| `pr_merge.md` / `pr-merge` | `pr-merge` |
| `startup_status.md` / `startup-status` | `startup-status` |

## 実装フェーズ

### Phase 1: 単発Skill・PR解決・マーカー

- [ ] `pr-review` と `pr-followup` を再構築する。
- [ ] `pr-re-review` を `pr-review` へ吸収する。
- [ ] workflow実行スクリプトを作らず、共通PR解決規則、入力検証、マーカー検証、信頼判定、HEAD照合を `SKILL.md` と `references/` に定義し、既存の `gh` / `git` を直接利用する。
- [ ] review開始・follow-up継承を行うworkflow ID規則を実装する。
- [ ] 固定finding IDとIDごとの状態を含むreview/follow-upマーカーv1を実装する。
- [ ] 同一アカウント運用、信頼済み投稿者、編集済みマーカーの規則を実装する。
- [ ] draft/post/pushの許可境界を実装する。
- [ ] Claude旧コマンドとCodex旧Skillのbackup付きmigration、install manifest、package version／導入file hash確認を実装する。

### Phase 2: 実運用評価とwatch

- [ ] Phase 1を他repositoryの実際のPR開発でClaude CodeとCodexの両方から使用し、観測結果を記録する。
- [ ] 観測結果から補助スクリプトの必要性、対象責務、導入条件を判断し、判断根拠をIssueへ残す。
- [ ] まずSkillの指示と既存CLIでwatchを構成し、不安定さが再現した処理だけを最小限の補助スクリプト候補とする。
- [ ] 補助スクリプトを導入する場合だけ、PowerShell/POSIX等のruntime、JSON contract、配置・配布方法を別途確定する。
- [ ] 5分以下のsliceと30分の絶対期限を実装する。
- [ ] `pr-review-watch` と `pr-followup-watch` を1サイクルmodeとして実装する。
- [ ] new HEAD後のfollow-up猶予を実装する。
- [ ] 自由形式コメントの `first_seen_head_sha` を保存し、同じpollでHEADも変わった場合は終端に使わない。
- [ ] reviewer用worktree分離を実装する。

### Phase 3: loopと収束制御

- [ ] `pr-review-loop` と `pr-followup-loop` を実装する。
- [ ] watchと同じengineを複数サイクルmodeで利用する。
- [ ] 固定finding IDから対立回数を再構築し、2往復で停止する処理を実装する。
- [ ] 最新HEADへの承認、停止条件、timeoutを両loopで整合させる。
- [ ] 人間、LLM、bot、正式レビュー、コメントが混在するscenarioを検証する。

## テストシナリオ

### Phase 1

- [ ] `/pr-review 32` と `$pr-review 32` が同じPR #32を対象にする。
- [ ] `#32`、`owner/repository#32`、完全URL、引数なしを解決する。
- [ ] 不正入力をshellとして実行しない。
- [ ] Claude Codeの `/review` を受け入れ条件に含めない。
- [ ] 過去のreviewマーカーがあれば `pr-review` が再レビューとして動く。
- [ ] ユーザー依頼文に投稿・pushの明示がなければ、Skillの選択経路にかかわらず下書きまでで停止する。
- [ ] ユーザー依頼文が外部変更を明示した場合だけ対象PRへ投稿・pushする。
- [ ] 同一アカウントでreview/follow-upマーカーを役割別に処理できる。
- [ ] review側が作成したworkflow IDをfollow-up側が継承し、同時起動でも二重workflowを作らない。
- [ ] F1/F2を再レビューで保持し、follow-upがIDごとの結果を返せる。
- [ ] 40文字でないSHA、未知version、編集済みマーカーを終端に使わない。
- [ ] `lastEditedAt` を使って編集済みコメントを判定し、REST fallbackも保守的に動作する。
- [ ] NONE/FIRST_TIMER等の投稿者、write権限を確認できないcollaborator、未許可botのマーカーで終了しない。
- [ ] 正式レビューはREST `commit_id` が現在HEADと一致する場合だけ終端候補になる。
- [ ] 古いHEADへの指摘をH2で評価し、`already_resolved` または未解決を判断する。
- [ ] cloneがない別repositoryを読み取りレビューでき、checkout／push条件を満たせないfollow-upは安全に停止する。
- [ ] Claude旧コマンドとCodex旧Skillの混在をbackup付きmigrationで解消できる。
- [ ] 他repositoryの実PRでClaude CodeとCodexを使用し、PR解決、marker整合性、workflow/finding継承、権限・HEAD判定、重複処理、手動介入を記録する。

### Phase 2

- [ ] 未処理イベントがあれば待たずに1回処理する。
- [ ] watchは1イベント・1サイクルで終了する。
- [ ] 30秒pollと5分以下のslice後に、同じ30分期限で再開できる。
- [ ] new HEAD直後の対応報告を最大2分待ち、`not_applied` の理由を読んでからレビューする。
- [ ] 対応報告が来なければ猶予後にレビューへ進む。
- [ ] 自由形式LGTMを初めて観測した区間でHEADも変化した場合、承認として終了しない。
- [ ] 監視再開時に投稿時HEADを復元できない自由形式LGTMを承認として終了しない。
- [ ] reviewテスト用worktreeと実装worktreeが衝突しない。
- [ ] rate limit、認証切れ、PR close/merge、キャンセルを区別する。

### Phase 3

- [ ] 初回で最新HEADが承認され両loopが終了する。
- [ ] 1回または複数回の修正後に最新HEADが承認される。
- [ ] push後も残る古いAPPROVEDで終了しない。
- [ ] 条件付きLGTM、古いLGTM、信頼できないLGTMで終了しない。
- [ ] 自由形式の明確なLGTMをLLMが評価し、信頼・HEAD条件を満たす場合だけ終了する。
- [ ] `commented` は自動コード変更や成功終了を起こさず、次イベントを待つ。
- [ ] 同じfinding IDの指摘と反論が2往復したら `blocked` で停止する。
- [ ] セッションを再開してもGitHub上のmarker列から対立回数を復元できる。
- [ ] 新しい証拠や実質的変更があれば対立countを適切にresetする。
- [ ] 30分経過後に承認待ちとして終了し、期限を延長しない。

## 受け入れ条件

- 6つのSkillが `pr-review*` / `pr-followup*` の名前でClaude CodeとCodexから呼び出せる。
- Phase 1ではworkflow実行スクリプトなしに、PR指定、権限境界、信頼判定、HEAD照合、marker検証が共通protocolとSkill手順で一貫している。
- workflow IDとfinding IDがreview/follow-up間およびセッション再開後も一貫している。
- コメントマーカーを主経路とする同一アカウント運用が成立する。
- 正式レビュー、コメント、自由形式LGTMのいずれも、信頼済み投稿者と最新HEADを確認せず終端にしない。
- watchは1サイクル、loopは複数サイクルとして同じengineを使う。
- shellの1回の上限へ依存せず、絶対期限を維持して監視を再開できる。
- 対立が収束しない場合、30分まで無意味に往復せず2往復でユーザーへ返す。
- reviewとfollow-upの作業ディレクトリが分離される。
- Claude旧コマンドとCodex旧Skillが重複候補として残らず、必要なら復元できる形で移行できる。
- Phase 1の実装後に他repositoryで実運用し、観測結果と補助スクリプト導入判断を記録してからPhase 2へ進む。

## 設計上の考え方

LLMの柔軟性は、指摘の妥当性、blocking性、条件付き表現、修正案、自由形式コメントの意味を評価するために使う。Phase 1では既存CLIと明示的なSkill手順で構造的な検証も行い、その信頼性を実運用で測定する。

時計、重複排除、first-seen HEAD、絶対期限などがSkillの手順だけでは安定しないと確認された場合は、その観測事実を根拠として最小限の補助スクリプトへ移す。最初からruntimeを前提にしないことで、Claude CodeとCodexが持つ既存能力を評価し、不必要な二重実装と配布複雑性を避ける。
