# Loop Engineering Roadmap

文書区分: **FUTURE PROPOSALS / FUTURE VISION**。調査日: 2026-09-13。

1節と各節の「Current」は[Production V1仕様書](production-v1-system-spec.md)に基づく観測である。それ以外は未実装の提案であり、本作業ではコード・runtime・権限を変更していない。maturity levelsは[Architecture](loop-engineering-architecture.md)の提案モデルを使う。暦日ベースの納期ではなく、観測とacceptance evidenceに基づいて進める。

## 1. Current Maturity Assessment

全体評価は**L3 Stateful Autonomous Loop、L4部分実装、L5要素あり**。Production V1の完成を、あらゆる障害と用途への対応完了とは解釈しない。

| 観点 | Current Evidence | 評価 |
| --- | --- | --- |
| Durable execution | Run/claims/dispatch、4 gates、stage continuation、local verification | L3の中心機構がある |
| Recovery | dead PID+15分lease、最大3回のread recovery、same HEAD merge再試行、replacement | L4の実用的な一部 |
| Runtime reliability | gateway KeepAliveは観測済み。supervisor tracked plistはKeepAlive=false、legacy scanner登録あり | L4全体を満たさない |
| Authority completeness | Merge SHA固定はあるが、ak message binding、optional Write digest、checks失敗fallback、merge recoveryのFleet再認可が未整備 | L4認定前の優先課題 |
| Learning | M9、selected_completed、除外、source-backed replenishment | L5要素。ただしM9 freshnessとBookShelf固有処理に限界 |
| Portfolio / organization | Fleetは複数repo対応、candidate loopは単一BookShelf/単一active Run | L5全体とL6は未到達 |

評価はコード上の到達範囲によるもので、稼働率や介入率の未計測値を推定したものではない。まずfailure matrixを整備してL4を測定可能にする。

## 2. V1.1 Reliability

新機能を増やす前に、既存loopが停止・誤進行し得る境界を閉じる。最優先は次の3件。

| Priority | Future Change | 完了条件 |
| --- | --- | --- |
| 1 | Approval/verificationの結合強化 | 全4 gateの必要identityを必須化。Write本文/base digest、Mergeのcurrent Fleet認可、新HEADの再verification、post-commit継続のQuality Gate checkpointを確認。checks取得不能をunknown/blockとして扱い、旧証拠で進まない |
| 2 | ReconciliationとM9完了順序の強化 | Write承認の各副作用境界、partial finalization、pending merged PRを回復可能にする。当該Runのoutcomeを永続化してからfeedback完了・次候補へ進み、crash/replay testで確認 |
| 3 | Runtime健全性と設定整合 | 実際のLaunchAgent/configの3 kill switches、legacy重複起動、supervisor/gateway疎通を診断。許可済みrestartをboundedに行い、復旧不能を通知する |

Currentには既に`TERMINAL_POLICY_FAILURE`、`RETRYABLE_ENVIRONMENT_FAILURE`、`IMPLEMENTATION_VERIFICATION_FAILURE`がある。V1.1でfailure taxonomyをゼロから作る必要はない。これをcallback、GitHub通信、delivery、lease、feedbackにも拡張し、retry可否とownerを統一する。

| 続く改善候補 | Currentとの差分 | 導入判断 |
| --- | --- | --- |
| Lease / heartbeat | 現行はPIDと開始時刻。worker generation、heartbeat、fencingを追加 | PID再利用、長期処理、並列化で問題が観測された順に |
| Scanner consolidation | Fleet/legacy/consumerの役割を整理し、登録・config driftを検出 | 同じstateへの重複起動をまず解消。単純なファイル統合を目的にしない |
| Reconciliation hardening | 全partial mutation checkpointにreceiptと再観測を追加 | 実故障頻度とimpactの高い境界から |
| Semantic conflict handling | currentのdetect+1回update-branchを超える | 新HEAD verifyと再承認の基盤を先に完成 |
| Backoff / circuit breaker | 同じmerge障害を毎tick試し続けない | retry数・外部失敗率を測って閾値を設定 |

## 3. Observability

