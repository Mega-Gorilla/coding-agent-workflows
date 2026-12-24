# 調査から計画、実装までをつなぐ方法

[調査の入口](README.md) · [生成されたジョブ](execution.md) · [外部検索の扱い](safeguards.md) · [DL の記入例](application.md)

**「Research が済むまで Plan を呼べない」という共通の前提条件はない。** [公式の 4 段階](https://github.com/github/gh-aw/blob/aa35f8185b62b24035df3bd19f99546fa47b65d0/docs/src/content/docs/patterns/research-plan-assign-ops.md#L8-L25)は、調査結果に人が介入できる運用パターン。課題が既に小さく明確なら[計画の分割を省く例](https://github.com/github/gh-aw/blob/aa35f8185b62b24035df3bd19f99546fa47b65d0/docs/src/content/docs/patterns/research-plan-assign-ops.md#L127-L151)もある。調査をどう挟むかは、次の三つの使い分けが参考になる。

## どの形式で計画に渡すか

| 観点 | Web 調査と `/plan` を組み合わせる場合 | `/squad research` → `/squad plan` | リポジトリを定期的に調査する例 |
| --- | --- | --- | --- |
| 入力 | 手動指定の調査テーマ。その後、人が投稿先で計画を指示 | 対象 Issue と追加の観点 | 現在のソース、過去の報告、関連する未解決・終了済みの Issue や PR |
| 成果物 | 要約と出典を Discussion に投稿。Plan は子 Issue を作る | 調査も計画も最初は Issue コメント。適用は別操作 | Typist は現行コードで確認できた改善候補を選別 |
| 計画時に調査がない場合 | `/plan` は元の Issue や Discussion と入力を使える | 直近の調査成果がなければ軽いコード調査を行う | 問題の実在や重複を確認できなければ起票を見送る |
| DL での候補 | 外部仕様で設計が変わる場合 | 複数 PR の設計を本人と相談する場合 | 再発した指摘の共通原因を調べる場合 |

### Web 調査の具体例

[Basic Research Agent](https://github.com/github/gh-aw/blob/aa35f8185b62b24035df3bd19f99546fa47b65d0/.github/workflows/research.md#L1-L54) では、起動者が `topic` を指定する。Pi を使い、AWF を設定し、共有定義から Tavily の MCP サーバーを読み込む。[生成された YAML](https://github.com/github/gh-aw/blob/aa35f8185b62b24035df3bd19f99546fa47b65d0/.github/workflows/research.lock.yml#L1066-L1095) では、エージェントに渡す実行時間枠は 10 分、Pi CLI を実行するステップの制限は 12 分。`research` カテゴリーの Discussion は最大 1 件、`expires: 1d`。会話の保持設定は 7 日で、投稿の寿命とは別に指定する。

[本文](https://github.com/github/gh-aw/blob/aa35f8185b62b24035df3bd19f99546fa47b65d0/.github/workflows/research.md#L58-L83)は検索、主な発見の整理、参照先を添えた要約を求める。評価質問は Discussion を作ったか、指定テーマを扱ったか、異なる発見を複数示したか。引用元の正しさや反証の有無までは保証しない。[検索ツールの許可範囲](safeguards.md#検索経路で異なる制限)も別に確認する。

```mermaid
sequenceDiagram
  actor H as 人
  participant R as Research（Pi）
  participant D as Discussion
  participant P as Plan（Copilot SDK）
  participant I as Issue
  H->>R: 調査テーマを指定
  R->>R: Tavily で検索し要約
  R->>D: 出力処理を通して出典付きで報告
  H->>D: 必要なら /plan と追加条件
  D->>P: 対象番号と処理済みのコメント
  P->>P: 範囲、依存順、受け入れ条件を整理
  P->>I: 子 Issue を最大 5 件提案しグループ化
  Note over R,P: 会話 ID の引き継ぎは前提にしない
```

この図は二つの定義を人の操作でつなぐ例。[Plan Command](https://github.com/github/gh-aw/blob/aa35f8185b62b24035df3bd19f99546fa47b65d0/.github/workflows/plan.md#L1-L43) は Issue または Discussion のコメントから起動し、Copilot SDK を使う。説明文には PR も登場するが、[生成されたコマンド表](https://github.com/github/gh-aw/blob/aa35f8185b62b24035df3bd19f99546fa47b65d0/.github/workflows/agentic_commands.yml#L16)で `/plan` の対象は `issue_comment` と `discussion_comment`。[ルーター](https://github.com/github/gh-aw/blob/aa35f8185b62b24035df3bd19f99546fa47b65d0/actions/setup/js/route_slash_command.cjs#L46-L51)が PR 上のコメントを `pull_request_comment` に分けて[種別の一致を求める](https://github.com/github/gh-aw/blob/aa35f8185b62b24035df3bd19f99546fa47b65d0/actions/setup/js/route_slash_command.cjs#L785-L791)ので、PR 上の `/plan` はこの経路の対象外になる。[イベント区分の試験](https://github.com/github/gh-aw/blob/aa35f8185b62b24035df3bd19f99546fa47b65d0/actions/setup/js/route_slash_command.test.cjs#L513-L530)も参照。

調査の run ID を必須にしていない。[入力と分割の指示](https://github.com/github/gh-aw/blob/aa35f8185b62b24035df3bd19f99546fa47b65d0/.github/workflows/plan.md#L75-L139)は、対象の番号、処理済みのコメント、変更するファイルや関数、依存関係、1 PR 単位の目的と受け入れ基準を扱う。親をモデルが重ねて作るのを避け、出力側でまとめる。

**組み合わせの注意点**　[計画後に閉じる条件](https://github.com/github/gh-aw/blob/aa35f8185b62b24035df3bd19f99546fa47b65d0/.github/workflows/plan.md#L197-L201)は `Ideas` カテゴリーを対象とする。`research` の報告が自動で閉じるとは言えない。また [Plan の実験設定](https://github.com/github/gh-aw/blob/aa35f8185b62b24035df3bd19f99546fa47b65d0/.github/workflows/plan.md#L44-L70)は推論の深さを変えて計画品質、時間、トークン、空の計画などを比較する設計。記載された改善幅は仮説であり、効果の実績値には使えない。

### 先に計画案だけを見せる例

同じリポジトリの [Squad の調査モード](https://github.com/github/gh-aw/blob/aa35f8185b62b24035df3bd19f99546fa47b65d0/.github/workflows/squad.md#L500-L531)は、現状、差、リスクをコメントにまとめ、種別・形式の版・元 Issue の情報を付ける。[計画モード](https://github.com/github/gh-aw/blob/aa35f8185b62b24035df3bd19f99546fa47b65d0/.github/workflows/squad.md#L533-L559)はこの Issue の調査を検索し、担当・規模・依存関係を示すコメントを作る。`/plan` と異なり、ここではまだ子 Issue を作らない。[適用操作](https://github.com/github/gh-aw/blob/aa35f8185b62b24035df3bd19f99546fa47b65d0/.github/workflows/squad.md#L562-L589)と区別する。

[実装担当の手順](https://github.com/github/gh-aw/blob/aa35f8185b62b24035df3bd19f99546fa47b65d0/.github/workflows/squad-implement-worker.md#L140-L174)では対象が閉じていないか、依存する Issue が残っていないか、実装中の PR が既にないかを確認してから着手する。DL も提案と着手を分け、本人が選んだ範囲、現在の対象版、担当の有効性を着手時に再確認する。重複 PR の検索だけでは同時取得を防げないため、担当の排他は DB で担う。

## 実際にマージされた例

[公式の事例記事](https://github.com/github/gh-aw/blob/aa35f8185b62b24035df3bd19f99546fa47b65d0/docs/src/content/docs/blog/2026-01-13-meet-the-workflows-continuous-improvement.md#L63-L70)と各成果物を照合した。これは Typist の過去事例で、上の Pi を使った Web 調査の実行例とは区別する。

| 段階 | 公開された根拠 | どこで判断が加わったか |
| --- | --- | --- |
| 調査 | [Discussion #4082](https://github.com/github/gh-aw/discussions/4082) | Go コードの型の扱いを調査し、汎用のマップを使う箇所を挙げた |
| 方針 | [人の `/plan` 指示](https://github.com/github/gh-aw/discussions/4082#discussioncomment-14983559) | 人が報告を計画へ進めると決めた |
| 計画 | [Issue #4155](https://github.com/github/gh-aw/issues/4155) | ツール設定を型で扱う目的、構造体の提案、対象ファイル、互換性と検証を切り出した |
| 実装 | [マージ済み PR #4158](https://github.com/github/gh-aw/pull/4158) | 既存の `Tools` を生かし、型の別名と変換関数で段階的に移行した |

**DL への示唆**　合意するのは目的と破ってはいけない条件。既存の型を生かすなど、条件を維持できる実装上の改善には理由を残す。ユーザーの判断が必要な保証範囲・権限・費用の変更と分ける。

## 終わりのある調査にする工夫

- [現行の Typist](https://github.com/github/gh-aw/blob/aa35f8185b62b24035df3bd19f99546fa47b65d0/.github/workflows/typist.md#L125-L142) は、過去の報告を手掛かりにし、現行コードで現象を確かめる。未解決・最近終了した Issue と PR を照合し、重複の疑いが残るときの起票を抑える。
- [Go Fan の実験候補](https://github.com/github/gh-aw/blob/aa35f8185b62b24035df3bd19f99546fa47b65d0/.github/workflows/go-fan.md#L168-L212)は上流 README、直近 3 回のリリースと最大 5 件の利用例など、検索を打ち切る条件を置く。これは候補側の指示に限る。[手元の使い方との照合](https://github.com/github/gh-aw/blob/aa35f8185b62b24035df3bd19f99546fa47b65d0/.github/workflows/go-fan.md#L214-L239)まで行うと、上流で推奨されたことをそのまま自分の要件にする危険を減らせる。
- DL では最初に「どの事実で方針が変わるか」を書く。解決したら計画へ進む。解決できず、範囲や許容リスクの変更で進める場合は、同じ条件で調査と修正を繰り返す前に[本人へ相談](../../skills.md#早めに本人に相談する場面)する。
