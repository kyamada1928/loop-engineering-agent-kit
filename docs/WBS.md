# WBS

状態: `DONE` / `PARTIAL` / `TODO` / `BLOCKED` / `SUPERSEDED` / `FROZEN`

正本: このファイル（`docs/WBS.md`）

## 現在地

```text
M-9b DONE
M-10 DONE（a〜f DONE）
M-11 DONE（a DONE / b DONE / c DONE / d DONE / e-1 DONE / e-2a DONE / e-2b DONE）
M-12 DONE（a DONE / b DONE / c DONE）
M-13 DONE
M-14 DONE（a DONE / b DONE / c DONE）
M-15 DONE
M-16 DONE
M-17 DONE
M-18 DONE
M ROADMAP COMPLETE（A〜L全体完了ではない）
```

## A–L. 基盤・CLI・doctor（要約）

| 区分 | 状態 | 要点 |
| --- | --- | --- |
| A 共通基盤設計 | DONE | schema / 権限 / 生成契約 |
| B TypeScript CLI | DONE | ESM / Node 22 / Commander / Vitest |
| C クロスプラットフォーム | DONE | path/fs / 改行 / smoke Node化 |
| D プロジェクト検出 | DONE | Next/Node/iOS/Swift・PM soft probe |
| E init | DONE | dry-run / force / 上書き防止 |
| F テンプレート | PARTIAL | 生成 DONE。差分更新エンジン TODO |
| G doctor | DONE | schema / JSON / Shared Scheme WARN |
| H 3OS テスト | DONE | ローカル+過去Matrix実績。通常PR gateは `npm run verify` |
| I upgrade / diff | TODO | |
| J GitHub 自律実行 | PARTIAL | doctor reusable/caller DONE。API plan-only FROZEN。Codex / Issue / PR orchestrationは M へ移管済み |
| K AIレビュー / legacy backlog | TODO | bounded automatic repair は M-16へ移管済み。AIレビュー連携のみlegacy backlogとしてTODO |
| L 横展開 | DONE | L-0〜L-8 DONE。Fleet / Horizontal Rollout COMPLETE。npm publishはoptional publishing backlog |

## M. Self-hosted Codex Orchestration

