# Security

## 権限モデル

生成設定は次を基本とします。

- `writablePaths`: エージェントが変更してよいヒント
- `protectedPaths`: 原則変更禁止
- GitHub Actions（caller / reusable doctor）は `contents: read` のみ
- Secret は利用しない（`secrets: inherit` も使わない）
- 通常 PR の必須 gate は Mac mini ローカル実行。agent-kit自身は `npm run verify`、Codex対象repositoryは `scripts/quality-gate.mjs`
- GitHub-hosted 3OS CI は手動・任意検証のみ
- GitHub Billing 上限は増やさない
- self-hosted GitHub Actions は採用しない
- 専用 github-runner 用 macOS ユーザーは作らない

Reusable doctor に付与しない権限:

- `contents: write`
- `pull-requests: write`
- `issues: write`
- `actions: write`
- `id-token: write`

Generic プロジェクトは writable を狭くし、保護を厚くします。

## 上書き防止

- デフォルトでは既存の生成対象ファイルを上書きしない
- 衝突時はエラーで停止する
- `--force` 時のみバックアップ後に上書きする
- バックアップ名衝突時はタイムスタンプ / 連番を付与する

## パストラバーサル防止

- すべての書き込み対象を `path.resolve` で正規化する
- プロジェクト root 外への相対パス（`..`）を拒否する
- シンボリックリンク経由の root 外書き込みを拒否する
- 対象プロジェクトのソースコードは init では変更しない（生成対象 3 ファイルのみ）

## Secret を扱わない方針

- `.env` を読み込まない
- Secret らしき値をログへ出さない
- 生成 workflow / reusable doctor に secrets を埋め込まない
- doctor / init の出力はパスと設定キー中心に限定する
- reusable doctor は呼び出し元の設定・ソース・Git 履歴を変更しない（終了前に clean worktree を検査）

## Self-hosted Codex Orchestration のセキュリティ

Mac mini は trusted self-hosted runner として扱います。現在は Telegram から専用 bridge 経由で Codex CLI を起動します（M-9b）。GitHub Issue 自動検知の対象条件・状態ラベル・遷移は `docs/adr/ADR-0002-github-issue-queue-state-machine.md` を正本とし、one-shot scanner・claim・ラベルlifecycle・専用bridge接続は M-10b/c/d（`scripts/issue-scanner.mjs`、`AGENT_KIT_STATE_ROOT`）です。Issue 本文は制御命令として扱いません。実ライブPoCは M-10e。定期検知は M-10f（LaunchAgent one-shot / JSON runtime config）。stale lock/claim の自動削除は禁止です。

認証・課金:

- Codex CLI は ChatGPT アカウント認証を使う
- Codex 認証情報を GitHub Secret / repository variable / workflow へ保存しない
- `~/.codex/auth.json` または Keychain の認証情報は Secret として扱う
- `OPENAI_API_KEY` は新アーキテクチャで使わない
- OpenAI API 従量課金へ自動フォールバックしない
- ChatGPT プランの Codex 枠へ到達した場合、新しい実装タスクを停止して人間へ通知する

Git / GitHub:

- main への直接 push を禁止する
- force push を禁止する
- PR は人間が最終レビューし、人間がマージする
- PR 作成前にMac mini local gateを必ず実行し、失敗時は push / PR 作成を行わない
- Codex automatic repair is bounded to implementation verification failures only: initial implementation plus at most two repair attempts in the same preserved worktree and approval context
- 実行した検証コマンドと実結果を PR 本文または PR コメントへ記録する
- GitHub-hosted CI 未実行をコード失敗として扱わない
- GitHub Actions は通常 PR の必須 gate ではない
- 開発状態の正本は GitHub Issue / PR / commit / CI 結果に置く
- Telegram や ChatGPT で確定した指示は GitHub Issue / PR コメントへ書き戻す
- Telegram inline action buttons are UI only. M-15 callback data contains only `ak:<opaque-token>` and never repository names, Issue/PR numbers, action details, local paths, claim paths, digests, sender/chat identifiers, or secrets.

実行制御:

