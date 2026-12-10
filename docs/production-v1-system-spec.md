# Production V1 System Specification

文書区分: **CURRENT SYSTEM SPECIFICATION**。調査日: 2026-09-13。

本書は実装済みの動作、設定条件、未保証の境界を記述する。設計原則の一般化は[Loop Engineering Architecture](loop-engineering-architecture.md)、未実装の改善は[Roadmap](loop-engineering-roadmap.md)を参照する。

## 調査基準と根拠

`origin/main`を取得し、以下のcommitを基準とした。作業branchの開始点はkoki-agent-kitのmainと一致する。idea-foundryのscripts/opsにmainとの差分はなかった。生成済みruntime JSONを仕様として転記せず、秘密値・Telegramのlive identifierも記載しない。

| 対象 | 基準 | 読み方 |
| --- | --- | --- |
| koki-agent-kit | `75f0d201d8ddeb35472007f9994dbfd183f616dc` | 本書の相対コードリンクはこの調査時点の実装に対応 |
| idea-foundry | `70eff176e092fde819eeff739a1bc774f47895d1` | 以下のIFリンクはcommit固定 |
| BookShelf | ローカルmain `080f54ef84233bfbc8d357d753f39be7139aca69` | verification契約の参照。全機能を再監査したものではない |
| GitHub / local runtime | 調査時のread-only観測 | mainの仕様と分離したsnapshot。将来も同じ状態とは限らない |

主要な参照を以下に定義する。各節の「根拠」は実装入口と主要関数を示す。

- [IF runner][if-runner]: `STATES`, `advance_run`, `_observe`, `_feedback_summary`。
- [IF supervisor][if-supervisor]: `supervise_once`, `load_github_issue_observation`, `load_koki_agent_kit_observation`, `_run_loop`。
- [IF Issue Ready][if-ready]: `ingest_issue_ready_callback`, `execute_authorized_issue_ready`, `maybe_send_issue_ready_prompt`。
- [IF callback ingress][if-ingress]、[IF notification ledger][if-ledger]。
- [IF continuous loop][if-loop]、[IF opportunity replenishment][if-replenish]、[IF M9 feedback][if-feedback]。
- 既存の[ADR-0001](adr/ADR-0001-self-hosted-codex-orchestration.md)、[OpenClaw Integration](OPENCLAW_INTEGRATION.md)、[Handoff Contract](IDEA_FOUNDRY_HANDOFF.md)、[IF Architecture][if-architecture]、[IF Operations][if-operations]も照合した。旧milestoneの「manual runner」「notification-only」等は、その後追加されたcallback/dispatch実装より優先しない。

## 1. Executive Summary

idea-foundryが「何を作るか」の候補とproduct判断を扱い、koki-agent-kitが「どの境界で実装・検証・公開できるか」を制御する。人間の主要な操作面はTelegramであり、GitHub Issue/PR/commitは開発成果と外部lifecycleの正本となる。

ただし、GitHubだけで全状態を復元できるわけではない。承認interaction、実行claim、Production V1 Run、M8 decision、M9 outcomeには別のローカル永続状態がある。両者の照合によって継続する、単一ホストを中心とした自律開発loopである。

```mermaid
flowchart LR
    H[Human] <-->|Decision buttons| TG[Telegram]
    TG <--> OC[OpenClaw gateway and plugin]
    OC -->|Product / Issue Ready| IF[idea-foundry supervisor]
    OC -->|Write / Merge| KA[koki-agent-kit handlers]
    IF <--> IS[(Run / M8 / M9 / ledger)]
    IF -->|Authorized Issue creation| GH[(GitHub Issue / PR / commit)]
    GH --> FS[Fleet scanner]
    FS --> KA
    KA <--> KS[(Claims / interactions / dispatch)]
    KA --> CX[Codex CLI]
    CX --> WT[Isolated target worktree]
    WT --> V[Verification / Quality Gate]
    V -->|Fixed branch / draft PR| GH
    GH -->|Observe exact lifecycle| IF
    LA[LaunchAgents] --> FS
    LA --> IF
    LA --> OC
```

## 2. Goals / Non-Goals

### Goals

- 候補選択から実装、検証、merge後の学習、次候補までを継続する。
- 人間の操作を明示的な判断gateに集める。承認待ちを自動承認しない。
- durable stateと外部観測によってrestart後に再開し、既知の中断を回復する。
- ローカル実行とChatGPT認証のCodex CLIを利用する固定費志向。Production V1はOpenAI API keyを必須にしない。
- GitHubのIssue/PR/commit identityを維持し、生成文章や会話記憶を実行権限にしない。

### Non-Goals

- 人間のproduct選択、write承認、merge承認の代行。
- idea-foundryによるtarget application codeの直接変更、Fleetの自己認可。
- OpenClaw経由の任意shell実行、Issue本文によるsandbox/verification/policy変更。
- 全障害の無人解決、無制限retry、汎用的なsemantic conflict解消。
- 多数ホスト間の分散transaction、全副作用の厳密なexactly-once保証。
- merge後の利用者価値・売上・本番deploy成功の自動保証。M9のtechnical completionはbusiness successではない。

根拠: [ADR-0001](adr/ADR-0001-self-hosted-codex-orchestration.md)、[bridge](../scripts/openclaw/bridge.mjs)、[IF runner][if-runner]、[IF feedback][if-feedback]。

## 3. System Components

| Component | Responsibility | Inputs → Outputs | Durable State | Authority |
| --- | --- | --- | --- | --- |
| idea-foundry | product discovery/evolution、handoff、進行観測、feedback | evidence / decisions / lifecycle → proposal、Issue draft、Run遷移、M9 | Run、M8、Issue Ready log、loop state、ledger、catalog | 明示Issue Readyに基づくIssue作成とready付与。write/merge/Fleet認可は不可 |
| koki-agent-kit | Fleet、claim、実行、安全検査、PR、merge/finalization | ready Issue / approved dispatch → analysis、branch、PR、done | registry、claims、write-claims、interactions、dispatch、logs | trusted policyと対応approvalの範囲内 |
| Codex CLI | read-only analysis / workspace-write implementation / bounded repair | trusted wrapperのpromptとworktree → analysis / diff / exit result | runner側のclaim/logとworktree。CLI sessionは権限の正本ではない | 指定sandbox内。publish権限はwrapperが制御 |
| OpenClaw | Telegram ingress/egress、専用bridge | message/callback →固定handler、通知 | owner管理config、plugin runtime設定 | sender allowlistと専用経路。任意shellの権限なし |
| Telegram | 判断と通知のUI | button / reply → typed decision | messageは参照。正式証拠は各log/interaction | UI操作だけでは後続全gateを認可しない |
| GitHub | queue、成果物、監査、merge事実 | Issue、label、branch、PR → API観測 | Issue/PR/commit/comments | GitHub account/repository権限とbranch側policy |
| Target repositories | 実装対象とtrusted verification契約 | Issue context / managed diff → verified commit | Git履歴、`.agent-kit.yml`、worktree | repo自身のmetadataはFleet ACTIVEやglobal kill switchを付与しない |
| LaunchAgents / scanners | periodic trigger、process起動 | interval / startup → scanまたはsupervisor loop | plist/config。進行は別のdurable store | schedulerは承認を生成しない |