| 項目 | 状態 | 備考 |
| --- | --- | --- |
| M-1 アーキテクチャ（B案） | DONE | ChatGPT + GitHub + Mac mini + OpenClaw + Codex + Telegram |
| M-2 旧API方式の凍結 | PARTIAL | 文書化済み。旧実装は削除しない |
| M-3 Codex CLI導入 | DONE | 0.145.0 / read-only確認 |
| M-4 ChatGPT認証固定 | DONE | keyring / forced chatgpt login |
| M-5 BookShelf read-only | DONE | CONDITIONAL GO |
| M-6 手動実装PoC | DONE | Issue→PR→人間マージ |
| M-7a exec-readonly wrapper | DONE | `scripts/codex-run.mjs` / shell:false |
| M-7b issue-readonly runner | DONE | allowlist / preflight / dry-run |
| M-8 lock + worktree | DONE | global lock / detached worktree / cleanup |
| M-9a OpenClaw bridge・Skill | DONE | 専用bridge / repo map / installer |
| M-9b Telegram実起動PoC | DONE | dry-run + 通常read-only成功 |
| M-10 Issue自動検知 | DONE | a〜f DONE。定期は LaunchAgent 300s |
| M-10a 状態機械設計 | DONE | ADR-0002 |
| M-10b one-shot scanner | DONE | `agent:ready` 最大1件選択 |
| M-10c claim / dispatch lock | DONE | `AGENT_KIT_STATE_ROOT` / atomic / stale削除禁止 |
| M-10d bridge接続 | DONE | ready→running→analyzed\|blocked\|failed |
| M-10e 手動ライブPoC | DONE | BookShelf #9 / read-only / agent:analyzed |
| M-10f 定期検知 | DONE | LaunchAgent 300s / self preflight / config 0600 / kickstart -k 禁止 |
| M-11 write・branch・PR | DONE | 人間承認後のみ。自動merge禁止。BookShelf live PoC #15→draft PR #16 成功 |
| M-11a write lifecycle設計 | DONE | ADR-0003。設計のみ。実装なし |
| M-11b isolated workspace-write | DONE | `scripts/agent-state-validator.mjs`（historical M-11b統合8状態validator。M-18でterminal `agent:done`を追加）＋ `scripts/write-runner/`。kill switch `AGENT_KIT_ENABLE_WORKSPACE_WRITE=1`。detached worktree上でCodex workspace-write→symlink/protected/budget検査→dirty preserve。branch / commit / push / PRなし。成功時 Issueは `agent:implementing` 維持、write claim=implemented（baseCommitSha・changeSetDigest・diff summary）|
| M-11c branch・commit | DONE | `scripts/commit-runner/`。kill switch `AGENT_KIT_ENABLE_LOCAL_COMMIT=1`。M-11b preserved worktree handoff再検証→固定branch `agent/issue-<n>-implementation`→`verificationCommands`→固定message commit。claim=`committed`。Issueは`agent:implementing`維持。push / PRなし |
| M-11d push・draft PR | DONE | `scripts/publish-runner/`。claim=`committed`再検証、preserved worktree / 固定branch再検証、固定branch通常push、remote SHA検証、draft PRのみ、Issue=`agent:pr-open`、claim=`pr-open`。auto mergeなし。fixture integration |
| M-11e-1 pipeline reliability hardening | DONE | #12 output handling、#13 late git identity preflight、#14 late verification failure を motivation に、read-only readiness gate、baseline verification、failure taxonomy、bounded repair、checkpoint/resume、approval context binding、single orchestrator を追加。BookShelf / #12 / #13 / #14 は変更なし |
| M-11e-2a isolated-worktree verification parity | DONE | M-11e-2 pre-Issue isolated preflight で、canonical PASS と同一commit detached worktree FAIL を検出。原因は cold Xcode build の stdout が verification runner の 1 MB `spawnSync` buffer を超え、`ENOBUFS` / `SIGTERM` / `exitCode=null` が `verification-failed` に潰れていたこと。runner を `spawn` + continuous drain に変更し、output retention と process lifetime を分離。32 MiB fixed retained-output budget、termination metadata、`--isolated-parity` readiness contract を追加。BookShelf は canonical baseline PASS / isolated baseline PASS。新Issueなし、#12/#13/#14 変更なし |
| M-11e-2b BookShelf live PoC | DONE | Issue #15 で ready→analyzed→人間write-approved 1回→single write pipeline→workspace-write→verification PASS→commit→normal push→draft PR #16。#12/#13/#14 unchanged |
| M-12 Xcode・doctor・verify gate | DONE | `scripts/quality-gate.mjs`。Mac mini local Quality Gateを通常PRの正本に固定。doctor JSON summary、trusted `verificationCommands`、Xcode buildはtrusted config由来、`.agent-kit.yml` の `qualityGate.isolatedParity` policy、commit/clean/sync検査、PASS/WARN/FAIL。write pipelineは commit→quality gate→push→draft PR。BookShelf read-only live validation完了 |
| M-12a Quality Gate contract | DONE | PASS=人間レビュー開始可能、WARN=安全だがレビュー時確認あり、FAIL=PR前修正必須。GitHub-hosted Actionsはmanual/optional、self-hosted GitHub Actionsは導入しない |
| M-12b local quality gate runner | DONE | `node scripts/quality-gate.mjs --repo-key <slug> [--commit <sha>] [--json]`。repo map解決のみ、任意path/command/verification/positional拒否 |
| M-12c BookShelf live read-only validation | DONE | canonical BookShelf main clean/synced、doctor、trusted verification/Xcode build、required isolated parity、safe result。BookShelf永続変更なし、Issue #12/#13/#14/#15・PR #16変更なし |
| M-13 Telegram一方向通知 | DONE | `scripts/telegram-notify.mjs`。GitHub Issue / claims / PR から approval-needed / pr-open / blocked / failed だけをtrusted codeで導出。Telegramは非正本の通知専用、dedupeあり、delivery failureはpipeline failureにしない。任意message拒否、credential非保存。BookShelf #15 / PR #16 read-only live PoC |
| M-14 Telegram回答書き戻し | DONE | M-14a/b/c DONE: `scripts/telegram-response.mjs` + OpenClaw Gateway plugin `integrations/openclaw/plugins/agent-kit-telegram-response/`。OpenClaw 2026.7+ で `message_received` / named `message:preprocessed` / `before_dispatch` を使用。`replyToId` correlation、trusted sender allowlist、pending interaction lookup、exact GitHub Issue comment writeback、idempotent marker、interaction consumed。writeback成功時のみ `before_dispatch` で通常Agent返信を短絡し、通常chat / unknown replyは影響なし。hook activation + `allowConversationAccess` をinstallerが設定。local shim不要。BookShelf #17 live PoC PASS。approval semanticsなし（M-15）。Current policy: `tools.exec.mode=ask` はOpenClaw 2026.7.1-2で正式運用 |
| M-15 Telegram action buttons / human approval / stop | DONE | `scripts/telegram-actions/`。inline buttonのみで承認・見送り・停止・補足を操作。callback dataは`ak:<opaque-token>`のみ、state rootのowner-only action stateで解決。approvalContextDigest / trusted sender / expiry / one-time / dedupeを検証し、GitHub canonical label transition後にdurable dispatch requestを作る。declineは`agent:blocked`、stopはcooperative cancellation request、answer modeは次のplain text 1件だけをM-14 writeback wrapperでIssue comment化。通常chat非干渉、auto mergeなし |
| M-16 自動修正ループ | DONE | production write pipelineにM-11e repair primitivesを統合。canonical baseline PASS後のimplementation verification failureだけを、同じapprovalContextDigest / Issue / base SHA / preserved worktreeで最大2回repair。targeted failed command retry後に通常commit→Local Quality Gate→push→draft PRへ進む。対象外・exhausted・cancellationはdirty worktree preserveで安全停止 |
| M-17 BookShelf E2E | DONE | BookShelf Issue #19を新Issueなしで再開し、production scanner→read-only analysis→Telegram one-tap approval→durable dispatch→workspace-write→trusted verification→Local Quality Gate WARN/failureCount=0→commit→normal push→draft PR #20→Telegram PR notificationまで確認。approval cardはOpenClaw 2026.7 presentation contractへ修正し、callback dataはopaque `ak:<token>`のみ。repair attempts 0、auto mergeなし、人間レビュー必須 |
| M-18 安定運用・復旧 | DONE | stable operations / Telegram human merge / terminal lifecycle。BookShelf #19 OPEN / `agent:done`、PR #20 MERGED、write claim terminal `merged`、safe worktree cleanup。M ROADMAP COMPLETE |