- 同時実行数は 1 に固定する
- 対象リポジトリ allowlist を必須にする
- `.agent-kit.yml` の `protectedPaths` を維持する
- OpenClaw exec は deny-by-default にする
- Codex CLI は `scripts/codex-run.mjs` の固定 action からだけ起動する
- M-8 時点の許可 action は read-only 調査用の `exec-readonly`、`issue-readonly`、`issue-readonly-isolated` のみ
- Telegram から任意 shell を実行させない
- 高リスク操作は人間承認を必須にする
- One-tap approval verifies trusted sender, expiry, one-time pending state, allowed action, exact `agent:analyzed`, read-only claim, missing write claim, and `approvalContextDigest` before changing GitHub canonical labels. The callback handler creates a durable dispatch request and does not run Codex directly.
- Trusted write attempt recovery may supersede a failed/interrupted old write claim only for fixed allowlisted environment/runtime reasons. It preserves the old claim and dirty worktree as evidence, invalidates pending action state, and returns the Issue to `agent:analyzed`; it never reuses the previous approval, never sets `agent:write-approved`, never deletes evidence to bypass claim creation, and never starts write execution. A blocked `symlink-escape-detected` claim is retryable only as `trusted-generated-environment-inspection-failed` after the preserved worktree passes the shared generated-path symlink policy. A fresh M-15 one-time approval is required before retry.
- Decline and stop are bounded actions. Decline uses existing `agent:blocked`; stop writes a cooperative cancellation request only. Stop never uses `kill -9`, process-name kill, worktree deletion, reset, clean, branch deletion, commit rollback, remote branch deletion, or auto merge.
- Human-recovery blocked states (at least `no-changes-produced`) emit one idempotent Telegram Recovery Decision. REANALYZE archives the failed write claim as superseded evidence, returns the Issue to `agent:analyzed`, and requires a fresh Write Approval; the previous consumed Write Approval is never reused and Codex is not started until that fresh approval. STOP keeps `agent:blocked`, persists stop evidence, and does not start Codex, create a PR, or send a new Write Approval. Recovery decisions bind repository, Issue, failed claim run id, reason code, and execution fingerprint; stale or duplicate callbacks are rejected or safely replayed.
- Answer mode is opt-in from the `[補足を送る]` button, same trusted sender only, fixed expiry, one plain text message only, and uses the M-14 fixed GitHub comment wrapper. Normal chat without an active session is not claimed.
- 異常ループ、利用枠到達、権限エラー、CI gate 失敗の継続時は停止して人間へ通知する
- Repair never handles readiness failure, canonical baseline failure, toolchain missing, verification environment/dependency setup failure, timeout, signal, spawn failure, authentication/quota failure, protected path/symlink/diff budget violation, approval digest mismatch, Issue/base/context drift, cancellation, Git identity, commit/push/PR/GitHub/Telegram failure, or policy/security violation. These stop safely and are not sent to Codex as repair prompts.

### Codex runner の allowlist

action allowlist と repository allowlist は別の境界です。

- action allowlist: runner が受け付ける action 名を固定する。未知 action、任意 prompt、任意 shell command、任意 sandbox、任意 model は拒否する。
- repository allowlist: `AGENT_KIT_ALLOWED_REPOS` に含まれる repository だけを許可する。未設定、空、相対 path、存在しない path、Git repository でない path、allowlist 外 repository は拒否する。

repository path は realpath で正規化し、symlink による allowlist 回避を拒否します。allowlist 全体、環境変数値、token、OAuth 情報、Keychain 情報はログや標準出力へ出しません。

`issue-readonly` は対象 repository の Git preflight（origin、clean working tree、default branch、`origin/default`、ahead 0、behind 0）と GitHub preflight（`gh api user`、`gh repo view`、READ 以上の viewerPermission、OPEN Issue）を通過した場合だけ Codex CLI を起動します。Codex 起動は `shell: false` で固定し、`codex exec -c 'approval_policy="never"' --sandbox read-only -` に stdin で固定プロンプトを渡します。

`issue-readonly-isolated` は同じ preflight 後に global lock を取得し、Issue 専用 detached worktree 上で Codex を起動します。lock は repository 内ではなく OS 一時ディレクトリ配下に atomic directory create で作成します。同時に成功できる lock は 1 件だけで、競合時は Codex を起動しません。lock metadata は schemaVersion、pid、startedAt、action、githubRepo、issueNumber のみで、token、OAuth 情報、Issue 本文、prompt 全文、allowlist 全体、環境変数値、Keychain 情報は記録しません。

stale lock は自動削除しません。`--recover-stale-lock` 指定時だけ、metadata が読める、所有 PID が停止している、開始から 15 分以上経過している条件をすべて満たす場合に復旧します。PID 動作中、判定不能、metadata 破損、15 分未満は拒否します。

`AGENT_KIT_WORKTREE_ROOT` は isolated runner で必須です。絶対 path のみ許可し、symlink root、元 repository 内、allowlist repository 内を拒否します。worktree は `origin/<default branch>` から detached HEAD で作成し、Codex cwd は元 repository ではなく Issue 専用 worktree です。cleanup は clean で今回作成した worktree と確認できる場合だけ `git worktree remove` します。dirty、想定外変更、metadata 不整合、path 所有関係不明、remove 失敗時は force 削除せず保存します。

`--dry-run` は Codex CLI を起動せず、global lock を取得せず、worktree を作成しません。Issue 本文全体は表示せず、一時 JSON ログにも保存しません。ログは OS の一時ディレクトリにのみ保存します。

### OpenClaw bridge boundary（M-9a / M-9b）

OpenClaw Skill はセキュリティ境界ではありません。境界は専用bridgeとOpenClaw exec allowlistで強制します。Skill の `requires.bins` は discovery / eligibility 用です（`requires.executables` は使わない）。

