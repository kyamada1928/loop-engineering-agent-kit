# @koki/agent-kit

複数のソフトウェアプロジェクトへ、AIエージェント自律開発用の共通設定を横展開するための CLI です。

v0.2.1 では対象プロジェクトを解析し、次のファイルを生成・検査します。

- `AGENTS.md`
- `.agent-kit.yml`
- `.github/workflows/agent.yml`

対応プロジェクト種別: **Next.js / Node.js / iOS / Swift / Generic**

CLI 自体は Windows / macOS / Linux で動作します。iOS / Swift の **build・test 実行**は macOS + Xcode 限定です（設定の解析・生成は 3OS で可能）。

iOS 向けの主な挙動（v0.2.1）:

- Shared Scheme の有無を区別（欠如は WARN、自動作成しない）
- test target / test plan が無ければ `test` コマンドを生成しない
- Simulator build は `-destination "generic/platform=iOS Simulator"` + `CODE_SIGNING_ALLOWED=NO`
- `project.pbxproj` / `.xcconfig` / entitlements は承認対象、Secrets.xcconfig は保護

## 目的

プロジェクトごとに手作業でエージェント設定を作るのではなく、1 コマンドで安全にスキャフォールドできるようにします。

将来的な利用イメージ:

```bash
npx @koki/agent-kit init
npx @koki/agent-kit doctor
npx @koki/agent-kit upgrade
```

今回実装しているのは `init`、`doctor`、read-only Codex runner、レビュー可能な OpenClaw 安全ブリッジ、read-only one-shot Issue scanner、isolated workspace-write runner（M-11b）、local branch + commit runner（M-11c）、fixed branch push + draft PR runner（M-11d）、および Mac mini local Quality Gate（M-12）です。`upgrade`、OpenClaw ライブ設定への自動適用、npm 公開は未実装です。

`scripts/codex-run.mjs` は self-hosted Codex Orchestration 向けの固定ラッパーです。M-8 時点では read-only 分析のみを許可し、repository allowlist、Git / GitHub preflight、OPEN Issue 取得、global lock、Issue 単位 detached worktree 分離を実装しています。M-9a では OpenClaw が任意 shell ではなく `bin/agent-kit-openclaw-run` だけを呼ぶための安全ブリッジ、Skill、installer、設定テンプレートを追加しています。isolated workspace-write（M-11b）、local branch + commit（M-11c）、fixed branch push + draft PR（M-11d）は別 runner として実装済みです。

## セットアップ

要件: Node.js 22 以上（Windows / macOS / Linux）

```bash
npm install
npm run build
npm link
```

クロスプラットフォーム方針は `docs/CROSS_PLATFORM.md` を参照してください。

## ビルド

```bash
npm run build
```

成果物は `dist/` に出力され、`bin` エントリ `agent-kit` から実行されます。
Windows では npm が `agent-kit.cmd` ランチャーを生成します。

## テスト

```bash
npm run verify
```

`npm run verify` is the required local gate for normal PRs on the Mac mini. It runs `npm run lint`, `npm run typecheck`, `npm test`, `npm run build`, `npm run test:smoke`, and `git diff --check` in order. If any command fails, it stops and exits non-zero.

Before commit, push, or PR creation in this repository, run `npm run verify`. If it fails, do not commit, push, or create a PR. Record the command and result in the PR body or PR comment.

For agent-created changes in target repositories, M-12 adds the Mac mini local Quality Gate:

```bash
node scripts/quality-gate.mjs --repo-key <slug> --commit <sha> --json
```

The gate returns `PASS`, `WARN`, or `FAIL`. `PASS` means human PR review can start. `WARN` means the run is safe but review should notice warnings such as missing iOS test targets or optional probe failures. `FAIL` means fix before review. The gate reuses `agent-kit doctor`, trusted `verificationCommands`, and isolated parity when `.agent-kit.yml` sets `qualityGate.isolatedParity`.

Individual commands remain available:

```bash
npm test
npm run test:smoke
```

`test:smoke` は `npm pack` した tarball を一時ディレクトリへインストールし、公開後に近い形で CLI を起動します（`npm link` 非依存）。

GitHub-hosted Actions are not the required gate for normal PRs. GitHub Billing limits are not increased, no dedicated macOS user is created for a GitHub runner, and self-hosted GitHub Actions runners are not adopted. The Ubuntu / Windows / macOS Matrix is kept in `.github/workflows/ci.yml` as manual, optional verification through `workflow_dispatch` only.

## ローカルリンク

```bash
npm link
agent-kit --help
```

## init の使用方法

対象プロジェクトのルートで実行します。

```bash
agent-kit init
agent-kit init --yes
agent-kit init --dry-run
agent-kit init --force
```

### 動作

1. 作業ディレクトリを解析する
2. プロジェクト種別 / package manager / scripts を検出する
3. 生成ファイルを計画する
4. 既存ファイルがなければ書き込む

### オプション

