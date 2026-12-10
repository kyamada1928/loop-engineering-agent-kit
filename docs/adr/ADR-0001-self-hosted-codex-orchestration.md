# ADR-0001: Self-hosted Codex Orchestration

## Status

Accepted

## Context

旧方式は GitHub Actions から `OPENAI_API_KEY` を使い、OpenAI API の従量課金で Codex plan-only を実行する構成だった。

```text
GitHub Actions
  → OPENAI_API_KEY
  → OpenAI API 従量課金
  → Codex plan-only
```

この方式は API 従量課金の予測性が個人開発の要件に合わない。新規実装タスクを安全に止める境界、ChatGPT プランの Codex 枠の利用、モバイル通知、人間承認、GitHub 上の開発履歴の正本化が必要になった。

## Decision

自動開発は Mac mini 上の trusted self-hosted execution environment で行う。OpenClaw は現在 Codex CLI の起動と Telegram 仲介を担当する。GitHub Issue の自動検知は M-10 で追加し、キュー設計の正本は ADR-0002 とする。状況通知・回答書き戻しは M-13 / M-14 で追加する。Codex CLI は ChatGPT アカウント認証を使い、ChatGPT プランの Codex 枠で実装、テスト、commit、PR 作成を行う。

```text
ChatGPT
  → 企画・要件整理

GitHub Issue / PR
  → ChatGPT と Codex の受け渡し
  → 開発状態・意思決定・CI 結果の正本

Mac mini
  → trusted self-hosted execution environment

OpenClaw
  → 現在: Codex CLI 起動と Telegram 仲介
  → M-10: GitHub Issue 検知（ADR-0002）
  → M-13 / M-14: 状況収集・質問・承認・通知・書き戻し

Codex CLI
  → ChatGPT アカウント認証
  → ChatGPT プランの Codex 枠を使用
  → 実装・テスト・commit・PR 作成

Telegram
  → モバイル通知・会話・承認
  → 確定指示は GitHub Issue / PR コメントへ書き戻す

人間
  → 重要な質問への回答
  → 最終 PR レビュー・マージ
```

開発状態の正本は GitHub Issue、GitHub Pull Request、commit、CI 結果とする。Telegram や ChatGPT 内だけに重要な意思決定を残さず、確定した指示は GitHub Issue または PR コメントへ書き戻す。Issue 対象条件・状態ラベル・遷移の詳細は `docs/adr/ADR-0002-github-issue-queue-state-machine.md` を参照する。

## Cost Policy

- ChatGPT Plus の既存契約を利用する
- OpenAI API は新アーキテクチャで使用しない
- `OPENAI_API_KEY` は新アーキテクチャで使用しない
- Copilot Pro は当面契約不要
- Cursor は任意
- OpenClaw は Mac mini でセルフホストする
- 従量課金への自動フォールバックは禁止する
- ChatGPT プランの Codex 枠へ到達した場合、新しい実装タスクを停止して人間へ通知する

## Security Constraints

- Mac mini は trusted runner として扱う
- Codex 認証情報を GitHub へ保存しない
- `~/.codex/auth.json` または Keychain を Secret として扱う
- `OPENAI_API_KEY` を使わない
- main への直接 push を禁止する
- force push を禁止する
- 人間マージを必須にする
- 同時実行数は 1 にする
- 対象リポジトリ allowlist を必須にする
- `protectedPaths` を維持する
- Telegram から任意 shell を実行させない
- OpenClaw exec は deny-by-default にする
- 高リスク操作は人間承認を必須にする
- 利用枠到達時は停止する
- API 課金へ自動移行しない

## Cursor Policy

Cursor は通常アーキテクチャから外す。次の場合だけ人間の手動介入用 IDE として任意に使用する。

- Codex が所定回数の修正で解決できない
- Xcode 固有問題の人間調査
- UI の目視微調整
- 大規模差分の詳細確認
- 緊急の手動修正

## Superseded Design

旧 OpenAI API plan-only 方式は `SUPERSEDED / FROZEN` とする。

- 状態: `SUPERSEDED / FROZEN`
- 理由: API 従量課金の予測性が個人開発の要件に合わない
- 再利用可能性: 将来の `openai-api` provider 候補
- 新規開発: 停止

旧方式を DONE として扱わない。今回の方針転換では旧 API コードを削除しない。

## Consequences

- GitHub Actions の reusable doctor は診断専用として維持する
- Codex コード実装、Issue トリガ、PR 作成は OpenClaw + Mac mini + Codex CLI 方式へ移管する
- OpenAI API は新方式の必須要素ではない
- Copilot Pro は必須ではない
- Telegram は便利な会話面だが、開発状態の正本ではない
- 人間による最終 PR レビューとマージは維持する
