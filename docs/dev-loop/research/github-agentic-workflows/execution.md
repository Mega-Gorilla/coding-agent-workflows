# 何が処理を決め、どこで実行されるか

[調査の入口](README.md) · [調査から実装まで](research-plan.md) · [外部入力と権限](safeguards.md)

**Markdown に書くのは仕事の目的と許可する操作。** Go の CLI が宣言を検査してジョブを組み立て、GitHub Actions が実行する。モデルが出す「Issue を作ってほしい」という提案と、実際の GitHub API 呼び出しは別々に追える。

## フレームワークと実行環境

```mermaid
flowchart TB
  subgraph Build["定義を検査して実行手順を作る"]
    M["Markdown 本文＋YAML 設定＋imports"] --> CLI["gh aw compile<br/>Go・Cobra"]
    CLI --> V["スキーマ、エンジン、ツール、権限を検査"]
    V --> Y["生成物 .lock.yml"]
  end
  subgraph Run["GitHub Actions で実行する"]
    Y --> A["起動条件と入力を確認"]
    A --> E["エンジンごとの起動処理<br/>Copilot・Codex・Claude・Pi など"]
    E <-->|許可したツール| G["MCP Gateway"]
    G --> S["GitHub・外部検索など"]
    E --> O["構造化した操作案・差分・記録"]
    O --> T["脅威検知を行う構成では別ジョブで検査"]
    T --> W["Safe Outputs<br/>操作ごとに検証して実行"]
    W --> GH["GitHub API"]
  end
```