## バージョン

| 項目 | 状態 |
| --- | --- |
| v0.2.0 iOS 初版 | DONE |
| v0.2.1 iOS hardening | DONE |
| Reusable doctor + selftest | DONE |


## M-18 Stable Operations

M-18 adds terminal operations for the write pipeline. Final PR review remains human-owned in GitHub, and the only merge path added by agent-kit is a Telegram human callback button. The system does not auto merge, force merge, use admin bypass, bypass branch protection, close the Issue, or delete the remote branch.

PR ready notifications include a trusted PR URL and an opaque `レビュー済み・マージ` callback token. The callback state stores repository, Issue, PR, expected reviewed head SHA, base branch, approval digest, verification evidence, Quality Gate result, expiry, and pending/consumed state server-side; callback data never carries repo, PR, Issue, SHA, or merge metadata.

At merge time agent-kit re-fetches GitHub state and rejects stale SHA, closed PR, conflict, failed or pending required checks, Quality Gate failure, invalid verification evidence, claim mismatch, Issue label mismatch, approval digest mismatch, cancellation, untrusted sender, or expired action. Draft PRs are first marked ready for review, then the head SHA and mergeability are rechecked before merge.

After GitHub confirms `MERGED`, the Issue remains open and moves from `agent:pr-open` to `agent:done`. The write claim moves to terminal `merged` with PR number, merged commit SHA, mergedAt, expected reviewed head SHA, merge method, and cleanup status. A single idempotent audit comment records that the PR was merged after human review via Telegram. Notifications are limited to approval needed, PR ready, blocked, failed, merge rejected, and merge completed; normal idle heartbeat is not sent to Telegram.