| オプション  | 説明                                           |
| ----------- | ---------------------------------------------- |
| `--dry-run` | ファイルを書き込まず、検出結果と生成予定を表示 |
| `--force`   | 既存の生成対象をバックアップ後に上書き         |
| `--yes`     | 確認プロンプトを省略（非対話 / CI 向け）       |

`--force` 時のバックアップ例:

```text
AGENTS.md.agent-kit-backup
.agent-kit.yml.agent-kit-backup
```

同名バックアップがある場合はタイムスタンプまたは連番を付けます。

## doctor の使用方法

```bash
agent-kit doctor
agent-kit doctor --json
```

検査項目の例:

- `.agent-kit.yml` / `AGENTS.md` / workflow の存在
- YAML と schemaVersion
- package.json にないコマンド参照
- writable / protected の矛盾
- `.env*` と `.github/workflows/**` の保護
- iOS: Shared Scheme / test target / build destination / 不正な test command
- Node.js バージョン
- Git リポジトリ状態（未コミットは WARN）

結果分類: `PASS` / `WARN` / `FAIL`

終了コード:

- `0`: FAIL なし
- `1`: FAIL あり
- `2`: CLI 内部エラー

## 生成ファイル

### `.agent-kit.yml`

機械可読な正本設定です。limits / permissions / commands を保持します。

### `AGENTS.md`

エージェント向けのプロジェクト固有ガイドです。数値制限は重複記載せず、`.agent-kit.yml` を参照します。

### `.github/workflows/agent.yml`

生成テンプレートは引き続き安全なプレースホルダーです。中央連携は次の Reusable Workflow を使います。

## Reusable Workflow（診断専用）

中央 Workflow: `.github/workflows/reusable-agent-doctor.yml`

目的:

- 呼び出し元リポジトリの `agent-kit doctor` を GitHub Actions で実行する
- 結果を Actions Summary に表示する

行わないこと:

- Codex 実行
- ソース変更 / commit / push
- Issue / PR 操作
- Secret 参照
- 自動修正 / 自動マージ
- Xcode build
- 対象プロジェクトの package install 以外のコマンド実行

権限:

```yaml
permissions:
  contents: read
```

`secrets: inherit` は使いません。

呼び出し例（**commit SHA 固定を推奨**）:

```yaml
name: Agent Kit Doctor

on:
  workflow_dispatch:

permissions:
  contents: read

jobs:
  doctor:
    uses: kyamada1928/koki-agent-kit/.github/workflows/reusable-agent-doctor.yml@<commit-sha>
    with:
      agent-kit-ref: <commit-sha>
```

ref 方針:

1. PR 検証中は feature branch または **commit SHA**
2. マージ後に `main` / タグへ切り替える
3. 未マージの `main` を前提にしない

結果の扱い:

- FAIL ≥ 1 → Workflow 失敗
- WARN のみ → Workflow 成功
- CLI 内部エラー（exit 2）→ Workflow 失敗

検証:

- ローカル: `npm test`（summary / clean-worktree / fixture）
- リモート: `.github/workflows/reusable-agent-doctor-selftest.yml`

CLI 自体の 3OS Matrix は `.github/workflows/ci.yml` で維持します。Reusable doctor の実行 Runner は Ubuntu（静的診断・コスト優先）です。

## Self-hosted Codex Orchestration（M roadmap complete / production operation）

自動実装は GitHub Actions + OpenAI API 方式ではなく、Mac mini 上の OpenClaw と Codex CLI で行います。M-1〜M-18 は DONE、M ROADMAP COMPLETE です。これは Self-hosted Codex Orchestration roadmap の完了であり、A〜L legacy backlog の全完了ではありません。

