# Agent Instructions

## Required PR Gate

Before creating or updating a pull request, run:

```bash
npm run verify
```

`npm run verify` is the required local gate for normal PRs on the Mac mini. It runs, in order:

```bash
npm run lint
npm run typecheck
npm test
npm run build
npm run test:smoke
git diff --check
```

If `npm run verify` fails, do not commit, push, or create a PR. Record the exact command and result in the PR body or PR comment.

GitHub-hosted Actions are not the required gate for normal PRs. A GitHub-hosted job that does not start because of billing or spending-limit state is not a code failure. The 3OS Matrix is kept as manual, optional verification through `workflow_dispatch` only.

Do not increase GitHub Billing limits, do not add paid Actions capacity, do not create a dedicated macOS user for a GitHub runner, and do not install or register self-hosted GitHub Actions runners.

## Discord Human-Facing Text

Discord に人間向けに表示するメッセージは ja-JP presentation layer（`scripts/human-decision-transport/discord-presenter.mjs`）を通して表示する。producer に文言を直接書かない。canonical value（id、enum、reasonCode、JSON key、ledger、audit、log）は翻訳しない。詳細: [docs/discord-ja-presentation.md](docs/discord-ja-presentation.md)。

## OpenClaw / Codex Boundary

The local verification policy does not change the OpenClaw or Codex execution boundary. OpenClaw must use the dedicated bridge and existing allowlist controls; do not allow arbitrary shell execution.
