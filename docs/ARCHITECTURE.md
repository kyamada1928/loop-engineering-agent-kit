# Architecture

## 自動開発アーキテクチャ方針

新しい自動開発の正本は GitHub に置きます。

```text
ChatGPT
  → 企画・要件整理

GitHub Issue / Pull Request
  → ChatGPT と Codex の受け渡し
  → 開発履歴・意思決定・CI 状態の正本

Mac mini
  → trusted self-hosted execution environment

OpenClaw
  → Codex CLI 起動と Telegram 仲介
  → periodic scanner / claim / durable dispatch
  → Telegram notification / write approval / stop / human merge
  → M-10〜M-18 DONE（M ROADMAP COMPLETE）

Codex CLI
  → ChatGPT アカウント認証
  → ChatGPT プランの Codex 枠を使用
  → 実装・テスト・commit・PR 作成

Telegram
  → モバイル通知・会話・承認操作UI・明示human merge UI（現行 sole Human Authority）
  → 重要な確定指示は GitHub Issue / PR コメントへ書き戻す

Discord Human Decision Transport（実装中 / 非authority）
  → `scripts/human-decision-transport/` が transport-neutral envelope + Discord adapter
  → `authorityTransport` は単一値（現状 `telegram`）。Discord は shadow / dry-run 既定
  → 1 repo = 1 Discord channel（Fleet Registry の optional `discordChannelId`）
  → cutover 後の sole authority は ADR-0006 / migration doc を参照

人間
  → 重要な質問への回答
  → GitHubで最終 PR レビュー
  → Telegramの明示ボタンでhuman merge
```

Current production flow:

```text
GitHub Issue
→ periodic scanner
→ Codex read-only analysis
→ Telegram one-tap approval
→ durable dispatch
→ Codex workspace-write
→ trusted verification
→ bounded repair 最大2回（対象時のみ）
→ Local Quality Gate
→ commit
→ push
→ draft PR
→ Telegram PR notification
→ human review on GitHub
→ Telegram human merge
→ agent:done
→ safe worktree cleanup
```

開発状態の正本:

- GitHub Issue
- GitHub Pull Request
- commit
- CI 結果

人間とのインターフェース:

- ChatGPT
- Telegram
- GitHub Issue / PR
- OpenClaw
- 必要時のみ Cursor

Telegram や ChatGPT 内だけに重要な意思決定を残しません。確定した指示、承認、仕様変更、停止判断、merge audit は GitHub Issue または PR コメントへ書き戻します。M-15以降の承認・見送り・停止・補足、M-18以降のhuman mergeはTelegram inline buttonsから開始できますが、正本はGitHub Issue / claim / dispatch / PR stateです。

Cursor は通常フローから外します。Codex が所定回数の修正で解決できない場合、Xcode 固有問題の人間調査、UI の目視微調整、大規模差分の詳細確認、緊急の手動修正に限って任意で使います。

## 費用・実行枠方針

- ChatGPT Plus は既存契約を利用する
- OpenAI API は新アーキテクチャで使用しない
- `OPENAI_API_KEY` は新アーキテクチャで使用しない
- Copilot Pro は当面必須にしない
- OpenClaw は Mac mini でセルフホストする
- GitHub Billing 上限は増やさない
- self-hosted GitHub Actions は採用しない
- 専用 github-runner 用 macOS ユーザーは作らない
- 従量課金への自動フォールバックは禁止する
- ChatGPT プランの Codex 枠へ到達した場合、新しい実装タスクを停止して人間へ通知する

旧 v0.4.0 plan-only / OpenAI API 方式は `SUPERSEDED / FROZEN` として扱います。API 従量課金の予測性が個人開発の要件に合わないため新規開発を停止しますが、削除はせず、将来の `openai-api` provider 候補として保持します。DONE 扱いにはしません。

## CLI の構造

```text
src/
├── cli.ts                 # Commander エントリ
├── commands/
│   ├── init.ts            # スキャフォールド
│   └── doctor.ts          # 設定検査
├── detectors/             # プロジェクト解析
├── generators/            # ファイル生成
├── config/defaults.ts     # デフォルト設定の集約
├── schemas/               # Zod スキーマ
├── utils/
│   ├── filesystem.ts      # 安全な FS
│   ├── platform.ts        # OS 横断パス / npm ヘルパ
│   ├── newlines.ts        # 改行正規化
│   ├── xcodebuild.ts      # macOS scheme 一覧（非 macOS は no-op）
│   ├── shared-schemes.ts  # Shared Scheme / pbxproj test 検出
│   ├── swift-package.ts   # Package.swift メタデータ
│   ├── git.ts             # execFile ベースの Git 検査
│   └── output.ts
└── types/                 # 共有型
```

クロスプラットフォーム方針の詳細は `docs/CROSS_PLATFORM.md` を参照。

責務分離の方針:

- **detectors**: 読み取り専用の解析（Node + Apple/Xcode）
- **generators**: 文字列生成のみ（I/O なし）
- **commands**: オーケストレーションと副作用
- **config/defaults**: 権限・limits・install コマンドの正本
- **schemas**: `.agent-kit.yml` の検証（schemaVersion 1、後方互換フィールド追加）

iOS / Swift: 静的検出は全 OS。`xcodebuild` / `swift` 実行検査は macOS のみ。
Shared Scheme はファイルシステムで検出（自動作成しない）。test command は evidence がある場合のみ生成する。

## init 処理フロー

```mermaid
flowchart TD
  A[cwd を root に解決] --> B[project type / package manager / scripts 検出]
  B --> C[config / AGENTS.md / workflow を生成計画]
  C --> D{既存ファイルあり?}
  D -->|yes かつ force なし| E[InitConflictError で停止]
  D -->|dry-run| F[計画のみ表示して終了]
  D -->|force| G[バックアップ作成]
  D -->|なし| H[安全なパス検証後に書き込み]
  G --> H
```

安全性:

- `path.resolve` + root 相対チェックでトラバーサル防止
- シンボリックリンク経由の root 外書き込みを拒否
- デフォルトで上書きしない
- package install / test は実行しない

## doctor 処理フロー

```mermaid
flowchart TD
  A[設定ファイル読込] --> B[YAML / schema 検証]
  B --> C[必須ファイル存在確認]
  C --> D[commands と package.json scripts 突合]
  D --> E[permissions 検査]
  E --> F[Node / Git 状態]
  F --> G[PASS/WARN/FAIL 集計]
  G --> H{FAIL あり?}
  H -->|yes| I[exit 1]
  H -->|no| J[exit 0]
```