Currentはsafe result、reasonCode、JSONL、touchpointsを持つが、横断timelineはない。Futureでは既存出力に追跡可能なevent envelopeを追加し、派生ビューを構築する。event log自体を新しい承認正本にはしない。

提案event fields:

```text
schema_version, event_id, occurred_at, observed_at
trace_id, run_id, work_item_id, repo_identity, issue_number, pr_number
decision_id, attempt_id, action, previous_state, next_state
artifact_sha, verification_ref, authority_ref
reason_code, failure_class, retry_count, duration_ms, recovery_result
```

actor/messageの識別情報はアクセス制御された参照に分離する。token、chat ID、raw prompt、環境変数、個人情報を集約logやTelegram digestへコピーしない。

| KPI | 定義 | 利用方法 |
| --- | --- | --- |
| Autonomous completion rate | 観測窓内の完了Runのうち、通常4 gates以外の人手を要しなかった件数 / 完了Run数 | gate操作と障害介入を区別。失敗/未完了件数も併記 |
| Mean autonomous completion time | Issue Ready実行からdoneまでの経過時間からhuman gate待ち時間を引いた平均 | p50/p95も表示し、実行と待機を分ける |
| Human intervention rate | 例外的な手動操作が必要だったRun数 / 開始Run数 | 通常承認クリックは除外 |
| Retry / recovery rate | retry発生attempt数 / 全attempt数、recovery発生Run数 / 全Run数 | retries増加を成功率改善と混同しない |
| Recovery success rate | 人間介入なしに収束したrecovery incident数 / recovery incident数 | 同一incidentのtick再試行を重複countしない |
| Stuck-loop age | 最後の意味あるprogressからの経過時間 | human waitingには別のreminder policyを適用 |
| Feedback freshness lag | technical completion確認から当該outcomeを次選択が読めるまでの時間 | M9書込だけでなくsource lineageの取込を確認 |
| Duplicate effect count | 同一intentから意図せず作られたIssue/PR/通知/Run数 | 通知の明示resendと不要duplicateを分ける |
| Approval reissue rate | HEAD/scope変更による再承認数 / Merge approval数 | branch寿命やconflict負担を評価 |

最初の観測窓でbaselineを測り、その後にSLOを設定する。実測していない「99.9%」等を目標達成値として置かない。stuck detectorはlease、worker生存、network障害、human待ちを分類し、Telegram operational digestではpending gate、停止理由、必要な判断だけをまとめる。

## 4. Conflict Resolution

Currentはconflict検出、`merge_blocked`保存、GitHub update-branchの1回試行まで。semanticな意図調整はない。以下の段階はFuture設計で、各段階でreviewed HEAD securityを維持する。

| Level | Action | Verify / Human Gate |
| --- | --- | --- |
| 1: Detect + Human Resolve | conflict fileと原因を特定して通知。人間が管理されたbranchで解消 | 新HEADを再verifyし、Merge approvalを再発行 |
| 2: Mechanical Resolution | lockfile再生成など、trusted ruleで結果が決まる限定caseを処理 | policy/diff検査、全required verify。曖昧なrename/deleteや業務logicは停止 |
| 3: Codex Semantic Resolution | 元Issue、両branchの意図、conflict範囲を隔離worktreeでCodexへ提示 | 追加のrecovery scope認可、bounded attempt、tests、必要ならreviewer。新HEADを人間が承認 |
| 4: Human on Ambiguous Intent | 機械的に検証可能なcaseは限定policy内で処理し、意図不明だけ人間へ | 現在のMerge gateは維持。conflict解消判断を減らすこととmerge承認省略は別提案 |

```mermaid
flowchart TD
    C[Conflict detected] --> S[Persist original HEAD and recovery scope]
    S --> A{Resolution policy allows action?}
    A -->|No| H[Human intent decision]
    A -->|Yes| R[Resolve in managed worktree]
    H --> R
    R --> V[Safety checks and fresh verification]
    V -->|Pass| N[Persist new HEAD and evidence]
    V -->|Fail| B[Bounded retry or escalation]
    N --> I[Invalidate old merge approval]
    I --> M[New human merge approval]
    M --> G[Merge exact approved HEAD]
```