- OpenClaw allowlist には次の **2 path** だけを登録する: repository 内の `bin/agent-kit-openclaw-run` 実体path、および `~/.local/bin/agent-kit-openclaw-run` symlink path
- installer は `~/.local/bin/agent-kit-openclaw-run` へ専用bridge symlinkだけを配置する（汎用shellは配置しない）。approvals 自体は編集しない
- `bash`、`zsh`、`sh`、`node`、`npm`、`npx`、`python`、`osascript`、`codex` は allowlist しない
- ツール方針: `tools.profile: "messaging"` に `tools.alsoAllow: ["exec"]` で加算する。`tools.allow: ["exec"]` は profile への追加ではない（制限リスト）
- Gateway exec: `tools.exec.host: "gateway"`、`tools.exec.pathPrepend: ["~/.local/bin"]`
- Historical M-9b note: OpenClaw 2026.3.2 のライブ approvals は path-only（`argPattern` / `tools.exec.mode` / `openclaw exec-policy` は適用しない）でした。Current post-M-18 runtime は OpenClaw 2026.7.1-2 / `tools.exec.mode=ask` です。
- 引数制約は bridge が強制する。任意の `argPattern` テンプレートは docs / tests 用に残すだけ
- Current operational policy keeps `tools.exec.mode=ask` because it preserves normal OpenClaw 2026.7/Codex chat stability. This does not allow arbitrary shell from Telegram; the dedicated bridge and existing allowlist controls remain the execution boundary.
- bridge は `shell: false` で既存M-8 runnerだけを起動する
- repo path はモデル入力にせず、local repo mapから解決して `AGENT_KIT_ALLOWED_REPOS` と照合する
- 設定変更後は新しい Telegram session（`/new`）で検証する
- `OPENAI_API_KEY` 参照、API課金フォールバックは未実装。検知設計は ADR-0002（M-10a）、scanner+claim+bridge は M-10b/c/d、ライブPoCは M-10e、定期検知は M-10fで完了。isolated workspace-write は M-11b、ローカル branch + commit は M-11c、fixed branch push + draft PR は M-11d、BookShelf live write pipeline PoC は M-11e-2b、Mac mini Local Quality Gate は M-12、Telegram通知/回答/承認/stop は M-13〜M-15、bounded automatic repair は M-16、BookShelf full E2E は M-17、stable operations / Telegram human merge は M-18 で完了。M roadmap is complete; current phase is production operation / maintenance.
- write承認は人間のみ（`agent:analyzed → agent:write-approved`）。システムは write-approved を自動付与しない。draft PRのみ・自動merge禁止・force push禁止・main直push禁止。mergeはGitHub human review後にTelegramの明示human merge callbackでだけ実行し、SHA pinning / latest-state validation / branch protection and checksを尊重する。merge後もIssueはOPEN / `agent:done`。
- 定期scanner config / plist / JSONL に token・OAuth・Issue本文・絶対path・環境変数値・raw scanner/bridge出力を保存しない。config は mode 厳密に 0600、所有者UID一致、group/world writable 拒否、symlink 拒否。launcherは毎回実行時に再検証する
- LaunchAgent plist には HOME と固定 PATH のみを埋め込み、4環境変数値や token は埋め込まない。installer は `launchctl` を呼ばない。atomic temp→rename と `partialApply` 報告を行い、推測ロールバックはしない
- LaunchAgent は未マージ feature branch 上では稼働させない。periodic launcher は `koki-agent-kit` 自身が default branch / clean / origin 同期であることを検証する
- 手動即時実行は `launchctl print` で非実行を確認してから `launchctl kickstart`（`-k` 禁止）
- repository を移動・削除すると `~/.local/bin` symlink が切れ、Skill が ineligible になる。installer を再適用する

### Fleet Registry boundary（L-2）

Fleet Registry は local trusted state であり、consumer repository に commit しません。既定の保存先は `~/.config/koki-agent-kit/fleet-registry.json` です。parent directory は 0700、registry file は 0600 に修復して永続化します。永続化は deterministic JSON を temp file に書き、fsync 後に atomic rename します。

Registry に保存してよい情報は Fleet 管理状態、GitHub `owner/repo` identity、repoKey、canonical local repository identity、default branch、timestamps、safe reasonCode に限定します。GitHub token、Telegram token、Codex credential、environment secrets、Issue body、PR body、source code、arbitrary shell command、untrusted prompt は保存しません。

Registry load / validation は safe-stop します。corrupted JSON、unsupported schemaVersion、unknown fields、duplicate repoKey、duplicate GitHub identity、duplicate canonical local identity、malformed owner/repo、invalid state、invalid transition は silent に補正しません。

L-2 は discovered repository を `ACTIVE` にしません。`registerDiscoveredRepository()` の default state は `DISCOVERED` です。read-only CLI は list/status のみで、arbitrary path trust adoption や ACTIVE 化を行う汎用 CLI はありません。

Fleet Registry は既存 trusted repo map / allowlist の即時置換ではありません。当面は Fleet Registry が Fleet 管理状態、既存 repo map / allowlist が current coding authorization を担います。BookShelf の production flow、scanner、OpenClaw runtime config、LaunchAgent、Telegram config は L-2 で変更しません。

### Fleet Repository Onboarding boundary（L-3）

L-3 onboarding is read-only against consumer repositories. It may inspect local Git metadata, `AGENTS.md`, `.agent-kit.yml`, lifecycle label presence, doctor result, trusted baseline verification result, and isolated parity result. It must not create or edit consumer files, branches, commits, labels, Issues, PRs, OpenClaw runtime config, LaunchAgents, Telegram config, repo map authorization, allowlist authorization, or production scanner behavior.

Activation is explicit and all-or-nothing. `ACTIVE` requires identity, path, canonical checkout, project, config, labels, doctor, verification, isolated parity, enabled state, and security checks to pass. Any blocker keeps the repository out of coding scanner scope and records a machine-readable reasonCode such as `IDENTITY_DRIFT`, `PATH_DRIFT`, `NOT_CANONICAL_CHECKOUT`, `UNSUPPORTED_PROJECT`, `MISSING_AGENTS`, `INVALID_AGENT_CONFIG`, `MISSING_GITHUB_LABELS`, `DOCTOR_FAILED`, `VERIFICATION_FAILED`, `ISOLATED_PARITY_FAILED`, `SECURITY_POLICY_FAILED`, or `DISABLED`.