`--json` では同じレポート構造を JSON で出力します。

## 設定の正本

| 関心事                          | 正本                                      |
| ------------------------------- | ----------------------------------------- |
| limits / permissions / commands | `.agent-kit.yml`                          |
| エージェント向け文章ガイド      | `AGENTS.md`                               |
| 診断 CI                         | GitHub Actions + reusable doctor workflow |
| 自動開発状態                    | GitHub Issue / PR / commit / CI 結果      |
| 人間承認の確定記録              | GitHub Issue / PR コメント                |

`AGENTS.md` は数値制限を重複して持たず、`.agent-kit.yml` を参照します。

通常 PR の必須 gate は GitHub-hosted Actions ではなく、Mac mini ローカル実行です。agent-kit自身の通常PRでは `npm run verify` を実行します。Codex が対象repositoryに作った変更では `node scripts/quality-gate.mjs --repo-key <slug> --commit <sha> --json` を実行し、`PASS`または`WARN`のみ人間レビュー開始可能とします。`FAIL`時は push / PR 作成へ進みません。

M-15 / M-16 action and repair architecture:

- M-13 notification delivery creates action interaction state under `AGENT_KIT_STATE_ROOT/notifications/actions/` and sends Telegram inline buttons using OpenClaw presentation `blocks` with button `value` callbacks.
- Telegram callback data is only `ak:<opaque-token>`. Local trusted state resolves repository, Issue, event type, allowed action, expiry, Telegram message reference, and approval context digest.
- OpenClaw plugin claims only agent-kit callbacks and active answer-mode messages. Unknown callbacks, normal chat, and unknown replies continue to the ordinary Agent path.
- Approval performs GitHub canonical transition `agent:analyzed → agent:write-approved`, writes one audit comment, then creates a durable dispatch request. Long-running Codex work is started by the existing scanner/dispatcher path, not by the callback handler.
- Stop is cooperative cancellation through state-root request files checked by pipeline checkpoints. Rollback and destructive cleanup are intentionally out of scope.
- Bounded repair is entered only after workspace-write when canonical readiness baseline evidence is PASS and the changed preserved worktree fails trusted verification as an implementation failure. The loop keeps the same Issue, base SHA, approved scope, `approvalContextDigest`, branch, and worktree; it never asks for a broader approval.
- Repair attempts are capped at two after the initial implementation pass. Each attempt runs Codex in workspace-write mode with a bounded sanitized test/build context, then repeats diff safety checks before targeted re-verification. Exhaustion, policy/security failures, environment failures, cancellation, GitHub/Telegram failures, push/PR failures, or approval/context drift stop without commit, push, PR, cleanup, rollback, or auto merge.

GitHub-hosted 3OS Matrix は `.github/workflows/ci.yml` に残しますが、`workflow_dispatch` の手動・任意検証だけにします。Billing 上限、支払い状態、spending limit により GitHub-hosted job が起動しない場合はコード失敗として扱いません。GitHub Actions は通常 PR の必須 gate ではありません。self-hosted GitHub Actions runnerも導入しません。

## Fleet Registry（L-2）

Fleet Registry は複数repository横展開の trusted local state です。既定の保存先は `~/.config/koki-agent-kit/fleet-registry.json` で、consumer repository には commit しません。

Registry の責務:

- Fleet states: `DISCOVERED` / `ONBOARDING` / `ACTIVE` / `BLOCKED` / `DISABLED`
- GitHub `owner/repo` identity と `repoKey`
- canonical local repository identity と path drift 検出情報
- default branch と Fleet timestamps
- state transition validation

Discovery されたこと自体は trust ではありません。L-2 の新規登録 state は `DISCOVERED` のみで、BookShelf / MapAlbum を含む discovered repository を自動で `ACTIVE` にしません。

Fleet Registry は既存 M pipeline の trusted repo map / allowlist の即時置換ではありません。当面は以下の分担です。

- Fleet Registry: Fleet 管理状態
- existing trusted repo map / allowlist: current coding authorization

Production scanner の対象は L-2 では変更しません。`ACTIVE` と scanner の統合は L-5 以降の範囲です。

## Fleet Repository Onboarding（L-3）

Repository onboarding は Registry 上の `DISCOVERED` repository を明示的に `ONBOARDING` へ進め、read-only readiness checks の結果だけで `ACTIVE` または `BLOCKED` を判断します。

```text
DISCOVERED
→ ONBOARDING
→ repository inspection
→ required config / policy check
→ baseline verification
→ ACTIVE or BLOCKED
```

`ACTIVE` 条件:

- Fleet Registry identity と current GitHub `owner/repo` が一致
- canonical local path と current realpath が一致
- default branch checkout
- managed worktree / nested repo / symlink escape などの security blocker なし
- supported project type
- `AGENTS.md` present and non-empty
- `.agent-kit.yml` valid enough for trusted automation and `verificationCommands` present as argv arrays
- required lifecycle labels present
- doctor PASS
- trusted baseline verification PASS
- required isolated parity PASS
- repository is not `DISABLED`

L-3 は onboarding plan を作るだけで、consumer repository の `AGENTS.md` / `.agent-kit.yml` / labels を作成しません。Bulk onboarding, production scanner integration, and future auto-onboarding are L-4/L-5/L-6 scope.

## Existing Repositories Bulk Onboarding（L-4）

L-4 processes the current Fleet Discovery eligible repositories into the actual local Fleet Registry. Each repository is handled independently: one repository failing onboarding does not stop the rest.

L-4 may create missing GitHub lifecycle labels from the fixed trusted label set only. It does not delete unrelated labels or accept label names from Issue bodies, prompts, or repository content. Consumer repository files are not changed on dirty canonical checkouts.

Current actual inventory after L-4:

- `kyamada1928/BookShelf`: `ACTIVE`
- `kyamada1928/MapAlbum`: `BLOCKED` with `DIRTY_CANONICAL_CHECKOUT`

L-4 still does not change production scanner behavior. L-5 is responsible for deciding how `ACTIVE` Fleet Registry entries become scanner targets.

## Fleet Scanner（L-5）

Fleet Scanner replaces the BookShelf-only periodic scanner with one LaunchAgent, `com.koki.agent-kit.fleet-scanner`, on the existing 300 second interval. It reads the trusted local Fleet Registry and considers only repositories whose state is `ACTIVE`.