```text
ChatGPT
  → 企画・要件整理

GitHub Issue / PR
  → 開発状態と意思決定の正本

Mac mini + OpenClaw
  → periodic scanner
  → Telegram notification / approval / human merge UI

Codex CLI
  → ChatGPT アカウント認証
  → ChatGPT プランの Codex 枠でanalysis / implementation / verification / repair / commit / PR 作成

Telegram
  → モバイル通知・会話・承認・人間merge
  → 確定事項は GitHub Issue / PR コメントへ書き戻す

人間
  → 重要判断、GitHub上の最終PRレビュー、Telegram明示ボタンでhuman merge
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

Current runtime is OpenClaw 2026.7.1-2 with `tools.exec.mode=ask`, canonical main-derived plugin, no feature worktree dependency, and no local shim dependency. Gateway is healthy, Telegram is reachable, and normal chat is PASS.

### OpenClaw 安全ブリッジ（M-9a）

OpenClaw からは専用ブリッジだけを実行します。

```bash
agent-kit-openclaw-run --repo-key bookshelf --issue 123 --dry-run
agent-kit-openclaw-run --repo-key bookshelf --issue 123
```

repo key は `AGENT_KIT_OPENCLAW_REPO_MAP_FILE` のローカル JSON から絶対 path に解決し、解決後の repository は `AGENT_KIT_ALLOWED_REPOS` に含まれる必要があります。

```json
{
  "schemaVersion": 1,
  "repositories": {
    "bookshelf": "/absolute/path/to/BookShelf"
  }
}
```

installer の既定は dry-run です。`--apply` 時だけ Skill を配置し、`~/.local/bin/agent-kit-openclaw-run` へ専用 bridge symlink を作ります。

```bash
node scripts/install-openclaw-agent-kit.mjs --dry-run
node scripts/install-openclaw-agent-kit.mjs --apply
```

OpenClaw 2026.3.2 では Skill eligibility に `metadata.openclaw.requires.bins` を使います。messaging profile へ `exec` を足すときは `tools.alsoAllow: ["exec"]` を使い、`tools.allow: ["exec"]` では加算しません。Gateway では `tools.exec.host: "gateway"` と `tools.exec.pathPrepend: ["~/.local/bin"]` を設定します。exec allowlist には専用ブリッジの **実体 path と `~/.local/bin` symlink path の両方** を登録し、汎用 shell / interpreter は allowlist しません。ライブ approvals は path-only で、`argPattern` / `tools.exec.mode` は設定しません（引数検証は bridge 側）。設定変更後は新しい Telegram session（`/new`）で確認します。

詳細な適用手順と M-9b 検証手順は `docs/OPENCLAW_INTEGRATION.md` を参照してください。M-9b ライブ PoC（Telegram dry-run / 通常 read-only）は完了済みです。GitHub Issue 自動検知の対象条件・状態ラベル・遷移は `docs/adr/ADR-0002-github-issue-queue-state-machine.md`（M-10a）を参照してください。one-shot scanner は `node scripts/issue-scanner.mjs --repo-key <slug>`（M-10b/c/d）。通常実行では claim・ラベルlifecycle・専用bridge接続まで行います。状態確認は `npm run scan:issue-state -- --repo-key <slug>`。M-10e で BookShelf 実Issueの read-only ライブ経路（ready→analyzed）を確認済みです。M-10f は macOS LaunchAgent（300s）＋ owner-only JSON config（mode 0600）＋ `scripts/periodic-issue-scan.mjs` で BookShelf 固定の定期 one-shot 検知を行い、ライブPoCと idle cycle まで確認済みです。launcher は `koki-agent-kit` 自身の main/clean/origin 同期を検証します。installer: `npm run install:periodic-scanner -- --repo-key bookshelf`（既定 dry-run。`--apply` で atomic 書込み。`launchctl` は呼ばない）。手動 kickstart に `-k` は使いません。write・branch・draft PR の設計は `docs/adr/ADR-0003-workspace-write-branch-pr-lifecycle.md`（M-11a）。isolated workspace-write は M-11b で実装済み（`node scripts/write-runner.mjs`。下記参照）。local branch + commit は M-11c で実装済み（`node scripts/commit-runner.mjs`。下記参照）。fixed branch push + draft PR は M-11d で実装済み（`node scripts/publish-runner.mjs`。下記参照）。Mac mini local Quality Gate は M-12 で実装済み（`node scripts/quality-gate.mjs`。下記参照）。次は M-13 です。

### Write pipeline readiness / orchestrator（M-11e-1）

M-11e-1 は BookShelf live PoC #12/#13/#14 の3連続安全停止を受け、PoC再試行ではなく write pipeline 自体の production-like hardening を追加しました。#12 は Codex output handling、#13 は commit 直前の git identity missing、#14 は baseline PASS 後の implementation verification failure として扱い、Issue / claim / BookShelf は変更せず failure evidence として保持します。

```bash
node scripts/pipeline-readiness.mjs --repo-key bookshelf
node scripts/pipeline-readiness.mjs --repo-key bookshelf --json
node scripts/pipeline-readiness.mjs --repo-key bookshelf --json --isolated-parity
node scripts/write-pipeline.mjs --repo-key bookshelf --issue 123
```

readiness は Issue 作成・write 承認前に read-only で repo map、allowlist、canonical repository、default branch、clean/origin sync、GitHub auth / viewerPermission、Codex executable/auth readiness、Git identity / author ident、write lifecycle labels、state root、worktree root、scanner/global locks、fixed implementation branch / open PR 不存在、`verificationCommands` の存在・schema・executable allowlist、toolchain executable、baseline verification を確認します。baseline verification は M-11c の trusted `verificationCommands` loader/runner を再利用し、clean canonical main で実行します。`--isolated-parity` は同じ origin/default commit から detached probe worktree を作り、同一 `verificationCommands` が canonical と isolated で同じ functional result になることも確認します。clean probe は通常 `git worktree remove` だけで削除し、dirty probe は保存します。raw output は保存・表示しません。

verification runner は `spawn` で trusted command を起動し、stdout/stderr を継続drainします。raw output は保存・表示せず、固定 32 MiB の retained-output budget を超えた分だけ破棄します。output truncation だけでは process を kill せず、exit 0 なら PASS できます。`terminationKind` / `exitCode` / `signal` / `errorCode` / `timedOut` / `elapsedMs` / `outputTruncated` / `retainedOutputBytes` の安全メタデータだけを返し、exit-zero、exit-nonzero、timeout、signal、spawn-failed を区別します。M-11e-2a では BookShelf isolated preflight の `exitCode=null` が cold Xcode build の output overflow（`ENOBUFS`）だったことを特定し、この構造を output retention と process lifetime の分離で解消しました。

failure taxonomy は `TERMINAL_POLICY_FAILURE`、`RETRYABLE_ENVIRONMENT_FAILURE`、`IMPLEMENTATION_VERIFICATION_FAILURE` の3分類です。baseline PASS 後の verification failure は terminal ではなく、同一 Issue / preserved worktree / implementation lifecycle で最大2回の bounded Codex repair 対象になります。resume は approval context digest（owner/name、Issue number、Issue body digest、base commit SHA）一致を必須にし、Issue body または base commit が変わった場合は再承認が必要です。orchestrator は readiness → workspace-write → targeted verification/repair → commit → Local Quality Gate → publish を既存 module 経由で順に呼び、任意 path / command / branch / verification 指定、main push、force push、auto merge は行いません。

M-16 で bounded automatic repair loop を production write pipeline へ正式統合しました。repair 対象は canonical baseline が同じ trusted command で PASS している evidence があり、changed preserved worktree の trusted verification が implementation failure（exit-nonzero）として失敗した場合だけです。toolchain missing、baseline failure、timeout、signal、spawn failure、auth/quota、GitHub/Telegram failure、protected path、symlink、diff budget、approval digest mismatch、Issue/base/context drift、cancellation は repair prompt に渡さず安全停止します。

repair は初期実装と同じ Issue、base SHA、branch、approved scope、`approvalContextDigest`、preserved worktree を使い、新しい人間承認を要求しません。各 attempt 後に protected paths、symlink、file count、line budget、file size、unexpected deletion、approval scope、diff digest を再検査し、違反時はrollbackせず dirty worktreeを保持して commit/push/PRなしで停止します。verification は直前に失敗した trusted command の targeted retry を優先し、全関連verificationが通った後だけ最終 Local Quality Gate を1回実行します。claimには attempt count、state、failed command id、classification、output digest、truncation/checkpoint、diff digestなど安全metadataだけを保存し、raw compiler/test output、Issue body全文、local absolute path、token/env/OAuth/keyは保存しません。

M-11e-2b の BookShelf live PoC は Issue #15 で成功しました。final readiness、canonical verification、isolated parity は PASS、same SHA / same argv は true、人間操作は write-approved 1回のみ、single orchestrator は workspace-write、verification、commit、normal push、draft PR #16 まで完了しました。Issue #12/#13/#14 は failure evidence として unchanged です。

M-11e-2b follow-up で `approvalContextDigest` を new write claim へ永続化しました。digest は trusted code が repository owner/name、Issue number、Issue body digest、base commit SHA から生成し、Issue本文そのものは保存しません。historical claim は backfill せず parse 互換を維持し、digest missing または mismatch の resume は fresh approval 必須として拒否します。

### Local Quality Gate（M-12）

M-12 は `scripts/quality-gate.mjs` を追加し、Codex が作った変更について人間がPRレビューを開始してよいかをMac miniローカルで判定します。CLIは `--repo-key` と任意の `--commit` だけを受け付け、repositoryはrepo mapから解決します。任意path、任意command、任意verification、positional argumentは拒否します。

Quality GateはdoctorのJSON結果を安全summaryへ落とし、M-11のtrusted `verificationCommands` loader/runnerを再利用します。iOS/Xcode build/testは`.agent-kit.yml`のtrusted argvだけを実行し、test evidenceがない場合に勝手な`xcodebuild test`は生成しません。`qualityGate.isolatedParity: required`なら既存isolated parity helperの不一致をFAILにし、`optional`ならWARNにします。

write pipelineは `workspace-write → targeted verification/repair → commit → local quality gate → normal push → draft PR` の順です。gate FAIL時はpush/PRへ進みません。repair exhausted時も commit / push / PR は行わず、worktreeを保持します。auto mergeは引き続き禁止です。BookShelf M-12c live validationはread-onlyで実施し、BookShelfには永続変更を作りません。

### Telegram one-way notifications（M-13）

M-13 は `scripts/telegram-notify.mjs` を追加し、GitHub Issue / local claims / PR state から通知対象をtrusted code側で導出します。CLI入力は `--repo-key <slug>`、`--issue <positive integer>`、任意の `--dry-run` だけです。event type、本文、任意path、任意message、positional argumentは受け取りません。

通知対象は `approval-needed`（OPEN / `agent:analyzed` / read-only claim analyzed / write claimなし）、`pr-open`（OPEN / `agent:pr-open` / write claim pr-open / PR番号あり）、`blocked`、`failed` のみです。running / implementing は通知しません。Telegram本文は固定templateとsafe metadataだけで、Issue body、Issue title、Codex output、raw verification output、diff、absolute local path、token、env値、chat identifierは含めません。

Telegram は非正本の通知channelです。GitHub Issue / claim / PR が正本で、通知失敗は scanner / write pipeline の成功・失敗を変更しません。delivery stateは `AGENT_KIT_STATE_ROOT` 配下の `notifications/` にsafe keyで保存し、同じeventは `already-delivered` として再送しません。transportは既存OpenClaw Telegram接続を `openclaw message send --channel telegram ...` の固定argvで再利用し、recipientはowner-only runtime env `AGENT_KIT_TELEGRAM_TARGET` から解決します。credentialやrecipientはrepositoryへ保存しません。

### Telegram response writeback（M-14）

M-14 は `scripts/telegram-response.mjs` と OpenClaw Gateway plugin（`integrations/openclaw/plugins/agent-kit-telegram-response/`）を追加し、Telegramで人間が返信したplain textを、correlate済みのGitHub Issue commentへ書き戻します。GitHub Issue / PR / claimが正本で、Telegramはconversation UIです。

OpenClaw 2026.7+ では `message_received`、named `message:preprocessed` fallback、および writeback成功時のみ通常Agent返信を止める `before_dispatch` 短絡を使います。installer（`scripts/install-openclaw-telegram-response.mjs`）が hook activation metadata と scoped `allowConversationAccess` を設定し、local shim なしで導入できます。通常chat / unknown reply / 非Telegramは短絡しません。

M-14は `"承認"`、`"approve"`、`"進めて"`、`"停止"`、`"reject"` を意味解釈しません。Issue label、claim、PR、branch、write pipeline stateは変更せず、書き戻しcommentだけを作ります。approval/rejection/stop semanticsはM-15で扱います。

M-14 live PoC status: BookShelf #17 PASS on OpenClaw 2026.7.1-2（Gateway/Telegram healthy、`M14-OK` writeback、interaction consumed、extra agent replyなし）。

返信は `AGENT_KIT_STATE_ROOT/notifications/responses/<interactionId>/interaction.json` のpending interactionへ紐付く場合だけ受け付けます。repo名、Issue番号、path、任意GitHub引数を人間入力からroutingしません。本文は非空、最大4000文字、NUL/control character拒否、attachment/photo/file/audioはunsupportedです。

GitHub commentは固定wrapper `Human response via Telegram` と hidden marker `agent-kit-human-response:<response-id>` を使います。markerを既存commentから確認してから作成するため、Telegram duplicate deliveryや「comment作成成功後にlocal consumed更新失敗」のretryでもcommentは最大1件です。safe resultには本文、Telegram chat/user id、raw update、comment body、absolute path、token、env値を出しません。

### Telegram action buttons（M-15）

M-15ではTelegram inline buttonsを標準操作UIにします。`approval-needed`通知には `[承認して実行]`、`[今回は見送る]`、`[補足を送る]`、`[GitHubで確認]` を表示し、PR通知には `[PRを開く]` を表示します。承認のために返信や「承認」入力は不要です。

OpenClaw 2026.7向けの送信payloadは semantic presentation `blocks: [{ type: "buttons", buttons: [...] }]` を使い、callback buttonは直接 `value: "ak:<opaque-token>"` を持ちます。repo、Issue番号、PR番号、action詳細、local path、claim path、digest、sender/chat IDはTelegram callbackへ入れません。tokenはrandom、one-time、期限付きで、`AGENT_KIT_STATE_ROOT/notifications/actions/` のtrusted stateから解決します。

承認callbackはtrusted sender、expiry、pending/allowed action、exact `agent:analyzed`、read-only claim、write claim不在、`approvalContextDigest` を検証してから、GitHub canonical stateを `agent:analyzed → agent:write-approved` へ遷移します。監査commentは固定marker付きで最大1件、dispatch requestはdurable/deduplicatedに作成し、callback handler内でCodex長時間処理は実行しません。auto mergeはありません。

見送りは既存 `agent:blocked` に遷移し、`human-declined` を記録します。停止要求はcooperative cancellation requestだけを作成し、kill、worktree削除、reset、clean、branch削除、rollbackは行いません。write pipelineはCodex前後、verification前、commit前、push/PR前のcheckpointで停止要求を確認します。

`[補足を送る]` は同じtrusted sender向けに5分程度のanswer capture sessionを作り、次のplain text 1件だけをM-14 writeback wrapperでIssue comment化します。reply操作は不要で、answer mode中の「承認」や「停止」も単なるcommentです。sessionがない通常chat、unknown reply、非Telegram入力は従来通りAgentへ流れます。

### agent 状態ラベル

read-only 検知（M-10）には対象 repository に次の5ラベルが必要です（不足時は scanner が fail closed。自動作成しません）。

```text
agent:ready
agent:running
agent:analyzed
agent:blocked
agent:failed
```

M-11 write 系 runner を使う repository では、さらに次の3ラベルが必要です。write 系ラベルを必須にするのは write/publish runner だけなので、追加しない repository でも M-10 はそのまま動作します。

```text
agent:write-approved
agent:implementing
agent:pr-open
```

8状態は相互排他です。2つ以上ある Issue、および8状態に含まれない `agent:*` を持つ Issue は処理しません。自動修復・自動ラベル削除は行いません。`agent:analyzed → agent:write-approved` は人間だけが行います。

作成例:

```bash
gh label create "agent:ready" --repo kyamada1928/BookShelf --color "1D76DB" --description "Human-approved queue entry for read-only agent analysis" || true
gh label create "agent:running" --repo kyamada1928/BookShelf --color "FBCA04" --description "Read-only agent analysis is currently running" || true
gh label create "agent:analyzed" --repo kyamada1928/BookShelf --color "0E8A16" --description "Read-only agent analysis completed successfully" || true
gh label create "agent:blocked" --repo kyamada1928/BookShelf --color "D93F0B" --description "Agent analysis stopped safely and needs human review" || true
gh label create "agent:failed" --repo kyamada1928/BookShelf --color "B60205" --description "Agent analysis failed due to a technical error" || true
```

### Codex read-only runner

既存互換コマンド:

```bash
node scripts/codex-run.mjs exec-readonly \
  --cwd "/path/to/repository" \
  --prompt "inspect repository"