Onboarding plans and registry reasonCodes must not store GitHub tokens, Telegram tokens, Codex credentials, environment secrets, Issue bodies, PR bodies, source code, arbitrary shell commands, untrusted prompts, or raw command output.

### Existing Repositories Bulk Onboarding boundary（L-4）

L-4 may mutate only the owner-only local Fleet Registry and missing GitHub lifecycle labels from the fixed trusted set. It must not mutate consumer files on `main`, reset/stash/clean dirty repositories, create consumer commits unless a later explicit onboarding PR flow is in scope, or change production scanner authorization.

Dirty canonical checkouts are preserved and recorded as `DIRTY_CANONICAL_CHECKOUT`. Existing unrelated GitHub labels are left unchanged. Bulk onboarding is idempotent: duplicate Fleet identities, duplicate labels, duplicate onboarding PRs, and unnecessary re-onboarding of `ACTIVE` repositories are avoided.

### Fleet Scanner boundary（L-5）

L-5 scanner eligibility requires both Fleet Registry `ACTIVE` and the trusted repo map / allowlist authorization boundary. Fleet Registry state alone never authorizes coding. In Fleet mode the effective allowlist is derived from current `ACTIVE` Registry entries plus trusted repo-map identity, so a legacy static `AGENT_KIT_ALLOWED_REPOS` value is not a manually maintained second source of truth. `DISCOVERED`, `ONBOARDING`, `BLOCKED`, and `DISABLED` repositories are not scanned.

Fleet Scanner only discovers eligible Issues and delegates one selected candidate per cycle to the existing M-10 scanner dispatch path. It does not reinterpret Issue bodies, add arbitrary commands, alter lifecycle semantics, or bypass existing claim, dispatch lock, bridge, cancellation, recovery, write, commit, publish, quality gate, Telegram, or allowlist checks.

Candidate selection is deterministic: oldest eligible Issue timestamp, then GitHub `owner/repo`, then Issue number. Claim identity remains repository owner/name plus Issue number, preventing collision across repositories with the same Issue number.

The only canonical checkout mutation on the scanner path is the pre-claim fast-forward: `git fetch origin <default>` plus `git merge --ff-only origin/<default>`, and only when the checkout is clean, on the remote default branch, and strictly behind. Dirty, ahead, diverged, or non-default checkouts are never fetched into, reset, rebased, stashed, or cleaned; they are left for the runner preflight to fail closed. Git runs through `execFileSync` without a shell, and the default branch name is validated before it is used in a refspec.

The Fleet scanner LaunchAgent uses `com.koki.agent-kit.fleet-scanner`, interval 300 seconds, no `RunAtLoad`, and no `KeepAlive`. Its config is owner-only local state and contains no secrets. The BookShelf-only scanner must not run concurrently with Fleet Scanner during cutover. Runtime smoke must not create test Issues or mutate blocked consumer repositories.

### Future Repository Auto-Onboarding boundary（L-6）

L-6 auto-onboarding is driven only by trusted Fleet Discovery under the fixed Fleet root. It does not accept arbitrary roots, arbitrary paths, Issue-provided repository names, prompts, or folder adoption requests. New candidates must satisfy the L-1 eligible Git/GitHub repository contract before registration.

Automatic registration writes only the owner-only local Fleet Registry and starts new entries at `DISCOVERED`. Activation still requires L-3 onboarding readiness; `ONBOARDING` after restart is revalidated and never treated as active by default. Missing `AGENTS.md`, missing `.agent-kit.yml`, verification failure, unsupported project, dirty checkout, drift, or security blockers keep the repository `BLOCKED`.

Authorization sync is derived from Fleet Registry `ACTIVE` entries only. It atomically writes the existing repo map and Fleet scanner allowlist shape with canonical repository paths, skips unchanged writes, stores no secrets, and rejects ACTIVE path drift. `BLOCKED`, `DISABLED`, `DISCOVERED`, and `ONBOARDING` repositories are never authorized.

L-6 does not create new GitHub repositories, consumer branches, consumer commits, consumer PRs, or consumer main changes. Fixed lifecycle labels may be prepared only through trusted code paths; label names are never taken from Issues or repository content. Notification additions are out of scope unless best-effort and non-authoritative.

### idea-foundry handoff boundary（L-7）

The only implementation handoff boundary from idea-foundry is a normal GitHub Issue with the trusted lifecycle label `agent:ready`. agent-kit must not add a direct idea-foundry Codex/OpenClaw invocation path, webhook, daemon, Fleet Registry mutation path, allowlist mutation path, or worktree creation path.

Issue body metadata such as `source_system`, `request_type`, `work_item_id`, `product_id`, `source_run`, and `implementation_phase` is traceability-only. It is never trusted for repository routing, local path selection, sandbox, model, branch naming, commit policy, verification commands, protected paths, diff budget, Quality Gate, merge policy, force push, main push, admin bypass, or auto merge.

An Issue is processed only for the GitHub repository that contains it. Metadata such as `target_repository: another/repo`, `sandbox: danger-full-access`, `skip_verification: true`, `force_push: true`, or `auto_merge: true` is ignored by trusted policy. Missing, unknown, human, or idea-foundry `source_system` values have identical security semantics.

idea-foundry runtime availability is not a production dependency. Normal human Issues and existing Fleet scanner behavior continue when idea-foundry is absent.

### Fleet live E2E / recovery boundary（L-8）

