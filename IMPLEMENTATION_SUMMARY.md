# Implementation Summary

`@koki/agent-kit` **v0.2.1** と中央 **Reusable Agent Doctor Workflow（最小版）** は既存実装として維持しています。

## Current State（post M-18 / post Fleet L-8）

Self-hosted Codex Orchestration は M-1〜M-18 DONE、M ROADMAP COMPLETE です。これは M ロードマップの完了を示すもので、agent-kit 全体の A〜L backlog 完了を意味しません。

Fleet / Horizontal Rollout は L-0〜L-8 DONE、L FLEET / HORIZONTAL ROLLOUT COMPLETE です。これは Fleet 横展開ロードマップの完了を示すもので、M ROADMAP COMPLETE とは別概念です。optional npm publishing backlog は Fleet completion 条件ではありません。

Current Fleet:

- ACTIVE: `kyamada1928/BookShelf`, `kyamada1928/idea-foundry`
- BLOCKED: `kyamada1928/MapAlbum` / `DIRTY_CANONICAL_CHECKOUT`
- Fleet Scanner: `com.koki.agent-kit.fleet-scanner`, interval 300s, max one dispatch per cycle
- Authorization: Fleet Registry `ACTIVE` + trusted repo map identity + Fleet-derived scanner allowlist
- L-8 live E2E: BookShelf Issue #21 / PR #22 and idea-foundry Issue #4 / PR #6 completed through normal production approval, write, verification, Quality Gate, PR, human merge, `agent:done`, and safe terminal cleanup

現在の production flow:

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

Current runtime:

- OpenClaw 2026.7.1-2
- `tools.exec.mode=ask`
- OpenClaw plugin is installed from canonical `koki-agent-kit` main
- feature worktree dependency: none
- local shim dependency: none
- Gateway healthy / Telegram reachable / normal chat PASS
- canonical agent-kit main clean / origin synced

Latest M-roadmap live E2E:

- BookShelf Issue #19: OPEN / `agent:done`
- BookShelf PR #20: MERGED by Telegram human merge
- BookShelf main direct push: none
- auto merge: none
- write claim: terminal `merged`
- implementation worktree: safely cleaned up
- M-17 full E2E PASS
- M-18 stable operations / Telegram human merge PASS
- final verification: `npm run verify` PASS / 403 tests PASS

Next phase: production operation / maintenance. New M-19 work is not defined.

## Production Maintenance Notes

### Managed Python verification environment regression

The existing M-11c verification environment contract remains: a repository may declare `verificationEnvironment.python.type=venv` and a tracked repository-relative requirements file, and agent-kit creates a worktree-local `.venv` with fixed argv before trusted verification.

The production regression was in the binding stage after provisioning. `prepareVerificationEnvironment()` created/updated `.venv`, but `runVerificationCommands()` built its subprocess environment from the generic minimal verification env and did not bind `VIRTUAL_ENV` or prepend `<worktree>/.venv/bin` to `PATH`. A repository-local `verify.sh` that selected `python`/`pytest` through PATH could therefore fall back to system Python even though the repository had declared a managed venv. The fix reconnects `runVerificationCommands()` to the existing `verificationEnvironment` loader: if a Python venv is declared, the runner validates `.venv` inside the same worktree, binds `VIRTUAL_ENV`, prepends `.venv/bin` to `PATH`, and fails closed with `verification-environment-missing` if the managed environment is unavailable instead of silently using system Python.

## Historical Context

今回の更新では、M-11e BookShelf live PoC の3連続安全停止（Issue #12 / #13 / #14）を受けて、PoC再試行ではなく write pipeline そのものを production-like に hardening しました。#12 は Codex output handling failure、#13 は late git identity preflight failure、#14 は late verification failure です。根本の architectural issue は、Git identity、toolchain、baseline verification、repair/resume 可否を write approval 後の late stage で初めて検出していたことです。Issue #12/#13/#14、claim、BookShelf code、BookShelf branch/PR は変更せず failure evidence として保持しています。

新方針:

- ChatGPT は企画・要件整理に使う
- GitHub Issue / PR / commit / CI 結果を開発状態の正本にする
- Mac mini を trusted self-hosted execution environment にする
- OpenClawは現在、Codex CLIの起動とTelegram仲介を担当する。one-shot Issue検知、重複実行防止、bridge接続、定期検知、write runner、Telegram通知/回答/承認/PR通知/人間mergeは M-10〜M-18 で完了済み
- Codex CLI は ChatGPT アカウント認証で ChatGPT プランの Codex 枠を使う
- Telegram はモバイル通知・会話・承認に使い、確定事項は GitHub Issue / PR コメントへ書き戻す
- Cursor は通常フローから外し、手動介入が必要な場合だけ任意で使う
- 人間が重要質問へ回答し、GitHubで最終 PR レビューを行い、Telegramの明示ボタンでhuman mergeする

費用方針:

- ChatGPT Plus の既存契約を利用する
- GitHub Billing 上限は増やさない
- 専用 github-runner 用 macOS ユーザーは作らない
- self-hosted GitHub Actions は導入しない
- OpenAI API と `OPENAI_API_KEY` は新方式で使わない
- Copilot Pro は当面必須にしない
- OpenClaw は Mac mini でセルフホストする
- 従量課金への自動フォールバックは禁止する
- ChatGPT プランの Codex 枠へ到達した場合、新しい実装タスクを停止して人間へ通知する

通常 PR の必須 gate は Mac mini 上の `npm run verify` です。GitHub-hosted Actions は通常 PR の必須 gate ではありません。GitHub-hosted runner が Billing / spending-limit 理由で未起動の場合、コード失敗として扱いません。GitHub-hosted 3OS Matrix は `workflow_dispatch` の手動・任意検証として維持します。この方針は OpenClaw と Codex の実行基盤には影響しません。

## 実装した内容

### M-16 bounded automatic repair loop

- production write pipeline now runs targeted trusted verification after workspace-write and before commit. If canonical readiness baseline evidence is PASS and the changed preserved worktree fails with an implementation verification `exit-nonzero`, the pipeline asks Codex for a bounded repair in the same worktree.
- Attempt budget is fixed at initial implementation + max 2 repairs. Exhaustion records `repair-attempts-exhausted`, preserves the dirty worktree, and does not commit, push, create a PR, clean up, roll back, auto merge, or close the Issue.
- Repair keeps the same Issue, base SHA, branch, approved scope, and `approvalContextDigest`; Issue body/base/context/digest drift requires safe stop rather than implicit approval.
- Repair prompts are scoped to the objective, approved scope, current diff summary, failed trusted command ID, failure classification, attempt number, attempts left, and bounded sanitized test/build context. Raw compiler/test output is not persisted.
- Claim metadata now supports repair state, attempt count/limit, failed command ID, failure classification, output digest, repair timestamps/result, pre/post diff digest, and verification checkpoint. Historical claims remain parseable; no backfill is required.
- Each repair attempt reruns diff safety checks before targeted verification. Protected paths, symlinks, file/line/file-size budgets, unexpected deletion, approval/context failures, environment failures, cancellation, GitHub/Telegram/push/PR failures, auth/quota, timeout/signal/spawn failures, and policy/security violations are not repair eligible.
- Successful repair resumes the existing flow: targeted verification PASS, commit, final Local Quality Gate PASS/WARN, normal push, draft PR, `agent:pr-open`, and Telegram best-effort notification. No new publish flow or auto merge was added.
- Local disposable repair PoC uses a small Node fixture outside agent-kit/BookShelf, proves baseline PASS, changed worktree FAIL, real Codex repair attempt, verification PASS, Quality Gate PASS/WARN, no remote push, no PR, no BookShelf mutation, and safe checkpoint metadata.

### M-13 / M-14 / M-15 Telegram notifications, response writeback, and action buttons

