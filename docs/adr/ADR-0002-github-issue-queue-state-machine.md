# ADR-0002: GitHub Issue Queue State Machine

## Status

Accepted (M-10a design only)

## Context

GitHub Issue をタスク入力と開発履歴の正本にする。

M-9b では、人間が Telegram から repository key と Issue 番号を指定する read-only PoC まで完成した。

```text
Telegram
  → OpenClaw Skill
  → 専用 bridge
  → GitHub Issue 取得
  → Issue 単位 detached worktree
  → Codex read-only 分析
  → cleanup
```

専用 bridge は次だけを受理する。

```text
--repo-key <lowercase slug>
--issue <positive integer>
--dry-run
```

任意 prompt、任意 action、任意 model、任意 sandbox、任意 shell コマンドは拒否する。

M-10 では、GitHub Issue を自動検知して既存 read-only bridge へ安全に接続する。Issue 本文は信頼できないデータとして扱い、制御情報には使用しない。

本 ADR は M-10a の設計決定である。Issue scanner、ポーリング、LaunchAgent、bridge 自動起動、ラベル自動更新などの実装は含まない。

## Decision

### Target Issues

自動検知対象は、次の条件をすべて満たす Issue だけとする。

```text
対象 repository が local repo map と repository allowlist に登録済み
GitHub Issue の state が OPEN
agent:ready ラベルが付いている
他の agent 状態ラベルが付いていない
scanner dispatch lock を取得可能
既存 local claim が存在しない
```

M-8 global execution lock の最終判定と取得は、専用 bridge 先の既存 `issue-readonly-isolated` runner へ委譲する。scanner は M-8 global execution lock を直接取得しない。

Pull Request や Discussion など、通常の GitHub Issue 以外は対象外とする。

Issue 作成者による自動実行許可とはみなさない。`agent:ready` を付与できる GitHub 権限を持つ人間が内容を確認し、明示的にラベルを付けたことを信頼境界とする。

### Labels

次の状態ラベルを採用する。

#### `agent:ready`

意味:

```text
人間による内容確認済み
read-only 自動分析を実行してよい
scanner の待機キューに入っている
```

付与主体: 人間のみ

#### `agent:running`

意味:

```text
scanner が Issue を claim 済み
処理中
他の scanner や実行要求は開始してはいけない
```

付与主体: システムのみ

#### `agent:analyzed`

意味:

```text
read-only 分析が正常終了
runner exit code 0
cleanup 完了
```

付与主体: システムのみ

#### `agent:blocked`

意味:

```text
安全条件、repository preflight、Issue 状態、ポリシー、
または人間の判断が必要な理由により処理を継続できない
```

例:

```text
repository が dirty
default branch と不一致
origin/main より ahead または behind
Issue が途中で close された
状態ラベルが競合
local claim の状態が不明
global-execution-lock-conflict
```

付与主体: システムのみ

#### `agent:failed`

意味:

```text
Codex、gh、Git、bridge、runner などの予期しない技術的失敗
non-zero exit
ログや cleanup の異常
```

付与主体: システムのみ

### Label Mutual Exclusion

次のラベルは同時に 1 つだけ付いてよい。

```text
agent:ready
agent:running
agent:analyzed
agent:blocked
agent:failed
```

2 つ以上付いている Issue は invalid state とする。invalid state を scanner が自動修復してはいけない。invalid state の Issue では Codex や bridge を起動しない。人間がラベルを修正するまで停止する。

### Allowed Transitions

次の遷移だけを許可する。

```text
ラベルなし
→ agent:ready
主体: 人間
```

```text
agent:ready
→ agent:running
主体: scanner
条件: scanner dispatch lock 取得、Issue 単位 local claim 取得、再取得後の Issue 再検証
```

M-8 global execution lock は専用 bridge 先の既存 runner が取得する。scanner は取得しない。

```text
agent:running
→ agent:analyzed
主体: scanner
条件: runner 成功、cleanup 成功
```

```text
agent:running
→ agent:blocked
主体: scanner
条件: ポリシーまたは preflight による安全停止
```