上図は検知を有効にした代表経路。ネットワーク、認証、ログ、評価の全経路は含めていない。[公式の構成図](https://github.com/github/gh-aw/blob/aa35f8185b62b24035df3bd19f99546fa47b65d0/docs/src/content/docs/introduction/architecture.mdx#L72-L188)と、各ワークフローの生成物を併読する。

| 層 | 調査版で確認した技術 | 実際に受け持つ処理 |
| --- | --- | --- |
| 開発者用 CLI | [Go 1.27.5、Cobra、YAML、JSON Schema、MCP Go SDK などの依存](https://github.com/github/gh-aw/blob/aa35f8185b62b24035df3bd19f99546fa47b65d0/go.mod#L1-L30) | [Cobra の入口](https://github.com/github/gh-aw/blob/aa35f8185b62b24035df3bd19f99546fa47b65d0/cmd/gh-aw/main.go#L91-L125)からコンパイルなどを選ぶ。LLM の推論はこのコンパイルには不要 |
| コンパイル | [ファイルの読み込み](https://github.com/github/gh-aw/blob/aa35f8185b62b24035df3bd19f99546fa47b65d0/pkg/workflow/compiler.go#L86-L106)、[スキーマ検査](https://github.com/github/gh-aw/blob/aa35f8185b62b24035df3bd19f99546fa47b65d0/pkg/parser/schema_validation.go#L193-L221)、[設定の解決](https://github.com/github/gh-aw/blob/aa35f8185b62b24035df3bd19f99546fa47b65d0/pkg/workflow/compiler_orchestrator_workflow.go#L109-L131) | 本文と設定を読み、エンジンとツールを組み立て、組み合わせを検査してジョブ生成用のデータにする |
| エンジンの違い | [能力と実行のインターフェース](https://github.com/github/gh-aw/blob/aa35f8185b62b24035df3bd19f99546fa47b65d0/pkg/workflow/agentic_engine.go#L126-L187) | インストール、必要な秘密情報の検査、実行、出力ファイルをエンジン側が定義。呼び出し側は役割に必要な能力を選ぶ |
| 実行順 | [ジョブ組み立て](https://github.com/github/gh-aw/blob/aa35f8185b62b24035df3bd19f99546fa47b65d0/pkg/workflow/compiler_jobs.go#L330-L390)と [YAML 出力](https://github.com/github/gh-aw/blob/aa35f8185b62b24035df3bd19f99546fa47b65d0/pkg/workflow/compiler.go#L571-L604) | 起動、主処理、出力、必要なら記憶・評価などのジョブを組み立てる。実行順は生成した `needs` と `if` で確認できる |
| ランナー側 | [JavaScript の開発依存](https://github.com/github/gh-aw/blob/aa35f8185b62b24035df3bd19f99546fa47b65d0/actions/setup/js/package.json#L1-L23)に Actions Toolkit、Copilot SDK、Ajv、TypeScript、Vitest など | 実処理には [CommonJS の検証関数](https://github.com/github/gh-aw/blob/aa35f8185b62b24035df3bd19f99546fa47b65d0/actions/setup/js/safe_output_validator.cjs#L45-L99)やエンジン別の起動スクリプトがある。依存一覧だけで各ジョブが使う SDK は特定できない |
| ツールと通信 | [MCP Gateway と Agent Workflow Firewall（AWF）](https://github.com/github/gh-aw/blob/aa35f8185b62b24035df3bd19f99546fa47b65d0/docs/src/content/docs/introduction/architecture.mdx#L275-L318) | モデルから見えるツールと、ランナー側の通信先を別々に絞る。外部サーバーがその先で検索する範囲も別途確認する |

## 実際の Research と Plan のジョブ

[Research の定義](https://github.com/github/gh-aw/blob/aa35f8185b62b24035df3bd19f99546fa47b65d0/.github/workflows/research.md#L1-L54)と[生成物](https://github.com/github/gh-aw/blob/aa35f8185b62b24035df3bd19f99546fa47b65d0/.github/workflows/research.lock.yml)、[Plan の定義](https://github.com/github/gh-aw/blob/aa35f8185b62b24035df3bd19f99546fa47b65d0/.github/workflows/plan.md#L1-L71)と[生成物](https://github.com/github/gh-aw/blob/aa35f8185b62b24035df3bd19f99546fa47b65d0/.github/workflows/plan.lock.yml)を対照した。下図は両者の主な依存関係。横の枝は一方の成功が他方の開始条件になっていないことを示す。

```mermaid
flowchart LR
  P["Plan のみ<br/>pre_activation"] --> A["activation"]
  A --> G["agent"]
  G --> D["detection"]
  D --> O["safe_outputs"]
  D --> E["evals"]
  E --> V["push_evals_state"]
  A --> X["Plan のみ<br/>push_experiments_state"]
  V --> C["conclusion"]
  X --> C
  O --> C
```

- **起動前**　Plan では[コマンド位置と起動者の権限を検査](https://github.com/github/gh-aw/blob/aa35f8185b62b24035df3bd19f99546fa47b65d0/.github/workflows/plan.lock.yml#L2751-L2816)する。手順名にはチーム所属とあるが、[実装](https://github.com/github/gh-aw/blob/aa35f8185b62b24035df3bd19f99546fa47b65d0/actions/setup/js/check_membership.cjs#L306-L316)はリポジトリへの権限を照合する。Research は手動入力から始まる。両者は別ワークフローで、自動的な直列実行ではない。
- **調査中**　[Research の主ジョブ](https://github.com/github/gh-aw/blob/aa35f8185b62b24035df3bd19f99546fa47b65d0/.github/workflows/research.lock.yml#L512-L525)にモデル利用の `copilot-requests: write` がある。Issue・PR・コンテンツは読み取り。[ゲートウェイ設定](https://github.com/github/gh-aw/blob/aa35f8185b62b24035df3bd19f99546fa47b65d0/.github/workflows/research.lock.yml#L960-L983)を生成して [Pi を AWF 経由で実行](https://github.com/github/gh-aw/blob/aa35f8185b62b24035df3bd19f99546fa47b65d0/.github/workflows/research.lock.yml#L1158-L1171)する。
- **計画中**　[Plan の主ジョブ](https://github.com/github/gh-aw/blob/aa35f8185b62b24035df3bd19f99546fa47b65d0/.github/workflows/plan.lock.yml#L611-L622)は GitHub の対象を読み取る。[操作案の準備](https://github.com/github/gh-aw/blob/aa35f8185b62b24035df3bd19f99546fa47b65d0/.github/workflows/plan.lock.yml#L806-L841)と[出力処理](https://github.com/github/gh-aw/blob/aa35f8185b62b24035df3bd19f99546fa47b65d0/.github/workflows/plan.lock.yml#L2988-L3000)を分ける。後者に Issue と Discussion の書き込み権限がある。[起動](https://github.com/github/gh-aw/blob/aa35f8185b62b24035df3bd19f99546fa47b65d0/.github/workflows/plan.lock.yml#L90-L105)や[終了報告](https://github.com/github/gh-aw/blob/aa35f8185b62b24035df3bd19f99546fa47b65d0/.github/workflows/plan.lock.yml#L1641-L1665)にも書き込み権限があり、全ジョブの確認が要る。
- **検査と品質評価**　Research では [evals](https://github.com/github/gh-aw/blob/aa35f8185b62b24035df3bd19f99546fa47b65d0/.github/workflows/research.lock.yml#L2343-L2354) と [safe_outputs](https://github.com/github/gh-aw/blob/aa35f8185b62b24035df3bd19f99546fa47b65d0/.github/workflows/research.lock.yml#L2606-L2618) は共に検知ジョブに依存する。後者は評価点を待たない。検知ジョブの成功にも[警告で継続する場合](safeguards.md#投稿直前に何が止まるか)がある。DL の必須試験・独立審査・本人承認は API で別に確認する。

## 生成済みファイルを数える

固定版の `.github/workflows/` 直下で `.lock.yml` 384 本を解析。各ジョブ ID を持つファイル数と、全ジョブのステップ ID を数えた。条件による実行・省略や成功は数えていない。

| 定義されていたもの | ファイル数 | 読み方 |
| --- | ---: | --- |
| `activation`、`agent`、`safe_outputs`、`conclusion` | 各 384 | 同梱の生成物の構成。外部投稿が毎回実行されたとは分からない |
| `detection` | 340 | 検知ジョブの有無。未定義の 44 本の理由は個別に特定していない |
| `evals` | 249 | 品質評価は独立の工程 |
| `update_cache_memory` / `push_repo_memory` | 115 / 33 | データの保存。会話の復元とは別 |
| `work_queue_schedule` | 44 | キューを使う一部の構成 |
| `durable_checkpoint` ステップ | 6 | [別の実行から会話を復元する構成](continuity.md#別の実行から会話を再開する条件) |

### 再集計の手順

調査対象を上記コミットでチェックアウトした作業ツリーのルートで Python と PyYAML 6.0.2 を使う。ファイルをデータとして読み取り、Actions やエージェントを起動しない。手元の集計では同じツリーを `git cat-file` から読んだ。

```python
from collections import Counter
from pathlib import Path
import yaml

files = sorted(Path(".github/workflows").glob("*.lock.yml"))
counts, durable = Counter(), []
loader = getattr(yaml, "CBaseLoader", yaml.BaseLoader)
for path in files:
    jobs = yaml.load(path.read_bytes(), Loader=loader)["jobs"]
    counts.update(jobs.keys())
    steps = (step for job in jobs.values() for step in job.get("steps", []))
    if any(step.get("id") == "durable_checkpoint" for step in steps):
        durable.append(path.name)
print(len(files), counts, durable)
```

この集計はリポジトリ同梱例の静的な分布に限る。ユーザー全体の採用率や、安全性の達成率には使えない。