「古いapprovalのSHAを書き換える」は禁止する。old/new interactionを別recordとして残し、verificationも新artifactへ結び直す。検証結果の単純な引継ぎはFutureの受入条件を満たさない。

## 5. Self-Healing Runtime

CurrentのLaunchAgent登録、PID file、stale lock recoveryを土台にする。processが生きていることと、Telegram/GitHubを処理できることを別のhealthとして扱う。

| Layer | Future Observation | Bounded Recovery / Stop |
| --- | --- | --- |
| Process supervision | supervisor/scanner/gatewayの起動version、起動config、exit、最終tick | 許可された固定serviceだけrestart。連続失敗はbreakerを開く |
| Gateway | transport疎通、callback処理遅延、delivery failure | 一時障害retry、必要時固定restart。token変更・allowlist拡張はしない |
| Scanner | tick heartbeat、queue age、同一repoの二重entry | legacy登録と競合を検出。cutoverをreview可能な変更で行う |
| Worker / lease | PIDだけでなくboot/process generation、attempt heartbeat | fencingで古いworkerの遅延書込を拒否してから再割当 |
| Dependencies | GitHub認証、Codex login状態、trusted executable、verification env | 既定の環境準備のみ。認証変更や任意package導入は自動拡張しない |
| Durable store | schema、permission、空き容量、復元可能性 | 証拠を保全し、破損を空stateとして黙って上書きしない |

restartをloopの成功指標にしない。再起動後に同じrunを継続し、duplicate effectがなく、未完了状態が収束したことを確認する。構成変更は既存OpenClaw専用bridge/allowlist境界を維持し、self-hosted GitHub Actions runnerを追加する計画ではない。

## 6. Multi-Repository / Multi-Product

CurrentのFleet Registryとrepo authorizationは再利用できる。一方、BookShelf専用candidate adapter、source alias、M9 path、single active Run、cancellation pathは一般化が必要である。

Futureは以下の順序で導入する。

1. repository identityとproduct identityを分離し、各productのsource adapterとlearning contextを設定から選ぶ。
2. state root内の全要求を共通のrepo identityでnamespace化し、stop/recovery/approvalまで同じ規約で照合する。
3. per-repo policyにverification契約、protected paths、risk、capacityを定義する。policy変更はwork itemの権限から独立させる。
4. Fleet選択にpriorityとagingを加え、1つのrepoのrecoveryが他repoを永久に飢餓状態へ置かないようにする。
5. concurrent writeはrepoごとのcapacityから段階的に許可する。shared credential、toolchain、worktree、GitHub rateの上限も持つ。
6. cross-repo dependencyを明示DAGとして保持し、依存先のverified artifactにbindingする。repo Aの承認をrepo Bに転用しない。

portfolioの優先度は価値、risk、実装effort、依存関係、運用costで評価する。現在の「stale優先/古いIssue優先」をbusiness価値最適化と呼び換えない。

## 7. Multi-Agent Evolution

agent数を増やすこと自体を目標にしない。まず単一executorの失敗分類と検証不足を測る。独立評価で欠陥を減らせる場合、または明確に並列化できる場合だけroleを分ける。

| Proposed Role | Input → Output | Authority |
| --- | --- | --- |
| Planner | Issue/acceptance/evidence → bounded implementation plan | read-only。scope変更は提案のみ |
| Implementer | approved scope + plan → diff | managed worktreeのみ |
| Reviewer | exact diff/SHA + requirements → findings | read-only。自身のapproveでhuman Mergeを置換しない |
| Verifier | exact artifact + trusted commands → evidence | trusted test environmentのみ。検証policy変更不可 |
| Recovery Agent | failure evidence + approved recovery scope → bounded repair proposal/diff | original authority以下。新HEADは再verify/再承認 |

各agent間で会話全体を権限として渡さず、versioned artifactとidentityを渡す。writerは同一worktreeに同時配置しない。比較評価には欠陥流出、verification passだけでなく人間review負担、latency、利用枠消費を含める。現行にこのrole分離が実装済みという意味ではない。