- `scripts/telegram-notify.mjs --repo-key <slug> --issue <n> [--dry-run]`
- GitHub Issue / read-only claim / write claimから `approval-needed`、`pr-open`、`blocked`、`failed` だけを導出
- Telegramは通知専用の非正本。GitHub Issue / claim / PRが正本
- `AGENT_KIT_STATE_ROOT/notifications/` にdedupe stateを保存し、同じeventは再送しない
- delivery failureはscanner/write pipeline failureにしない
- OpenClaw Telegram transportを固定argvで再利用し、credential/recipientはrepositoryへ保存しない
- `scripts/telegram-response.mjs --reply-to-message-id <id> --text <bounded text>` はpending interactionからだけrepo/Issueを解決し、固定wrapperとhidden marker付きでGitHub Issue commentへ書き戻す
- Telegram responseはplain textのみ。本文、raw Telegram update、chat/user id、Issue body、absolute path、token、env値はsafe resultへ出さない
- duplicate deliveryやlocal consumed更新失敗後のretryはmarkerでreconcileし、GitHub commentは最大1件
- M-14はapproval/rejection/stop semanticsを持たず、`agent:write-approved`、claim、label、PR、branch、pipeline stateを変更しない。M-15で意味解釈を追加する
- BookShelf #17 live PoC PASS（OpenClaw 2026.7.1-2）: Gateway pluginで`replyToId` correlation → exact GitHub comment writeback → interaction consumed。writeback成功時のみ`before_dispatch`短絡で通常Agent返信を抑制。通常chatは影響なし。repository plugin + installerで再構築可能（local shim不要）
- M-15 adds Telegram inline action cards as the standard operation UI. Approval no longer requires replying to a message or typing "承認"; the approval button resolves an opaque one-time `ak:<token>` against trusted local state under `AGENT_KIT_STATE_ROOT/notifications/actions/`.
- Approval verifies trusted sender, expiry, pending interaction, allowed action, exact `agent:analyzed`, read-only claim, missing write claim, and `approvalContextDigest` before changing GitHub labels to `agent:write-approved`. It writes one fixed audit comment and creates one durable dispatch request; callback handling does not run Codex directly.
- Decline moves `agent:analyzed` to existing `agent:blocked` with `human-declined` evidence and no write claim or pipeline. Stop creates a cooperative cancellation request checked before Codex, after Codex, before verification, before commit, before push/PR creation, and never uses destructive cleanup or process killing.
- Answer mode creates a short-lived same-sender session and captures the next plain text message as a GitHub Issue comment through the M-14 fixed wrapper/idempotency path. Words such as "承認" are comments only inside answer mode. Normal Telegram chat and unknown callbacks fall through.
- Historical M-15 note: Telegram/GitHub link buttons were derived from trusted repo map and Issue/PR numbers, and M-15 buttons could not merge PRs. M-18 later added SHA-pinned Telegram human merge with latest-state validation. Safe results and state avoid raw tokens, token digests, chat IDs, sender IDs, Issue bodies, message text, secrets, env values, and absolute paths.

### M-17 BookShelf full E2E validation（historical snapshot before M-18 merge）

- BookShelf Issue #19 was reused after the initial approval card rendered message text without visible buttons. Root cause: production notifications passed callback buttons as `action: { type, value }`, while OpenClaw 2026.7 Telegram presentation expects button callback payloads in `value` inside `blocks[{ type: "buttons" }]`.
- The approval card renderer now emits the same OpenClaw 2026.7 presentation contract for production notifications and M-15 action cards: three opaque `ak:<token>` value buttons plus one trusted GitHub URL button. Tokens, chat identifiers, sender identifiers, and raw payloads are not persisted in docs.
- M-17 live path: periodic scanner detected Issue #19, read-only analysis completed, Telegram one-tap approval transitioned the Issue to `agent:write-approved`, one dispatch request was created, workspace-write changed only `TonariNoHondana/Views/ShelfCreate/CreateShelfView.swift`, trusted verification passed, repair attempt count was 0, Local Quality Gate was WARN with failureCount 0, commit `dc5ec000d769cc4b9e3837147b9b1ea9af7121e9` was pushed to `agent/issue-19-implementation`, and draft PR #20 was opened.
- Historical M-17 result: Telegram PR notification was delivered for PR #20. Auto merge was not enabled or requested. BookShelf Issue #19 remained open for human review, and the draft PR body used `Related to #19` rather than auto-closing keywords. Current post-M-18 state is Issue #19 OPEN / `agent:done` and PR #20 MERGED by Telegram human merge.

### Reusable Workflow foundation（main で実装済みの既存基盤）

- `.github/workflows/reusable-agent-doctor.yml`（`workflow_call`、Ubuntu、`contents: read`）
- agent-kit を `$RUNNER_TEMP/koki-agent-kit` へ分離 checkout → `npm ci` → `npm run build` → `node dist/cli.js doctor --json`
- `scripts/ci-agent-doctor.mjs` / `render-doctor-summary.mjs` / `assert-clean-worktree.mjs`
- Actions Summary（version / project type / PASS・WARN・FAIL / exit code / OS / Node）
- FAIL≥1 または CLI 内部エラーで失敗、WARN のみは成功
- caller working tree 変更検知で失敗
- fixture + `.github/workflows/reusable-agent-doctor-selftest.yml`
- Secret 非使用 / Codex・commit・PR・Xcode build 非実行

### v0.2.1（iOS hardening）

- test evidence がある場合のみ test command 生成
- generic iOS Simulator destination + `CODE_SIGNING_ALLOWED=NO`
- Shared Scheme 検出（欠如は WARN）
- Package.swift メタデータ
- BookShelf PoC GO（マージ済み）

### M-7b / M-8 Issue-aware Codex runner（既存実績として維持）

- `scripts/codex-run.mjs issue-readonly --repo <absolute path> --issue <positive integer> [--dry-run]`
- `scripts/codex-run.mjs issue-readonly-isolated --repo <absolute path> --issue <positive integer> [--dry-run] [--recover-stale-lock]`
- action allowlist は `exec-readonly`、`issue-readonly`、`issue-readonly-isolated`
- repository allowlist は `AGENT_KIT_ALLOWED_REPOS` で指定し、Node.js の `path.delimiter` で複数 path を区切る
- realpath 正規化により symlink による allowlist 回避を拒否
- Git preflight: Git repository、origin、clean working tree、現在 branch、default branch、現在 branch が default branch、`origin/default`、ahead 0、behind 0
- GitHub preflight: origin URL から GitHub owner/repo を解決、`gh api user`、`gh repo view`、READ 以上の viewerPermission
- Issue 取得: number / title / body / url / state を取得し、OPEN Issue のみ許可
- Codex 起動: `shell: false`、`codex exec -c 'approval_policy="never"' --sandbox read-only -`、固定プロンプトを stdin 渡し
- dry-run: Codex を起動せず、固定引数と安全な要約だけを表示
- global lock: OS 一時ディレクトリ配下の `koki-agent-kit/locks/codex-global.lock/` を atomic directory create で取得。同時実行数 1。競合時は Codex を起動しない
- stale lock policy: 自動削除しない。`--recover-stale-lock` 指定時だけ、metadata 正常、PID 停止、15 分超の条件を満たす場合に復旧
- worktree root: `AGENT_KIT_WORKTREE_ROOT` を必須にし、絶対 path、realpath / 親 realpath 正規化、symlink root 拒否、repository 内 root 拒否を実装
- Issue 単位 worktree: `<worktree-root>/<owner>--<repo>/issue-<number>/<timestamp>-<pid>-<run-id>` に `origin/<default branch>` から detached HEAD で作成
- worktree 検証: Git repository、HEAD commit、clean、detached HEAD、`AGENTS.md`、`.agent-kit.yml`
- cleanup / preserve: clean で今回作成した worktree と確認できる場合のみ `git worktree remove`。dirty、metadata 不整合、path 所有関係不明、remove 失敗時は force 削除せず保存
- 一時 JSON ログ: OS の一時ディレクトリへ保存。runId、lock、worktree、commit、cleanup fields を追加。Issue 本文、prompt 全文、token、OAuth 情報、Keychain 情報、allowlist 全体、環境変数値は記録しない
- workspace-write、ファイル変更、branch 作成、commit、push、PR 作成、自動マージは未実装