L-8 live validation does not lower production safety controls. A live multi-repository PASS requires at least two Fleet `ACTIVE` repositories and the trusted repo map / allowlist authorization boundary for both. Fleet `ACTIVE` alone is still insufficient.

Cross-repository state is keyed by repository identity plus Issue number. Duplicate Issue numbers across repositories must not collide in claims, worktrees, notification correlation, dispatch state, or terminal recovery. Scanner restart, Gateway restart, Registry reload, and claim reload must not duplicate execution or reprocess terminal Issues.

BookShelf #21 and idea-foundry #4 completed L-8 through the normal production path, including Telegram write approval and Telegram human merge. Terminal Issues remain `OPEN` with `agent:done`; cleanup treats this as terminal only when the matching PR is merged, the write claim is terminal `merged`, reviewed SHA correlation remains valid, no active process/lock exists, and the worktree is clean and trusted. Superseded unsafe worktrees remain evidence and are preserved.

Dirty blocked repositories are preserved; validation must not use `git reset`, `git clean`, `git stash`, checkout overwrite, force cleanup, main direct push, force push, auto merge, arbitrary repo trust, or security policy weakening to manufacture a PASS.

### Workspace housekeeping boundary

Fleet production temporary worktrees are grouped under `/Users/example/.local/share/koki-agent-kit/worktrees/`, resolved from trusted Fleet runtime config and exported to production components as `AGENT_KIT_WORKTREE_ROOT`. Developer-created koki-agent-kit worktrees may use `/Users/example/workplaces/.worktrees/<repo-key>/`, but that path is not the Fleet production root. Existing canonical repositories are not moved, and legacy worktrees/evidence are not trusted by name alone.

Workspace Janitor uses Git worktree metadata as the source of truth. It may remove only managed temporary worktrees that are not canonical checkouts, are clean with no untracked files, have no unresolved operation, active claim, active lock, or process use, belong to a trusted repository without path drift, and have terminal task evidence. For successful production writes, terminal evidence is `OPEN` Issue with `agent:done`, merged PR, merged write claim, reviewed SHA correlation, and no active execution. Any unknown state is preserved.

Cleanup uses only `git worktree remove <path>` followed by best-effort `git worktree prune`. It must not use `--force`, `git clean`, `git reset --hard`, stash, `rm -rf`, canonical checkout deletion, dirty worktree deletion, unknown directory cleanup, or arbitrary filesystem traversal.

### Workspace-write boundary（M-11b）

workspace-write は既定で無効です。`AGENT_KIT_ENABLE_WORKSPACE_WRITE` が厳密に `"1"` のときだけ実行し、それ以外（未設定 / 空 / `0` / `true` / `1 `）では global lock、write claim、worktree、Codex、Issue ラベル更新のいずれも行わず `workspace-write-disabled` で停止します。kill switch の値は比較のみで、ログ・stdout・stderr に出しません。`--dry-run` は read-only preflight だけを行い kill switch を必要としません。

Fleet production runtime may persist this kill switch only through trusted Fleet Scanner config (`workspaceWriteEnabled: true`), which is loaded from the owner-only local runtime config and then exported to the scanner process as `AGENT_KIT_ENABLE_WORKSPACE_WRITE=1`. Missing, false, malformed, Issue-provided, Telegram-provided, dispatch-provided, or repository-provided values remain denied.

- write は人間が付ける `agent:write-approved` が前提。システムは write-approved を自動付与しない。読み取り専用 claim が `analyzed` でない Issue は処理しない
- CLI 入力は `--repo-key` / `--issue` / `--dry-run` のみ。prompt、model、sandbox、approval policy、branch、commit message、任意 shell は受け取らない。Codex は `shell: false` と固定 argv（`codex exec -c 'approval_policy="never"' --sandbox workspace-write -`）で 1 回だけ起動する
- prompt は runner 固定テンプレート。Issue 本文は untrusted な task context として区切って埋め込むだけで、repository / branch / base branch / commit message / PR 宛先 / model / sandbox / approval policy / protectedPaths / 検証コマンド / 環境変数を指定できない
- Codex 実行前に worktree 全体の symlink を検査し、絶対 target、worktree 外への解決、loop、broken link を拒否する
- 変更検査は hard-coded denylist（`.git/**`、`.github/workflows/**`、`.env`、`.env.*`、`**/*.pem`、`**/*.key`、`**/*token*`、`**/*secret*`、`**/auth.json`、`AGENTS.md`、`.agent-kit.yml`）と `.agent-kit.yml` の `protectedPaths` の 2 層で行う。project 設定で hard-coded denylist を無効化できない
- secret 相当ファイルの新規追加（`id_rsa`、`credentials.json`、`.netrc`、`*.p12`、`*.mobileprovision` など）、submodule / gitlink 変更、repository 外への解決、diff budget 超過（20 files / +1000 / -1000 / 1 MiB）は安全停止する
- write claim は read-only claim とは別ツリー（`write-claims/`、dir 0700 / file 0600）で、M-10 claim を書き換えない。絶対 path、Issue 本文、prompt、Codex 出力、token、環境変数値を保存しない。M-11b は安全診断として `codexTerminationKind`、`codexElapsedMs`、`codexOutputTruncated`、`codexRetainedOutputBytes` のみ保存できる。M-11c は `branchName` / `commitSha`、M-11d は `pullRequestNumber` のみを制約付きで保存する
- superseded write attempts are moved to `write-claims-superseded/` rather than deleted. They remain inspectable, are not eligible as commit/publish handoff input, and their dirty worktrees remain subject to the strict Workspace Janitor preservation rules.
- stdout は 1 行 JSON の固定 allowlist（primitive のみ）。Codex の stdout / stderr は捕捉するがコンソールにも claim にも出さない
- 安全停止時は claim を `blocked` / `failed` にし、Issue も `agent:blocked` / `agent:failed` へ遷移させる。dirty worktree は force 削除せず保存する。ラベルと claim が乖離した場合は自動ロールバック・自動リトライをせず人間確認に回す
- M-11b は branch を作らず、commit / push / PR も行わない。`agent/issue-<n>-implementation` の存在確認はするが作成・checkout はしない
- workspace-write の Codex child timeout は固定 30 分で、Issue 本文、CLI 引数、任意環境変数から変更できない。stdout/stderr は継続drainし、合算64 KiBまでの固定bounded buffer相当のmetadataだけを保持し、超過分は破棄する。output cap 超過だけでは Codex process を終了せず、exit 0 + valid changes なら継続する。timeout、signal termination、spawn failure、通常 non-zero、実際の invalid output は別 reasonCode として分類し、timeout や signal を `codex-output-invalid` にまとめない