## 8. Learning Loop

Current M9は実装完了、product decision、not-selected等のlocal evidenceからknowledgeを再構成し、candidate除外へ使う。学習はモデル再訓練ではない。Futureではまず当該Runのoutcome freshnessを保証したうえで、下記のsignalを追加する。

| Signal | Future Evidence | 次選択への利用 |
| --- | --- | --- |
| Implementation outcome | exact commit/PR、acceptance/verification、done | 同じ改善の重複選択防止 |
| Rejection | typed reason、decision scope、再検討条件 | 永久除外と一時保留を区別 |
| Duplicate / stale | source lineage、既実装identity、未実装terminal | 成功件数に加えず候補品質へ反映 |
| Failure | failure class、phase、環境/実装/要件の区別 | product価値が低いことと混同しない |
| Recovery cost | retry数、待ち時間、operator intervention | 同種作業のrisk/effort見積り |
| User value | 利用者評価、利用行動、明示目標 | merge数だけを最大化しない |
| Implementation effort | 実行時間、diff規模、review/repair burden | capacity計画と小さいscopeへの分割 |

outcomeの追記・改訂にはstable IDとsource hashを持たせ、情報不足はunknownのままにする。誤ったrejectionを学習し続けないよう訂正履歴を残す。学習結果は次の候補・推奨順位までで、approval、protected paths、sandbox、merge policyを変更しない。

## 9. Autonomous Software Organization

**FUTURE VISION**。現行は以下の組織モデルを実装していない。

```mermaid
flowchart LR
    PI[Product Intelligence Loop] -->|Approved work intent| EE[Engineering Execution Loop]
    EE -->|Exact artifacts| Q[Quality Loop]
    Q -->|Verified release candidate| OP[Operations Loop]
    OP -->|Usage and incident outcomes| PI
    PF[Portfolio Loop] -->|Priority and capacity| PI
    PF -->|Capacity policy| EE
    Q -->|Defect evidence| PF
    OP -->|Reliability and cost| PF
    H[Human governance] -.-> PI
    H -.-> Q
    H -.-> OP
    H -.-> PF
```

Product Intelligenceは価値仮説、Engineeringは実装、Qualityは受入とrisk、Operationsはdeployment/復旧、Portfolioはcapacity配分を所有する。それぞれのloopが他loopのdurable eventをtriggerとして受け取る。

全loopを一つの万能agentに集約せず、成果と権限の契約で接続する。human governanceはproduct方針、risk許容、公開承認、capacity上限を保持する。loop間のfeedbackが自動的に権限昇格を起こさないことが最終形でも不変条件となる。

## 10. Applications Beyond BookShelf

以下はすべて**Future Application**。現行Fleetが対象を認可できることと、domain固有のaction/verifierが実装されていることは別である。

| 用途 | Trigger | Action | Verification | Human Gate | Feedback |
| --- | --- | --- | --- | --- | --- |
| Other GitHub repositories | ready Issue | repo policy内の実装PR | trusted build/test/Doctor | Write / Merge | defect、effort、完了 |
| Salesforce / Apex / LWC | Issueまたはwork item | Apex/LWC/metadataのPR、検証orgへdeploy | static analysis、Apex/Jest、org validation | scope、write、merge、本番deploy | org差分、権限不備、実利用 |
| Bug triage | bug report / incident | 重複分類、再現test、修正候補 | reproduction / regression test | priority、曖昧な仕様、Merge | 再発/誤分類 |
| Dependency updates | advisory / version event | 固定policyのupdate PR | lockfile、compatibility、regression | major change / Merge | breakage、rollback |
| Security remediation | scanner finding | 限定patch / config proposal | finding再検査、regression | severity/scope、例外承認、公開 | 再発、修復時間 |
| Documentation maintenance | API/schema/code変更 | docs差分とリンク更新 | source照合、リンク、example実行 | 仕様変更の判断、Merge | stale率、問い合わせ |
| Test failure recovery | trusted test失敗 | 原因分類、限定repair PR | baseline比較、同test再実行、回帰 | test削除や仕様変更、Merge | flake率、再発 |
| Data / ML pipelines | dataset version / schedule | ingestion、変換、training candidate | schema、quality、drift、held-out evaluation | data利用、model promotion | quality、cost、運用結果 |
| Infrastructure operations | alert / approved change | bounded runbook / IaC PR | plan、policy、canary、health | destructive change、本番apply | incident再発、復旧時間 |