export AGENT_KIT_ALLOWED_REPOS="/path/to/BookShelf"

node scripts/codex-run.mjs issue-readonly \
  --repo "/path/to/BookShelf" \
  --issue 123 \
  --dry-run
```

M-8 の isolated runner は、Mac mini 全体で Codex 起動を 1 件に制限し、元 clone ではなく Issue 専用の detached git worktree で Codex を実行します。

```bash
export AGENT_KIT_ALLOWED_REPOS="/path/to/BookShelf"
export AGENT_KIT_WORKTREE_ROOT="/path/to/agent-worktrees"

node scripts/codex-run.mjs issue-readonly-isolated \
  --repo "/path/to/BookShelf" \
  --issue 123 \
  --dry-run
```

通常実行:

```bash
export AGENT_KIT_ALLOWED_REPOS="/path/to/BookShelf"
export AGENT_KIT_WORKTREE_ROOT="/path/to/agent-worktrees"

node scripts/codex-run.mjs issue-readonly-isolated \
  --repo "/path/to/BookShelf" \
  --issue 123
```

`AGENT_KIT_WORKTREE_ROOT` は絶対パスのみ許可します。未作成なら作成しますが、元 repository や allowlist repository の内側、symlink root、相対 path は拒否します。worktree は `<worktree-root>/<owner>--<repo>/issue-<number>/<timestamp>-<pid>-<run-id>` 形式で作成し、`origin/<default branch>` から `git worktree add --detach` します。

global lock は OS 一時ディレクトリ配下の `koki-agent-kit/locks/codex-global.lock/` に atomic directory create で取得します。既存 lock がある場合、Codex は起動せず、開始時刻、action、GitHub repository、Issue 番号、PID だけを表示して停止します。

stale lock は自動削除しません。`--recover-stale-lock` を指定した場合だけ、metadata を正常に読める、所有 PID が動作していない、開始から 15 分以上経過している、という条件をすべて満たす場合に限り復旧します。PID が動作中、判定不能、metadata 破損、15 分未満の場合は拒否します。

正常終了時は clean な Issue 専用 worktree を `git worktree remove` で削除します。dirty、metadata 不整合、path 所有関係を確認できない、Git remove 失敗の場合は force 削除せず、調査用に worktree を保存して path をログへ残します。

### Isolated workspace-write runner（M-11b）

M-11b は人間が `agent:write-approved` を付けた Issue に対してだけ、detached worktree 上で Codex にファイル変更をさせます。branch / commit / push / PR は作りません。既定では無効で、`AGENT_KIT_ENABLE_WORKSPACE_WRITE` が厳密に `"1"` のときだけ実行します。

```bash
export AGENT_KIT_ALLOWED_REPOS="/path/to/BookShelf"
export AGENT_KIT_STATE_ROOT="/path/to/agent-state"
export AGENT_KIT_WORKTREE_ROOT="/path/to/agent-worktrees"
export AGENT_KIT_OPENCLAW_REPO_MAP_FILE="/path/to/repo-map.json"