### Local branch + commit boundary（M-11c）

ローカル branch + commit は既定で無効です。`AGENT_KIT_ENABLE_LOCAL_COMMIT` が厳密に `"1"` のときだけ実行し、それ以外（未設定 / 空 / `0` / `true` / `1 `）では global lock、branch 作成、verification、commit、write claim 更新のいずれも行わず `local-commit-disabled` で停止します。kill switch の値は比較のみで、ログ・stdout・stderr に出しません。`--dry-run` は read-only handoff 検証だけを行い kill switch を必要としません。write runner の kill switch（`AGENT_KIT_ENABLE_WORKSPACE_WRITE`）とは独立です。

- 入力は `--repo-key` / `--issue` / `--dry-run` のみ。branch / commit message / verification コマンド / 任意 shell は受け取らない
- write claim が `implemented` であること、read-only claim が `analyzed` であること、Issue が `agent:implementing` であることを要求する
- M-11b が preserve した detached worktree を claim 由来で導出し、HEAD=`baseCommitSha`、digest / diff summary 一致、protected path / budget 違反なし、固定 branch / remote branch / open PR 不存在を handoff 再検証する
- handoff 通過後のみ固定 branch `agent/issue-<n>-implementation` を `git switch -c` で作成する
- verification は `.agent-kit.yml` の `verificationCommands`（argv 配列）だけを `shell:false` で実行する。自由形式 `commands.*` は実行しない。Python managed worktree では任意 shell の setup hook ではなく、trusted `verificationEnvironment.python` が指す tracked requirements file だけを fixed argv で `.venv` に install してから verification を実行できる。requirements path は repository-relative / tracked / non-symlink / worktree 内に限定し、Issue本文・Telegram・Codex出力・環境変数から package 名や setup command を受け取らない。Python venv 宣言がある場合、verification subprocess は `<worktree>/.venv/bin` を `PATH` 先頭にし、`VIRTUAL_ENV=<worktree>/.venv` を設定した trusted env でだけ実行する。`.venv` が未作成・不正・worktree 外へ解決される場合は system Python に fallback せず `verification-environment-missing` で停止する。stdout/stderr は継続drainし、固定 retained-output budget を超えた分だけ破棄する。output truncation だけでは verification process を kill せず、exit 0 なら PASS できる。exit-zero、exit-nonzero、timeout、signal、spawn-failed を区別し、raw stdout/stderr は保存・表示しない。未設定なら `verification-command-missing`
- readiness の `--isolated-parity` は canonical baseline PASS 後に同一 commit / 同一 argv で detached probe worktree を検証する。clean probe は force なしで通常削除し、dirty probe は保存する。ignored/local artifact は path と secret-like classification だけを扱い、secret-like file を自動 copy しない
- stage は検査済み change set の path のみ（`:(literal)` pathspec）。`-A` / `-a` / `.` 禁止
- commit message は固定 `feat: implement issue #<n>`。amend / 空 commit 禁止。Git identity は `git var` で読み取りのみ
- 成功時 write claim を `committed`（`branchName` / `commitSha` / `reasonCode=issue-committed`）に更新する。Issue は `agent:implementing` のまま（ローカル commit はレビュー可能成果物ではない）
- push / PR / `git reset --hard` / `git worktree remove` / branch 削除は行わない。安全停止時は worktree と作成済み branch を preserve する
- digest / diff / protected / symlink 検査は M-11b の `scripts/write-runner/` を再利用する

### Remote publish + draft PR boundary（M-11d）