## 4. End-to-End Production Flow

以下は既存BookShelfの正式経路。すべてが一つのprocessやtransactionではない。

```mermaid
flowchart TD
    O[Source-backed Opportunity] --> P{Product Approval}
    P -->|selected| D[Common Handoff / Issue Draft]
    P -->|rejected| X[BLOCKED / exclusion / next candidate budget]
    D --> F{Fleet ACTIVE observed}
    F --> IR{Issue Ready}
    IR -->|ready| I[GitHub Issue + agent:ready]
    IR -->|reject or duplicate| X
    I --> A[Fleet / claim / read-only Analysis]
    A --> W{Write Approval}
    W -->|approve| R[Durable dispatch / readiness]
    R --> C[Codex implementation]
    C -->|success| V[Verification / bounded repair]
    C -->|human-recovery reason e.g. no-changes-produced| BR[agent:blocked + Telegram Recovery Decision]
    BR -->|REANALYZE| A2[Archive failed write claim / agent:analyzed]
    A2 --> W2[Fresh Write Approval; consumed approval never reused]
    W2 --> W
    BR -->|STOP| ST[Keep blocked; no Codex / no PR / no new Write Approval]
    V --> Q[Commit / Local Quality Gate]
    Q --> PR[Fixed branch push / draft PR]
    PR --> M{Merge Approval bound to HEAD}
    M -->|approve and checks permit| MG[GitHub merge]
    MG --> DN[Write claim merged / agent:done]
    DN --> FB[M9 local replay / COMPLETE]
    FB --> NX[Completed consumption / exclusions]
    NX --> O
```

1. `EvidenceBasedBookShelfAdapter`が固定evidenceからproposalを整形する。既存候補が除外済みならREADME等の明示的未実装項目から補充する。自由な市場探索を毎tick実行する仕組みではない。
2. 次Run、decision context、promptを永続化し、Product buttonsを送る。selectedはproduct判断だけを記録する。
3. supervisorがCommon Handoff、Issue draft、previewを準備し、Fleet `ACTIVE`を観測する。Issue Readyで作成対象を確認する。
4. ready decisionに結び付くIssueを作成または再利用し、`agent:ready`を付与する。Fleetが認可済みrepo内で選択、claim/lock取得、再観測、`agent:running`への遷移を行う。
5. 専用read-only bridgeのanalysis成功を`agent:analyzed`として記録し、Write approvalを提示する。承認後は`agent:write-approved`、audit comment、durable dispatch requestを作る。
6. dispatch consumerが再認可し、readinessと既存attemptを評価する。新規実装、同attemptの再開、実装後commit継続、commit後publish継続を分岐する。
7. 新規実装の通常経路ではworkspace-write、diff安全検査、verification、必要なbounded repair、commit、commitに結び付くQuality Gateを実行する。固定branchだけをpushし、確認済みdraft PRの番号をclaimに保存する。commit後の再開経路におけるQuality Gateの限界は16節参照。
8. Codex実装が人間判断を要するblocked（最低限`no-changes-produced`）になった場合、write pipelineはcanonical blocked evidenceを残し、Telegram Recovery Decision（再分析 / 停止）を一度だけ送る。自動Codex再実行はしない。再分析は失敗write claimをsupersede archiveし`agent:analyzed`へ戻し、**新しい** Write Approvalだけを要求する。consumed Write Approvalは再利用しない。停止は`agent:blocked`を維持し、Codex/PR/新しいWrite Approvalを起こさない。
9. Merge approvalはPR番号とreviewed HEADに結び付く。検査後にdraft解除、SHA指定merge、merge事実の再取得、finalizationを行う。
10. supervisorがGitHubとkit evidenceからMERGED/doneを観測し、M9 local replayとCOMPLETEへ進む。continuous loopはcompleted consumptionと除外集合を更新し、次候補を準備する。M9の最新Run反映には16節の限界がある。

`new-project`には別途Product Definition、Repository Creation Approval、bootstrap、Fleet onboardingがある。runnerにこれらのstateは存在するが、`BOOTSTRAP_READY → REPOSITORY_CREATED`という遷移だけをrepo作成APIの成功証拠と解釈してはならない。current continuous loopが自動生成するのはBookShelfの`existing-project`である。

別の[Project Bootstrapper][if-bootstrap]は明示承認を受けた新規repo作成、trusted scaffold、初期commit/pushを扱う。その初期化では新規repoのmainへscaffoldをpushする実装がある。既存productのimplementationをmainへ直接pushする経路とは区別する。

根拠: [IF runner][if-runner]、[IF supervisor][if-supervisor]、[IF loop][if-loop]、[Fleet scanner](../scripts/fleet-scanner/scanner.mjs)、[write pipeline](../scripts/write-pipeline/run.mjs)。

## 5. Human Approval Model

**Product != Issue Ready != Write != Merge**。Fleet authorizationもこれらとは独立する。

```mermaid
flowchart LR
    P[Product authority] -->|Selected proposal| I[Issue Ready authority]
    I -->|Issue + ready only| A[Read-only analysis]
    A --> W[Write authority]
    W -->|Bounded implementation and PR| M[Merge authority]
    W -->|Human-recovery blocked| R[Blocked Recovery authority]
    R -->|REANALYZE| A
    R -->|STOP| B[Keep agent:blocked]
    M -->|Exact PR / reviewed HEAD| G[Merge and finalization]
    F[Fleet ACTIVE + allowlist] -.-> A
    F -.-> W
```

