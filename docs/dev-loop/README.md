# Dev Loop の開発計画

[開発 Epic #108](https://github.com/Mega-Gorilla/coding-agent-workflows/issues/108) · [設計 #106](https://github.com/Mega-Gorilla/coding-agent-workflows/issues/106) · [DB と担当交代の仕様案](storage.md)

**1 PR・1 PC・1実装セッション。** リポジトリと PR 番号の組ごとに、実装できるのは同時に 1 台の PC 上の 1 セッションだけとする。担当者、実装エージェント、PC、セッション、作業状態、対象版、次に必要な操作を確認できるようにする。Codex から始め、次に Claude Code でも同じ手順を検証する。

**利用先のブランチ**　`dev-loop` はこのツール自体の開発先。利用先では [既存 PR の作業ブランチとマージ先](design/workflows.md#利用先のブランチ管理)を維持し、本人の作業フォルダーを切り替えない。Issue からの新規作成は後続で扱う。

## 詳細計画

1. [全工程での調査と実装計画](design/research-and-plan.md)で、内部調査と外部調査の呼び出し、[必須調査の条件](design/research-and-plan.md#外部調査と本人への報告)、本人への報告、[全実装計画のレビューと再レビュー条件](design/research-and-plan.md#計画を再レビューする条件)をたどる。[Compound Engineering の流用範囲](design/research-and-plan.md#compound-engineering-から流用する範囲)と[類似リポジトリの技術調査](research.md)に採用理由を残す。
2. [技術設計の全体図](design/architecture.md)から、[技術選定](design/technology.md)、[処理の流れ](design/workflows.md)、[DB](design/database.md)、[API](design/api.md)、[権限](design/security.md)、[運用](design/deployment.md)、[試験](design/testing.md)へ進む。

[比較 PR #113](https://github.com/Mega-Gorilla/coding-agent-workflows/pull/113) を経て PostgreSQL を選定した。[開発言語の比較](research.md#開発言語の比較)を経て、初版の API・CLI・試験は Node.js＋TypeScript に統一する。各ライブラリは候補。実装で不都合が分かったら、合意した保証、権限、費用、運用範囲を守れる範囲で、実装担当が理由を残して設計と試験も更新する。

[#107](https://github.com/Mega-Gorilla/coding-agent-workflows/pull/107) と [#109](https://github.com/Mega-Gorilla/coding-agent-workflows/pull/109) の計画を基に、**Windows 1 台での Codex 実装と独立した Codex 審査**を先に実証する。次に作る[個人利用先行版](design/personal-preview.md)では、GitHub に投稿せず手元で結果を確認する。

| 確認したいこと | 参照先 |
| --- | --- |
| どの順で作り、どの段階で本人が決めるか | [実装と PR の分割](implementation.md) |
| リポジトリに何を蓄積し、PR ごとに何を確かめ直すか | [DB 設計の 5 原則](storage.md#db-設計の-5-原則)・[開発知識の使い方](storage.md#リポジトリの開発知識)・[関連付けの比較試験](research/repository-scope.md) |
| どこまで DB に残し、ログが消えたらどうするか | [保存の分担](storage.md#どの情報をどこで確かめるか)・[過去の出力量に合わせた比較試験](research/log-storage.md) |
| どの事実を保存し、どんなときに止めるか | [記録・操作・復元後の扱い](records.md) |
| 旧 CAW の手順をどこまで共通化するか | [Skill の構成と権限](skills.md) |
| レビュー指摘を受けたら、どの試験を残すか | [判断順と受け入れ条件](design/testing/review.md)・[一時領域の権限](design/security.md#コード審査での検証)・[早期相談](skills.md#早めに本人に相談する場面) |
| 実装する箇所の試験はどこにあるか | [段階一覧](design/testing.md)・[記録と担当](design/testing/records.md)・[調査と計画](design/testing/agents.md)・[言語比較と SQL の実測](research/prototypes.md) |
| 以前の停止事例をどう再現し、合否を判定するか | [予備試験と受け入れ条件](verification.md) |

## 現行 CAW との分担

| 項目 | [現行 CAW](https://github.com/Mega-Gorilla/coding-agent-workflows/issues/16) | Dev Loop |
| --- | --- | --- |
| 開発担当と PR のマージ先 | Claude Code、`main` | Codex、`dev-loop` |
| 利用時の実装担当 | Claude Code | 明示的に選んだ Codex または Claude Code |
| 入口 | `/dev-cycle` | `$dev-loop`、`/dev-loop` を予定 |
| 作業履歴 | GitHub と照合用 JSON | DB に依頼、作業、判断、結果、投稿の対応を残す |
| 配布 | CAW の既存手順 | 専用の配布物と版を用意する。現在は設計段階 |

分岐元は [CAW 0.18.3](https://github.com/Mega-Gorilla/coding-agent-workflows/commit/5776af5a627bb684c23603e1538f13afa9d0c5e6)。このブランチの開発は専用の作業ツリーで行う。変更は小さな作業ブランチから `dev-loop` に PR を出す。CAW の機能追加を待たず、必要な修正だけを調べて取り込む。新しい配布物ができるまで分岐元のインストーラーを Dev Loop の導入に使わない。

両者には別の Skill、インストーラー、管理台帳、設定、チャット登録、一時領域、ログ、投稿の識別子を用意する。片方の更新・削除・片付けで他方が変わらないことを確認する。[CAW の PR ロック](https://github.com/Mega-Gorilla/coding-agent-workflows/blob/5776af5a627bb684c23603e1538f13afa9d0c5e6/skills/dev-cycle/scripts/lib/chats.mjs#L207-L213) は[保存先に依存する](https://github.com/Mega-Gorilla/coding-agent-workflows/blob/5776af5a627bb684c23603e1538f13afa9d0c5e6/skills/dev-cycle/scripts/lib/lock.mjs#L26-L33)。**同じ PR を両方の仕組みで進めない。** 試験は専用 PR で行い、旧 PR、旧 JSON、承認を自動移行しない。

## 別の PC で続きを始めたいとき

1. 未着手なら担当を申請する。担当中は実装セッションが定期的に稼働を知らせる（Heartbeat）。他の端末からの閲覧や独立審査に実装権限は付かない。
2. 通常は作業を止め、変更を共有し、必須の回答待ち・実行中の処理・予約中を含む未確定の投稿を解消して明示解放する。すぐに交代できる。通信断では担当取得または最後の Heartbeat 受理から 90 秒で応答不明、5 分で担当権限が自動失効する（初期値）。
3. [引き継ぎ条件](storage.md#担当の状態と引き継ぎ)を確認し、権限のある利用者が明示的に申請する。期限切れ後は元の PC も再申請が必要。取得できるのは 1 組だけ。未解決の問題は残り、以前のマージ許可は使えない。

[親子方式](https://github.com/Mega-Gorilla/coding-agent-workflows/issues/83)では同じ PC の子だけが実装する。親は本人判断と最終承認の窓口となる。親がマージする場合は子の実装を止め、担当を解放せずに対象版と現担当を再確認する。有効期限内の同じ担当世代に登録した親だけが、本人の明示承認を受けて実行できる。

## 利用者から見える流れ

図は正式な担当と投稿を使う B 以降を示す。A では[手元での確認](design/personal-preview.md#実装する順序)までを先に通す。

```mermaid
flowchart TD
    A["既存 PR を指定"] --> B["現担当・対象版・未送信の変更を確認"]
    B --> C{"この PC と実装セッションに担当権があるか"}
    C -->|いいえ・不明| D["担当と状態、取得・再開の条件を表示"]
    C -->|はい| Q["内部調査・必要な外部調査・結果の報告"]
    Q -->|本人の判断が必要| M
    Q -->|条件が明確| T{"承認済みの計画内か"}
    T -->|初回・計画変更| V["計画の作成・改訂と独立した Codex のレビュー"]
    V -->|要修正| Q
    V -->|本人判断待ち| M
    V -->|計画承認| X["計画の適用範囲・現況・権限を照合"]
    T -->|計画内の修正| X
    X -->|着手条件を満たす| E["実装と試験"]
    E --> F["独立した Codex が毎回新しいチャットで全差分を審査"]
    F -->|修正要求| L{"本人の方針判断が必要か"}
    L -->|いいえ| Q
    L -->|はい| M["影響する操作を保留し、選択肢と推奨を提示"]
    M -->|回答後に対象と条件を再確認| B
    F -->|承認| Y{"整理で変更が必要か"}
    Y -->|はい| Q
    Y -->|いいえ| G["プロジェクト用チャットで整合性確認"]
    G -->|修正要求| L
    G -->|承認| H["全件試験と必須条件を確認し、対象版の最終資料を提示"]
    H -->|段階 4| Z["最終資料と本人評価を記録・マージなし"]
    Z -->|保留を解消| W["担当を明示解放して完了・期限切れは未完了"]
    H -->|将来の運用| I{"指定チャットで本人が承認し、版も同じか"}
    I -->|はい| J["承認した版をマージ・結果を記録"]
    I -->|いいえ| K["未承認なら待機、変更があれば再確認"]
```

- 実装担当は最新のコードと Issue を読み、計画、修正、試験、ユーザーへの説明を行う。判断が必要なら「問題・影響・選択肢・推奨と根拠」を早めに示す。判断待ちが複数なら解決したものだけを外す。
- 独立した Codex がすべての実装計画を事前にレビューする。誤字修正は簡易、新機能は標準、権限変更は 1 行でも詳細に調べる。計画内の修正では計画審査を繰り返さず、変更後のコードを全差分で審査する。
- コード審査担当は一時領域で既存試験と再現試験を実行し、出典、確認範囲、未確認事項を返す。対象コード・テスト・CI の編集、commit、push は許さない。実装担当が残す試験を選び、整理で変更が生じたら新しい版を審査する。
- 整合性確認は継続する専用チャットを使う。[旧 #90 の照合例](https://github.com/Mega-Gorilla/coding-agent-workflows/blob/9e3c27c1644967864178ca2da890d462f141e723/skills/dev-cycle/scripts/lib/project-history.mjs#L1-L32)を参考に、登録先・作成経路・役割・確認済み履歴を再開と報告の直前に確認する。別 PC からチャットを確認できない場合は影響する処理を保留し、利用可能な端末での確認か、本人が指定した新規登録で再開する。実装チャットを流用しない。
- サーバーの責務は記録・照合・担当交代・正式な投稿の調整に限る。モデルや修正方針を固定しない。DB 上の履歴や GitHub のコメントをマージ許可に使わない。

## 進める順番

[実装順と完了条件](implementation.md#作業を分ける順序)に沿って進める。

1. **A　個人利用先行版**　[#98](https://github.com/Mega-Gorilla/coding-agent-workflows/issues/98) の PostgreSQL と [#81](https://github.com/Mega-Gorilla/coding-agent-workflows/issues/81) の実モデルを接続する。専用 PR 1 件で調査・計画・独立審査・実装・修正・再審査・整理・整合性確認・必須試験・本人評価を[手元で確認](verification.md#個人利用先行版の受け入れ条件)する。
2. **B　個人利用正式版**　時計同期、資格、投稿と復元後の照合を含む段階 3 を完了し、段階 4 で正式な手順を実証する。保留を解消し、担当を明示解放して完了とする。期限切れは未完了。A・B の試験ではマージしない。
3. **C　拡張**　段階 4 の後に Claude Code 対応と実機 2 台の引き継ぎを検証する。[Hasura の比較](storage.md#検索と閲覧の比較)は独立した後続作業とする。[親子チャット #83](https://github.com/Mega-Gorilla/coding-agent-workflows/issues/83) は単一チャットの動作を確立してから扱う。

実機、実モデル、模擬環境の結果を区別する。採用方式、設置先、費用、保証の変更はユーザー判断とする。この計画への同意だけではプログラムの導入、実サーバーの変更や実 PR のマージを行わない。

## 設計の参考資料

[GitHub Agentic Workflows の実装調査](research/github-agentic-workflows/README.md)では、調査から計画への移り方、外部検索の扱い、会話の再開、権限と投稿の分離を図でたどる。[Dev Loop に取り入れる候補と試験例](research/github-agentic-workflows/application.md)は次の計画を検討するための資料。

[OpenAI Symphony](research/symphony/README.md) では起動直前の再照合と中断後の再開を、[Paperclip](research/paperclip/README.md) では担当取得・会話継続・長引く審査の扱いを調べた。[両者の比較と PostgreSQL の対照試験](research/execution-comparison.md)では、同じ担当が古い結果を持ち込む例から、必要な確認項目を選ぶ。

## 分離前の検証資産

[#84](https://github.com/Mega-Gorilla/coding-agent-workflows/pull/84) の担当交代、[#89](https://github.com/Mega-Gorilla/coding-agent-workflows/pull/89) の承認失効、[#96 の停止記録](https://github.com/Mega-Gorilla/coding-agent-workflows/issues/81#issuecomment-7989346418) の通常操作での誤判定を比較例として残す。#90 は #89 ブランチ上の実装であるため、単独で取り込まない。現行 CAW の [#69](https://github.com/Mega-Gorilla/coding-agent-workflows/issues/69)、[#104](https://github.com/Mega-Gorilla/coding-agent-workflows/issues/104)、[#105](https://github.com/Mega-Gorilla/coding-agent-workflows/issues/105) と開発順を分ける。