Fleet state is not sufficient coding authorization. Before scanning an `ACTIVE` repository, Fleet Scanner resolves the same `repoKey` through the trusted repo map and allowlist boundary; path drift between Registry local identity and repo-map realpath is rejected. In Fleet mode the effective scanner authorization is derived from current Fleet Registry `ACTIVE` entries plus trusted repo-map identity, so a stale legacy static `AGENT_KIT_ALLOWED_REPOS` value cannot silently exclude a newly activated repository from the same Fleet cycle. This keeps the M-1 through M-18 execution boundary intact while avoiding manual allowlist drift.

The scanner reuses the current M-10 Issue eligibility contract: open Issues with the canonical `agent:ready` lifecycle state and no write/terminal agent state. It does not read Issue body as control input. It scans ACTIVE repositories, selects at most one candidate per cycle, and delegates dispatch to the existing `runIssueScan()` path for that selected `repoKey`.

Selection is deterministic and intended to avoid permanent repository-order starvation: oldest eligible GitHub `created_at` wins, with stable GitHub `owner/repo` and Issue number as tie-breakers. Existing claim storage already includes repository owner/name plus Issue number, so `#19` in two repositories maps to different claims.

`BLOCKED` and `DISABLED` repositories are ignored. For the current production inventory this means BookShelf may be scanned and MapAlbum must not be scanned or dispatched while it remains `BLOCKED`.

### Pre-claim repository sync

The runner preflight compares the canonical checkout with the local `origin/<default>` ref and stops with `repository-behind` when it is behind. Nothing in the kit previously fetched or fast-forwarded the canonical checkout, so after every merge on GitHub (including agent PR merges) the next `agent:ready` Issue for that repository stopped as `agent:blocked` until a human pulled manually. BookShelf #49/#51 and example-habit-tracker #7 hit this.

Before creating a fresh `agent:ready` claim, `runIssueScan()` now calls `syncRepositoryBeforeClaim()` (`scripts/issue-scanner/repository-sync.mjs`) on the canonical checkout, inside the dispatch lock:

| Checkout state | Action |
| --- | --- |
| clean, on the default branch, ahead 0, behind N > 0 | `git fetch origin <default>` then `git merge --ff-only origin/<default>` (`repository-fast-forwarded`) |
| clean, on the default branch, ahead 0, behind 0 | no change (`repository-up-to-date`) |
| dirty (any `git status --porcelain` output) | no fetch, no change (`repository-dirty`) |
| not on the default branch | no fetch, no change (`default-branch-mismatch`) |
| ahead or diverged after fetch | no change (`repository-ahead` / `repository-diverged`) |
| fetch or inspection failure | no change (`origin-fetch-failed` / `repository-inspection-failed`) |

The sync never resets, rebases, stashes, cleans, or forces. Every non-fast-forward outcome leaves the checkout exactly as it was and the claim proceeds; the existing runner preflight then fails closed with its own reason code, the Issue becomes `agent:blocked`, and the stop is reported through the normal lifecycle notification path. Dry-run scans and stale-running resumes do not sync. Fleet Scanner records each outcome (`repository-fast-forwarded`, `repository-up-to-date`, `repository-sync-skipped` with the reason code) in `<stateRoot>/logs/fleet-scanner.jsonl`.

Operator retry after a fail-closed stop (ADR-0002 human retry): fix the checkout by hand (for example `git pull --ff-only` on a clean default branch, or resolve the local commits), move the stopped claim directory from `claims/<owner>--<repo>/issue-<n>/` to `claims-superseded/<owner>--<repo>/issue-<n>/<runId>/` with an `operator-retry.json` evidence file, then remove `agent:blocked` and add `agent:ready`. The next Fleet Scanner cycle claims the Issue again.

## Future Repository Auto-Onboarding（L-6）

L-6 keeps discovery, onboarding, authorization sync, and Issue scanning as separate components. The Fleet Scanner cycle runs a bounded auto-onboarding prelude before Issue selection:

```text
Fleet Registry validation
→ Fleet Discovery under the fixed Fleet root
→ new eligible GitHub repository detection
→ DISCOVERED registration
→ Repository Onboarding
→ ACTIVE or BLOCKED
→ ACTIVE-only authorization sync
→ existing Fleet Issue scan / max one dispatch
```

Discovery still uses the L-1 contract: eligible Git/GitHub repositories under `/Users/example/workplaces`, not arbitrary folders or caller-provided paths. Existing GitHub identities are not registered again. If the same identity appears at a different canonical path, the cycle records drift and does not adopt it as a new repository.

New repositories are first registered as `DISCOVERED`, then moved through `ONBOARDING`. They become `ACTIVE` only when the L-3 readiness checks pass; missing `AGENTS.md`, missing `.agent-kit.yml`, failed verification, or security blockers move the repository to `BLOCKED`. Consumer files are not generated or committed by L-6.

Authorization synchronization is ACTIVE-only. The Fleet Registry remains Fleet management state, but the existing repo map and Fleet scanner allowlist are atomically derived from current `ACTIVE` Fleet entries before scanning. `BLOCKED`, `DISABLED`, `DISCOVERED`, and `ONBOARDING` entries are never authorized. Path drift in an `ACTIVE` entry safe-stops authorization sync.

Already `ACTIVE` repositories are not re-onboarded or re-verified every 300 seconds. `BLOCKED` repositories with durable blockers such as `DIRTY_CANONICAL_CHECKOUT` are not heavy-rechecked each cycle. An interrupted `ONBOARDING` state is resumed only by re-running readiness checks; it is never treated as `ACTIVE` without validation.

## idea-foundry Handoff（L-7）

L-7 keeps idea-foundry loosely coupled. agent-kit does not expose a dedicated idea-foundry coding API and does not let idea-foundry directly invoke Codex, OpenClaw, Fleet Registry mutation, allowlist mutation, worktree creation, or verification policy changes.

The implementation handoff boundary is GitHub Issue + `agent:ready`. Optional metadata such as `source_system`, `request_type`, `work_item_id`, `product_id`, `source_run`, and `implementation_phase` is traceability-only. It can help humans and future feedback loops correlate work, but it does not affect repository routing, authorization, scanner eligibility, claim identity, branch naming, commit policy, verification commands, protected paths, Quality Gate, or merge policy.

Existing-project handoff means idea-foundry creates a normal Issue in an existing Fleet `ACTIVE` repository. New-project handoff means a Project Bootstrapper creates a new Git/GitHub repository under the Fleet root; L-6 discovery and onboarding must make it `ACTIVE` before any `agent:ready` Issue can be scanned.