| Gate / Owner | 許可すること | 許可しないこと | Durable Evidence | Identity / Replay |
| --- | --- | --- | --- | --- |
| Product / idea-foundry | 特定candidate/proposalのselectedまたはrejected | Issue作成、ready、write、merge | M8 decision log、Runのhuman_decisions、notification ledger | decision/run/work itemの照合。message/senderはingressで記録値がある場合に照合。同一decision再送はreplayed、矛盾は拒否 |
| Issue Ready / idea-foundry | 特定RunのdraftからIssue作成と`agent:ready`付与 | Codex write、merge、Fleet ACTIVE付与 | Issue Ready decision log、Runのissue_ready_gate/external_identities、GitHub Issue | run/work item/proposal/repository照合。置換済みmessage拒否。同じdecisionはreplayed、ready/reject/duplicateの競合は拒否 |
| Write / kit | analyzed Issueの承認済み実装attemptと後続verification/PR | mainへの直接push、merge、scope/policy拡張 | action interaction、GitHub label/audit comment、dispatch request、write claim | token digestとtrusted sender、analyzed claimとlabelを再確認。consumed再送で新dispatchを作らない |
| Blocked Recovery / kit | human-recovery blocked（最低限`no-changes-produced`）のTelegram再分析または停止 | Codex自動再実行、consumed Write Approval再利用、Issueの勝手なclose、別failureへのdecision適用 | blocked notification delivery、recovery interaction、superseded write claim archiveまたはstop.json、GitHub audit comment | repository / Issue / failedClaimRunId / reasonCode / baseCommitSha / approvalContextDigest。重複callbackはreplay、staleは拒否 |
| Merge / kit | 特定PRのreviewed HEADをmergeする試行 | 別PR/別HEAD、後続taskへの承認流用 | interactionのhumanApprovedAt/reviewedHeadSha、merge transaction状態、GitHub merge、write claim | same HEADの未完了試行は再開可能。HEAD変更は旧approvalをsupersedeし再承認。完了再送はalready-completed |

Write/Mergeの`telegramMessageReference`は通知更新・相関用に保存されるが、現行`ak:` callbackは受信message IDを照合しない。Product/Issue ReadyもPython関数単体ではmissing sender/messageを一律必須拒否にはしていない。live ingressのsender allowlist、保存context、tokenを合わせた境界であり、「全gateで必須のsender+message bindingが完成済み」とは記述しない。

またWriteの`approvalContextDigest`比較は値が存在する場合の条件付き検査である。`deriveTelegramNotificationEvent`の通常approval-needed eventはこの値を渡さないため、全Write buttonがIssue本文/base SHA digestに拘束されるとは保証しない。resume/handoff側には別のdigest検査がある。

根拠: [action bridge](../scripts/telegram-actions/bridge.mjs)の`validateApprovalLike`/`processTelegramActionCallback`、[event derivation](../scripts/telegram-notify/derive.mjs)、[ingress](../scripts/telegram-response/openclaw-inbound.mjs)、[IF ingress][if-ingress]。

## 6. State Machines

### Production V1 Run

実際のstate名を使う。拒否・矛盾により`BLOCKED`となる分岐は主要箇所を図示した。`COMPLETE`と`BLOCKED`はterminal。

```mermaid
stateDiagram-v2
    [*] --> INITIALIZED
    INITIALIZED --> PRODUCT_WORK_READY
    PRODUCT_WORK_READY --> WAITING_PRODUCT_DECISION
    WAITING_PRODUCT_DECISION --> PRODUCT_SELECTED: selected
    WAITING_PRODUCT_DECISION --> BLOCKED: rejected
    PRODUCT_SELECTED --> WAITING_PRODUCT_DEFINITION: new project / missing definition
    WAITING_PRODUCT_DEFINITION --> HANDOFF_READY: provided
    PRODUCT_SELECTED --> HANDOFF_READY: definition available
    HANDOFF_READY --> WAITING_REPOSITORY_APPROVAL: new project
    WAITING_REPOSITORY_APPROVAL --> BOOTSTRAP_READY: approved
    WAITING_REPOSITORY_APPROVAL --> BLOCKED: rejected
    BOOTSTRAP_READY --> REPOSITORY_CREATED
    REPOSITORY_CREATED --> WAITING_FLEET_ACTIVE
    HANDOFF_READY --> WAITING_FLEET_ACTIVE: existing project
    WAITING_FLEET_ACTIVE --> FLEET_ACTIVE: ACTIVE observed
    FLEET_ACTIVE --> ISSUE_DRAFT_READY
    ISSUE_DRAFT_READY --> WAITING_AGENT_READY_CONFIRMATION
    WAITING_AGENT_READY_CONFIRMATION --> AGENT_READY: approved
    WAITING_AGENT_READY_CONFIRMATION --> BLOCKED: rejected / duplicate
    AGENT_READY --> IMPLEMENTATION_RUNNING
    IMPLEMENTATION_RUNNING --> PR_READY: OPEN or MERGED PR observed
    PR_READY --> WAITING_FINAL_MERGE
    WAITING_FINAL_MERGE --> MERGED: exact MERGED observation
    WAITING_FINAL_MERGE --> BLOCKED: rejected
    MERGED --> AGENT_DONE: agent_done observed
    AGENT_DONE --> FEEDBACK_INGESTED: local replay
    FEEDBACK_INGESTED --> COMPLETE
    COMPLETE --> [*]
    BLOCKED --> [*]
```

`IMPLEMENTATION_RUNNING`は`AGENT_READY`直後に遷移する上位の待機stateであり、Codex PIDの生存を意味しない。`MERGED`への観測にはout-of-band GitHub mergeも含む。その場合、存在しないTelegram承認を捏造せず`external_recovery.final_merge`へ区別して記録する。

### kit execution

GitHub labels、read claim、write claim、dispatch、interactionは別state machineである。read claimの通常経路は`claimed → running → analyzed`、失敗時は`blocked`/`failed`。write claimは以下。

```mermaid
stateDiagram-v2
    [*] --> approved
    approved --> implementing
    implementing --> implementing: allowed resume
    implementing --> implemented
    implemented --> implemented: checkpoint / repair
    implemented --> committed
    committed --> pushed
    pushed --> pr_open
    state "pr-open" as pr_open
    pr_open --> merged
    approved --> blocked
    implementing --> blocked
    implemented --> blocked
    approved --> failed
    implementing --> failed
    implemented --> failed
    committed --> failed
    pushed --> failed
    merged --> [*]
```

`superseded`もwrite claimの定義済みterminal stateで、trusted recoveryが旧attemptをarchiveするときに使う。通常のtransition tableの自動遷移ではない。attempt classifierは`NEW_WRITE`、`RESUMABLE_PRE_IMPLEMENTATION`、`RUNNING`、`BLOCKED_ACTIVE_LOCK`、`BLOCKED_INTEGRITY`、`RECOVERY_REQUIRED`、`IMPLEMENTED_PENDING_COMMIT`、`COMMITTED`、`PR_OPEN`、`TERMINAL_SUCCESS`を返す。

