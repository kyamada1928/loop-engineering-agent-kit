# Loop Engineering Architecture

文書区分: **現行実装から導く設計パターンと評価モデル**。調査基準は[Production V1 System Specification](production-v1-system-spec.md)と同じ2026-09-13のmain。ここで定義する一般原則・maturity levelsは提案であり、すべてをProduction V1が満たしているという宣言ではない。未実装の施策は[Roadmap](loop-engineering-roadmap.md)で扱う。

## 1. Definition

**Loop Engineeringとは、triggerを受けて状態を観測し、必要な権限を確かめて行動し、結果を検証・永続化し、中断から回復し、その結果を次の判断へ返す循環を、運用可能なシステムとして設計すること**である。

単発automationは入力から出力への処理を短縮する。agentは状況に応じて行動を選ぶ。Loop Engineeringはその外側で、行動の根拠、許可範囲、完了判定、再実行、次の仕事の選択までを所有する。agentを使わない決定的なscriptでもloopを構成できる。

Production V1では、product候補生成の多くは決定的なadapterで、実装にはCodexを使う。継続性を担うのは会話記憶ではなく、Run、claim、decision log、GitHub、reconciliationである。CI/CDはVerifyやPublishの一部を担うが、何を次に作るか、誰が許可したか、中断後に何を信頼するかまでは、それだけでは定義しない。

## 2. Core Loop

```mermaid
flowchart LR
    T[Trigger] --> O[Observe]
    O --> D[Decide]
    D --> AU{Authorize}
    AU -->|Allowed| A[Act]
    AU -->|Human decision needed| H[Human authority]
    H --> AU
    A --> V[Verify]
    V -->|Confirmed| P[Persist]
    V -->|Interrupted or inconsistent| R[Recover]
    R --> O
    P --> L[Learn]
    L --> N[Trigger Next Loop]
    N --> T
    P -.->|Durable checkpoints| R
```

図のPersistは「最後に一度保存する」という意味ではない。副作用前には意図・対象・承認を保存し、副作用後にはreceiptと観測結果を保存する。Recoveryも必要な境界でcheckpointを更新する。

Production V1の対応は以下のとおり。

| Loop Stage | 現行の具体例 | 設計上の理由 |
| --- | --- | --- |
| Trigger | LaunchAgent tick、Telegram callback、completed Run | 通知を逃しても再観測する入口を残す |
| Observe | exact Issue/PR、Fleet、claim、lock、decisionを読む | 古いlocal stateやUI表示だけで副作用を起こさない |
| Decide | eligible candidate選択、attempt classifier、state machine | 次操作を現在の事実から決める |
| Authorize | Product、Issue Ready、Write、Merge、Fleet | task意図とmutation権限を分ける |
| Act | Issue作成、Codex、commit/push、merge | scopeと実行環境を固定する |
| Verify | build/test、Doctor、Quality Gate、GitHub再取得 | process exitと外部成果を区別する |
| Persist | claim、dispatch、interaction、Run、ledger | processの寿命を越えて判断材料を残す |
| Recover | stale claim、stage continuation、merge retry、replacement | happy pathと同じ安全条件で進行を再構成する |
| Learn | M9 outcome、completed consumption、除外集合 | 完了済み・拒否済みの仕事を次候補へ還元する |
| Trigger Next | continuous loopが次decisionを準備 | 単なるtask完了を継続的改善へつなぐ |

## 3. Design Principles

| 原則 | 実装からの根拠 | 適用するときの注意 |
| --- | --- | --- |
| Durable state over conversational memory | claim、Run、M8/M9、interaction | durableであるだけでは十分でない。正本と派生状態を定義する |
| Observation before mutation | Issue再取得、merge前HEAD検査 | 番号保存前のdiscoveryと番号保存後のexact readを分ける |
| Exact identity binding | repo/Issue/PR、source lineage、reviewed HEAD | 「最新」を対象identityの代わりにしない。currentのmessage bindingには不足がある |
| Authority separation | 4 gatesとFleet | Product承認をwrite/mergeへ昇格させない |
| Verification before progression | baseline、implementation verify、commit後Quality Gate | 再生成されたartifactや新HEADにも検証を再結合する必要がある |
| Recovery is part of the happy path | Fleet tickのmerge recovery、stale claim discovery | 定期入口から呼ばれないrecovery関数は、自動回復と区別する |
| Idempotency over blind retries | fixed branch、decision dedupe、delivered key | API成功とcheckpoint保存の間のcrash windowを明記する |
| Human decisions, not human glue work | Telegram gates、durable dispatch | 人間のクリック後に毎回手動resumeが必要ならloopは未完成 |
| Monotonic evidence | completed consumption、merged/consumed、superseded archive | 表示stateの後戻りを禁止するだけではない。旧attemptの事実を消さない |
| Fail closed on ambiguity | unknown labels、複数active Run、identity mismatch | 原則としての要求。currentのchecks取得fallback等は例外として可視化する |
| Bounded autonomy | diff/timeout/repair/lease/candidate limits | retry budgetは障害種類ごとに必要。現行merge retryには総上限がない |