Inactive repositories (`DISCOVERED`, `ONBOARDING`, `BLOCKED`, `DISABLED`) are ignored even if they contain `agent:ready` Issues. idea-foundry being stopped or absent does not affect human-created Issues, BookShelf scanning, or current Fleet operations.

## Multi-Repo Live E2E / Recovery（L-8）

L-8 validates the Fleet scanner and M pipeline assumptions across repositories without changing M-1 through M-18 semantics. The acceptance requirement for a live PASS is at least two Fleet `ACTIVE` repositories that also pass the existing trusted repo map / allowlist authorization boundary.

The validation fixes cross-repository isolation around repository identity plus Issue number. Duplicate Issue numbers across repositories must not collide in claims, worktrees, notification correlation, dispatch state, or terminal recovery. Fleet scanner candidate selection remains max one dispatch per cycle, oldest eligible Issue first, then stable GitHub `owner/repo`, then Issue number.

L-8 completed against two real `ACTIVE` repositories: BookShelf and idea-foundry. BookShelf Issue #21 / PR #22 and idea-foundry Issue #4 / PR #6 used the normal production path: Fleet Scanner selection, analysis, Telegram write approval, isolated write worktree, trusted verification, Local Quality Gate, commit, push, draft PR, GitHub human review, Telegram human merge, `agent:done`, and safe terminal cleanup. MapAlbum remained `BLOCKED` with `DIRTY_CANONICAL_CHECKOUT` and was not scanned, reset, cleaned, stashed, or mutated.

Terminal Issues intentionally remain open. Terminal cleanup therefore uses trusted task evidence rather than GitHub Issue closed state: `agent:done`, merged PR, merged write claim with reviewed SHA correlation, no active process/lock, and clean trusted worktree. Superseded or unsafe repair evidence is preserved and is not made removable merely because a later attempt succeeded.

## Workspace Housekeeping

Fleet production write attempts use the Fleet runtime-configured managed worktree root:

```text
/Users/example/.local/share/koki-agent-kit/worktrees/
```

The Fleet Scanner config is the production source of truth for this root and populates `AGENT_KIT_WORKTREE_ROOT` for write runner, commit runner, publish runner, recovery, and post-commit Quality Gate stages. Workspace Janitor resolves the same Fleet runtime root before applying cleanup. New Fleet production attempts must not be created under developer workspace roots.

Developer-created koki-agent-kit worktrees may still be grouped under:

```text
/Users/example/workplaces/.worktrees/<repo-key>/
```

Canonical repository checkouts remain in place and are never janitor targets. Legacy evidence under `/Users/example/workplaces/.worktrees` or directly under `/Users/example/workplaces` is not moved or trusted by name alone; it can be inspected only if Git worktree metadata proves it is a registered worktree for a trusted canonical repository.

`scripts/workspace-janitor.mjs` defaults to dry-run and requires `--apply` for mutation. It evaluates each candidate against the safe cleanup contract: managed temporary path, non-canonical, Git worktree identity, clean status, no untracked files, no unresolved operation, no active claim/lock/process, terminal task and PR state, trusted repository identity, and no path drift. Unsafe or uncertain entries are preserved with a machine-readable reason.

Fleet Scanner can run a rate-limited Workspace Janitor prelude through a trusted caller, with a one-day default interval. Terminal merge handling also has a best-effort cleanup hook; cleanup failure does not convert an already successful merge or task into failure. Successful terminal cleanup updates merged claim cleanup metadata to `removed`; repeated janitor runs are idempotent.

## Reusable Workflow（最小版・診断専用）

中央定義: `.github/workflows/reusable-agent-doctor.yml`

```text
caller workflow_dispatch
  → reusable-agent-doctor.yml
    → checkout caller repo ($GITHUB_WORKSPACE)
    → checkout koki-agent-kit ($RUNNER_TEMP/koki-agent-kit)
    → npm ci && npm run build（agent-kit 側のみ）
    → node dist/cli.js doctor --json（cwd = caller project）
    → scripts/render-doctor-summary.mjs → Step Summary
    → scripts/assert-clean-worktree.mjs（caller を変更していないこと）
```

境界:

| 領域                 | 現段階            | 将来（未実装）                   |
| -------------------- | ----------------- | -------------------------------- |
| doctor 診断          | Reusable Workflow | 継続                             |
| OpenAI API plan-only | 対象外            | `SUPERSEDED / FROZEN` として保持 |
| Codex 実行           | 対象外            | OpenClaw + Mac mini + Codex CLI  |
| Issue トリガ         | 対象外            | OpenClaw + Mac mini              |
| PR 作成 / 自動修正   | 対象外            | OpenClaw + Codex CLI             |

Runner は Ubuntu を基本とします（静的検査）。iOS プロジェクトでは macOS 専用 WARN が出ても FAIL にはしません。CLI の 3OS Matrix は `ci.yml` 側で維持しますが、通常 PR では自動起動せず、手動・任意検証として扱います。

呼び出し側は `uses: ...@<sha>` と `agent-kit-ref: <sha>` の固定を推奨します。マージ前の `main` 直指定は避けます。

## Self-hosted Codex Orchestration

通常の実装フローは GitHub Actions ではなく、Mac mini 上の OpenClaw と Codex CLI で行います。

```text
GitHub Issue
  → M-10b/c/d: scanner が agent:ready を検知し claim、running へ遷移、専用 bridge 起動
  → allowlist / protectedPaths / 排他制御を確認
  → 専用 bridge 経由で Codex CLI を起動（M-9b 済み / scanner接続は M-10d）
  → Codex CLI が実装し、implementation verification failure のみ最大2回repair（M-16）
  → trusted verification / Local Quality Gate / commit / publish
  → OpenClaw が branch / PR / CI 状態を集約
  → 質問・承認・停止判断を Telegram へ通知（M-13）
  → 確定内容を GitHub Issue / PR コメントへ書き戻す（M-14）
  → 人間が最終レビュー・マージ
```