転用するのはstate/authority/recoveryの原則である。現行のGitHub branch用approval tokenを、org deploy、data overwrite、infrastructure applyへそのまま流用しない。

## 11. Salesforce Development Application

**FUTURE DESIGN**。現行Production V1にはSalesforce専用adapter、org deploy executor、Apex/LWC verifierはない。採用する際はSalesforce CLI、API version、org type、project契約を固定し、trusted verification wrapperを追加する。以下のSalesforce固有事項は調査時の公式資料で確認した。

### Proposed Flow

```mermaid
flowchart TD
    W[GitHub Issue / Salesforce work item] --> R[Requirement classification and metadata impact]
    R --> S{Scope approval / Issue Ready}
    S --> A[Analysis and org capability observation]
    A --> WA{Write approval}
    WA --> I[Apex / LWC / metadata implementation]
    I --> ST[Static analysis / LWC Jest]
    ST --> O[Deploy to approved scratch org or sandbox]
    O --> AT[Apex tests / security and bulk tests]
    AT --> PR[PR / exact SHA review]
    PR --> MA{Merge approval}
    MA --> PV[Production deployment validation]
    PV --> DA{Deployment approval bound to org and artifact}
    DA --> DP[Deploy / confirm job result]
    DP --> SM[Smoke checks / operational feedback]
    SM --> W
```

scope分類はApex logic、LWC、permission、schema、Flow、integration、data migrationを区別する。metadataだけで完了しないdata mutationは独立した承認とrollback/recovery計画を必要とする。

### Salesforce固有の検証設計

| Constraint | Future Loop Contract |
| --- | --- |
| CRUD / FLS | 対象API versionとdatabase access modeを明示し、権限不足のuserを含むpositive/negative testを必須化する。必要に応じ`WITH USER_MODE`や`stripInaccessible()`を検討 |
| Sharing | record-level sharingとobject/field permissionを別の検査軸にする。`with sharing`だけでCRUD/FLSまで検証した扱いにしない |
| Governor limits | bulk input、SOQL/DML回数、CPU/heap等の制約を対象処理に応じて検証する。loop内query/DMLやsingle-record testだけの成功を避ける |
| Apex tests | domain invariant、negative permissions、bulk、async、callout mockを対象化し、選んだtest levelとcoverage条件を保存する |
| LWC | lint、Jest、wire/Apex境界、loading/error/empty、必要なorg integration検証を分ける |
| Deployment validation | payload hash、Git SHA、target org identity、API version、manifest、test level、validation job ID/resultをdurable保存 |
| Metadata dependencies | field/object/record type/permission set/Flow/package依存をmanifestと事前観測に含める。削除metadataは別risk分類 |
| Org differences | scratch definition、sandboxの設定差、edition/features、installed packages、namespace、権限をfingerprint化する |