continuous loopのstateは`IDLE`、`PREPARING_NEXT_RUN`、`WAITING_PRODUCT_DECISION`、`ACTIVE_RUN`、`COOLDOWN`、`BLOCKED`。同一state directoryで非terminal Runが複数あると`BLOCKED`になる。

根拠: [IF runner][if-runner]、[IF loop][if-loop]、[claim constants](../scripts/write-runner/constants.mjs)、[attempt evaluator](../scripts/write-attempt/state.mjs)。

## 7. GitHub Lifecycle

定義される`agent:*`は次の9種類。古いコメントの「eight」ではなく定数配列を正とする。managed Issueは原則として既知state labelをちょうど1つ持ち、未知または複数の`agent:*`は通常の選択・検証で拒否される。

| Label | 意味 | 主な更新owner |
| --- | --- | --- |
| `agent:ready` | read-only analysis queueへの投入 | idea-foundryの承認済みIssue Ready / 明示handoff |
| `agent:running` | read-only runnerの実行中lifecycle | issue scanner |
| `agent:analyzed` | analysis終了、Write承認待ち | issue scanner。trusted write recoveryもここへ戻す |
| `agent:write-approved` | 人間がwriteを許可 | Telegram action handler |
| `agent:implementing` | managed write attempt | write runner |
| `agent:pr-open` | claimに対応するPRが存在 | publish runner |
| `agent:done` | 実装PRのmerge後terminal | merge/finalization handler |
| `agent:blocked` | policy、環境、拒否等で進行不可 | scanner / write pipeline / decline / trusted reconciliation |
| `agent:failed` | 実行失敗またはbounded recovery枯渇 | scanner / write runner等 |

