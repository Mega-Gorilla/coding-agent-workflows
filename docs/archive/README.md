# アーカイブ

以前の計画と試験の記録です。経緯を確認するための資料で、今後は更新しません。

現在の計画は [Claude–Codex 橋渡し計画](../plans/2026-12-09-claude-codex-bridge/README.md) を参照してください。

## 収録している文書

| 文書 | 内容 | 元の場所 |
| --- | --- | --- |
| [2026-09-23-issue-1-watch-loop-redesign.md](2026-09-23-issue-1-watch-loop-redesign.md) | 単発・watch・loop 構成の設計（旧計画） | [#1](https://github.com/Mega-Gorilla/coding-agent-workflows/issues/1) の本文の写し |
| [2026-09-24-phase1-pilot.md](2026-09-24-phase1-pilot.md) | Phase 1 を別リポジトリの実 PR で試した記録 | `docs/phase1-pilot.md` から移動 |

## 写しを置いていない関連 Issue

旧計画の各段階は、次の Issue に記録が残っています。

| Issue | 内容 | 実装 |
| --- | --- | --- |
| [#2](https://github.com/Mega-Gorilla/coding-agent-workflows/issues/2) | Phase 1: 単発の `pr-review`／`pr-followup`、PR の解決、マーカー | [#5](https://github.com/Mega-Gorilla/coding-agent-workflows/pull/5) |
| [#3](https://github.com/Mega-Gorilla/coding-agent-workflows/issues/3) | Phase 2: `pr-review-watch`／`pr-followup-watch` | [#6](https://github.com/Mega-Gorilla/coding-agent-workflows/pull/6) |
| [#4](https://github.com/Mega-Gorilla/coding-agent-workflows/issues/4) | Phase 3: `pr-review-loop`／`pr-followup-loop` と収束の制御 | [#6](https://github.com/Mega-Gorilla/coding-agent-workflows/pull/6) |

## 旧計画から引き継ぐもの

旧計画で作った次の仕組みは、新しい計画でもそのまま使います。

- PR の指定方法と解決の手順
- `workflow_id` と固定の指摘 ID（`F1`、`F2`）
- 完全な `HEAD` SHA の照合と、投稿者・編集状態の確認
- `coding-agent-review:v1`／`coding-agent-followup:v1` の記録形式
- 日本語の出力とインストーラー

これらの現行の定義は `skills/pr-review/references/protocol.md` にあります。