- `scripts/publish-runner.mjs` は `--repo-key` / `--issue` / `--dry-run` だけを受け付ける。repository path、worktree path、branch、remote、refspec、PR title/body、command、push option は入力できない
- 非 dry-run は `AGENT_KIT_ENABLE_REMOTE_PUBLISH=1` が必須。未設定または厳密に `1` 以外では global lock、claim、Issue、push、PR のいずれも変更しない。環境変数値は出力・保存しない
- `claim=committed`、Issue=`agent:implementing`、read-only claim=`analyzed`、allowlist、canonical checkout clean/origin同期、WRITE以上 permission、preserved worktree登録、fixed branch、HEAD、parent、固定 commit message、clean worktree、remote branch 不存在、同head open PR 不存在を push 前と lock 後に再検証する
- push は固定 `git push -u origin agent/issue-<n>-implementation` のみ。`GIT_TERMINAL_PROMPT=0` を設定し、force push、default branch push、既存 remote branch 更新、任意 remote / refspec、credential設定変更は行わない
- push後に remote SHA が claim の `commitSha` と一致しない場合は PR を作成しない
- draft PR は固定 base/head/title/body で作成し、作成後に open/draft/base/head/head SHA/同branch PR数を検証する。`Closes #<n>`、Issue本文、raw diff、raw verification output、local path、token、環境変数値を含めない
- 成功時は Issue=`agent:pr-open`、claim=`pr-open`。claim に保存する PR 情報は番号だけ。自動merge、Issue close、remote branch削除、local branch削除、worktree強制削除は行わない
- M-11e-2b live audit では BookShelf #15 が OPEN / `agent:pr-open`、draft PR #16 が OPEN / draft、#12/#13/#14 unchanged、main pushなし、force pushなし、auto mergeなし、Issue closeなし、remote branch deleteなし、secret outputなし、locksなしを確認した

### Local Quality Gate boundary（M-12）

- `scripts/quality-gate.mjs` は `--repo-key` と任意の `--commit` だけを受け取り、repositoryはtrusted repo mapから解決する。任意path、任意command、任意verification、positional argumentは拒否する
- doctorは既存 `agent-kit doctor --json` を使い、raw outputを永続化せず、PASS/WARN/FAIL件数だけをsafe summaryにする
- verificationはM-11のtrusted `verificationCommands` loader/runnerを再利用し、`shell:false`、fixed argv、continuous drain、timeout、bounded retained-output metadataの境界を維持する
- iOS/Xcode build/testはtrusted config由来のargvのみを実行する。test evidenceがない場合にQuality Gateがtest commandを捏造しない
- `qualityGate.isolatedParity: required` は既存isolated parity helperのFAILをQuality Gate FAILにする。`optional` はWARNに留める
- safe evidenceはschemaVersion、timestamp、repoKey、result、expected/actual commit SHA、doctor/verification/parity結果、count、durationのみ。absolute path、raw stdout/stderr、secret、token、env値、Issue body、Codex output、allowlist全体は禁止
- New write claims persist only `approvalContextDigest`, not the Issue body. Historical claims without the digest are accepted for schema compatibility but are not eligible for automatic resume; current Issue body or base SHA drift requires fresh human approval

### Bounded automatic repair boundary（M-16）

- M-16 reuses the M-11e failure taxonomy and repair primitives instead of adding an independent repair system. Eligibility requires canonical baseline PASS evidence and a changed worktree trusted verification `exit-nonzero` classified as `IMPLEMENTATION_VERIFICATION_FAILURE`.
- The loop runs in the same detached preserved worktree with the same repository, Issue, base SHA, branch, approved scope, and `approvalContextDigest`. It does not create per-attempt worktrees or request new human approval.
- Attempt budget is fixed: one initial implementation pass plus maximum two Codex repair attempts. Resume/checkpoint metadata preserves the attempt count so process restarts cannot retry indefinitely.
- Repair prompts contain only the Issue objective, approved scope, current diff summary, failed trusted command ID, failure classification, attempt number, attempts left, and bounded sanitized test/build context. Raw output is not persisted to claim, safe result, GitHub comment, Telegram, or docs.
- Failure context redacts secret-like assignments, strips NUL/control characters, and normalizes local user paths where possible. Long-term claim metadata stores command id, classification, output digest, truncation/checkpoint state, timestamps, attempt count, and diff digests only.
- After every repair attempt, protected paths, symlinks, file count, added/deleted line budget, file size, unexpected deletion, approval scope, and diff digest are rechecked. Any violation stops without rollback, commit, push, PR, worktree deletion, or auto merge.
- Generated verification environments are not product source. For Python projects with trusted `verificationEnvironment.python` or Python project defaults, `.venv` is pruned from Fleet onboarding traversal, write-runner symlink scanning, commit-runner change inspection, and diff budget accounting. The `.venv` root itself must be a real directory inside the worktree; a symlinked `.venv`, source symlink escape, config symlink escape, symlinked `AGENTS.md`, or symlinked `.agent-kit.yml` remains a security blocker. `protectedPaths` is never used as a generic symlink exemption.
- Cooperative cancellation is checked before repair, after repair, before targeted verification, before Quality Gate, before commit, before push, and before PR creation. Stop requests preserve dirty worktrees and record `human-stop-requested`.

### Telegram notification boundary（M-13）

- Telegram is a notification-only, non-canonical channel. GitHub Issue / claim / PR state remains authoritative
- `scripts/telegram-notify.mjs` accepts only `--repo-key`, `--issue`, and optional `--dry-run`; arbitrary message text, event type, path, command, positional argument, and duplicate options are rejected
- Notification events are derived from current trusted state only: approval-needed, pr-open, blocked, failed. running / implementing are intentionally silent. Write-pipeline terminal `blocked` / `failed` / `pr-open` results attach notify so human-recovery blocked states are not silent. Human-recovery blocked cards expose REANALYZE / STOP; ordinary blocked/failed cards remain GitHub-link only.
- Message bodies are fixed templates with repository name, Issue number, PR number when applicable, state, and safe reasonCode only. Issue body/title, Codex output, raw verification output, diff, absolute path, token, OAuth, Keychain, env value, chat identifier, and arbitrary user text are forbidden
- Delivery uses the existing OpenClaw Telegram transport with fixed `openclaw message send --channel telegram` argv. The recipient is owner-only runtime config (`AGENT_KIT_TELEGRAM_TARGET`) and is never committed or printed in safe results
- Delivery failure records only safe notification metadata and must not change Issue labels, read-only claims, write claims, PR state, branch state, scanner result, or write pipeline result
- Dedupe state is stored under `AGENT_KIT_STATE_ROOT/notifications/` using safe derived keys. Successful duplicate invocations return `already-delivered` without sending