Salesforceの公式security guideはAPI versionによるdefault behavior差を説明している。従って「Apexは常に同じmodeで実行される」と固定せず、class/API versionと明示的access modeを契約に含める。共有設定とCRUD/FLSの別検査、LDS利用可否、権限不足処理もここから導く。[Secure Apex Classes](https://developer.salesforce.com/docs/platform/lwc/guide/apex-security)

static analysisにはSalesforce Code Analyzerを評価し、使用engine/rule set/versionとseverity gateを固定する。static解析結果は権限や本番動作の完全保証ではないため、org testsと併用する。[Salesforce Code Analyzer](https://developer.salesforce.com/docs/platform/salesforce-code-analyzer/guide/get-started.html)

bulk化とSOQL/DMLの配置はgovernor limits対策の基本であり、受入testを単一recordだけに限定しない。[Salesforce Apex Best Practices](https://developer.salesforce.com/blogs/2015/01/apex-best-practices-15-apex-commandments)

### Deployment GateとRecovery

Merge approvalとDeployment approvalは別権限とする。後者のbindingは`repository + commit/payload hash + target org + manifest + API version + test level + validation job`を含める。org aliasだけでは接続先変更を見逃すため、解決済みidentityを再確認する。実際のorg ID/tokenは通知やdocsへ載せない。

production validationには`sf project deploy validate`を評価する。公式CLI資料ではsandboxでのtest付き事前検証は`sf project deploy start --dry-run --test-level RunLocalTests`を案内している。successful validationのjobを使うquick deployには有効期間があるため、期限・対象・payload一致を確認し、不一致なら再validationする。[Salesforce CLI Deployment Validation](https://developer.salesforce.com/docs/platform/salesforce-cli-reference/guide/cli_reference_project_deploy_validate.html)

test coverageを単に「常に全体75%」と実装しない。例えば同資料の`RunSpecifiedTests`ではdeploy対象class/triggerごとのcoverage条件が説明されている。採用test levelと現行platform要件をtrusted policyへ固定し、実行resultの条件を検査する。

| Failure | Future Recovery |
| --- | --- |
| deploy開始後にworker死亡 | durable job IDでreport/resumeして結果を観測。新deployを即発行しない |
| job ID保存前に通信断 | exact payload/org/operationのreceiptを照合し、同定不能なら停止 |
| scratch org期限切れ | 許可済みdefinitionで再作成可能な場合のみ再構築し再verify |
| sandbox drift | fingerprint差分を出し、再validation。古い成功結果を流用しない |
| tests / permissions failure | 環境不備と変更起因を分類。policy内repair後に全対象verify |
| metadata dependency欠落 | 明示依存を再評価。権限追加や別orgへのdeployで迂回しない |
| production不調 | release-specific rollback/runbookに従う。metadata rollbackでdataも戻るとは仮定しない |

最初のpilotは限定的なApex/LWC変更とnon-production orgに絞り、人間の業務受入とsecurity reviewを残す。orgを操作できるcredentialの取得・保存・変更は別途管理し、GitHub issue本文から接続先やshellを指定させない。

## 12. Prioritized Roadmap

| Phase | Must / Should / Could | Deliverable / Acceptance | 進める条件 |
| --- | --- | --- | --- |
| Now | Must: authority/verification整合 | 必須binding、新HEAD verify、checks unknown処理、recovery時再認可。negative testで権限拡張0件 | V1.1最優先1 |
| Now | Must: completion reconciliation | Write callbackの途中障害、merge partial finalization、M9 freshnessをcrash/replay matrixで検証 | V1.1最優先2 |
| Now | Must: runtime/config診断 | 実configのswitchと起動version、legacy登録、gateway/supervisor healthの整合report | V1.1最優先3。先に観測し承認済み範囲の修正へ |
| Next | Should: observability | event schema、run timeline、stuck分類、recovery counters、運用digest | baseline測定後に閾値を設定 |
| Next | Should: bounded runtime recovery | backoff、breaker、lease改善、監査付きrestart | 反復障害の分類とimpactが確認できる |
| Next | Should: conflict Level 1/2 | exact scope、fresh verification、replacement approvalをend-to-end検証 | Nowの新HEAD検証が完成 |
| Next | Could: 第2product pilot | product adapter、M9 namespace、stop path、fair schedulingの最小対応 | BookShelf固有機能と共通契約の差を把握 |
| Later | Could: semantic repair / multi-agent | 同じissue群で品質・介入率・時間の改善を比較 | 観測データが追加complexityの価値を示す |
| Later | Could: Salesforce pilot | non-production orgでApex/LWCからvalidation receiptまで再現 | domain verifierとorg authorityの準備完了 |
| Later | Future Vision: organization loops | product/engineering/quality/ops/portfolioの契約と横断governance | 複数loopの実運用必要性が生じたとき |

各施策は実障害または測定された改善余地を入口にし、受入条件を持つ小さなIssueへ分ける。新しいagent、queue、database、dashboardを先に増やすのではなく、停止時間、誤進行risk、人間の例外介入を減らす順で投資する。