特にmonotonicityは「enumが常に一方向」の意味ではない。trusted recoveryはIssueを`agent:analyzed`へ戻すが、旧write attemptをsupersededとして保存し、新たな承認を求める。履歴を上書きせず、新しい世代として扱うことで監査可能性を維持する。

## 4. Loop Anatomy

| 要素 | 一般化した責務 / 契約 | Production V1の対応 |
| --- | --- | --- |
| Trigger | 重複可能な起動要求。権限そのものではない | interval、callback |
| State | identity、phase、evidence、未完了intent | Run、claims、dispatch |
| Observer | 外部状態を副作用なしに読む。観測時刻と失敗を区別 | GitHub/Fleet/kit loaders |
| Decision Engine | 観測から許される次操作を返す | `advance_run`、`evaluateWriteAttemptState` |
| Authority Gate | actor、scope、artifact、必要なら期限を結び付ける | decision log、interaction、allowlist |
| Executor | 限定操作を実行しreceiptを返す | fixed argv bridge、Codex、publish/merge wrapper |
| Verifier | 同じartifactに対する成功条件を評価 | verification、Quality Gate、SHA検査 |
| Reconciler | local progressと外部事実の差を埋める | Issue lifecycle / completed pending reconciliation |
| Recovery Controller | retry、resume、supersede、escalateを選ぶ | stale running、merge recovery、trusted write recovery |
| Feedback Learner | outcomeから次選択に使える知識を作る | M9、source exclusions |
| Scheduler | eligibility、capacity、公平性に基づき起動 | Fleetの決定的選択、単一active Run |

次の最小recordは他システムへの転用時に推奨する概念契約であり、現行JSONを統一schemaへ変更したものではない。

```text
LoopRecord
  identity: loop_id, run_id, work_item_id, target_identity
  intent: action, input_revision, scope
  authority: decision_id, actor_ref, approved_artifact_revision
  progress: phase, attempt_id, checkpoint, retry_budget
  evidence: external_receipt, verification_ref, observed_at
  recovery: reason, owner, lease, next_allowed_action
  outcome: terminal_status, learning_ref
```

GitHubは外部成果の正本、local claimは実行所有権の正本、decision logは人間判断の正本である。「source of truthは一つ」という標語で異なる責任領域を潰さず、各fieldのownerと照合条件を決める。

## 5. Normal Path vs Recovery Path

Normal pathは「承認された未実行intentを一度実行し、確認して記録する」。Recovery pathは「intent、receipt、現在の外部状態を再度読み、何が済んでいるかを判断する」。どちらもObserve → Authorize → Act → Verifyに戻る。

| Event | 正しい処理の考え方 | Currentの例 / 限界 |
| --- | --- | --- |
| Worker death | owner死亡とlease経過を別条件として確認 | stale read claimはdead PID+15分。PID不明は奪わない |
| Conflict | 元の承認対象を変えず、解消でartifactが変われば再承認 | update-branchは1回、semantic解消は未実装 |
| Stale state | 外部完了を再実行せずlocal stateを追従させる | MERGED PRのfinalization、ready消費の再構成 |
| External mutation | 保存identityとrevisionを照合し、差を明示 | HEAD変更でreplacement Merge approval |
| Restart | checkpoint以前の副作用をまず観測 | pending decisionの再利用、stage continuation |
| Network failure | 「対象がない」と「読めない」を分ける | Issue fetch失敗分類、list失敗でもstale discovery |
| Approval replay | 同じ決定は冪等、別決定はconflict | M8/Issue Ready log、consumed token |

Recoveryを「常に前のphaseからやり直す」と設計すると、既存PR、承認済みmerge、部分的なpushなどを重複実行する。逆に`running`のまま永久停止するとavailabilityを失う。必要なのはphaseより細かい副作用境界の記録と、実行済み結果を採用するreconcilerである。

Currentではmerge済みlibrary recoveryやtrusted write recoveryの全入口が周期schedulerへ接続されているわけではない。またsame HEADのmerge retryと、new HEADへの再承認では必要な証拠が異なる。この到達範囲を運用runbookにも反映する。

## 6. Human-in-the-Loop Model