現時点では Telegram から専用 Skill / bridge で read-only 分析まで成功している（M-9b）。Issue 自動検知の対象条件・状態ラベル・遷移は `docs/adr/ADR-0002-github-issue-queue-state-machine.md` を正本とする。one-shot scanner・local claim・ラベルlifecycle・専用bridge接続は `scripts/issue-scanner.mjs`（M-10b/c/d）。実ライブPoCは M-10e。定期検知は macOS LaunchAgent が `scripts/periodic-issue-scan.mjs` を 300 秒間隔で one-shot 起動する（M-10f）。1 起動あたり Issue 最大 1 件。同時起動は既存 scanner dispatch lock で拒否する。LaunchAgent は `koki-agent-kit` の merged `main`（clean / origin 同期）上でのみ稼働させ、手動 `kickstart -k` は使わない。write・branch・draft PR の契約は `docs/adr/ADR-0003-workspace-write-branch-pr-lifecycle.md`（M-11a設計）。isolated workspace-write は `scripts/write-runner.mjs`（M-11b）。ローカル branch + commit は `scripts/commit-runner.mjs`（M-11c）。fixed branch push + draft PR は `scripts/publish-runner.mjs`（M-11d）。local Quality Gate は `scripts/quality-gate.mjs`（M-12）で、write pipeline は commit 後 / push 前にこれを実行する。`agent:ready` だけでは write へ進まない。write / commit / publish はそれぞれ人間承認済み状態と個別 kill switch の両方が必要。

同時実行数は 1 とし、作業ディレクトリは Issue ごとに分離します。OpenClaw の exec は deny-by-default とし、Telegram から任意 shell を実行させません。

Codex CLI は `scripts/codex-run.mjs` 経由で起動します。ラッパーには 2 種類の allowlist があります。

- action allowlist: 実行できる runner action を固定する。M-8 時点では `exec-readonly`、`issue-readonly`、`issue-readonly-isolated` のみ。
- repository allowlist: `AGENT_KIT_ALLOWED_REPOS` で指定された実 repository だけを対象にする。複数 path は Node.js の `path.delimiter` で区切る。

```bash
node scripts/codex-run.mjs exec-readonly --cwd /path/to/worktree --prompt "inspect repository"

node scripts/codex-run.mjs issue-readonly \
  --repo "/absolute/path/to/repository" \
  --issue 123 \
  --dry-run

export AGENT_KIT_WORKTREE_ROOT="/path/to/agent-worktrees"

node scripts/codex-run.mjs issue-readonly-isolated \
  --repo "/absolute/path/to/repository" \
  --issue 123 \
  --dry-run
```

ラッパーは任意 shell を受け取らず、未知の action と shell メタ文字を拒否します。実行時は `shell: false` で `codex exec -c 'approval_policy="never"' --sandbox read-only -` だけを起動し、固定プロンプトを stdin で渡します。任意 model、任意 sandbox、`OPENAI_API_KEY` 参照は実装していません。

`issue-readonly` は GitHub Issue を入力の正本にします。対象 repository は realpath で正規化し、allowlist 外、相対 path、存在しない path、Git repository でない path、symlink による回避を拒否します。

Git preflight は対象 repository で実行します。origin、clean working tree、現在 branch、default branch、現在 branch が default branch、`origin/default`、ahead 0、behind 0 を確認し、未達なら Codex を起動しません。Git 操作は shell ではなく `execFileSync` で行います。

GitHub repository は origin URL から `https://github.com/owner/repo.git` または `git@github.com:owner/repo.git` だけを解決します。`gh api user`、`gh repo view owner/repo`、`gh issue view` 相当の実 API アクセスで repository と OPEN Issue を確認します。

Codex へ渡すプロンプトは runner 固定テンプレートから生成します。AGENTS.md / `.agent-kit.yml` の優先読込、ファイル変更禁止、新規ファイル作成禁止、branch / commit / push / PR 禁止、build / test / doctor 禁止、protectedPaths 維持、approvalRequiredPaths が必要な場合の停止、秘密情報非表示、GO / CONDITIONAL GO / NO-GO の返答を含めます。

`issue-readonly-isolated` は Git / GitHub preflight と OPEN Issue 取得後、global lock と Issue 専用 detached worktree を使います。global lock は repository 内ではなく OS 一時ディレクトリ配下の `koki-agent-kit/locks/codex-global.lock/` に atomic directory create で取得します。metadata は schemaVersion、pid、startedAt、action、githubRepo、issueNumber のみです。競合時は Codex を起動せず、安全な metadata だけを表示して停止します。

stale lock は自動削除しません。`--recover-stale-lock` 指定時のみ、metadata を読める、owner PID が動作していない、開始から 15 分以上経過している、という条件をすべて満たす場合に復旧します。PID 動作中、判定不能、metadata 破損、15 分未満は拒否します。

`AGENT_KIT_WORKTREE_ROOT` は isolated runner で必須です。絶対 path のみ許可し、未作成なら作成します。realpath / 親 realpath で正規化し、symlink root、元 repository 内、allowlist repository 内を拒否します。worktree path は `<worktree-root>/<owner>--<repo>/issue-<number>/<timestamp>-<pid>-<run-id>` で、owner/repo は安全な slug に変換します。Git 操作は shell 経由ではなく `execFileSync` の引数配列で実行します。

worktree は `git worktree add --detach <path> origin/<default branch>` 相当で作成し、Codex 起動前に Git repository、HEAD commit、clean working tree、detached HEAD、`AGENTS.md`、`.agent-kit.yml` を検証します。正常終了時は clean な今回作成 worktree だけを `git worktree remove` で削除します。dirty、metadata 不整合、path 所有関係不明、remove 失敗時は force 削除せず保存します。

`--dry-run` は Codex CLI を起動せず、GitHub repository、Issue 番号、Issue タイトル、Issue URL、mode、lock 可否、生成予定 worktree path、固定 Codex 引数、Issue 本文文字数、ログ path だけを表示します。Issue 本文全体、allowlist 全体、認証情報、環境変数値は表示しません。

構造化 JSON ログは OS の一時ディレクトリに保存し、repository 内には書きません。ログには schemaVersion、timestamp、runId、localRepo、sourceRepo、githubRepo、issueNumber、issueUrl、mode、dryRun、currentBranch、defaultBranch、ahead、behind、Codex 開始/終了時刻、exitCode、lockPath、lockAcquiredAt、lockReleasedAt、staleLockRecovered、worktreePath、worktreeCreatedAt、worktreeRemovedAt、sourceCommit、worktreeCommit、cleanupResult、preservedForInspection、result を記録します。Issue 本文、prompt 全文、token、OAuth 情報、Keychain 情報、allowlist 全体、環境変数値は記録しません。

### OpenClaw safe bridge（M-9a）

OpenClaw から `scripts/codex-run.mjs` や shell を直接呼ばせず、`bin/agent-kit-openclaw-run` だけを exec policy に登録します。bridge が受け付ける入力は `--repo-key <slug>`、`--issue <positive integer>`、`--dry-run` のみです。