# read-only preflight のみ。kill switch 不要
node scripts/write-runner.mjs --repo-key bookshelf --issue 123 --dry-run

# 実 write。kill switch が必要
export AGENT_KIT_ENABLE_WORKSPACE_WRITE=1
node scripts/write-runner.mjs --repo-key bookshelf --issue 123
```

`npm run write:issue -- --repo-key bookshelf --issue 123 --dry-run` でも起動できます。

前提条件は、OPEN な通常 Issue、`agent:write-approved` がちょうど1つ、read-only claim が `analyzed`、write claim が未作成、repository が allowlist 済みで default branch・clean・origin 同期、`agent/issue-<n>-implementation` が local / remote に未存在、同 branch を head とする open PR が未存在、対象 repository に write 系ラベルが存在することです。1つでも満たさなければ Codex を起動しません。

成功時は Issue が `agent:implementing` のまま、write claim が `implemented`（`baseCommitSha` / `changeSetDigest` / 変更件数）になり、dirty な detached worktree を M-11c 引き継ぎ用に保存します。protected path 変更、secret 相当ファイル追加、symlink escape、submodule 変更、diff budget 超過（20 files / +1000 / -1000 / 1 MiB）、変更なしは安全停止し、Issue を `agent:blocked` / `agent:failed` へ遷移させます。

stdout は 1 行の JSON だけです。絶対 path、Issue 本文、prompt、Codex の出力、変更ファイル一覧、環境変数値は出力しません。exit code は 0（implemented / eligible dry-run）、2（CLI）、3（config・kill switch 無効）、4（preflight）、5（GitHub）、6（lock 競合）、7（write claim 競合）、8（label lifecycle）、9（failed）、10（terminal claim 更新失敗）、11（blocked）です。

### Local branch + commit runner（M-11c）

M-11c は M-11b が preserve した dirty detached worktree を引き継ぎ、固定 branch `agent/issue-<n>-implementation` と commit 1 個だけをローカルに作ります。push / PR は作りません。既定では無効で、`AGENT_KIT_ENABLE_LOCAL_COMMIT` が厳密に `"1"` のときだけ実行します（write runner の kill switch とは独立）。

```bash
export AGENT_KIT_ALLOWED_REPOS="/path/to/BookShelf"
export AGENT_KIT_STATE_ROOT="/path/to/agent-state"
export AGENT_KIT_WORKTREE_ROOT="/path/to/agent-worktrees"
export AGENT_KIT_OPENCLAW_REPO_MAP_FILE="/path/to/repo-map.json"