人間はdecision authorityとして、価値、scope、残余risk、公開可否を判断する。機械は既に許可された仕事の起動、照合、検証、retry、証拠保存を担当する。

| 判断 / 処理 | 機械に任せる範囲 | 人間に残す範囲 |
| --- | --- | --- |
| Product | source-backed候補整形、既実装除外、traceability | 何を優先し、何を作らないか |
| Issue Ready | draft生成、重複証拠、scope提示 | 実装要求が成立しているか |
| Write | analysis、readiness、差分制限、実行/検証 | このscopeの変更を開始してよいか |
| Merge | HEAD固定、checks、API実行、finalization | 実装結果とriskを受け入れるか |
| Recovery | 同じ権限・同じartifactの安全な継続 | intent変更、semantic conflict、証拠不一致 |
| Learning | outcome正規化、重複除外、失敗集計 | technical completionと利用価値の評価を区別する |

承認画面にはdecision対象、差分、検証結果、残るriskを提示し、通常の運用手順を人間に組み立てさせない。Currentのcardは短い通知とGitHubリンクが中心なので、必要な判断材料をPRで読む必要がある。

同一HEADの承認済みmergeを再試行するための再クリックは原則不要にできる。一方、新HEADを以前の承認でmergeすることはできない。この境界が、不要な人間作業を減らすことと、人間の判断権限を守ることを両立させる。

## 7. Exactly-Once Loop Semantics

このシステムは、GitHub、Telegram、filesystem、複数processにまたがる分散システムである。単一ホストであっても通信障害やprocess deathにより、相手側の成功をこちらが観測できない区間が生じる。

```mermaid
sequenceDiagram
    participant T as Repeated Trigger
    participant C as Controller
    participant S as Durable Store
    participant E as External System
    T->>C: Trigger with identity
    C->>S: Read intent, authority, checkpoint
    C->>E: Observe exact target
    alt Already completed
        C->>S: Persist observed completion
    else Allowed and incomplete
        C->>S: Persist intent and ownership
        C->>E: Execute bounded action
        E-->>C: Receipt
        C->>E: Verify result
        C->>S: Persist confirmed completion
    end
    T->>C: Replay after restart
    C->>S: Read checkpoint again
```

目指すのは**at-least-once trigger + idempotent effect + durable checkpoint + reconciliation**である。全triggerが必ず届くという配送SLAや、すべての副作用が厳密に一度だけ起こる保証ではない。

1. Exact identity: repo/Issue/PR/HEAD、run/decision/source proposalで同一性を定義する。
2. Durable intent: 外部呼出し前に、何を誰の権限で実行するか保存する。
3. Idempotent action: 対象サービスの一意性や既存成果の照合でduplicateを抑える。
4. Confirmed completion: UI ackやprocess起動ではなく、対象サービスのreceiptとstateを確認する。
5. Reconciliation: receipt保存前に落ちても、次triggerで結果を再取得する。
6. Conflict handling: 同じidentityに矛盾する決定や成果があればfail closedとする。

Currentのatomic renameは単一JSONの保存には有用だが、GitHub label、comment、dispatch、interactionをまとめてcommitしない。Telegram sendからdelivered保存までにも窓がある。exactly-onceという語を使う際は「どのeffectの、どの障害モデル下か」を必ず限定する。

## 8. Loop Maturity Model

以下は本書で提案する評価モデル。上位levelの一部機能があるだけで、下位の信頼性条件を満たしたことにはしない。

| Level | 名称 | 到達条件 |
| --- | --- | --- |
| L0 | Manual | 人間が観測、実行、完了確認、次仕事を手動で接続 |
| L1 | Scripted | 反復処理をscript化。入口と出口は人間が管理 |
| L2 | Triggered Automation | timer/eventで起動し検証結果を出すが、中断復旧や次判断は人間頼み |
| L3 | Stateful Autonomous Loop | durable identity/checkpoint、明示authority、検証gate、再開可能なnormal pathを持つ |
| L4 | Self-Healing Loop | 主要な実運用故障を自動検出しboundedに回復。全入口の再認可、監視、復旧不能時の可視化を運用証拠で示す |
| L5 | Learning / Portfolio Loop | outcomeが継続的かつ新鮮に選択へ戻り、複数対象の価値・cost・riskを評価できる |
| L6 | Multi-Loop Autonomous Organization | product/engineering/quality/operations/portfolioが契約で連携し、capacity・権限・変更riskを横断管理する |

Production V1の保守的な全体評価は**L3、L4部分実装、L5要素あり**。stale worker、merge recovery、candidate replenishmentはL4/L5の要素だが、gateway疎通監視、callback中断、M9 freshness、複数product選択、統一observabilityなどに欠落がある。L4達成の主張には既知failure matrixを用いた運用証拠が必要である。