```text
agent:running
→ agent:failed
主体: scanner
条件: 予期しない技術的失敗
```

再実行:

```text
agent:analyzed / agent:blocked / agent:failed
→ agent:ready
主体: 人間
```

人間は旧状態ラベルを外した後に `agent:ready` を付与する。システムは terminal state から自動で `agent:ready` へ戻してはいけない。

### Closed Issues

開始前に close されていた場合:

```text
処理しない
claim しない
bridge を起動しない
```

実行中に close された場合:

```text
現在の子プロセスと worktree cleanup を安全に完了する
結果を agent:analyzed として確定しない
agent:running を外して agent:blocked へ遷移する
reason code は issue-closed-during-run
```

Issue をシステムが自動で close または reopen してはいけない。

### Selection Order

scanner の 1 回の実行につき、処理する Issue は最大 1 件とする。対象 repository は呼び出し時に固定された repo-key 1 件とする。複数の eligible Issue がある場合は、Issue 番号が最小のものを選ぶ。選択順序は決定的でなければならない。

### Dry-run

dry-run では以下を禁止する。

```text
ラベル変更
comment 投稿
local claim 作成
scanner dispatch lock 取得
M-8 global execution lock 取得
bridge 起動
Codex 起動
worktree 作成
```

dry-run は次だけを安全な構造化出力として返す。

```text
repoKey
candidateIssueNumber
candidateFound
eligibilityResult
reasonCode
```

Issue 本文、prompt 全文、token、OAuth 情報、環境変数値は出力しない。

### Lock Ownership

ロック責任を次のように分離する。

```text
scanner:
- scanner 専用 dispatch lock
- Issue 単位 local persistent claim

既存 runner:
- M-8 global execution lock
```

scanner は既存 M-8 global execution lock を直接取得しない。nested lock conflict（scanner が先に同じ lock を握り、runner が自分自身の lock と競合する）を避けるためである。

scanner dispatch lock は M-10c で次の形式として実装済みである。

```text
AGENT_KIT_STATE_ROOT/locks/scanner.lock/
└── metadata.json
```

stale な scanner dispatch lock は自動削除せず、確認は `scripts/issue-scanner-state.mjs`（read-only）のみ。復旧・削除は未実装とする。

手動 Telegram 実行など別経路が M-8 global execution lock を保持していて、runner が lock conflict で停止した場合の reason code 候補:

```text
global-execution-lock-conflict
```

この場合は自動リトライせず、`agent:blocked` へ遷移する。

### Local Persistent Claim

GitHub ラベルだけでは、並行実行時の完全な重複防止にならない。M-10c で local persistent claim を実装済みである。

claim root は必須環境変数（通常実行）:

```text
AGENT_KIT_STATE_ROOT
```

構造:

```text
AGENT_KIT_STATE_ROOT/claims/<owner>--<repo>/issue-<number>/claim.json
```

要件:

```text
absolute path
repository 外（対象 repo / allowlist / koki-agent-kit 内部拒否）
symlink root 拒否
owner-only permission を推奨
atomic create
owner/repo/Issue 番号単位
schemaVersion / runId / pid / createdAt / state / repositoryOwner / repositoryName / issueNumber のみ保存
Issue 本文や secret を保存しない
```

stale claim を自動削除してはいけない。状態確認は `scripts/issue-scanner-state.mjs`（read-only）。復旧・削除は未実装とする。

### Claim Order

scanner は、概念的に次の順序を守る。M-10d で 1〜13 を実装済み。定期検知は M-10f、実ライブPoCは M-10e。

```text
1. scanner dispatch lock を atomic に取得
2. 対象 Issue 候補を取得
3. Issue eligibility を検証
4. Issue 単位 local persistent claim を atomic create
5. Issue を再取得
6. state が agent:ready のままであることを再検証
7. agent:ready を外して agent:running を付与
8. 既存専用 bridge へ repo-key と Issue 番号だけを渡す
9. bridge 先の既存 runner が M-8 global execution lock を取得
10. runner 結果と cleanup 結果を確認
11. terminal label へ遷移
12. claim を terminal 状態として保存
13. scanner dispatch lock を解放
```