# read-only handoff 検証のみ。kill switch 不要
node scripts/commit-runner.mjs --repo-key bookshelf --issue 123 --dry-run

# 実 commit。kill switch が必要
export AGENT_KIT_ENABLE_LOCAL_COMMIT=1
node scripts/commit-runner.mjs --repo-key bookshelf --issue 123
```

`npm run commit:issue -- --repo-key bookshelf --issue 123 --dry-run` でも起動できます。

前提条件は、write claim が `implemented`、read-only claim が `analyzed`、Issue が `agent:implementing`、preserved worktree の HEAD が `baseCommitSha` と一致し digest / diff summary が claim と一致すること、固定 branch / remote branch / open PR が未存在であること、対象 repository の `.agent-kit.yml` に `verificationCommands` が宣言されていることです。handoff 再検証を通過した後だけ branch を作成します。

verification は `.agent-kit.yml` の `verificationCommands: [{ id, argv }]` だけを `shell:false` で実行します。自由形式 `commands.*` は実行しません。commit message は固定 `feat: implement issue #<n>` で、amend も空 commit も行いません。stage は検査済み change set の path のみです。

成功時は write claim が `committed`（`branchName` / `commitSha` / `reasonCode=issue-committed`）になり、Issue は `agent:implementing` のままです。安全停止時は worktree と作成済み branch を preserve し、`reset --hard` も branch 削除も行いません。exit code は write runner と同じ体系です。