`AGENT_KIT_OPENCLAW_REPO_MAP_FILE` はユーザーlocalの絶対pathを指し、JSON schemaVersion 1 の repo key map を保持します。repo key は `[a-z0-9-]+` のみ許可し、repo path は絶対path、regular file map、non-symlink map、realpath 正規化、`AGENT_KIT_ALLOWED_REPOS` 照合を通過した場合だけ runner に渡します。Git管理ファイルにはユーザー固有pathを記録しません。

bridge は `spawnSync(process.execPath, [scripts/codex-run.mjs, "issue-readonly-isolated", "--repo", resolvedRepo, "--issue", issue, ...])` を `shell: false` で実行します。Codex CLIを直接起動せず、既存M-8 runnerを必ず経由します。bridgeログは schemaVersion、timestamp、repoKey、issueNumber、dryRun、runnerExitCode、result のみで、repo map全文、Issue本文、prompt、token、OAuth、Keychain、環境変数値は記録しません。

OpenClaw 2026.3.2 では `openclaw approvals`、`openclaw approvals allowlist add/remove`、`openclaw approvals get --json`、`openclaw approvals set --file/--stdin`、`openclaw exec-policy` help を確認済みです。helpだけでは `argPattern` schema までは確認できないため、対応するlive approvals schemaでは anchored pattern を使い、未対応の場合も専用bridge pathのみをallowlistして引数制約はbridgeで強制します。M-9a はレビュー可能なSkillとinstallerを追加するだけで、ライブ設定の変更は人間がM-9aマージ後に `openclaw approvals`、`openclaw exec-policy`、またはControl UIで行います。

### 統合 agent 状態 validator（M-11b）

`scripts/agent-state-validator.mjs` が 8 状態ラベル（`agent:ready` / `running` / `analyzed` / `write-approved` / `implementing` / `pr-open` / `blocked` / `failed`）の唯一の正本です。M-10 scanner と M-11b write runner は同じ validator を共有します。

- 8 状態は相互排他。2 つ以上あれば invalid で処理しない。
- 8 状態に含まれない `agent:*` は unknown として invalid にする。無視しない。
- 自動修復・自動ラベル削除はしない。
- repository 上のラベル存在確認は 2 系統に分ける。M-10 scanner は read-only 5 ラベルのみ必須（`M10_REQUIRED_REPO_LABELS`）、M-11 write/publish runner だけが write 系 5 ラベルを必須にする（`M11_WRITE_REQUIRED_REPO_LABELS`）。これにより write ラベルが存在しない repository でも M-10 は従来どおり動作します。

### Isolated workspace-write runner（M-11b）

`scripts/write-runner.mjs` は M-11b の one-shot CLI です。入力は `--repo-key`、`--issue`、`--dry-run` のみで、prompt / model / sandbox / approval policy / branch / commit message / 任意 shell は受け取りません。既定は無効で、`AGENT_KIT_ENABLE_WORKSPACE_WRITE` が厳密に `"1"` のときだけ実 write を行います。値が異なる場合は lock も claim も worktree も Codex も Issue 更新も行わず、`workspace-write-disabled` で停止します。`--dry-run` は read-only preflight のみで kill switch を必要としません。

```bash
export AGENT_KIT_ALLOWED_REPOS="/path/to/BookShelf"
export AGENT_KIT_STATE_ROOT="/path/to/agent-state"
export AGENT_KIT_WORKTREE_ROOT="/path/to/agent-worktrees"

node scripts/write-runner.mjs --repo-key bookshelf --issue 123 --dry-run

export AGENT_KIT_ENABLE_WORKSPACE_WRITE=1
node scripts/write-runner.mjs --repo-key bookshelf --issue 123
```

実行順序は preflight（repo map / origin / GitHub identity / Issue 取得 / eligibility）→ dry-run 終了点 → kill switch → M-8 global lock（action `issue-workspace-write`）→ write claim `approved` → Issue 再取得と再検証 → `agent:write-approved` から `agent:implementing` → claim `implementing` → detached worktree 作成 → symlink preflight → Codex → 変更検査 → claim `implemented` → dirty worktree を preserve → lock 解放です。

write claim は M-10 の read-only claim とは別ツリー（`<state root>/write-claims/<owner>--<repo>/issue-<n>/claim.json`、dir 0700 / file 0600）で、M-10 claim を読み書きしません。ディレクトリ作成が atomic な競合ゲートで、更新は temp file + rename です。M-11c が `branchName` / `commitSha`、M-11d が `pullRequestNumber` を制約付きで保存します。worktree path は絶対 path を保存せず `AGENT_KIT_WORKTREE_ROOT` + owner/repo + issue + runId から導出します（`<root>/<owner>--<repo>/write/issue-<n>/<run-id>`）。

変更検査は Codex 終了後に、worktree 全体の symlink 検査（絶対 target / 外部解決 / loop / broken を拒否）、hard-coded denylist と `.agent-kit.yml` の `protectedPaths`、secret 相当ファイルの新規追加、submodule / gitlink、repository 外への解決、diff budget（20 files / +1000 / -1000 / 1 MiB）を確認します。1 件でも違反すれば branch も commit も作らず安全停止します。

stdout は 1 行の JSON のみで、フィールドは固定 allowlist（primitive 値のみ）です。絶対 path、Issue 本文、prompt、Codex の stdout / stderr、変更ファイル一覧、環境変数値は出力・記録しません。exit code は 0 implemented / eligible dry-run、2 CLI、3 config（kill switch を含む）、4 preflight、5 GitHub、6 lock 競合、7 write claim 競合、8 label lifecycle、9 failed、10 terminal claim 更新失敗、11 blocked です。

### Local branch + commit runner（M-11c）

`scripts/commit-runner.mjs` は M-11c の one-shot CLI で、M-11b が残した dirty detached worktree を引き継いで **固定 branch と commit 1 個だけ**をローカルに作ります。push と PR は作りません（M-11d）。入力は write runner と同じく `--repo-key`、`--issue`、`--dry-run` のみです。kill switch は write runner とは別で、`AGENT_KIT_ENABLE_LOCAL_COMMIT` が厳密に `"1"` のときだけ実行します。異なる値では lock も branch も verification も commit も claim 更新も行わず `local-commit-disabled` で停止します。

```bash
node scripts/commit-runner.mjs --repo-key bookshelf --issue 123 --dry-run

export AGENT_KIT_ENABLE_LOCAL_COMMIT=1
node scripts/commit-runner.mjs --repo-key bookshelf --issue 123
```

`npm run commit:issue -- --repo-key bookshelf --issue 123` でも起動できます。