PR本文は`Related to #<issue>`を使い、自動close keywordではない。`agent:done`後もIssueを監査用にopenに保つ。実例として調査時の[BookShelf Issue #47](https://github.com/kyamada1928/BookShelf/issues/47)はopenかつ`agent:done`で、対応する[PR #48](https://github.com/kyamada1928/BookShelf/pull/48)はMERGEDだった。

新規PRは固定branch/base/SHAを照合したdraftとして作る。Merge承認後のhandlerがdraftを解除しmergeする。GitHub上の全repoにbranch protectionが設定済みかどうかまでは本調査の保証に含めない。

根拠: [label validator](../scripts/agent-state-validator.mjs)、[publish](../scripts/publish-runner/publish.mjs)、[merge bridge](../scripts/telegram-actions/bridge.mjs)。

## 8. Codex Execution Model

| 項目 | Current Behavior |
| --- | --- |
| Authentication | ADRはChatGPT account loginを採用。調査時の`codex login status`も`Logged in using ChatGPT`。credential内容は読まず、記載しない |
| API dependency | Production V1 runnerは`codex` subprocessを呼ぶ。OpenAI API client/keyは必須ではない。旧API方式はrepoに残る。runnerが全環境からAPI keyを除去したり認証方式を強制するわけではない |
| Read-only | `codex exec -c approval_policy="never" --sandbox read-only -`。promptはstdin、`shell: false` |
| Write | `codex exec -c approval_policy="never" --sandbox workspace-write -`。30分timeout、出力はdrainし保持量64 KiBに制限 |
| Approval mode | CLI内の対話承認は`never`。人間のgateはCLI起動前後のtrusted wrapperにある |
| Isolation | allowlisted canonical repoからmanaged detached worktree。analysis後は安全にcleanup、write後はcommit/publish/recovery用に保持 |
| Branch | `agent/issue-<number>-implementation`。claimのbase SHA/diff digest/branch/commitとworktreeを照合 |
| Safety | protected paths、symlink escape、submodule、secret-like files、diff budgetを検査 |
| Verification | `.agent-kit.yml`の構造化`verificationCommands[].argv`。自由記述`commands.*`やIssue文中のshellはこのrunnerでは実行しない |
| Environment | managed Python venv等をtrusted configから準備。生成環境の除外は専用path検証を通す |
| Commit / publish | write、local commit、remote publishはそれぞれkill switchが必要。trusted runnerが検証後にcommit、固定branch push、draft PR作成を行う |
| Quality Gate | 新規実装の通常経路では対象managed worktreeとexpected commitを結び、Doctor、verification、設定されたisolated parityを評価。`FAIL`はその呼出しを停止、`WARN`は理由を残して進行可能。post-commit継続は16節参照 |

hard-coded diff budgetは変更20 files、追加1000 lines、削除1000 lines、1 file 1 MiB。project configの`limits.maxRepairAttempts: 3`と、Production write pipelineの`MAX_REPAIR_ATTEMPTS = 2`を混同しない。さらに現在のpipelineは`stopAfterRepairVerificationFailure: true`を渡すので、repair後の再検証失敗で停止する。常に2回repairされるわけではない。

BookShelfの現行verificationはSimulator向け`xcodebuild ... CODE_SIGNING_ALLOWED=NO build`。configの`hasTestTargets: false`も確認したため、「自動テスト一式が実行される」とは書かない。idea-foundryは`./verify.sh`とmanaged venvを使う。

根拠: [read constants](../scripts/codex-runner/constants.mjs)、[write constants](../scripts/write-runner/constants.mjs)、[verification](../scripts/commit-runner/verification.mjs)、[Quality Gate](../scripts/quality-gate/run.mjs)、[repair](../scripts/write-pipeline/repair.mjs)、[BookShelf config][bookshelf-config]。

## 9. Telegram Interface

| Gate / UI | Callback | 永続化と有効性 |
| --- | --- | --- |
| Product: Approve / Reject | `m8:v1:approve:<decision_id>` / `m8:v1:reject:<decision_id>`。`pv1:product:*` aliasもparse可能 | M8 logとnotification ledgerから対象contextを解決。単なる「最新通知」へ流さない |
| Issue Ready: Create Issue + Ready / Reject / Duplicate | `pv1:issue:ready:<run_id>` / `reject` / `duplicate` | run別contextとIssue Ready log。壊れたbutton deliveryのreplacementを記録し旧messageをsupersede |
| Write: 承認して実行 / 今回は見送る / 補足を送る | actionごとに`ak:<random-token>` | digest保存されたinteractionに許可actionを保持。補足は5分のanswer session |
| Merge: PRを確認 / レビュー済み・マージ | URL / `ak:<random-token>` | repo、Issue、PR、reviewed HEADを保存。完了後message更新とbutton除去を試みる |

pluginは`ak`、`m8`、`pv1`のinteractive handlerを登録し、`before_dispatch`等でもcallback wrapperをclaimしてLLM会話への誤配送を防ぐ。ackは受付/処理状態の表示であり、GitHub mutationの完了証拠ではない。

Write/Mergeの新規interactionはデフォルト`expiresAt: null`で、時間だけでは失効しない。明示TTLを持つ過去のpending interactionには期限検査が残る。Product/Issue Readyにも通常の時刻TTLはなく、decision、message replacement、scope、lifecycleで有効性を判断する。答えるためのanswer sessionだけは5分。

kitの通知dedupe keyはrepo/Issue/event/run/PR/HEADで構成する。`delivered.json`があれば通常再送を抑止し、失敗は`last-failure.json`へ記録する。IF ledgerはgate/run/decision/message/contextを保存する対応表であり、appendそのものに一意制約はない。実際の再送制御はRun/loopのsend stateとdecision logと組み合わせる。

Productに限り、既知の通知へのreplyで本文が正確に`承認`または`却下`の場合のemergency text fallbackが残る。これは`clean_run_eligible: false`のprovenanceで記録され、Issue Ready/Write/Mergeの代わりにはならない。kitの通常text reply/answerはIssue commentへの補足で、write承認やmerge承認ではない。

停止buttonのcard builderとcheckpoint cancellationは存在する。ただし通常event derivationは`approval-needed`/`pr-open`/`blocked`/`failed`の4種類であり、すべてのrunning workerに停止buttonが自動通知される保証はない。

根拠: [plugin](../integrations/openclaw/plugins/agent-kit-telegram-response/index.js)、[cards](../scripts/telegram-actions/cards.mjs)、[delivery](../scripts/telegram-notify/delivery.mjs)、[IF ingress][if-ingress]、[IF ledger][if-ledger]。bindingの限界は5節参照。

## 10. Recovery / Self-Healing

Recoveryは承認の追加ではなく、保存済み事実と外部観測を一致させる処理である。「関数がある」「trusted手動入口がある」「定期scanから呼ばれる」を区別する。

```mermaid
flowchart TD
    T[Restart / scan / callback replay] --> O[Observe durable state and exact external identity]
    O --> C{Consistent evidence?}
    C -->|no| B[Fail closed / retain evidence]
    C -->|yes| E{External action already completed?}
    E -->|yes| F[Reconcile and finalize]
    E -->|no| A{Existing authority still valid?}
    A -->|same scope and HEAD| R[Bounded resume or retry]
    A -->|HEAD changed| N[Supersede / replacement approval]
    A -->|missing or ambiguous| B
    R --> V[Verify and persist]
    F --> V
    N --> H[Human decision]
    H --> O
    V --> T
```

| Failure | Detection | Durable Evidence | Automatic Recovery | Human Escalation | Fail-Closed Condition |
| --- | --- | --- | --- | --- | --- |
| supervisor restart / stale Run | Run再読込、exact decision/GitHub/kit観測 | transitions、external_identities、decision logs | 次gateまで`advance_run`。古いwaiting gateの説明/artifactも補正 | 矛盾の調査 | 複数active Run、identity競合、必要artifact欠落 |
| readyが既に消費され上位Runだけ古い | 後続label、linked PR、read claim、write/dispatch evidence | exact Issue、read/write claim | `agent_ready_decision`を既存lifecycleから再構成し先へ進む | 不明な対応関係を確認 | 対応Issue/PRが複数、別repo/Issue |
| PRが既にMERGED | exact PR API取得 | PR number、merge SHA、claim / interaction | processing/merge_blocked interactionはFleet tickでfinalization。supervisorもMERGEDを観測 | pending interactionしかない場合はcallback、またはtrusted recovery調査 | PR identityまたはmerge evidence不足 |
| Telegram承認外でGitHub merge | supervisorがexact PRのMERGEDを観測 | external_recovery、GitHub merge | Telegram承認を捏造せず進行。done観測は別途必要 | kit finalizationが未完なら調査 | MERGEDだけでagent_doneを推測しない |
| stale running claim / dead PID | claim一覧をready一覧と独立走査。dead PIDかつ15分以上 | claimed/running、startedAtまたはcreatedAt、recoveryAttemptCount | lock取得、再観測、同claimのowner再bind、read-only再開。後続labelなら再実行せずreconcile | 上限3回で`agent:failed`/通知 | live/不明PID、若いlease、write claim存在、scope不一致 |
| GitHub ready一覧取得失敗 | Fleetのlist失敗 | ローカルclaim一覧 | stale claimからexact Issue fetchを試す | exact fetchも失敗なら待機/調査 | 一覧失敗をIssue消失と見なさない |
| dead scanner dispatch lock | metadata、PID、15分判定 | `scanner.lock/metadata.json` | deadかつstaleだけ回収して再取得 | unreadable/不明ownerを確認 | live、若い、metadata不正、PID不明 |
| stale Codex execution lock / interrupted write | attempt evaluatorとglobal lock照合 | `codex-global.lock`、runId、executionStage、claim、worktree | 条件を満たすsame-attempt resumeとstage継続 | integrity違反はtrusted recoveryへ | active/他attempt、不明metadata、worktree/digest drift |
| 承認済dispatchの中断 | pending/processing requestとconsumed approvalの対応 | dispatch request、interaction、claim | Fleet consumerが新規または既存stageを継続。claim所有中は安易にconsumedにしない | `reconcile-approved-dispatch.mjs`は限定reasonでabandonするtrusted入口 | 複数request、承認不足、非ACTIVE repo、identity不一致 |
| verification失敗 | baselineと変更後結果を分離 | repair count、failed command、diff digest、checkpoint | eligibilityを満たす実装失敗に限定してrepair。安全検査後digest更新、再verify | repair後失敗/上限/環境問題 | policy failure、範囲逸脱、baseline失敗 |
| write attemptを再利用できない | trusted recovery eligibility | 旧claim/worktree、analysis | 自動一般修復ではない。専用CLIが旧attemptをsupersededとして保存しanalyzedへ戻し再承認を要求 | 新Write approval | 成功済commit/PR、active execution、対象外terminal failure |
| merge中にprocess消失 / API失敗 | `processing`のdead owner、`merge_blocked` | humanApprovedAt、reviewedHeadSha、mergeAttemptError | Fleet tick / callbackでsame HEADの再検査・再試行 | conflict/外部制約が続く場合 | 別HEAD、claim/context不一致、cancellation |
| PR conflict | mergeable=CONFLICTING / mergeStateStatus=DIRTY | merge transaction、updateBranchAttempted | GitHub update-branchをinteractionあたり1回試す | semantic conflictは人間判断 | 解消不可ならmerge_blocked。新PRを作らない |
| HEAD変更 / old Merge Approval | reviewedHeadShaとcurrent HEAD比較 | 旧interaction、replacementHeadSha | replacement送信成功後superseded。失敗なら後tickで送信retry | 新HEADの人間レビュー | 旧SHA承認で新SHAをmergeしない |
| 通知失敗 / callback replay | send state / delivered / decision log | ledger、interaction、same decision/run | IF pending送信を再試行。kitは同event再呼出しでdedupe。merge replacementもretry | gatewayや配送経路の復旧 | UI ackのみでmutation成功としない |
| duplicate candidate / stale pending decision | source lineage、completed Run/M9、decision照合 | consumed_decisions、implemented_exclusions、not_implemented_decisions | completed consumptionをbackfillし次候補から除外。duplicateは未実装terminalとして記録 | Issue Readyのduplicate判断 | Issue生成後のpre-implementation duplicate、証拠矛盾 |
| opportunity exhaustion | eligible候補なし | replenished catalog、source identity、fingerprint、ID assignment | 明示gapから補充。新completeごとにcandidate cycle budgetをreset | source追加やscope判断 | source不足/全除外ならBLOCKED、同cycleの3候補上限ならCOOLDOWN |

`recoverMergedPullRequestFinalization`はexact repo/Issue/PR/claim/merge evidenceを要求する実装済みlibrary入口だが、Fleetの全PR走査には接続されていない。Fleetが周期実行するのは`recoverIncompleteMergeApprovals`で、対象は`processing`/`merge_blocked`。前者はIssue openと特定label/claim組合せも要求し、すべての中途半端なterminal組合せを修復するわけではない。

merge recoveryの再試行総数にはread-only recoveryの「3回」のような共通上限はない。1回のupdate-branch制限と周期再試行を、無期限障害時のcircuit breakerと同一視しない。

根拠: [stale running](../scripts/issue-scanner/stale-running.mjs)、[scanner run](../scripts/issue-scanner/run.mjs)、[dispatch lock](../scripts/issue-scanner/dispatch-lock.mjs)、[consumer](../scripts/dispatch-consumer/consumer.mjs)、[merge recovery](../scripts/telegram-actions/bridge.mjs)、[trusted recovery](../scripts/write-recovery/recover.mjs)、[IF loop][if-loop]。回帰契約は[stale recovery tests](../tests/stale-running-claim-recovery.test.ts)、[merge recovery tests](../tests/merge-approval-recovery.test.ts)、[IF supervisor tests][if-tests]。

## 11. Exactly-Once / Idempotency

外部APIと複数ローカルJSONの間にatomic transactionはない。採用しているのは、繰り返しtriggerを前提にidentity、永続checkpoint、再観測で重複効果を抑える設計である。

| 対象 | 重複抑制の仕組み | 残る限界 |
| --- | --- | --- |
| Issue | RunのIssue番号、work item/proposal/repoによる既存Issue照合、ready labelの既適用判定 | create成功から番号保存までのcrashとsearch反映遅延はtransaction外 |
| PR | 固定branch、open PR事前確認、1件のdraft/base/head/SHA検証、claimのPR番号 | GitHub成功とclaim更新の間は再観測が必要。単なるretryが常に完了へ収束するとは限らない |
| Notification | kit event hashとdelivered record、IF pending/send stateとledger | send成功からreceipt保存前のcrashで重複送信があり得る。ledger自体はappend list |
| Run / candidate | active Run数制限、pending保存、採番、completed consumption、source lineage除外 | 複数process間のDB一意制約はない。単一supervisor運用に依存 |
| Approval | decision logのcanonical比較、token digest、consumed/replaced/superseded、audit marker | Writeのlabel/comment/dispatch/consumedは非atomic。途中processingの一般修復は未完 |
| Merge | exact PR、reviewed SHAをGitHub merge APIにも指定、MERGED再観測、consumedはfinalization後 | terminal途中失敗、同時callback、API取得失敗などの全組合せに分散exactly-onceはない |

## 12. Security / Authority Boundaries

- main直接pushをrunnerのpublish経路に持たず、固定implementation branchを使用する。これはbotの経路制約であり、GitHub管理者の手動操作をOSレベルで禁止するものではない。
- Fleet `ACTIVE`とrepo map/realpath allowlistの両方が必要。auto-onboardingはtrusted Doctor、verification/parity等の検査を通して認可情報を導出する。handoff metadataやcallback本文は認可設定ではない。
- Issue/PRの番号、repository、branch、claimを照合する。supervisorは番号が保存された後はexact API endpointを使う。番号未確定時のPR discoveryには`#<issue>`文字列検索が残り、厳密な構造化relation検証と同一ではない。
- Merge承認はreviewed HEADに固定し、GitHub merge APIへ`sha`を渡す。HEAD変更後には新しい判断が必要。
- OpenClawはsender allowlistと専用bridgeを使う。`agent-kit-openclaw-run`はrepo-key/Issue/dry-runのみをparseし、`issue-readonly-isolated`に固定する。writeは別のapproved dispatch経路。
- hard-coded protected pathsには`.git/**`、`.github/workflows/**`、`.env*`、鍵/secret/token/auth相当、`AGENTS.md`、`.agent-kit.yml`が含まれる。projectのprotectedPathsは追加であり解除できない。
- unknown label、identity不一致、digest drift、unsafe worktreeは停止・証拠保持とする。ただし「どの異常もfail closed」は現行実装全体には成立しない。5節のconditional binding、16節のchecks取得例外等を含めて理解する。

Fleetのmerge recovery呼出しはstate rootのinteractionを対象にし、通常Issue dispatchと同じACTIVE再認可をそこで実行しない。approved interactionの保存後にFleetから外れたrepoへの扱いは、将来の再認可強化対象である。

## 13. Persistent State

`<stateRoot>`は`AGENT_KIT_STATE_ROOT`。Production V1の`<stateDir>`はデフォルト`docs`だが、配下のJSONはruntimeであり通常の設計書と性質が異なる。

| State | 主な場所 | 正本である対象 / Owner |
| --- | --- | --- |
| GitHub Issue / labels / PR / commit / comments | GitHub | 外部lifecycle、コード成果、実merge事実 |
| Fleet Registry | `~/.config/koki-agent-kit/fleet-registry.json` | 管理対象identity、DISCOVERED/ONBOARDING/ACTIVE/BLOCKED/DISABLED。kit |
| Fleet scanner config / repo map | owner管理のconfig、`AGENT_KIT_OPENCLAW_REPO_MAP_FILE` | 実行許可path、state/worktree root、global kill switches |
| read claims | `<stateRoot>/claims/<owner>--<repo>/issue-<n>/claim.json` | read-only実行owner、outcome、recovery count |
| write claims | `<stateRoot>/write-claims/<owner>--<repo>/issue-<n>/claim.json` | attempt state、base/commit/diff、PR、repair/finalization |
| Locks | `<stateRoot>/locks/scanner.lock`、`codex-global.lock` | 排他owner。永続的な承認ではない |
| Dispatch / cancellation | `<stateRoot>/dispatch-requests/`、`cancellation-requests/` | 承認後の未完了要求、停止要求 |
| Action / response interactions | `<stateRoot>/notifications/actions/`、`responses/` | token→scope、reply対応、承認/消費/置換状態 |
| Notification delivery | `<stateRoot>/notifications/<owner>--<repo>/...` | eventの送信結果。GitHub完了の証拠ではない |
| Managed worktrees / logs | configured worktree root、state logs | 再開用diffと実行証拠。unknown/dirtyを勝手に削除しない |
| Production V1 Run | `<stateDir>/production-v1-run-*-state.json` | run identity、transition、human_decisions、external_identities、feedback |
| M8 / Issue Ready decisions | `m8-telegram-product-decisions-log.json`、`production-v1-issue-ready-decisions-log.json` | 各gateの決定。GitHubだけでは代替できない |
| IF notification ledger / contexts | `production-v1-telegram-notification-ledger.json`、run別pending context | 通知から正しいgate/run/decisionを解決する証拠 |
| continuous loop / replenishment | `production-v1-continuous-loop-state.json`、`production-v1-replenished-source-opportunities.json` | pending、completed consumption、候補budget、stable source ID |
| M9 | `m9-normalized-outcomes.json`、`m9-portfolio-knowledge.json`、learning context | source-backed派生学習。承認や実行権限を生成しない |

atomic renameは個々のJSON書込の途中破損を減らす。複数ファイル全体のcommitや、全writer間のserializable transactionを提供するものではない。GitHub、owner config、local runtime evidenceの三者を保全する必要がある。

## 14. Process / Scheduling Model

| Process | Trigger / Interval | Responsibility | Statefulness |
| --- | --- | --- | --- |
| idea-foundry supervisor | tracked plistはRunAtLoad=true、KeepAlive=false。内部loopは処理後60秒sleep | active Run観測、Issue Ready、continuous loop | PID fileはsingleton補助、進行はRun/loop JSON |
| Fleet scanner | StartInterval=300秒、RunAtLoad=false、KeepAlive=false | auto-onboarding、merge recovery、approved dispatch consumer、stale/ready Issue選択 | one-shot。registry/claimsへ永続化 |
| legacy BookShelf scanner | StartInterval=300秒、read-only periodic scanner | 旧単一repo入口。Fleet cutoverの対象 | one-shot、同じclaim/lock境界 |
| OpenClaw gateway | 調査時local plistはRunAtLoad=true、KeepAlive=true | Telegram transport / callback routing | gateway process + durable plugin config。approvalはkit/IFに保存 |
| Codex worker | trusted runnerによるon-demand起動 | bounded analysis/write/repair | processの死をclaimから識別 |

Fleetはapproved dispatchを先に消費し、consumedならそのtickを返す。その後のIssue候補ではstale-runningをreadyより優先し、時刻、repo identity、Issue番号で決定的に選択する。少なくともこの入口は1tickに1つの実行対象を選ぶ。公平性、portfolio価値最適化、全repoの並列実行を保証するschedulerではない。

調査時snapshotではsupervisorとgatewayがrunning、Fleetは待機かつlast exit 0だった。legacy BookShelf scannerもlaunchctlに登録され待機し、last exit 5だった。従って「legacyは既に完全撤去済み」とは書かない。待機中のone-shot processが`not running`であること自体は異常ではない。

調査した既定Fleet configでは`workspaceWriteEnabled`/`remotePublishEnabled`はtrue、`localCommitEnabled`は未設定だった。このconfigを現行loaderに渡すとlocal commitはfalseになる。過去PRの成功は次runの設定充足を保証しない。別configの可能性を含め、実際のLaunchAgentが参照するconfigと3つのswitchの整合確認が必要であり、本作業では設定変更していない。

根拠: [Fleet entry](../scripts/fleet-scanner.mjs)、[Fleet config](../scripts/fleet-scanner/config.mjs)、[Fleet plist](../scripts/fleet-scanner/plist.mjs)、[IF supervisor plist][if-plist]、[IF supervisor][if-supervisor]。

## 15. Operational Runbook

### 通常運用

1. TelegramのProduct通知で候補の価値とscopeを判断する。
2. Issue Ready通知で実装要求を確認し、ready/reject/duplicateを選ぶ。
3. analysis後のWrite通知からIssueを確認して実装を承認する。
4. PRと検証内容を確認し、Merge buttonで表示対象のHEADを承認する。HEAD変更で再通知されたら再レビューする。
5. 以後はdone、Run、feedback、次候補への進行を観測する。人間が毎回resume commandを打つことは通常経路に含めない。

### 停滞時のread-only確認

最初にrepo、run、Issue、PR、last reasonCodeを特定する。IFは`production_v1_supervisor.py status`、kitはclaim/interaction/dispatchの必要なfieldとexact GitHub Issue/PRを確認する。`launchctl print`のprocess状態と周期実行のexitを区別し、長いログや秘密値を一括出力しない。

dead running claimは15分leaseと次Fleet tick、same-HEAD mergeの未完了は次tickの再観測を確認する。上限到達、conflict、binding不足、配送障害ではreasonに基づいてtrusted recovery入口または修正PRを選ぶ。専用recovery CLIも通常操作ではなく、scope/owner/evidenceを確認した運用操作である。

### 禁止する運用上の近道

- runtime JSONを手編集して承認済み/完了に見せる。
- lifecycle labelを手動で巻き戻して再実行を誘導する。
- managed attemptを外れたmanual Codexで同じworktreeを修正する。
- 「最新PR」「最後の通知」から対応を推測してmerge/finalizeする。
- live/不明ownerのlockやdirty worktreeを削除する。
- main直接push、任意shell allowlist拡張、API課金への自動切替。

本repoのPR gateは`npm run verify`であり、lint → typecheck → tests → build → smoke → `git diff --check`を実行する。失敗したままcommit/push/PRを進めない。3OS Actionsは手動`workflow_dispatch`のみ。Billing増額、有料capacity追加、専用macOS runner user、self-hosted Actions runner導入は行わない。

## 16. Current Known Limitations

以下はFutureの実装済み扱いを防ぐためのcurrent limitationである。

| 領域 | 現行の限界 / 影響 |
| --- | --- |
| Conflict / new HEAD verification | update-branchはあるがsemantic解消はない。replacement eventは以前のverification/Quality Gate結果を引き継ぎ、新HEADのローカルverifyをこの経路では実行しない。再承認と再検証は別問題 |
| Post-commit verification | `CONTINUE_POST_COMMIT`のpipeline分岐はpublishへ直接進み、Quality Gateを再実行せず、その成功checkpointもここでは要求しない。通常経路のgate成功を全再開経路の保証へ一般化できない |
| Merge checks | default clientの`gh pr checks`取得例外は`PASS`へfallbackする。GitHub required checksだけを厳密に抽出する実装でもない。branch protectionの有無を別途確認する必要がある |
| Approval identity | `ak:`の受信message ID検査なし。IFのmessage/sender検査とWrite digest検査は条件付き。全gateで完全なidentity bindingとは言えない |
| Interrupted Write approval | label/comment/dispatch/consumedは非atomic。processing状態を一般に再開するmerge相当のWrite callback recoveryはない |
| Finalization | Fleetは未完了merge interactionを回復するが、全pr-open claimやpending interactionの網羅的reconcileはしない。独立library入口も全partial terminal stateを扱わない |
| Merge audit provenance | IF supervisorはout-of-band mergeを区別するが、kitの`finalizeMerged`は独立recovery入口からでもTelegram reviewを示す固定audit commentを記録する。そのコメント単独はTelegram承認の証拠にできず、元interaction/decisionを確認する必要がある |
| M9 freshness | `_feedback_summary`はRunのCOMPLETE保存前にdisk上のCOMPLETE Runをreplayする。新たに完了する当該Runがその呼出しでM9に含まれる保証はない。後のreplayまで遅れ得る。stale pending reconciliationはM9不足なら停止する |
| Scheduler/runtime | supervisorのtracked plistはKeepAlive=falseで、loopの全例外を継続可能にする外側catchもない。gatewayのKeepAliveはあってもTelegram疎通の能動health check/自動修復ではない |
| Lease/concurrency | PIDと開始時刻によるlocal lease。heartbeat/fencing tokenやmulti-hostの排他DBはない。mergeの周期retry総数も未制限 |
| Notifications | at-least-once相当の再送窓がある。kitの全送信失敗を拾う統一outbox daemonはない。ack/message editはbest-effort |
| Multi-product | Fleetは複数repoを扱うが、continuous candidate generation/M9 contextはBookShelf専用。source alias等に歴史的な固定補正が残る |
| Stop / portability | write pipelineのcancellation pathはBookShelfを特例化し、それ以外をrepoKeyで組み立てる。producerのowner--repo形式と一般に一致する保証がない |
| Observability | safe result、JSONL、reasonCode、touchpointsはあるが統一event timeline、SLO、stuck alert、運用digestはない |
| Runtime drift | legacy scanner登録が残り、既定configにはlocal commit switch欠落が見られた。main一致だけで動作中processの読込version/起動設定まで保証しない |
| Verification coverage | BookShelfはbuild中心。mergeやM9 technical completionはUI/業務受入、本番deploy、実利用価値を保証しない |

これらを踏まえた評価は、**L4の回復機構を部分的に備えたL3、L5の学習loopも限定的に実装**とする。成熟度の定義と優先対応は[Architecture](loop-engineering-architecture.md)と[Roadmap](loop-engineering-roadmap.md)に記載する。

[if-runner]: https://github.com/kyamada1928/idea-foundry/blob/70eff176e092fde819eeff739a1bc774f47895d1/scripts/production_v1_runner.py
[if-supervisor]: https://github.com/kyamada1928/idea-foundry/blob/70eff176e092fde819eeff739a1bc774f47895d1/scripts/production_v1_supervisor.py
[if-ready]: https://github.com/kyamada1928/idea-foundry/blob/70eff176e092fde819eeff739a1bc774f47895d1/scripts/production_v1_issue_ready.py
[if-ingress]: https://github.com/kyamada1928/idea-foundry/blob/70eff176e092fde819eeff739a1bc774f47895d1/scripts/m8_callback_ingress.py
[if-ledger]: https://github.com/kyamada1928/idea-foundry/blob/70eff176e092fde819eeff739a1bc774f47895d1/scripts/production_v1_telegram_ledger.py
[if-loop]: https://github.com/kyamada1928/idea-foundry/blob/70eff176e092fde819eeff739a1bc774f47895d1/scripts/production_v1_continuous_loop.py
[if-replenish]: https://github.com/kyamada1928/idea-foundry/blob/70eff176e092fde819eeff739a1bc774f47895d1/scripts/opportunity_replenishment.py
[if-feedback]: https://github.com/kyamada1928/idea-foundry/blob/70eff176e092fde819eeff739a1bc774f47895d1/scripts/portfolio_feedback.py
[if-architecture]: https://github.com/kyamada1928/idea-foundry/blob/70eff176e092fde819eeff739a1bc774f47895d1/docs/ARCHITECTURE.md
[if-operations]: https://github.com/kyamada1928/idea-foundry/blob/70eff176e092fde819eeff739a1bc774f47895d1/docs/OPERATIONS.md
[if-plist]: https://github.com/kyamada1928/idea-foundry/blob/70eff176e092fde819eeff739a1bc774f47895d1/ops/launchagents/com.koki.idea-foundry.production-v1-supervisor.plist
[if-tests]: https://github.com/kyamada1928/idea-foundry/blob/70eff176e092fde819eeff739a1bc774f47895d1/tests/test_production_v1_supervisor.py
[if-bootstrap]: https://github.com/kyamada1928/idea-foundry/blob/70eff176e092fde819eeff739a1bc774f47895d1/scripts/project_bootstrapper.py
[bookshelf-config]: https://github.com/kyamada1928/BookShelf/blob/080f54ef84233bfbc8d357d753f39be7139aca69/.agent-kit.yml