## 9. Anti-Patterns

以下は実装・回帰test・修正履歴から一般化した失敗様式である。すべてを「本番incidentが起きた」と断定する一覧ではない。

| Anti-Pattern | 起きる問題 | このシステムから得た対策 |
| --- | --- | --- |
| Process memory as authority | restartで承認や進行を失う | decision/claim/interactionを永続化 |
| Stale latest lookup | 後続通知や別PRへ判断を誤適用 | ledger、saved PR number、HEAD binding |
| Consumed before completion | UIは処理済みだが副作用が未完了 | merge承認事実とmerge完了を別stateにする |
| Running with no recovery | dead workerがqueueを永久占有 | claim一覧の独立探索、PID+lease、bounded resume |
| Ready-only recovery discovery | readyから外れたstale claimを発見できない | ready queryが失敗してもdurable claimを探索 |
| Global lock without dead-owner recovery | 一度の異常終了で全repo停止 | lock ownerとageを検証して限定回収 |
| Silent callback failure | 人間はクリック済みと思い待ち続ける | namespace claim、ack、durable error、replacement |
| UI acknowledgement as success | 受付とmerge/dispatch完了を混同 | canonical mutation resultとreceiptを確認 |
| Retrying after every phase from scratch | duplicate implementation/PRを作る | canonical next-action routingとpost-commit continuation |
| Forgetting source lineage | Run IDを変えて同じ候補を再生成 | selected_completed consumption、source ID除外 |
| Manual state correction | 事実と承認履歴が分離し、次recoveryで破綻 | exact evidenceを使うtrusted recovery操作 |
| Treating local validation as universal | build成功をsecurity/業務価値/本番成功と誤認 | verifierの範囲とunknownを明記 |

根拠例: [merge recovery tests](../tests/merge-approval-recovery.test.ts)、[stale running tests](../tests/stale-running-claim-recovery.test.ts)、[attempt state](../scripts/write-attempt/state.mjs)、[Production仕様書の根拠一覧](production-v1-system-spec.md)。

## 10. Loop Engineering Checklist

別システムへ転用する際の設計review用。checkboxはCurrentの合格宣言ではない。

### Trigger

- [ ] 起動源、頻度、重複、欠落、順序逆転を定義したか。
- [ ] eventが失われても周期観測で未完了intentを見つけられるか。
- [ ] 対象選択の優先度とcapacity上限、飢餓の扱いがあるか。

### State

- [ ] identityとrevisionを保存し、latestへの依存を排除したか。
- [ ] 正本、派生state、receipt、承認証拠のownerを定義したか。
- [ ] process終了後も同じnext actionを復元できるか。
- [ ] schema変更、破損、backup/restore時の扱いを決めたか。

### Authority

- [ ] 各gateが許す操作と許さない操作を列挙したか。
- [ ] actor、message、decision、target、artifactを必要な強度でbindingしたか。
- [ ] recoveryも実行時の認可失効を再確認するか。
- [ ] 外部入力がsandbox、verification、allowlistを変更できないか。

### Idempotency

- [ ] 各副作用のidempotency keyとduplicate判定があるか。
- [ ] API成功後・保存前のcrashから復帰できるか。
- [ ] approval受付と完了を区別し、同時再送を検証したか。
- [ ] exactly-onceを保証できない窓を明示したか。

### Recovery

- [ ] worker death、若いlease、不明ownerを区別するか。
- [ ] completed/partial/stale/conflictを再実行前に照合するか。
- [ ] 自動回復関数が実際のscheduler入口から到達するか。
- [ ] retry budget、backoff、circuit breaker、escalation条件があるか。
- [ ] 再試行がscopeやartifactを変えたら再承認するか。

### Verification

- [ ] baseline失敗と変更起因失敗を区別するか。
- [ ] 検証結果は正確なrevision/environmentに結び付くか。
- [ ] 新HEADや環境変更で古い成功結果を無効にするか。
- [ ] 外部checksが読めない状態を成功として処理していないか。

### Observability

- [ ] runからdecision、attempt、Issue/PR、receiptへ追跡できるか。
- [ ] 人間待ち、worker実行中、recovering、stuckを区別して表示するか。
- [ ] 秘密値なしにfailure reason、retry数、次操作を説明できるか。
- [ ] silent callback failureと通知配送失敗を検出できるか。

### Learning

- [ ] completed、rejected、duplicate、failed、not-selectedを区別するか。
- [ ] feedbackが次候補選択より先にfreshになったと確認するか。
- [ ] technical completionをbusiness valueと混同していないか。
- [ ] 学習が承認・security policyを書き換えないか。