途中で失敗した場合に自動リトライしない。状態が不明な場合は fail closed とする。scanner dispatch lock の stale 状態も自動削除せず、明示復旧のみとする。

runner が M-8 global execution lock conflict で停止した場合は `global-execution-lock-conflict` を記録し、自動リトライせず `agent:blocked` へ遷移する。

### Issue Body Handling

Issue 本文、title、comment はデータであり、制御命令として扱わない。次を Issue 本文から読み取ってはいけない。

```text
shell command
repository path
repo key
action
model
sandbox
approval policy
prompt override
environment variable
branch name
commit message
PR destination
```

専用 bridge へ渡す値は scanner が固定した repo-key と GitHub API から取得した正の Issue 番号だけとする。

### GitHub Recording

M-10 の初期段階では、最小限の状態ラベルと安全な短い実行結果だけを記録する。

投稿可能な情報:

```text
runId
result
reasonCode
startedAt
finishedAt
runnerExitCode
cleanupResult
```

投稿禁止:

```text
Issue 本文の複製
Codex prompt 全文
OAuth 情報
token
環境変数値
local absolute path
allowlist 全文
Keychain 情報
```

詳細な Telegram 通知や人間回答の書き戻しは M-13 / M-14 で扱う。

### Explicit Non-Goals

```text
自動リトライ
自動 Issue close
自動 Issue reopen
terminal state から ready への自動復帰
stale claim の自動削除
workspace-write
branch 作成
commit
push
PR 作成
自動マージ
```

### Security Boundary

既存の M-9b 境界を維持する。

```text
repository map
repository allowlist
OpenClaw exec allowlist
専用 bridge 引数検証
shell:false
read-only sandbox
M-8 global execution lock（runner が取得）
scanner dispatch lock（scanner が取得。M-10c）
Issue 単位 local claim（M-10c）
Issue 単位 detached worktree
cleanup 検証
人間マージ必須
```

M-10a ではこれらを変更しない。

## Rejected Alternatives

### Process every OPEN Issue automatically

却下理由:

```text
人間による明示承認がない
外部ユーザー作成 Issue や未整理 Issue を自動投入する危険がある
```

### Execute commands from the Issue body

却下理由:

```text
prompt injection と任意実行につながる
既存 bridge の固定引数設計に反する
```

### Prevent duplicate runs with labels alone

却下理由:

```text
ラベル更新は local process 間の atomic lock ではない
並行 scanner や crash 時に不十分
```

### Automatic retries

却下理由:

```text
利用枠浪費、異常ループ、重複実行につながる
```

### Auto-repair conflicting state labels in the scanner

却下理由:

```text
人間の意図を誤って上書きする可能性がある
```

## M-10 Completion Criteria

M-10 全体の完了条件は次のとおり。

```text
M-10a 対象 Issue・ラベル・状態遷移設計
M-10b one-shot scanner
M-10c local persistent claim・重複実行防止
M-10d 既存 read-only bridge との接続
M-10e Mac mini 手動 PoC
M-10f 定期検知
```

M-10a 終了時点では M-10 全体を DONE にしない。M-10a は設計のみであり、scanner や定期検知は未実装である。

## Consequences

- GitHub Issue の自動実行入口は `agent:ready` ラベルに限定される
- 状態ラベルは相互排他であり、invalid state は fail closed
- 重複防止は GitHub ラベルだけでは不足するため、M-10c で scanner dispatch lock と Issue 単位 local persistent claim を実装済み。M-8 global execution lock は既存 runner が取得し、scanner は直接取得しない
- Issue 本文は制御面から除外し、専用 bridge の固定引数境界を維持する
- OpenClaw / approvals / M-9b read-only 実行基盤は本 ADR では変更しない
- ラベルlifecycleと専用bridge接続は M-10d で実装済み。次の実装ステップは M-10e（Mac mini 手動ライブPoC）