### Fixed branch push + draft PR runner（M-11d）

M-11d は M-11c の `committed` claim を再検証し、固定 branch `agent/issue-<n>-implementation` を `origin` へ通常 push し、draft PR だけを作成します。既定では無効で、実行には `AGENT_KIT_ENABLE_REMOTE_PUBLISH` が厳密に `"1"` であることが必要です。`--dry-run` は完全 read-only で kill switch、lock、push、PR、claim / Issue 更新を行いません。

```bash
node scripts/publish-runner.mjs --repo-key bookshelf --issue 123 --dry-run

export AGENT_KIT_ENABLE_REMOTE_PUBLISH=1
node scripts/publish-runner.mjs --repo-key bookshelf --issue 123
```

preflight は Issue=`agent:implementing`、read-only claim=`analyzed`、write claim=`committed`、固定 branch 名、commit SHA、repository owner/name/issue一致、allowlist、canonical checkout clean/origin同期、WRITE以上の権限、登録済み preserved worktree、current branch・HEAD・parent・commit message・clean状態、remote branch 不存在、同head open PR 不存在を確認します。

push は固定 argv 相当の `git push -u origin agent/issue-<n>-implementation` のみで、`GIT_TERMINAL_PROMPT=0` を設定します。force push、default branch push、既存 remote branch 更新、任意 remote / refspec はありません。push 後は remote SHA が claim の `commitSha` と一致する場合だけ draft PR を作成します。

PR は `base=<default branch>`、`head=agent/issue-<n>-implementation`、`draft=true`、title は `Agent implementation for issue #<n>`、body は安全な固定テンプレートです。`Closes #<n>`、Issue本文、raw diff、raw verification output、local path、token、環境変数値は含めません。成功時は Issue=`agent:pr-open`、write claim=`pr-open`（PR番号のみ保存）です。local branch、remote branch、preserved worktree、draft PR は初期版では保持します。

### Codex runner（read-only）

許可 action は `exec-readonly` と `issue-readonly` だけです。これは action allowlist であり、対象 repository の許可とは別です。

`issue-readonly` は `AGENT_KIT_ALLOWED_REPOS` に含まれる repository だけを対象にします。複数 path は Node.js の `path.delimiter`（macOS / Linux は `:`、Windows は `;`）で区切ります。