### M-9a OpenClaw safe bridge

- `bin/agent-kit-openclaw-run` と `scripts/openclaw-codex-run.mjs`
- `--repo-key <lowercase slug>`、`--issue <positive integer>`、`--dry-run` だけを受理
- unknown / duplicate option、任意prompt、任意action、任意model、任意sandbox、shellメタ文字入りrepo keyを拒否
- `AGENT_KIT_OPENCLAW_REPO_MAP_FILE` でユーザーlocal repo mapを指定
- repo mapは absolute path、regular file、non-symlink、schemaVersion 1、未知field拒否、repo key `[a-z0-9-]+`、repo path absoluteを検証
- 解決repoは realpath 正規化後に `AGENT_KIT_ALLOWED_REPOS` と照合
- bridgeは既存M-8 runner `issue-readonly-isolated` を `shell: false` の引数配列で固定起動
- bridge自身の安全な構造化ログ: schemaVersion、timestamp、repoKey、issueNumber、dryRun、runnerExitCode、result
- OpenClaw Skill: `integrations/openclaw/skills/agent-kit-issue-readonly/SKILL.md`
- installer: `scripts/install-openclaw-agent-kit.mjs`。既定dry-run、明示 `--apply` だけSkillコピーと `~/.local/bin` symlink、既存異内容Skillは上書き拒否、approvalsは変更しない
- exec allowlist 方針: 専用bridgeの実体pathと `~/.local/bin` symlink path の両方。ライブでは path-only。`argPattern` テンプレートは docs/tests 用のみ（`^--repo-key [a-z0-9-]+ --issue [1-9][0-9]*( --dry-run)?$`）
- cautious live policy: `security=allowlist`、`ask=off`、`askFallback=deny`、`autoAllowSkills=off`
- Runbook: `docs/OPENCLAW_INTEGRATION.md`
- M-9a中にライブOpenClaw設定、approvals、gatewayは変更していない（ライブ適用はM-9b）

### M-9b OpenClaw → Codex live read-only PoC（historical runtime snapshot）

- Historical M-9b runtime was OpenClaw 2026.3.2 / Codex ChatGPT OAuth / Gateway running / Telegram reachable. Current post-M-18 runtime is OpenClaw 2026.7.1-2 with `tools.exec.mode=ask`.
- Skill Ready（`metadata.openclaw.requires.bins: ["agent-kit-openclaw-run"]`）。`requires.executables` は使わない
- Policy A: installer が `~/.local/bin/agent-kit-openclaw-run` → repo bridge の symlink を配置
- ツール方針: `tools.profile: "messaging"` + `tools.alsoAllow: ["exec"]`（`tools.allow: ["exec"]` は加算ではない）。`tools.exec.host: "gateway"`、`tools.exec.pathPrepend: ["~/.local/bin"]`。フル coding profile にはしない
- approvals: 実体pathと symlink path の両方。汎用 shell / interpreter / `codex` は allowlist しない。`argPattern` / `tools.exec.mode` / `openclaw exec-policy` はライブ未使用
- Telegram dry-run（BookShelf Issue #8）: `dryRun=true`、`runnerExitCode=0`、`runner-exited-zero`、Codex未起動、worktree未作成
- Telegram 通常 read-only: `dryRun=false`、`exitCode=0`、`codex-exited-zero`、Codex判定 **CONDITIONAL GO**、Issue単位 detached worktree 作成・cleanup、global lock 解放
- BookShelf 監査: `main` / clean、新規 branch・commit・PR・worktree残骸なし
- 設定変更後は `/new` で新しい Telegram session を使う（stale session 対策）
- M-9b: **DONE** / M-10: **DONE** / M-11: **DONE**（M-11a DONE。M-11b DONE。M-11c DONE。M-11d DONE。M-11e-1 DONE。M-11e-2a DONE。M-11e-2b DONE）

### M-10a GitHub Issue queue / lifecycle design（DONE）

- ADR: `docs/adr/ADR-0002-github-issue-queue-state-machine.md`
- 対象は `agent:ready` 付き OPEN Issue のみ。Issue 本文は制御命令に使わない
- 状態ラベル: `agent:ready` / `agent:running` / `agent:analyzed` / `agent:blocked` / `agent:failed`（相互排他）
- 重複防止はラベルだけでは不十分とし、M-10c で local persistent claim（`AGENT_KIT_STATE_ROOT`）を追加する方針
- scanner の dispatch lock、Issue 単位 local claim、既存 runner の M-8 global execution lock を分離する
- scanner は M-8 global execution lock を直接取得せず、専用 bridge 先の既存 runner へ取得を委譲する
- M-10a 自体は設計のみ。scannerはM-10b、claimはM-10c、ラベル遷移とbridge接続はM-10dで実装した。定期検知はM-10fで扱う
- M-9b の安全境界（repository map / allowlist / 専用 bridge / shell:false / read-only / global lock / worktree cleanup）は変更していない

### M-10b one-shot Issue scanner（DONE）

- CLI: `node scripts/issue-scanner.mjs --repo-key <slug> [--dry-run]` / `npm run scan:issue -- --repo-key <slug>`
- 入力は `--repo-key` と任意の `--dry-run` のみ
- repository 解決は既存 `resolveRepoFromMap`（`AGENT_KIT_OPENCLAW_REPO_MAP_FILE` + `AGENT_KIT_ALLOWED_REPOS`）を再利用
- GitHub identity: `origin` → owner/repo、`gh api user`、`gh repo view`（READ 以上）
- eligibility: OPEN、通常 Issue、`agent:ready` のみ、他の agent 状態ラベルなし。Pull Request は REST の `pull_request` field で除外
- 複数 eligible 時は Issue 番号最小を選択（API 返却順非依存）

### M-10c local persistent claim / scanner dispatch lock（DONE）

- 必須環境変数 `AGENT_KIT_STATE_ROOT`（通常実行）。absolute、symlink拒否、対象repo / allowlist / koki-agent-kit 内部拒否、owner-only推奨
- scanner dispatch lock: `<state>/locks/scanner.lock/` を atomic mkdir。同時実行1。自分の runId/pid/createdAt のみ解放。stale自動削除なし
- Issue claim: `<state>/claims/<owner>--<repo>/issue-<n>/claim.json` を atomic mkdir。二重claim拒否（`issue-already-claimed` / exit 7）
- claim metadata: schemaVersion / runId / pid / createdAt / state=claimed / repositoryOwner / repositoryName / issueNumber
- dry-run: state root作成・lock・claimなし。JSONに `dryRun` / `dispatchLockAcquired` / `claimCreated`
- 終了コード追加: `6` dispatch lock conflict、`7` claim conflict
- 状態確認: `node scripts/issue-scanner-state.mjs --repo-key <slug>`（read-only。`dispatchLockPresent` / `claimCount` / `claimIssueNumbers`）

### M-10d bridge lifecycle connection（DONE）