Operational policy keeps `tools.exec.mode=ask` as the stable default for OpenClaw 2026.7/Codex normal chat because the prior allowlist mode caused normal chat failures. This does not expand arbitrary shell execution; OpenClaw continues to use the dedicated bridge and existing allowlist controls.

## L. Fleet 横展開

Fleet は `/Users/example/workplaces` 配下の eligible Git/GitHub repository を agent-kit 管理候補として扱う層。folder adoption ではなく GitHub `owner/repo` identity を正本にし、既存 production coding pipeline の境界は変更しない。

| 項目 | 状態 | 備考 |
| --- | --- | --- |
| L-0 Fleet Architecture / Contract | DONE | ADR-0005。Fleet root / identity / state / security boundary |
| L-1 Fleet Discovery | DONE | read-only discovery。registry / onboarding / scanner mutationなし |
| L-2 Fleet Registry | DONE | trusted local state model / transition validation / atomic persistence。ACTIVE化なし |
| L-3 Repository Onboarding | DONE | DISCOVERED→ONBOARDING→ACTIVE/BLOCKED readiness pipeline。consumer mutationなし |
| L-4 Existing Repositories Bulk Onboarding | DONE | eligible repoをactual Registryへ登録。BookShelf ACTIVE / MapAlbum BLOCKED。scanner変更なし |
| L-5 Fleet Scanner | DONE | Fleet Registry `ACTIVE` かつ既存 repo map / allowlist PASS の repository だけをscan。1 cycle最大1 dispatch |
| L-6 Future Repository Auto-Onboarding | DONE | Fleet Scanner cycle前段で periodic discovery → new eligible registration → onboarding → ACTIVE/BLOCKED。ACTIVE-only auth sync |
| L-7 idea-foundry / New Project Handoff Ready | DONE | GitHub Issue + agent:ready を唯一のhandoff境界として文書化・fixture固定。専用APIなし |
| L-8 Multi-Repo Live E2E / Recovery | DONE | BookShelf #21 / idea-foundry #4 live multi-repo E2E。PR #22 / #6 MERGED、`agent:done`、merged claims terminal、safe terminal worktree cleanup reconciled。MapAlbum BLOCKED preserved |

L FLEET / HORIZONTAL ROLLOUT COMPLETE（M ROADMAP COMPLETE とは別ロードマップ）

## Optional Publishing Backlog

| 項目 | 状態 | 備考 |
| --- | --- | --- |
| npm publish | TODO | Fleet completion の必須条件から分離。通常 PR gate とは別の任意公開 backlog |

## Production Maintenance Log

| 項目 | 状態 | 備考 |
| --- | --- | --- |
| Managed Python verification environment binding regression | DONE | `verificationEnvironment.python.type=venv` の既存contractで、provision済み `.venv` をverification subprocessへbindする経路を復旧。宣言ありで `.venv` が検証不能な場合は system Python fallback せず fail closed |