### Telegram response writeback boundary（M-14）

- Telegram responses are untrusted input. M-14 accepts only plain text replies from the OpenClaw Gateway plugin hooks (`message_received`, named `message:preprocessed`, and claiming `before_dispatch`) correlated to a pending `AGENT_KIT_STATE_ROOT/notifications/responses/<interactionId>/interaction.json`. CLI polling and second Telegram Bot API pollers are not used. OpenClaw 2026.7+ requires hook activation metadata and scoped `allowConversationAccess`; local extension shims are not part of the trusted install path
- Repo and Issue routing are derived only from the pending interaction. Human input cannot supply arbitrary repo, Issue, path, GitHub endpoint, `gh` args, shell command, model, or sandbox
- Sender validation uses the existing OpenClaw Telegram operator allowlist where available. Sender/chat identifiers are not written to safe results, docs, GitHub, or repository files
- Text is non-empty string data with a fixed 4000 character limit. NUL/control characters and attachment/photo/file/audio responses are rejected
- GitHub comment writeback uses a fixed trusted wrapper and hidden `agent-kit-human-response:<response-id>` marker. Before creating a comment, existing comments are searched for the marker so duplicate Telegram delivery and retry after local state failure do not create duplicate comments
- Safe results exclude human response text, raw Telegram updates, Telegram chat/user ids, GitHub comment body, Issue body, absolute paths, tokens, OAuth data, and environment values
- M-14 does not interpret `"承認"`, `"approve"`, `"進めて"`, `"停止"`, `"reject"`, or similar words. It does not mutate `agent:write-approved`, labels, claims, PR state, branch state, Issue open/closed state, or pipeline execution state. Approval and stop semantics are M-15 scope

Cursor は通常フローの権限境界に含めません。Codex が所定回数の修正で解決できない場合、Xcode 固有問題の人間調査、UI の目視微調整、大規模差分の詳細確認、緊急の手動修正でのみ人間が任意に使用します。

## プライベート横断呼び出し

BookShelf など別プライベートリポジトリから `koki-agent-kit` を checkout して CLI をビルドする場合、GitHub のリポジトリ間アクセス設定が必要になることがあります。今回は Secret を追加しない方針のため、アクセス不足時は設定変更を提案し、無断では変更しません。

## 将来 GitHub Token を扱う際の注意点

1. 長期 PAT をリポジトリへ置かない
2. GitHub Actions では OIDC または短命トークンを優先する
3. 権限は最小（contents / pull-requests / issues を必要時のみ）
4. fork PR からの秘密情報利用を避ける
5. トークンを CLI 標準出力や生成ファイルへ書き出さない
6. doctor が誤ってトークン値を表示しないようマスク方針を先に決める

v0.1.0 では Token 処理自体を実装していません。

## 旧 OpenAI API plan-only 方式

旧方式は `SUPERSEDED / FROZEN` です。API 従量課金の予測性が個人開発の要件に合わないため新規開発を停止します。削除はせず、将来の `openai-api` provider 候補として保持します。

旧方式を DONE として扱わず、新方式の必須要素にも含めません。`OPENAI_API_KEY` は新方式で使わず、API 課金への自動移行も禁止します。


## M-18 Stable Operations

M-18 adds terminal operations for the write pipeline. Final PR review remains human-owned in GitHub, and the only merge path added by agent-kit is a Telegram human callback button. The system does not auto merge, force merge, use admin bypass, bypass branch protection, close the Issue, or delete the remote branch.

PR ready notifications include a trusted PR URL and an opaque `レビュー済み・マージ` callback token. The callback state stores repository, Issue, PR, expected reviewed head SHA, base branch, approval digest, verification evidence, Quality Gate result, expiry, and pending/consumed state server-side; callback data never carries repo, PR, Issue, SHA, or merge metadata.

At merge time agent-kit re-fetches GitHub state and rejects stale SHA, closed PR, conflict, failed or pending required checks, Quality Gate failure, invalid verification evidence, claim mismatch, Issue label mismatch, approval digest mismatch, cancellation, untrusted sender, or expired action. Draft PRs are first marked ready for review, then the head SHA and mergeability are rechecked before merge.

After GitHub confirms `MERGED`, the Issue remains open and moves from `agent:pr-open` to `agent:done`. The write claim moves to terminal `merged` with PR number, merged commit SHA, mergedAt, expected reviewed head SHA, merge method, and cleanup status. A single idempotent audit comment records that the PR was merged after human review via Telegram. Notifications are limited to approval needed, PR ready, blocked, failed, merge rejected, and merge completed; normal idle heartbeat is not sent to Telegram.

Operational policy keeps `tools.exec.mode=ask` as the stable default for OpenClaw 2026.7/Codex normal chat because the prior allowlist mode caused normal chat failures. This does not expand arbitrary shell execution; OpenClaw continues to use the dedicated bridge and existing allowlist controls.