実行順序は preflight（repo map / origin / GitHub identity / Issue 取得）→ handoff 検証（read-only）→ dry-run 終了点 → kill switch → M-8 global lock（action `issue-local-commit`。write runner と同じ lock 空間なので同時実行は 1 本）→ Issue 再検証 → handoff 再検証 → `git switch -c agent/issue-<n>-implementation` → verification commands → 変更 path のみ stage → commit → claim `committed` → lock 解放です。成功しても Issue は `agent:implementing` のままにします。ローカル commit はまだ人間がレビューできる成果物ではないためです。

handoff 検証は write claim が `implemented` であること、worktree path が claim 由来で導出でき symlink escape がないこと、対象 repository に登録された worktree であること、detached HEAD が `baseCommitSha` と一致すること、protected path / diff budget 違反がないこと、changed file 数・追加行・削除行・`changeSetDigest` が claim と一致すること、固定 branch が local / remote に無く open PR も無いこと、Git identity（`git var GIT_AUTHOR_IDENT` / `GIT_COMMITTER_IDENT`）が引けることを確認します。digest / diff / protected / symlink のロジックは M-11b の `scripts/write-runner/` を再利用しており、検査結果が claim を作った検査とずれないようにしています。

### Fixed branch push + draft PR runner（M-11d）

`scripts/publish-runner.mjs` は M-11d の one-shot CLI で、M-11c が作った固定 local branch と commit を再検証してから `origin` へ通常 push し、draft PR だけを作成します。入力は `--repo-key`、`--issue`、`--dry-run` のみです。kill switch は `AGENT_KIT_ENABLE_REMOTE_PUBLISH` で、厳密に `"1"` のときだけ非 dry-run を許可します。無効時は lock、claim、Issue、push、PR のいずれも変更せず `remote-publish-disabled` で停止します。

preflight は `claim=committed`、Issue=`agent:implementing`、read-only claim=`analyzed`、fixed branch 名、commit SHA、claim owner/name/issue 一致、allowlist、canonical checkout clean/origin同期、WRITE以上の permission、claim 由来で導出した登録済み preserved worktree、current branch、HEAD、parent、commit message、clean worktree、remote branch 不存在、同head open PR 不存在を確認します。

push は `git push -u origin agent/issue-<n>-implementation` の固定 argv のみで、`GIT_TERMINAL_PROMPT=0` を設定します。force push、default branch push、任意 remote / refspec、既存 remote branch 更新は行いません。push後に remote SHA が claim の `commitSha` と一致することを確認し、一致しなければ PR を作成しません。

draft PR は base が repository default branch、head が固定 branch、draft=true、title/body が固定テンプレートです。`Closes #<n>`、Issue本文、raw diff、raw verification output、local path、token、環境変数値は含めません。PR検証後に Issue を `agent:pr-open`、write claim を `pr-open` へ遷移し、claim には PR 番号だけを保存します。成功時も local branch、remote branch、preserved worktree、draft PR は保持します。

verification は `.agent-kit.yml` の `commands.*`（自由形式の shell 文字列）を **実行しません**。構造化された `verificationCommands: [{ id, argv }]` だけを `shell:false` で実行します。`argv[0]` は allowlist された basename（npm / npx / node / yarn / pnpm / bun / swift / xcodebuild / cargo / go / python3 / python）か worktree 内の絶対 path のみ、env は `PATH` / `HOME` / `TMPDIR` / `LANG` / `LC_ALL` と `GIT_TERMINAL_PROMPT=0` の最小 overlay（`AGENT_KIT_*` や token 類は継承しない）、上限は 8 コマンド / 32 引数 / 引数 256 文字 / 1 コマンド 10 分 / 合計 30 分 / retained output 32 MiB です。stdout/stderr は継続drainし、retained budget 超過分は破棄します。output truncation だけでは child を終了せず、exit 0 なら PASS できます。raw output は保存も表示もせず、`terminationKind` / `id` / `exitCode` / `signal` / `errorCode` / `timedOut` / `elapsedMs` / `outputTruncated` / `retainedOutputBytes` と成否だけを扱います。exit-zero、exit-nonzero、timeout、signal、spawn-failed を区別します。未設定なら `verification-command-missing`、非 0 終了なら `verification-failed` で commit せずに停止します。

Python repositories may declare a trusted verification environment separately from the verification command:

```yaml
verificationEnvironment:
  python:
    type: venv
    requirements: requirements-dev.txt
```

In managed worktrees, agent-kit creates `.venv` and installs only the tracked requirements file using fixed argv before running `verificationCommands`. The requirements path must be repository-relative, tracked in Git, non-symlinked, and inside the worktree. Issue bodies, Telegram text, Codex output, environment variables, and arbitrary package names cannot define setup behavior. `.venv` root symlink escapes are rejected; generated symlinks inside `.venv` are treated as local environment internals. Setup failure is `verification-environment-missing` and is not treated as an implementation source repair opportunity. When a Python venv environment is declared, verification subprocesses are bound to that managed environment with `VIRTUAL_ENV=<worktree>/.venv` and `<worktree>/.venv/bin` prepended to `PATH`; if that binding cannot be proven, verification fails closed instead of falling back to system Python. Fleet onboarding, write-runner symlink scanning, commit-runner handoff/change inspection, and diff budget calculation share the same generated-path classification so agent-kit-created verification environments are pruned while source/config symlink escapes remain blocking.

M-11e readiness は opt-in の isolated verification parity check を持ちます。`--isolated-parity` は canonical baseline PASS 後、同じ origin/default commit から detached probe worktree を作成し、同一 `verificationCommands` を実行します。same commit、same argv、supported isolated worktree で functional result が揃うことを確認し、clean probe は force なしの通常 `git worktree remove` で削除し、dirty probe は保存します。raw output、absolute path、環境変数値は result に含めません。

M-11e-2b で BookShelf Issue #15 の live write pipeline が成功しました。single orchestrator は readiness 後に workspace-write、change inspection、verification、commit、normal push、draft PR creation を順に実行し、Issue #15 を `agent:pr-open`、write claim を `pr-open` にしました。main push、force push、auto merge、Issue close、remote branch delete は行いません。

New write claims persist `approvalContextDigest` at lifecycle start. The digest is computed in trusted code from repository owner/name, Issue number, Issue body digest, and base commit SHA; the Issue body itself is not written to the claim. Resume validation recomputes the digest from current context and rejects missing or mismatched digests, so historical claims without the field remain parseable but cannot be automatically resumed.