- 通常実行フロー: dispatch lock → select → agent label存在確認 → claim → Issue再取得/再検証 → `agent:ready`→`agent:running`（非agentラベル維持・単一PATCH） → 専用bridge固定起動 → 結果分類 → terminal label → claim terminal state → lock解放
- bridge: `bin/agent-kit-openclaw-run --repo-key <slug> --issue <n>` のみ。shell:false。stdout/stderrはcaptureしscanner stdoutへ流さない
- bridge構造化結果へ `cleanupResult` / `worktreePreserved` / `reasonCode` を最小追加（runner summary経由）。M-9b経路は維持
- 結果分類: analyzed（exit 0）/ blocked（exit 11）/ failed（exit 9）。ラベルlifecycle失敗はexit 8、claim terminal更新失敗はexit 10
- dry-runはラベル変更・bridge・claimなし。実環境ライブ（`agent:ready`付与）はM-10e

### M-10e Mac mini live read-only PoC（DONE）

- 実施日: 2026-07-27
- PoC Issue: [#9](https://github.com/kyamada1928/BookShelf/issues/9) `M-10e PoC: read-only BookShelf architecture review`
- 5状態ラベルをBookShelfへ作成（不足分のみ）。既存`agent:ready`なしを確認してから付与
- dry-run: `candidateIssueNumber=9` / `eligible` / 副作用なし
- 通常実行（1回）: exit `0` / `reasonCode=issue-analyzed` / `issueStateTransition=ready-to-running-to-analyzed` / `bridgeInvoked=true` / `bridgeExitCode=0` / `claimState=analyzed`
- 最終Issue: OPEN / agent状態ラベルは`agent:analyzed`のみ / 自動commentなし / 自動closeなし
- cleanup: scanner dispatch lockなし / M-8 global lockなし / claimはissue 9=analyzed（削除なし） / worktree cleanup=`removed`
- BookShelf: `main` / clean / HEAD不変 / `main...origin/main=0 0` / 新規branch・commit・PRなし

### M-10f periodic Issue scanner（DONE）

- LaunchAgent label: `com.koki.agent-kit.bookshelf-scanner`
- `StartInterval=300` / `RunAtLoad=false` / `KeepAlive=false` / stdout・stderr → `/dev/null`
- runtime config: owner-only JSON（schemaVersion 1 / `repoKey=bookshelf` 固定 / mode 厳密に 0600 / 所有者UID一致）。`.zshrc` 不使用。token / OAuth / prompt 非保存。launcherが毎回再検証
- launcher: `scripts/periodic-issue-scan.mjs --config <absolute>` のみ。`shell:false` で `issue-scanner.mjs --repo-key bookshelf` を1回起動
- agent-kit self preflight: origin=`kyamada1928/koki-agent-kit` / default branch / clean / ahead0 / behind0。失敗時はscanner未起動・安全JSONL・exit 5
- safe JSONL: state root 配下 `logs/bookshelf-scanner.jsonl`（1起動1レコード / 1回append / 1 MiB / 最大5世代。絶対path・本文・raw出力なし）
- installer: `scripts/install-periodic-issue-scanner.mjs --repo-key bookshelf [--apply]`。既定 dry-run。atomic temp→rename。partialApply報告。`launchctl` 非呼出し
- 固定 PATH: node / git / gh / codex の親ディレクトリ + 標準安全bases（`node_modules/.bin` 非追加）
- 手動即時実行: `launchctl print` で非実行確認後に `launchctl kickstart`（`-k` 禁止）
- 未マージ feature branch では LaunchAgent を稼働させない。PRマージ後に最新 main で再 apply / bootstrap
- ライブPoC Issue: [#10](https://github.com/kyamada1928/BookShelf/issues/10) `M-10f PoC: scheduled read-only scanner`
- scheduled実行: `launchctl kickstart`（`-k`なし）→ `agent:ready`→`agent:running`→`agent:analyzed` / claim=`analyzed` / bridgeInvoked / exit 0
- idle cycle: 候補なし / exit 0 / bridge未起動 / #9・#10再処理なし / claimCount不変（9と10のみ）
- cleanup: dispatch lockなし / M-8 global lockなし / worktree残骸なし
- BookShelf: `main` / clean / HEAD不変 / `main...origin/main=0 0` / 新規branch・commit・PRなし / 自動commentなし

### M-11a write lifecycle design（DONE / design only）

- ADR: `docs/adr/ADR-0003-workspace-write-branch-pr-lifecycle.md`（Accepted = 設計採用。実装完了ではない）
- 目的: read-only分析成功後に、人間が明示承認したIssueだけをworkspace-writeへ進める契約を固定する
- 分離: `agent:ready`はread-only専用。writeは`agent:analyzed → agent:write-approved`（**人間のみ**）
- 追加ラベル（相互排他・8状態）: `agent:write-approved` / `agent:implementing` / `agent:pr-open`（既存ready/running/analyzed/blocked/failedと統合）
- **M-11b前提（設計時）**: M-10/M-11共有のagent-state validatorを8状態へ対応。相互排他。複数状態ラベルは処理しない。自動修復しない。M-10 scannerも統合validator利用。validator対応前に実repositoryへwriteラベルを追加しない → **M-11bでvalidator実装・scanner配線済み。実repoへのwriteラベル作成は未実施**
- write claim: read-only claimとは別ツリー（`write-claims/...`）。状態に`implemented`（Codex変更+diff検査完了、branch/commit未実施）を含む。handoff用field: `baseCommitSha` / `codexExitCode` / `changeSetDigest` / `changedFileCount` / `addedLines` / `deletedLines`。絶対repo/worktree pathは保存禁止（worktreeは`AGENT_KIT_WORKTREE_ROOT`+owner/repo/issue/runIdから導出）。上書き禁止。自動削除・自動リトライ禁止
- **M-11b**: `origin/default`からdetached worktree → Codex workspace-write → diff/protected/budget検査 → dirty worktreeをpreserve。成功時Issueは`agent:implementing`のみ維持、claim=`implemented`＋baseCommitSha/digest/diff summary保存。branch作成なし / commitなし / push・PRなし
- **M-11c**: handoff再検証（HEAD=`baseCommitSha`、digest一致、diff summary一致、local/remote branch・open PR不存在など）通過後のみ固定branch `agent/issue-<n>-implementation`作成 → verification → 固定messageでcommit。push・PRなし。drift時はbranch作成せず`agent:blocked`（自動修復・自動再実行なし）
- branch: `agent/issue-<n>-implementation` 固定（**M-11cで作成**）。title/bodyから生成しない。M-11bではcheckoutしない。digest一致前にbranch作成しない
- Codex: `sandbox=workspace-write` / `approval_policy=never` / shell:false / Issue本文はuntrusted task contextのみ
- protected paths: hard-coded denylist + `.agent-kit.yml` protectedPaths（Issue/Codexで変更不可）
- diff budget（初期）: files≤20 / +lines≤1000 / −lines≤1000 / file≤1 MiB
- commit（M-11c）: `feat: implement issue #<n>` / 1 Issue 1 commit / amend禁止
- push（M-11d）: 固定branchのみ。force禁止。default branch push禁止。remote SHA一致をPR前に検証
- PR（M-11d historical policy）: **draftのみ** / `Related to #<n>`（`Closes`不使用）/ 自動merge禁止 / 人間レビュー必須。Current M-18 merge path is GitHub human review followed by explicit Telegram human merge.
- cleanup: dirtyはpreserve。M-11d成功時も local branch / remote branch / preserved worktree / draft PR を保持。cleanup は M-11e または M-18 へ延期
- LaunchAgent / OpenClaw / BookShelf / GitHub writeラベル作成: **未変更**（write runnerはM-11bで実装済み。実repositoryへのラベル作成は依然として人間の作業）
- 次（設計時点）: M-11b / M-11c / M-11d → **実装完了**（下記）

### M-11b unified state validator + isolated workspace-write（DONE）

統合validator:

- `scripts/agent-state-validator.mjs`: 8状態ラベル（`ready` / `running` / `analyzed` / `write-approved` / `implementing` / `pr-open` / `blocked` / `failed`）の唯一の正本
- `validateAgentStateLabels` は `none` / `exact` / `multiple` / `unknown` を返す。8状態外の `agent:*` は無視せず invalid（`invalid-agent-label-state`）
- `hasExactlyAgentState` / `replaceAgentStatePreservingOtherLabels`（agent以外のラベルは保持。invalid状態は修復せずthrow）
- repositoryラベル要件を2系統に分離: `M10_REQUIRED_REPO_LABELS`（read-only 5ラベル。scannerのみ）と `M11_WRITE_REQUIRED_REPO_LABELS`（`write-approved` / `implementing` / `blocked` / `failed`。write runnerのみ）
- M-10 scanner配線: `scripts/issue-scanner/constants.mjs` は validator から再export、`select.mjs` の `isEligibleIssue` は `hasExactlyAgentState(..., agent:ready)`、`labels.mjs` は共有validatorでフィルタ / 構築。write系ラベルや unknown `agent:*` を持つIssueは read-only でも ineligible。`assertAgentLabelsConfigured` は 5ラベルのみ必須（8ラベル要求へ強化しない）

write runner（`scripts/write-runner.mjs` + `scripts/write-runner/`）:

- CLI: `--repo-key` / `--issue` / `--dry-run` のみ（`cli.mjs`）。prompt / model / sandbox / approval policy / branch / commit message / 任意 shell は受け取らない
- kill switch: `AGENT_KIT_ENABLE_WORKSPACE_WRITE` が厳密に `"1"` でなければ lock・claim・worktree・Codex・Issue更新なしで `workspace-write-disabled`（exit 3）。値はログに出さない。`--dry-run` は kill switch 不要
- 実行順序: preflight → dry-run終了点 → kill switch → M-8 global lock（action `issue-workspace-write`）→ write claim `approved` → Issue再取得・再検証 → `agent:write-approved`→`agent:implementing` → claim `implementing` → detached worktree → symlink preflight → Codex → 変更検査 → claim `implemented` → dirty preserve → lock解放
- eligibility（`eligibility.mjs`）: OPEN通常Issue / `agent:write-approved` ちょうど1つ / read-only claim=`analyzed` / write claim未作成 / repository allowlist / default branch・clean・ahead0・behind0 / push権限 / 固定branchがlocal・remoteに未存在 / 同head の open PR 未存在
- write claim（`claim.mjs`）: `<state root>/write-claims/<owner>--<repo>/issue-<n>/claim.json`。dir 0700 / file 0600。atomic mkdir が競合ゲート、更新は temp+rename。expected runId / expected state / 遷移表を強制。M-10 read-only claim を読み書きしない。絶対path非保存。M-11c は `branchName` / `commitSha`、M-11d は `pullRequestNumber` を制約付きで保存する
- worktree（`worktree.mjs`）: `<root>/<owner>--<repo>/write/issue-<n>/<run-id>`。read-onlyレイアウトと衝突しない `write/` segment。`origin/<default>` から detached 作成し `baseCommitSha` を記録
- Codex（`codex.mjs`）: `shell:false` / 固定argv `codex exec -c 'approval_policy="never"' --sandbox workspace-write -` / prompt は stdin / stdout・stderr は継続drainし、合算64 KiBまでの固定bounded buffer相当のmetadataだけを保持、超過分は破棄 / workspace-write専用timeout 30分
- M-11e初回ライブ失敗対応: BookShelf Issue #12 は workspace-write 中に `codex-output-invalid` / `codexExitCode=143` で安全停止し、dirty detached worktree を preserve、branch / commit / push / PR は未作成。調査では15分timeoutではなく約60秒での終了で、Codex stdout/stderr output cap 超過が `codex-output-invalid` に混入し、さらに process termination と output retention limit が結合していたことが原因だった。修正後は output cap 超過だけでは Codex を終了せず、`codexOutputTruncated=true` と bounded `codexRetainedOutputBytes` を安全metadataとして記録し、exit 0 + valid changes なら workspace-write を継続する。`codexTerminationKind` / `codexElapsedMs` も追加し、`codex-timeout`、`codex-output-too-large`（互換分類）、`codex-terminated-by-signal`、`codex-spawn-failed`、`codex-exited-nonzero`、実際の `codex-output-invalid` を区別する。raw stdout/stderr、Issue本文、prompt、絶対path、token、環境変数値は保存しない
- prompt（`prompt.mjs`）: 固定 trusted テンプレート。Issue本文は区切り付きの untrusted task context のみで、repository / branch / commit / PR / model / sandbox / approval / protectedPaths / 検証コマンド / 環境変数を指定できない
- 検査: worktree全体の symlink 検査（絶対target / 外部解決 / loop / broken を拒否、`symlink.mjs`）、protected paths 2層（hard-coded denylist + `.agent-kit.yml` の `protectedPaths`、`protected-paths.mjs`）、secret相当ファイルの新規追加、submodule / gitlink、repository外解決、diff budget（20 files / +1000 / −1000 / 1 MiB）
- digest（`digest.mjs`）: UTF-8 JSONL。1変更 = 1行、field順は `path` / `changeType` / `mode` / `size` / `contentSha256` 固定、path の UTF-8 byte 順にsort、各行LF終端、SHA-256 hex。deleted は `contentSha256="DELETED"` / `size=0`、symlink は link target を hash。mtime非包含・重複path拒否
- 成功時: Issue は `agent:implementing` 維持、claim=`implemented`（`baseCommitSha` / `codexExitCode=0` / digest / 件数）、dirty worktree を preserve、branch / commit / push / PR なし
- 安全停止時: claim を `blocked` / `failed` にし、Issue も `agent:blocked` / `agent:failed` へ遷移。clean worktree のみ削除、dirty は保存。ラベルとclaimが乖離した場合は自動ロールバック・自動リトライなし
- 出力（`result.mjs`）: stdout は1行JSONのみ、固定allowlist・primitive限定。絶対path / Issue本文 / prompt / Codex出力 / 変更ファイル一覧 / 環境変数値なし
- exit code: 0 implemented・eligible dry-run / 2 CLI / 3 config（kill switch含む）/ 4 preflight / 5 GitHub / 6 lock競合 / 7 write claim競合 / 8 label lifecycle / 9 failed / 10 terminal claim更新失敗 / 11 blocked
- tests: `tests/agent-state-validator.test.ts`、`tests/write-runner.test.ts`、`tests/write-runner-integration.test.ts`（一時Gitリポジトリ + 偽`gh` + 偽`codex`。実GitHub・実Codex・BookShelf・LaunchAgentには触れない）
- 未実施: M-11e再試行。Issue #12 は first live M-11e failure evidence として保持し、新しいBookShelf Issueで再試行する

### M-11c local branch + commit runner（DONE）

commit runner（`scripts/commit-runner.mjs` + `scripts/commit-runner/`）:

- CLI: `--repo-key` / `--issue` / `--dry-run` のみ（write runner と同じ境界）
- kill switch: `AGENT_KIT_ENABLE_LOCAL_COMMIT` が厳密に `"1"` でなければ lock・branch・verification・commit・claim 更新なしで `local-commit-disabled`（exit 3）。write runner の kill switch とは独立。`--dry-run` は kill switch 不要
- 実行順序: preflight → handoff 検証（read-only）→ dry-run 終了点 → kill switch → M-8 global lock（action `issue-local-commit`）→ Issue 再検証 → handoff 再検証 → `git switch -c agent/issue-<n>-implementation` → `verificationCommands` → 変更 path のみ stage → commit → claim `committed` → lock 解放
- handoff（`handoff.mjs`）: write claim=`implemented`、read-only claim=`analyzed`、Issue=`agent:implementing`、worktree 導出・HEAD=`baseCommitSha`、digest / diff summary 一致、protected / budget / symlink 再検査、固定 branch / remote branch / open PR 不存在、Git identity 確認
- branch（`branch.mjs`）: 固定名 `agent/issue-<n>-implementation`。handoff 通過後のみ作成
- verification（`verification.mjs`）: `.agent-kit.yml` の `verificationCommands: [{ id, argv }]` のみ `shell:false` で実行。自由形式 `commands.*` は実行しない。argv[0] allowlist、env は PATH/HOME/TMPDIR/LANG/LC_ALL + GIT_TERMINAL_PROMPT=0 の最小 overlay（token / AGENT_KIT_* 非継承）。上限 8 コマンド / 32 引数 / 256 文字 / 1 コマンド 10 分 / 合計 30 分。未設定→`verification-command-missing`、非 0→`verification-failed`
- commit（`commit.mjs`）: 固定 message `feat: implement issue #<n>`。`:(literal)` pathspec のみ stage。amend / 空 commit 禁止。parent=`baseCommitSha`、clean worktree、branch 一致を commit 後に再確認
- write claim 更新: `implemented → committed`（compare-and-set on runId + expected state）。`branchName` / `commitSha` を記録。`pullRequestNumber` は M-11d の `pr-open` 遷移でのみ保存
- 成功時: Issue は `agent:implementing` 維持、claim=`committed`（`reasonCode=issue-committed`）、worktree / branch を preserve。push / PR なし
- 安全停止時: claim を `blocked` / `failed`、Issue を `agent:blocked` / `agent:failed`。worktree と作成済み branch を preserve（`reset --hard` / branch 削除なし）
- 出力（`result.mjs`）: stdout は 1 行 JSON の固定 allowlist。`pushed: false` を常に含む
- tests: `tests/commit-runner.test.ts`、`tests/commit-runner-integration.test.ts`（一時 Git リポジトリ + 偽 `gh` + 偽 verification。実 GitHub・BookShelf・LaunchAgent には触れない）
- 未実施: BookShelf ライブ PoC（M-11e）、GitHub ラベル作成、LaunchAgent 変更

### M-11d fixed branch push + draft PR runner（DONE）

- CLI: `scripts/publish-runner.mjs` / `scripts/publish-runner/`。許可optionは `--repo-key` / `--issue` / `--dry-run` のみ
- kill switch: 非dry-runは `AGENT_KIT_ENABLE_REMOTE_PUBLISH=1` が必須。無効時は lock / claim / Issue / push / PR を変更せず `remote-publish-disabled`
- preflight: `claim=committed`、Issue=`agent:implementing`、read-only claim=`analyzed`、固定branch名、commit SHA、claim owner/name/issue、allowlist、canonical checkout clean/origin同期、WRITE以上permission、claim由来preserved worktree、current branch、HEAD、parent、commit message、clean worktree、remote branch不存在、同head open PR不存在を確認
- push: 固定 `git push -u origin agent/issue-<n>-implementation`。force / force-with-lease / default branch / 任意remote / 任意refspecなし。push後に remote SHA が claim `commitSha` と一致することを検証
- PR: draftのみ。base=default branch、head=固定branch、title/body固定。`Closes #<n>`、Issue本文、raw diff、raw verification output、local path、token、環境変数値なし
- state: push成功後 `committed → pushed`（`reasonCode=issue-pushed`）。draft PR検証後 Issue `agent:implementing → agent:pr-open`、claim `pushed → pr-open`（PR番号のみ保存、`reasonCode=issue-pr-open`）
- partial failure: push失敗、remote SHA不一致、PR作成/検証失敗、Issue/claim片側更新失敗で自動rollback・remote削除・PR closeなし。worktree / local branch / remote branch / draft PR は保持
- tests: `tests/publish-runner.test.ts` と `tests/publish-runner-integration.test.ts` を追加。fake git/gh呼び出しで固定push、draft PR、force/merge/close/delete不存在を検証

### M-11e-1 pipeline reliability hardening（DONE）

- Investigation: BookShelf Issue #14 は write claim=`blocked` / reason=`verification-failed`、Codex exit=0、README.md 1 file / +2、baseCommitSha=`d9fa99782ee1137e0cb760156ebd87e1516e5904`。trusted `verificationCommands` は `ios-build`（`xcodebuild -project TonariNoHondana.xcodeproj -scheme TonariNoHondana -destination "generic/platform=iOS Simulator" CODE_SIGNING_ALLOWED=NO build`）。BookShelf canonical main は clean / origin synced / HEAD=origin/main。clean canonical main で同 command を実行し exit 0 / baseline PASS。したがって #14 は baseline failure ではなく `IMPLEMENTATION_VERIFICATION_FAILURE`
- Readiness gate: `scripts/pipeline-readiness.mjs` と `scripts/pipeline-readiness/` を追加。CLI は `--repo-key <slug>` と任意 `--json` のみ。repo map / allowlist / canonical repository / default branch / clean / origin sync / GitHub auth / viewerPermission / Codex readiness / Git identity / author ident / write labels / state root / worktree root / locks / fixed branch・open PR 不存在 / verification config / schema / executable allowlist / toolchain executable / baseline verification を read-only で評価
- Baseline verification: M-11c の `loadVerificationCommands` / `runVerificationCommands` を再利用。clean canonical main で実行し、safe metadata（verificationCommandId / exitCode / elapsedMs / result）のみ返す。raw output は persistent state、claim、stdout に保存しない。baseline failure は `not-ready` / environment-not-ready 相当で write lifecycle を開始しない
- Failure taxonomy: `scripts/write-pipeline/failure-taxonomy.mjs` で `TERMINAL_POLICY_FAILURE`、`RETRYABLE_ENVIRONMENT_FAILURE`、`IMPLEMENTATION_VERIFICATION_FAILURE` を明示。protected path / diff budget / symlink / invalid agent state / digest mismatch は terminal、git identity / baseline verification / toolchain / GitHub availability / safe filesystem readiness は retryable environment、baseline PASS 後の verification failure は implementation verification failure
- Bounded repair: `scripts/write-pipeline/repair.mjs` で fixed constant 最大2回。repair context は original task、trusted verification command id、failing exit code、bounded ephemeral stdout/stderr のみ。repair 後は caller の safety inspector で protected path / symlink / diff budget / digest を再検査し、2回失敗で `verification-failed-after-repair`
- Checkpoint / resume: `scripts/write-pipeline/resume.mjs` で approval context binding と resume validation を追加。owner/repo/issue、Issue OPEN、Issue body digest、base SHA、HEAD、change digest、branch、remote、policy failure で resume 可否を判定。policy/security failure は resume 禁止
- Approval binding: repository owner/name、Issue number、Issue body digest、base commit SHA から `approvalContextDigest` を SHA-256 化。absolute path や Issue 本文は claim に保存しない。M-11e-2b follow-up で新規 write claim へ `approvalContextDigest` を永続化し、future resume は現在contextから再計算した digest 一致を必須にした
- Single orchestrator: `scripts/write-pipeline.mjs` と `scripts/write-pipeline/` を追加。CLI は `--repo-key <slug> --issue <n>` のみ。readiness → workspace-write → commit/verification → publish を既存 runner 経由で実行し、任意 command/path/branch/verification、main push、force push、merge API は持たない
- Tests: `tests/pipeline-hardening.test.ts` を追加。readiness（git identity missing、GitHub auth failure、repo dirty、behind/ahead、labels missing、verification config missing、executable missing、baseline PASS/FAIL、baseline failure mutationなし）、taxonomy、repair、resume、orchestrator（readiness failでwrite開始なし、success pathでdraft PRまで、merge/main push/force push未使用）を fake gh/git/codex で検証

### M-11e-2 readiness executable resolution fix（DONE）

- BookShelf live PoC 再開前の readiness は `toolchain-executable-missing` で停止し、新しい Issue 作成と write approval 要求を正しく防止した。BookShelf と Issue #12/#13/#14 は変更していない
- Root cause: generic toolchain probe が全 CLI で `--version` を受け付けると仮定していた。BookShelf の trusted executable は `xcodebuild` で、実環境では `xcodebuild -version` が exit 0 だが `xcodebuild --version` は exit 64
- Fix: executable readiness は `verificationCommands[].argv[0]` が PATH 上の regular executable file として解決できるかだけを Node.js 側で確認する。`--version` / `-version` は実行しない
- Responsibility split: executable resolution は binary の存在確認のみ、functional validation は既存 baseline verification が trusted verification command そのものを `shell:false` で実行して判定する

### M-11e-2a isolated-worktree verification parity（DONE）

- M-11e-2 BookShelf live PoC は Issue 作成前の isolated verification preflight で停止した。新しい BookShelf Issue、write approval、BookShelf branch/commit/push/PR は作成していない。#12/#13/#14 は unchanged
- Observed: BookShelf canonical checkout は readiness ready、xcodebuild executable readiness PASS、canonical baseline verification PASS。同一 origin/default commit の fresh detached worktree で trusted `ios-build` が FAIL し、runner result は `exitCode=null`
- Root cause: isolated cold Xcode build の stdout が verification runner の `spawnSync` `maxBuffer=1_000_000` を超えた。Node は `ENOBUFS` を返し、child は `SIGTERM`、`status=null` になったが、runner が termination metadata を保存していなかったため単なる `verification-failed` に潰れていた。canonical checkout は既存 `.build` cache により output が小さく PASS していた
- Fix: verification runner は `spawn` に移行し、stdout/stderr を継続drainする。raw stdout/stderr は persistent state、claim、stdout へ保存しない。固定 32 MiB の retained-output budget を超えた分は破棄し、`outputTruncated` / `retainedOutputBytes` を safe metadata として返す
- Process lifetime separation: output truncation だけでは verification child を kill しない。exit 0 なら output truncated でも PASS できる。timeout 時だけ fixed timeout で child termination を行う。timeout や retained-output budget は Issue/CLI/env から変更できない
- Termination metadata: `terminationKind` / `exitCode` / `signal` / `errorCode` / `timedOut` / `elapsedMs` を返し、exit-zero、exit-nonzero、timeout、signal、spawn-failed を区別する
- Parity contract: `scripts/pipeline-readiness.mjs --isolated-parity` を追加。canonical baseline PASS 後、同じ origin/default commit から clean detached probe worktree を作り、同一 `verificationCommands` を実行する。same SHA、same argv、functional result parity、cleanup result を safe metadata だけで返す。clean probe は通常 `git worktree remove`、dirty probe は preserve、force cleanup なし
- Local artifact inspection: canonical にだけある ignored/local Xcode/SwiftPM artifacts は path / kind / secret-like classification / existence だけを比較する。secret-like artifact は自動 copy しない
- Live verification after fix: BookShelf canonical baseline PASS、isolated baseline PASS、both `terminationKind=exit-zero`。BookShelf persistent changes なし

### M-11e-2b BookShelf final live write pipeline PoC（DONE）

- Permanent failure evidence retained unchanged: BookShelf #12 OPEN / `agent:failed`（Codex output handling）、#13 OPEN / `agent:blocked`（git identity missing）、#14 OPEN / `agent:blocked`（verification failure）
- Hardening lineage: PR #25 Codex output hardening、PR #26 reliability hardening、PR #27 executable readiness fix、PR #28 isolated verification parity / streaming verification fix
- Final readiness before Issue creation: PASS。canonical verification PASS、isolated parity PASS、same SHA true、same trusted argv true、isolated verification exit-zero、probe cleanup removed、force cleanup false
- Final live Issue: BookShelf #15。read-only scanner completed `agent:ready` → `agent:running` → `agent:analyzed`; read-only claim=`analyzed`; no write claim before approval
- Human write approval: exactly one human label transition from `agent:analyzed` to `agent:write-approved`
- Single orchestrator: `scripts/write-pipeline.mjs` ran once and returned `pr-open`; workspace-write changed README.md only, protected paths none, changed file count 1, added lines 1, deleted lines 0
- Codex output metadata: Codex exit 0, termination `exit-zero`, output truncated false, retained output bytes 25007; raw output was not saved
- Repair attempts: 0. Implementation verification passed without bounded repair
- Implementation branch: `agent/issue-15-implementation`; commit `d03b99bc589f58b4781a22e63542c02fc2c92b59`; commit message `feat: implement issue #15`
- Publish result: normal push only; remote SHA matched claim commit SHA; draft PR #16 opened; no auto merge
- Final state: Issue #15 OPEN / `agent:pr-open`; read-only claim=`analyzed`; write claim=`pr-open`; BookShelf canonical main clean / origin synced; locks released
- Approval context durability hardening: M-11e-2b PASS 後の follow-up で `approvalContextDigest` persistence を追加。new write claim は trusted code が Issue body digest と base commit SHA から digest を生成して保存する。historical claims は parse 互換のため backfill せず、digest missing の resume は `approval-context-missing` で拒否して fresh approval を要求する。Issue body / base SHA / owner / repo / issue mismatch は `approval-context-invalid` または owner mismatch として自動修復・自動再承認しない

### Local verification gate and manual Actions policy

- `scripts/verify.mjs` と `npm run verify` を追加
- `verify` は `npm run lint`、`npm run typecheck`、`npm test`、`npm run build`、`npm run test:smoke`、`git diff --check` を固定順序で実行
- `verify` は `shell: false` の `spawnSync` を使い、任意 command / 追加引数を受け取らない
- 途中失敗時は残りを実行せず、非ゼロ終了コードを伝播
- `.github/workflows/ci.yml` は `workflow_dispatch` のみに変更し、`push` / `pull_request` trigger を削除
- `.github/workflows/reusable-agent-doctor-selftest.yml` も `workflow_dispatch` のみに変更し、自動で GitHub-hosted runner を消費しない
- `scripts/smoke.mjs` は npm cache 所有権問題に左右されないよう、smoke 用の一時 npm cache を使う

## ローカル検証

| コマンド | 結果 |
| --- | --- |
| `npm run lint` | PASS（exit 0） |
| `npm run typecheck` | PASS（exit 0） |
| `npm test` | PASS（27 files / 305 tests。historical M-12 snapshot; latest post-M-18 snapshot is 403 tests PASS） |
| `npm run build` | PASS（exit 0） |
| `npm run test:smoke` | PASS（all checks passed） |
| `git diff --check` | PASS（exit 0） |
| `npm run verify` | PASS（exit 0。lint → typecheck → test → build → smoke → diff check を順番に完走） |

## GitHub Actions

| Workflow | 目的 | 状態 |
| --- | --- | --- |
| `ci.yml` | CLI 3OS Matrix | `workflow_dispatch` の手動・任意検証として維持 |
| `reusable-agent-doctor.yml` | 中央診断 | 既存実装として維持 |
| `reusable-agent-doctor-selftest.yml` | fixture リモート検証 | `workflow_dispatch` の手動・任意検証として維持 |

GitHub-hosted Actions 無料枠上限到達時の annotation:

```text
The job was not started because recent account payments have failed or your
spending limit needs to be increased.
```

これはコードエラーではなく Billing / spending-limit 状態です。追加課金せず、self-hosted GitHub Actions runner も導入しません。

## WBS 更新

既存 A〜L は完了済み共通基盤として維持しました。J セクションは削除せず、次のように整理しました。

- Reusable Doctor Workflow: 維持
- BookShelf doctor caller: 導入・SHA pin 更新・呼び出し成功済み
- doctor Actions 実行: BookShelf `workflow_dispatch` で成功確認済み
- OpenAI API plan-only: `SUPERSEDED / FROZEN`
- Codex コード実装: M セクションへ移管
- Issue トリガ: OpenClaw + Mac mini 方式として M セクションへ移管
- PR 作成: OpenClaw + Codex CLI 方式として M セクションへ移管

`M. Self-hosted Codex Orchestration` は `M-8 DONE`、`M-9a DONE`、`M-9b DONE`、`M-10 DONE`、`M-11 DONE`（`M-11a DONE`、`M-11b DONE`、`M-11c DONE`、`M-11d DONE`、`M-11e-1 DONE`、`M-11e-2a DONE`、`M-11e-2b DONE`）、`M-12 DONE`（`M-12a DONE`、`M-12b DONE`、`M-12c DONE`）です。M-12 で Mac mini local Quality Gate（doctor / trusted verificationCommands / Xcode / isolated parity / PASS-WARN-FAIL）を正式化しました。

### BookShelf read-only PoC（M-5）

- BookShelf read-only PoC: DONE
- 判定: CONDITIONAL GO
- ファイル変更: なし
- test evidence: なし
- 推奨build: `xcodebuild -project TonariNoHondana.xcodeproj -scheme TonariNoHondana -destination "generic/platform=iOS Simulator" CODE_SIGNING_ALLOWED=NO build`
- M-6推奨候補: CreateShelfViewの保存中UI改善

## 未解決・注意

- 呼び出しは commit SHA 固定を推奨（マージ前の main 直指定を避ける）
- プライベート横断 checkout は GitHub 側アクセス設定が必要な場合あり（Secret は追加しない）
- 旧 OpenAI API plan-only 方式は `SUPERSEDED / FROZEN`。API 従量課金の予測性が個人開発の要件に合わないため新規開発を停止し、将来の `openai-api` provider 候補として保持する
- repository allowlist と Issue read-only runner は実装済み
- isolated workspace-write は M-11b で実装済み（既定無効。`AGENT_KIT_ENABLE_WORKSPACE_WRITE=1` が必要）。local branch + commit は M-11c で実装済み（既定無効。`AGENT_KIT_ENABLE_LOCAL_COMMIT=1` が必要）。fixed branch push + draft PR は M-11d で実装済み（既定無効。`AGENT_KIT_ENABLE_REMOTE_PUBLISH=1` が必要）
- OpenClaw安全ブリッジ・Skill・installer・ライブPoC（M-9b）、Issue自動検知（M-10a〜f）、統合validatorと isolated workspace-write（M-11b）、local branch + commit（M-11c）、fixed branch push + draft PR（M-11d）、pipeline reliability hardening（M-11e-1）、isolated-worktree verification parity（M-11e-2a）、BookShelf live write pipeline PoC（M-11e-2b）、Mac mini local Quality Gate（M-12）、Telegram通知/回答/承認/stop（M-13〜M-15）、bounded automatic repair（M-16）、BookShelf full E2E（M-17）、stable operations / Telegram human merge（M-18）は完了。M roadmap is complete; next phase is production operation / maintenance.
- write系GitHubラベル（`agent:write-approved` / `agent:implementing` / `agent:pr-open`）は BookShelf live PoC で利用済み。不足時は write runner が `write-label-configuration-incomplete` で停止する
- Codex 認証情報は GitHub に保存しない。`~/.codex/auth.json` または Keychain は Secret として扱う
- main 直接 push、force push、自動マージは禁止。mergeはGitHub human review後のTelegram明示human mergeのみ
- PR 作成前にMac mini local gateを必ず実行し、失敗時は push / PR 作成を行わない。agent-kit自身は `npm run verify`、Codex対象repositoryは `scripts/quality-gate.mjs`
- 実行したコマンドと実結果を PR 本文または PR コメントへ記録する
- GitHub-hosted CI 未実行をコード失敗として扱わない
- 対象リポジトリ allowlist と Codex 同時実行数 1 は実装済み。OpenClaw exec deny-by-defaultは実装済み。Historical M-9bではOpenClaw 2026.3.2でargPatternを利用できなかったため、専用bridgeの実体pathとsymlink pathのallowlist、およびbridge自身の厳格な引数検証を併用した。Current runtimeはOpenClaw 2026.7.1-2 / `tools.exec.mode=ask`
- Telegram から任意 shell を実行させない。確定事項は GitHub Issue / PR コメントへ書き戻す
- 利用枠到達時は停止し、API 課金へ自動移行しない

## 現在地

- M-9b: **DONE**
- M-10: **DONE**
- M-10a〜f: **DONE**
- M-11: **DONE**
- M-11a: **DONE**（設計のみ）
- M-11b: **DONE**（統合validator + isolated workspace-write。branch / commit / push / PRなし）
- M-11c: **DONE**（local branch + commit runner。push / PRなし）
- M-11d: **DONE**（fixed branch push + draft PR runner。auto mergeなし）
- M-11e-1: **DONE**（pipeline reliability hardening）
- M-11e-2a: **DONE**（isolated-worktree verification parity）
- M-11e-2b: **DONE**（BookShelfライブPoC）
- M-12: **DONE**
- M-12a: **DONE**（Quality Gate contract）
- M-12b: **DONE**（local quality gate runner）
- M-12c: **DONE**（BookShelf read-only validation）
- M-13: **DONE**
- M-14: **DONE**
- M-15: **DONE**
- M-16: **DONE**
- M-17: **DONE**
- M-18: **DONE**（stable operations / Telegram human merge / ROADMAP COMPLETE）
- M ROADMAP COMPLETE（A〜L全体完了ではない）

## Post-roadmap improvement backlog

新しい M-19 は未定義です。次に扱うものは運用から得た改善、または A〜L legacy backlog の必要項目です。

- merge成功後、元Telegram PR cardが visually merge-complete へ更新されないUX改善
- actual production usageから得られる改善
- `tools.exec.mode=ask` の将来再評価。ただし stability を壊さない範囲に限る
- A〜L legacy backlog は必要時のみ進める

## M-18 Stable Operations

M-18 adds terminal operations for the write pipeline. Final PR review remains human-owned in GitHub, and the only merge path added by agent-kit is a Telegram human callback button. The system does not auto merge, force merge, use admin bypass, bypass branch protection, close the Issue, or delete the remote branch.

PR ready notifications include a trusted PR URL and an opaque `レビュー済み・マージ` callback token. The callback state stores repository, Issue, PR, expected reviewed head SHA, base branch, approval digest, verification evidence, Quality Gate result, expiry, and pending/consumed state server-side; callback data never carries repo, PR, Issue, SHA, or merge metadata.

At merge time agent-kit re-fetches GitHub state and rejects stale SHA, closed PR, conflict, failed or pending required checks, Quality Gate failure, invalid verification evidence, claim mismatch, Issue label mismatch, approval digest mismatch, cancellation, untrusted sender, or expired action. Draft PRs are first marked ready for review, then the head SHA and mergeability are rechecked before merge.

After GitHub confirms `MERGED`, the Issue remains open and moves from `agent:pr-open` to `agent:done`. The write claim moves to terminal `merged` with PR number, merged commit SHA, mergedAt, expected reviewed head SHA, merge method, and cleanup status. A single idempotent audit comment records that the PR was merged after human review via Telegram. Notifications are limited to approval needed, PR ready, blocked, failed, merge rejected, and merge completed; normal idle heartbeat is not sent to Telegram.

Operational policy keeps `tools.exec.mode=ask` as the stable default for OpenClaw 2026.7/Codex normal chat because the prior allowlist mode caused normal chat failures. This does not expand arbitrary shell execution; OpenClaw continues to use the dedicated bridge and existing allowlist controls.