```bash
export AGENT_KIT_ALLOWED_REPOS="/absolute/path/to/repository"

node scripts/codex-run.mjs issue-readonly \
  --repo "/absolute/path/to/repository" \
  --issue 123
```

dry-run:

```bash
node scripts/codex-run.mjs issue-readonly \
  --repo "/absolute/path/to/repository" \
  --issue 123 \
  --dry-run
```

dry-run は入力検証、repository allowlist、Git / GitHub preflight、Issue 取得、固定 Codex 引数の表示、生成プロンプトの要約までを行い、Codex CLI は起動しません。Issue 本文全体は表示せず、構造化 JSON ログにも保存しません。ログは OS の一時ディレクトリに保存されます。

費用方針:

- ChatGPT Plus の既存契約を利用する
- GitHub Billing 上限は増やさない
- self-hosted GitHub Actions は採用しない
- 専用 github-runner 用 macOS ユーザーは作らない
- OpenAI API と `OPENAI_API_KEY` は新方式で使わない
- Copilot Pro は当面必須にしない
- 従量課金への自動フォールバックは禁止する
- ChatGPT プランの Codex 枠へ到達したら新しい実装タスクを停止して通知する

通常 PR の必須 gate は Mac mini 上の `npm run verify` です。GitHub-hosted 3OS CI は手動・任意検証として維持します。GitHub-hosted CI が Billing 理由で未起動の場合もコード失敗として扱いません。この方針は OpenClaw と Codex の実行基盤には影響しません。

旧 OpenAI API plan-only 方式は `SUPERSEDED / FROZEN` です。API 従量課金の予測性が個人開発の要件に合わないため新規開発を停止しますが、削除せず将来の `openai-api` provider 候補として保持します。DONE 扱いにはしません。

Cursor は通常フローに含めません。Codex が所定回数の修正で解決できない場合、Xcode 固有問題の人間調査、UI の目視微調整、大規模差分の詳細確認、緊急の手動修正に限って任意で使います。

### Codex CLI 実行ラッパー

OpenClaw から Codex CLI を起動する場合は、任意 shell ではなく固定 allowlist のラッパーを使います。

```bash
node scripts/codex-run.mjs exec-readonly --cwd /path/to/worktree --prompt "inspect repository"

node scripts/codex-run.mjs issue-readonly \
  --repo "/absolute/path/to/repository" \
  --issue 123 \
  --dry-run
```

M-7b 時点で許可する action は `exec-readonly` と `issue-readonly` のみです。ラッパーは `codex exec -c 'approval_policy="never"' --sandbox read-only -` を `shell: false` で起動し、未知の action、未知 option、任意 sandbox、任意 model を拒否します。`issue-readonly` のプロンプトは GitHub Issue から固定テンプレートで生成し、stdin で Codex CLI へ渡します。

## Post-roadmap backlog

- `upgrade` コマンド
- merge成功後、元Telegram PR cardが visually merge-complete へ更新されないUX改善
- production operation から得られる改善
- `tools.exec.mode=ask` の将来再評価。ただし stability を壊さない範囲に限る
- Issue自動closeは意図的に未実装。merge後も Issue は OPEN / `agent:done`
- 自動mergeは禁止。mergeはGitHub human review後のTelegram明示human mergeのみ
- AI レビュー連携
- npm 公開フロー

詳細は `docs/ARCHITECTURE.md`、`docs/WBS.md`、`docs/SECURITY.md` を参照してください。


## M-18 Stable Operations

M-18 adds terminal operations for the write pipeline. Final PR review remains human-owned in GitHub, and the only merge path added by agent-kit is a Telegram human callback button. The system does not auto merge, force merge, use admin bypass, bypass branch protection, close the Issue, or delete the remote branch.

PR ready notifications include a trusted PR URL and an opaque `レビュー済み・マージ` callback token. The callback state stores repository, Issue, PR, expected reviewed head SHA, base branch, approval digest, verification evidence, Quality Gate result, expiry, and pending/consumed state server-side; callback data never carries repo, PR, Issue, SHA, or merge metadata.

At merge time agent-kit re-fetches GitHub state and rejects stale SHA, closed PR, conflict, failed or pending required checks, Quality Gate failure, invalid verification evidence, claim mismatch, Issue label mismatch, approval digest mismatch, cancellation, untrusted sender, or expired action. Draft PRs are first marked ready for review, then the head SHA and mergeability are rechecked before merge.

After GitHub confirms `MERGED`, the Issue remains open and moves from `agent:pr-open` to `agent:done`. The write claim moves to terminal `merged` with PR number, merged commit SHA, mergedAt, expected reviewed head SHA, merge method, and cleanup status. A single idempotent audit comment records that the PR was merged after human review via Telegram. Notifications are limited to approval needed, PR ready, blocked, failed, merge rejected, and merge completed; normal idle heartbeat is not sent to Telegram.

Operational policy keeps `tools.exec.mode=ask` as the stable default for OpenClaw 2026.7/Codex normal chat because the prior allowlist mode caused normal chat failures. This does not expand arbitrary shell execution; OpenClaw continues to use the dedicated bridge and existing allowlist controls.