M-13 adds one-way Telegram lifecycle notifications. `scripts/telegram-notify.mjs --repo-key <slug> --issue <n> [--dry-run]` re-reads the current Issue, read-only claim, write claim, and PR number evidence, then derives one of `approval-needed`, `pr-open`, `blocked`, `failed`, or no notification. Telegram is non-canonical: GitHub Issue / local claims / PR remain the source of truth. Notification delivery is best-effort and cannot roll back or change Issue labels, claims, branch state, PR state, or pipeline result.

Notification dedupe state lives under `<AGENT_KIT_STATE_ROOT>/notifications/` and is keyed from repository owner/name, Issue number, event type, relevant claim runId/state, and PR number when present. Delivered events are recorded atomically as safe JSON; failed sends record only safe delivery metadata and can be retried by explicit later invocation. Message text is a fixed template generated by trusted code and never stores Issue body, Issue title, Codex output, raw verification output, diff, absolute path, token, env value, chat identifier, or arbitrary user-provided text.

Action cards use the OpenClaw 2026.7 semantic presentation shape `blocks: [{ type: "buttons", buttons: [...] }]`. Callback buttons carry `value: "ak:<opaque-token>"`; URL buttons carry only trusted GitHub URLs. The older `action: { type, value }` wrapper is not used because Telegram rendering expects `value` / `callback_data` aliases directly on the button.

M-14 adds Telegram response writeback. Delivered reply-capable notifications may create `AGENT_KIT_STATE_ROOT/notifications/responses/<interactionId>/interaction.json` with exact repository owner/name, Issue number, notification event type, delivery key, Telegram message reference, and `pending` state. Telegram inbound uses the OpenClaw Gateway plugin (`integrations/openclaw/plugins/agent-kit-telegram-response/`) on OpenClaw 2026.7+: typed `message_received`, named `message:preprocessed` fallback, and claiming `before_dispatch`. It filters to Telegram text replies with `replyToId`, validates the sender against existing OpenClaw Telegram operator allowlist config, and passes only safe fields to the agent-kit bridge. Successful writeback / idempotent reconciliation claims `before_dispatch` so the normal agent reply is skipped; normal chats, unknown replies, untrusted senders, and non-Telegram messages are not short-circuited. Hook startup requires manifest `activation.onCapabilities: ["hook"]` and installer-set `plugins.entries.<id>.hooks.allowConversationAccess=true`. It does not use `openclaw message read` polling, does not create a second Telegram Bot API poller, and does not require a local shim under `~/.openclaw/extensions/`. `scripts/telegram-response.mjs` accepts only trusted reply metadata and bounded text, resolves repo/Issue exclusively from the pending interaction, and writes a fixed GitHub Issue comment wrapper with an idempotent hidden marker. It does not interpret approval, rejection, stop, or go text, and it never mutates labels, claims, branches, PR state, Issue open/closed state, or write pipeline state. GitHub comment existence is the canonical evidence; local state can be reconciled from the marker after partial failure.

stage は検査済み change set の path だけを `:(literal)` pathspec で渡し、`-A` / `-a` / `.` は使いません。stage 後に staged / unstaged / untracked の集合と digest を再確認し、ずれていれば commit 前に `preserved-worktree-drift` で停止します。commit message は Issue title 由来ではない固定文字列 `feat: implement issue #<n>` で、amend も空 commit も行いません。commit 後は parent が `baseCommitSha`、message が一致、worktree が clean、branch が固定 branch であることを再確認してから claim を `committed`（`branchName` / `commitSha` / `reasonCode=issue-committed`）に更新します。安全停止時は worktree も作成済み branch も削除せず、`reset --hard` も行いません。exit code は write runner と同じ体系です。


## M-18 Stable Operations

M-18 adds terminal operations for the write pipeline. Final PR review remains human-owned in GitHub, and the only merge path added by agent-kit is a Telegram human callback button. The system does not auto merge, force merge, use admin bypass, bypass branch protection, close the Issue, or delete the remote branch.

PR ready notifications include a trusted PR URL and an opaque `レビュー済み・マージ` callback token. The callback state stores repository, Issue, PR, expected reviewed head SHA, base branch, approval digest, verification evidence, Quality Gate result, expiry, and pending/consumed state server-side; callback data never carries repo, PR, Issue, SHA, or merge metadata.

At merge time agent-kit re-fetches GitHub state and rejects stale SHA, closed PR, conflict, failed or pending required checks, Quality Gate failure, invalid verification evidence, claim mismatch, Issue label mismatch, approval digest mismatch, cancellation, untrusted sender, or expired action. Draft PRs are first marked ready for review, then the head SHA and mergeability are rechecked before merge.

After GitHub confirms `MERGED`, the Issue remains open and moves from `agent:pr-open` to `agent:done`. The write claim moves to terminal `merged` with PR number, merged commit SHA, mergedAt, expected reviewed head SHA, merge method, and cleanup status. A single idempotent audit comment records that the PR was merged after human review via Telegram. Notifications are limited to approval needed, PR ready, blocked, failed, merge rejected, and merge completed; normal idle heartbeat is not sent to Telegram.

Trusted write attempt recovery is a narrow M-18 operator path for failed production write attempts that cannot be retried with the normal first-attempt claim layout. `scripts/recover-write-attempt.mjs --repo-key <trusted-key> --issue <n> --reason <allowlisted-reason>` resolves only through the trusted repo map/Fleet registry, requires Fleet `ACTIVE` plus current allowlist authorization, verifies the Issue is `OPEN` and exactly `agent:implementing`, verifies the old write claim belongs to the same repository/Issue and has no commit/PR/merge success, and rejects active execution or disallowed policy/security reasons. A blocked `symlink-escape-detected` claim is retryable only with the fixed `trusted-generated-environment-inspection-failed` reason and only when the preserved worktree passes the shared generated-path symlink policy; generic source/config symlink escapes remain non-retryable. Recovery never transitions directly to `agent:write-approved`: it archives the old claim directory under `write-claims-superseded/`, marks the old claim `superseded`, preserves the dirty managed worktree as `PRESERVE_UNSAFE_REPAIR`, supersedes pending action tokens, returns the Issue to `agent:analyzed`, and sends a new M-15 approval card. The human must approve the fresh card before a new write claim/worktree can be created.

Operational policy keeps `tools.exec.mode=ask` as the stable default for OpenClaw 2026.7/Codex normal chat because the prior allowlist mode caused normal chat failures. This does not expand arbitrary shell execution; OpenClaw continues to use the dedicated bridge and existing allowlist controls.
