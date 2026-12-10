# Discord Human Decision Transport Migration

> Implementation started for Discord **transport** (non-authoritative / shadow by default). Telegram remains sole Human Authority until an explicit cutover. Companion ADR: [ADR-0006](adr/ADR-0006-discord-human-decision-transport.md).

## 0. Implementation status (kit)

| Item | Status |
| --- | --- |
| Transport-neutral envelope + authority model | `scripts/human-decision-transport/` |
| Fleet Registry optional `discordChannelId` / `routing.discordChannelId` | schema allows; **no live registry mutation in this slice** |
| Discord card + OpenClaw send adapter | dry-run default; live send requires explicit `dryRun:false` |
| Discord interaction ingress | consumes only when `authorityTransport=discord` |
| Shadow / NOT_AUTHORITATIVE ack | enforced while `authorityTransport=telegram` |
| Deferred redelivery after Discord authority | `deferredRedeliveryForTransport` (eligibility) + operator resume `npm run human-decision:resume-deferred` (`deferred-resume.mjs`, see [Resuming a DEFERRED decision](#resuming-a-deferred-decision-operator)) |
| OpenClaw Discord interaction claim | `agent-kit-telegram-response` registers `channel: "discord"` handlers for `ak` / `m8` / `pv1`; they answer ephemeral NOT_AUTHORITATIVE and never reach the Telegram authority path. Non-Telegram namespaced callbacks in `before_dispatch` are claimed and dropped |
| Fleet Discord routing mutation | `node scripts/fleet-registry.mjs set-discord-channel <repoKey> <channelId> [--dry-run]` (ACTIVE only, unique channel, persisted by `serializeRegistry`) |
| Authority switch | single shared file `<stateRoot>/human-decision/authority.json` (`{ "schemaVersion": 1, "authorityTransport": "telegram"\|"discord", "discord": { "guildId", "allowedUserIds" } }`, owner-only `0600`, regular file). Every runtime config sharing the state root and idea-foundry (`IDEA_FOUNDRY_KIT_STATE_ROOT` / `--kit-state-root`) read the same file. Absent file = Telegram. Invalid / ambiguous / extra keys / group- or world-readable / symlink fails closed for both transports. A leftover runtime-config `humanDecision` block fails closed (`human-decision-config-relocated`) |
| Discord authoritative consume | `discord-authority.mjs`: transport → authority → guild → allowed user → Fleet route channel → opaque delivery token → decision identity / fingerprint → canonical lookup → per-decision lock → shared canonical processor (`processHumanDecisionActionByDigest`) |
| Telegram under Discord authority | `ak` / `m8` / `pv1` callbacks, M8 text approvals and answer-mode text return `telegram-not-authoritative` (`mutated=false`, `consume=false`) before any ledger or ingress access |
| idea-foundry decisions on Discord | `m8:` / `pv1:` clicks in the Fleet-routed idea-foundry channel (repoKey `integrations.ideaFoundryM8.discordRepoKey`, default `idea-foundry`) pass the verified binding (message / channel / guild / user) to the idea-foundry canonical ingress (`m8_callback_ingress.py --transport discord`), which re-checks the shared authority and the ledger delivery binding before lookup. Same APPROVE / REJECT / DEFER semantics and ledger as Telegram (`idea-foundry-ingress.mjs`) |
| ANSWER on Discord | bound modal form on the decision card (component spec, `allowedUsers` = authority allowlist). The submit carries the ANSWER delivery token, so the text is bound to decision, attempt, guild, channel and user; it is written once to the Issue (`hr_` marker) and never resolves the decision. Plain Discord messages are never answers. A plain click on the ANSWER token or a modal carrying another action is `action-not-allowed` |
| Authority-aware actionable delivery | `deliverTelegramNotification` resolves the shared authority for actionable events: Telegram → existing card; Discord → mint canonical decision (`provider: discord`) and hand it to the Discord delivery ledger, no Telegram card; invalid → `delivery-blocked`, nothing minted or sent. The fleet scanner reconciles Discord deliveries every tick while Discord is the authority |
| Audit wording | merge audit records the approving transport (`via Discord` / `via Telegram`); legacy interactions without it say `approval transport not recorded` |
| Durable Discord delivery lifecycle | `discord-delivery.mjs` + `discord-delivery-cli.mjs reconcile --runtime-config <path> [--dry-run]`. Delivery ledger `notifications/discord-deliveries/hd_*/` stores only transport metadata and token digests; the canonical action ledger stays the only decision ledger |
| Live Discord cutover | **not done** (`authorityTransport` stays `telegram`) |

### Discord delivery lifecycle

- Component expiry is not decision expiry. OpenClaw `channels.discord.agentComponents.ttlMs` (default 30 min, max 24 h) bounds a card; `reconcile` redelivers a still-pending decision before its card expires (10 min margin) or after it expired.
- Redelivery keeps the canonical decision id (`hd_…`, derived from the canonical interaction group and its fingerprint, so a new approval context / head SHA is a new decision) and fingerprint, mints fresh delivery tokens, and supersedes the previous attempt. Exactly one attempt is `active`; `superseded` / `expired` / `abandoned` / `spent` attempts answer `stale-delivery` and never consume.
- Only groups whose members are all `pending` are delivered, so DEFERRED / consumed decisions are never redelivered. The check is repeated under the per-decision lock, so a decision resolved by another process after the scan is skipped (`not-actionable`). A DEFERRED decision becomes deliverable again only through the explicit operator resume, which starts a new generation.
- Crash between send and activation leaves a `sending` attempt that the next reconcile marks `abandoned`. The per-decision lock is reclaimed when its holder pid is dead or older than 10 min.
- Audit (`audit.jsonl`, no secrets): `delivered`, `redelivered`, `delivery-expired`, `delivery-failed`, `delivery-closed`, `interaction-received`, `consumed`, `already-consumed`, `consume-rejected`, `stale-delivery`, `deferred-resumed`.
- Cards with an ANSWER form are sent via the gateway `message.action` RPC (Discord `send` with `components`); if that call fails the presentation card (decision buttons, no form) is sent instead. A submitted ANSWER changes the canonical set, so the next reconcile reissues the card without the form.
- idea-foundry Product / Issue Ready cards are delivered by idea-foundry itself and are not redelivered by this ledger when their components expire.
- Human-facing Discord text (cards, result cards, ephemeral ACKs) is rendered in ja-JP by `discord-presenter.mjs` with the canonical English text as fallback; see [discord-ja-presentation.md](discord-ja-presentation.md).
- Card completion (`card-completion.mjs`): after the ephemeral ACK, the plugin rewrites the clicked card through the interaction's `respond.editMessage` into a button-less Components V2 result card (`✅ 承認済み`, `❌ 却下済み`, `⏸ 保留中`, `✅ マージ済み`, `✅ Issue作成承認済み`, …; a click on an already settled card shows `✔️ 処理済み`; the log keeps the canonical English status such as `status=✅ APPROVED`). Only decisions that were recorded (or already recorded) complete the card; rejected, stale, SHADOW and ANSWER interactions leave it untouched. The edit is display only: it runs after the decision is recorded, and a failure logs `agent-kit discord card completion update failed` without changing the result.

Preview (no live send):

```bash
node scripts/human-decision-transport/preview-cli.mjs
```

## 1. Purpose

Migrate Production V1.1 Human Decision transport from Telegram to Discord **without** breaking live Telegram gates, and only cut over when the system is idle.

Final operating model:

- Normal human operations use Discord decisions only.
- **1 repository = 1 Discord channel**.
- Product Decision, Issue Ready, Write Approval, Recovery, Merge Approval, off-path alert, `agent:done` / completion, and next-slice prompts for a repo all land in that repo’s channel.
- Discord is the Human Decision Interface. GitHub / idea-foundry / koki-agent-kit remain Sources of Truth.

## 2. Current Transport Architecture (investigated)

### 2.1 Roles

| Layer | Role |
| --- | --- |
| idea-foundry | WHAT to build: Product Decision, Issue Ready, completion feedback, next slice, continuous-loop / off-path recovery prompts |
| koki-agent-kit | HOW to build: analysis notify, Write Approval, blocked/failed recovery, PR open, Merge Approval |
| OpenClaw | Transport execution (`message send`), Telegram callback/plugin ingress today |
| GitHub | Lifecycle + evidence SoT (labels, Issue, PR, checks) |

### 2.2 Confirmed OpenClaw capability (read-only)

- `openclaw message send --channel telegram|discord|...` exists.
- Shared `--presentation` JSON supports buttons (used today for Telegram).
- Local OpenClaw config currently has **`channels.telegram` only**; Discord channel block is absent. Discord is capability-available, not yet configured.

### 2.3 kit Telegram path

| Piece | Location | Notes |
| --- | --- | --- |
| Notify CLI | `scripts/telegram-notify.mjs` | Derives event from GitHub + claims; no free-form message |
| Event derive | `scripts/telegram-notify/derive.mjs` | `approval-needed`, `pr-open`, `blocked`, `failed` |
| Delivery + dedupe | `scripts/telegram-notify/delivery.mjs` | State under `AGENT_KIT_STATE_ROOT/notifications/` |
| Cards / buttons | `scripts/telegram-actions/cards.mjs` | OpenClaw presentation; callback values `ak:<token>` |
| Action bridge | `scripts/telegram-actions/bridge.mjs` | Approve → `agent:write-approved` + dispatch; merge; reanalyze/stop |
| Response / inbound | `scripts/telegram-response/openclaw-inbound.mjs` | Gateway plugin hooks; trusted sender allowlist |
| Transport | `scripts/telegram-notify/transport.mjs` | Fixed argv: `openclaw message send --channel telegram` |
| Blocked recovery | `scripts/telegram-actions/blocked-recovery.mjs` | Human recovery reasons allowlist |
| Fleet routing today | Fleet Registry + OpenClaw repo map | Authorization / path; **no Discord channel field yet** |

### 2.4 idea-foundry Telegram path

| Piece | Location | Notes |
| --- | --- | --- |
| Product / CFB prompts | `scripts/completion_feedback_bridge.py`, continuous loop | `m8:v1:approve|reject:<decision_id>` |
| Issue Ready | `scripts/production_v1_issue_ready.py` | `pv1:issue:*` style callbacks |
| Ingress | `scripts/m8_callback_ingress.py` | Resolves decision_id → pending context / ledger |
| Ledger | `scripts/production_v1_telegram_ledger.py` | `docs/production-v1-telegram-notification-ledger.json` |
| Off-path recovery | `scripts/production_v1_offpath_recovery.py` | `continuous_loop_recovery`; 再照合 / 停止 |
| Supervisor | `scripts/production_v1_supervisor.py` | Tick + offpath + gate observation |
| Send helper | `scripts/m8_telegram_live_trial.py` | `send_prompt_via_openclaw` |

### 2.5 Human Decision matrix

| Decision / event | Producer | Transport sender (today) | Callback ingress | Authority artifact | Lifecycle consumer |
| --- | --- | --- | --- | --- | --- |
| Product Decision | idea-foundry CFB / continuous loop | OpenClaw Telegram via IF | `m8_callback_ingress` | M8 decision log + notification ledger | continuous loop / CFB resume |
| Issue Ready | idea-foundry Issue Ready | OpenClaw Telegram via IF | `m8_callback_ingress` + issue-ready ingest | Issue Ready decision log + ledger | Issue create + `agent:ready` |
| Initial Issue Approval | idea-foundry initial approval | OpenClaw Telegram via IF | m8 ingress | trial / decision log | Issue + ready |
| Write Approval | kit notify `approval-needed` | kit telegram-notify | kit action bridge (`ak:`) | consumed action interaction + label transition | dispatch → write pipeline |
| Merge Approval | kit notify `pr-open` | kit telegram-notify | kit merge interaction | merge interaction + SHA pin | publish / merge runner |
| Blocked Recovery | kit notify blocked (human-recovery reasons) | kit telegram-notify | kit reanalyze/stop | superseded write claim / stop.json | re-approval path |
| Failed notify (non-human-recovery) | kit notify `failed` | kit telegram-notify | none (notify-only) | delivery receipt only | human / offpath rearm |
| Off-path Recovery | idea-foundry offpath watcher | OpenClaw Telegram via IF | m8 ingress (`continuous_loop_recovery`) | offpath ledger + pending context | re-run recovery / stop |
| Status: implementing / done / etc. | kit / IF observers | mostly absent or incidental | n/a | n/a | notify-only (desired on Discord) |

## 3. Core architectural principle

```text
Canonical Decision
        |
        v
NotificationTransport
        |
        +-- TelegramTransport   (live until cutover)
        |
        +-- DiscordTransport    (smoke → then authority after cutover)
```

Lifecycle code handles only:

- `decision_id`
- `repoKey` / repository identity
- `decision_type`
- authority binding / fingerprint
- status
- canonical actions (`APPROVE`, `REJECT`, `REANALYZE`, `STOP`, optional `DEFER`)

Transport-specific fields stay in delivery evidence:

- Telegram: `chat_id`, `message_id`, `m8:v1:*` / `ak:*` wire values
- Discord: `channel_id`, `message_id`, interaction / `custom_id` wire values

**Transport identity is never canonical decision identity.**

## 4. Generic transport contract (design shape)

Names follow existing module style; exact signatures are implementation-phase.

### Inputs (canonical)

| Field | Required | Meaning |
| --- | --- | --- |
| `repoKey` | yes | Fleet / OpenClaw map key |
| `repository` | yes | GitHub `owner/repo` |
| `decisionId` | interactive yes | Stable decision identity |
| `decisionType` | interactive yes | Gate kind |
| `title` / `summary` | yes | Human-visible body (safe metadata only for kit events) |
| `actions` | interactive | Canonical enum list |
| `fingerprint` / `authorityBinding` | interactive | Digest / binding fields already used per gate |
| `audience` | yes | `decision` vs `notification` |
| `dedupeKey` | yes | Prevents duplicate delivery |

### Outputs (delivery evidence)

| Field | Meaning |
| --- | --- |
| `transport` | `telegram` \| `discord` |
| `deliveryId` | Provider-agnostic delivery record id |
| `messageId` | Channel message id |
| `destinationId` | `chat_id` or `channel_id` |
| `sendStatus` | `sent` \| `already-delivered` \| `failed` \| … |
| `sentAt` | UTC timestamp |

### Operations

- `sendDecision(...)` — interactive; creates pending authority
- `sendNotification(...)` — non-authority status
- `reconcileDelivery(...)` — idempotent resend / already-delivered
- `verifyAuthority(...)` — validate interaction against pending decision
- `handleInteraction(...)` — map wire action → canonical action → lifecycle

## 5. Repository → Discord channel mapping

### Preference order for SoT

1. **Fleet Registry extension** (`~/.config/koki-agent-kit/fleet-registry.json`) — preferred. Add optional `discordChannelId` (or nested `routing.discordChannelId`) on each ACTIVE entry keyed by existing `repoKey` / `identity`.
2. OpenClaw repo map — keep for path authorization; do not become channel SoT unless Fleet cannot evolve.
3. New standalone routing file — last resort.

### Rules

- Resolve destination strictly: `repoKey` → exactly one Discord channel id.
- Fail closed on: missing mapping, empty id, duplicate channel shared by two ACTIVE repos (unless explicitly documented as forbidden — **forbidden**), identity / repoKey drift, non-ACTIVE repo interactive send.
- Never send repo A’s decision to repo B’s channel.
- Mapping stores **channel ids only**, never bot tokens.
- Repo rename / path change: identity remains GitHub `owner/repo`; remapping is an explicit registry edit.

## 6. Discord channel operating model

Each repo channel is a **repository-specific human decision timeline**, for example:

```text
# example-habit-tracker
Product Decision → Issue Ready → Write Approval → implementing
→ blocked/recovery → PR Ready → Merge Approval → agent:done
→ completion / next slice
```

Discord does **not** become SoT. It is the Human Decision Interface + timeline view.

## 7. Authority model

| Phase | Interactive authority |
| --- | --- |
| Pre-cutover | Telegram callback / interaction only |
| Post-cutover | Discord interaction only |

Canonical authority evidence records at least:

- `decision_id`, `decision_type`
- `repository` / `repoKey`
- binding fingerprint
- `transport` (`discord` after cutover)
- transport user / context evidence (trusted actor ids)
- canonical `action`
- timestamp

**Do not** reuse a Telegram decision as a Discord decision (or the reverse). Migration creates a new decision identity when re-prompting.

## 8. No dual-authority rule

Interactive decision: **exactly one** active transport.

| Mode | Telegram interactive | Discord interactive |
| --- | --- | --- |
| `TELEGRAM_ACTIVE` | enabled | disabled |
| `DISCORD_SMOKE_TEST` | enabled | notification-only / non-authoritative |
| `DISCORD_ACTIVE` | disabled for **new** decisions | enabled |

Smoke-test Discord messages must not create approval artifacts.

## 9. Pending Telegram decision migration

**Principle:** any pending interactive Telegram decision is a **cutover blocker**.

Allowed resolutions before cutover:

- **A.** Complete the decision on Telegram (approve/reject/stop as appropriate).
- **B.** Canonical cancel/archive of the Telegram pending decision, then create a **fresh** Discord decision with new `decision_id` / fingerprint.

Forbidden:

- Copying Telegram buttons into Discord as the same active authority.
- Leaving stale Telegram buttons live after Discord is authority (stale must reject).

## 10. Discord interaction ingress

### Desired flow

```text
button click
  → OpenClaw Discord interaction (preferred reuse)
  → transport adapter (parse custom_id → token/action)
  → canonical decision lookup (decision_id / opaque token)
  → fingerprint + lifecycle validation
  → authority persistence
  → existing lifecycle execution (label transition, dispatch, IF ingress)
```

### Investigation notes

- Today kit ingress is Telegram-oriented Gateway plugin hooks (`message_received` / action callbacks with `ak:`).
- idea-foundry ingress parses `m8:v1:` / Issue Ready callbacks via Telegram-shaped inbound.
- OpenClaw supports Discord **send** + presentation; Discord **interaction receive** path must be confirmed in implementation slice D3 against installed OpenClaw version before coding. Prefer extending the existing plugin/inbound model; **do not** add a new public HTTP server unless OpenClaw cannot deliver interactions.

### Security boundary (ingress)

- Accept interactions only for mapped channel ids.
- Trusted actor allowlist (parity with Telegram trusted sender policy).
- Unknown / wrong-channel / wrong-repo interactions reject fail-closed.

## 11. Button / action model

Canonical actions (transport-neutral):

- `APPROVE` / `REJECT`
- `REANALYZE` / `STOP`
- optional `DEFER`

Wire formats remain adapter-private:

- Telegram today: `m8:v1:approve:<decision_id>`, `ak:<opaque-token>`
- Discord later: opaque `custom_id` / OpenClaw presentation values mapped to the same tokens

Decision layer must not parse Telegram strings after the transport adapter boundary.

## 12. Human Gate inventory (Discord impact)

| Gate | Producer | Current Telegram sender | Current callback | Authority artifact | Discord requirement |
| --- | --- | --- | --- | --- | --- |
| A. Product Decision | IF | IF OpenClaw send | m8 ingress | M8 log + ledger | Decision send + interaction |
| B. Initial Issue Approval | IF | IF OpenClaw send | m8 ingress | trial / log | Decision send + interaction |
| C. Issue Ready | IF | IF OpenClaw send | issue-ready ingest | Issue Ready log + ledger | Decision send + interaction |
| D. Write Approval | kit | telegram-notify | action bridge | action interaction + labels | Decision send + interaction |
| E. Merge Approval | kit | telegram-notify | merge bridge | merge interaction + SHA | Decision send + interaction |
| F. Blocked Recovery | kit | telegram-notify | reanalyze/stop | recovery archive / stop | Decision send + interaction |
| G. Off-path Recovery | IF | IF OpenClaw send | m8 recovery | offpath ledger | Decision send + interaction |
| H. Product complete / next slice | IF CFB | IF OpenClaw send | product decision | same as A | Decision send + interaction |
| I. Defer / Stop | IF / kit | various | reject/stop | decision logs | Canonical `DEFER`/`STOP` on Discord |

## 13. Notification-only events

Eligible for Discord timeline without authority:

- `agent:implementing` / progress
- `agent:done`
- verification / quality-gate failure summaries (safe metadata only)
- continuous-loop recovered / scanner recovery
- Product Complete announcements
- fatal BLOCKED summaries

These use `sendNotification`, never `sendDecision`.

## 14. Failure / retry semantics

| Failure | Behavior |
| --- | --- |
| Discord send failure | Do **not** advance lifecycle; mark undelivered; bounded retry/reconcile |
| Exhausted retries | Persist transport failure evidence; page operator |
| Interactive gate send failure | **No automatic Telegram fallback** (authority transport must stay unambiguous) |
| Operator recovery | Explicit: fix Discord, or explicit rollback to Telegram authority mode |

**Recommendation:** no automatic Telegram fallback for interactive Human Gates. Evaluated tradeoff: availability vs dual-authority risk — dual-authority risk wins.

## 15. Idempotency / stale protection

Preserve current safety properties on Discord:

- duplicate send → `already-delivered`
- duplicate interaction → safe replay / already-consumed
- APPROVE then REJECT conflict → fail closed
- stale fingerprint / stale PR HEAD / old analysis approval / old recovery button → reject
- deleted/recreated Discord message does not mint new authority
- wrong-channel interaction → reject when channel binding is required

## 16. Security

| Concern | Design |
| --- | --- |
| Bot token | OpenClaw / environment / secret store only; never git; never Fleet mapping |
| Guild / channel identity | Channel ids in Fleet mapping; validate interaction channel ∈ mapped set |
| Interaction provenance | Trusted user/role allowlist; mirror Telegram sender allowlist intent |
| Arbitrary channel | Never accept authority from unmapped channels |
| Secrets in messages | Keep kit safe-metadata rules; no Issue bodies, prompts, tokens, absolute paths |

Differences vs Telegram today: destination becomes per-repo channel (not single DM target); actor allowlist may be guild-member scoped rather than single Telegram user id — still fail closed.

## 17. Config / secret ownership

| Item | Owner |
| --- | --- |
| Discord bot token | OpenClaw env / secret store |
| `repoKey → discordChannelId` | Fleet Registry extension |
| Decision state | Existing IF decision logs / kit action interactions |
| Delivery evidence | Existing notification ledgers (provider field generalized) |
| Callback / authority evidence | Existing consumed interaction + IF callback logs |

Avoid new SoT proliferation.

## 18. Cutover state machine

```text
TELEGRAM_ACTIVE
  → DISCORD_DESIGN_READY          (this document + ADR accepted)
  → WAITING_FOR_IDLE              (readiness checker red)
  → DISCORD_SMOKE_TEST            (non-authoritative send only)
  → CUTOVER_READY                 (checker green)
  → DISCORD_ACTIVE                (Discord authority; Telegram new decisions disabled)
  → TELEGRAM_NEW_DECISIONS_DISABLED

On severe Discord authority failure:
  → ROLLBACK_REQUIRED
  → (explicit approval) TELEGRAM_ACTIVE
```

## 19. Cutover readiness checker (design)

Read-only checker (implementation slice D5). Result:

- `DISCORD_CUTOVER_READY`
- `DISCORD_CUTOVER_BLOCKED` + machine-readable reasons

Minimum checks:

- active implementation runs = 0
- pending Write Approval = 0 **or** explicitly deferred (kit Generic Decision Quiescence)
- pending Merge Approval = 0 **or** explicitly deferred
- pending Recovery Decision = 0
- pending Product Decision = 0 **or** explicitly deferred (idea-foundry continuous loop)
- Issue Ready pending = 0 **or** explicitly deferred
- continuous loop healthy (`IDLE` or `PAUSED` maintenance window; not `BLOCKED` / not wedged)
- live Write Approval = 0 after DEFER (or none)
- fleet scanner healthy
- Telegram interactive pending queue empty (or only deferred/archived/reconciled-stale)
- no ambiguous dispatch requests
- no stale active dual decisions
- Discord channel mappings valid for every ACTIVE Fleet repo that can emit gates
- Discord bot connectivity healthy (smoke)

Hard gate aliases from the brief:

- Habit current Issue `agent:done`
- Implementation PR `MERGED`
- BookShelf Issue Ready decided **or** explicitly deferred

### Operator Decision Quiescence (maintenance window)

Generic kit capability (not Discord-specific):

```text
LIVE Write/Merge Approval
  → Human DEFER (⏸ 保留)
  → state=deferred (authority neither granted nor denied)
  → no write claim / no Codex / no merge / labels unchanged
  → sibling pending tokens superseded
  → later re-delivery if same analysis/PR fingerprint

STALE pending (evidence-backed only)
  → reconcile → superseded
  → never invents Approve/Decline
  → ambiguous → fail closed
```

CLI dry-run (no mutation):

```bash
node scripts/telegram-actions/quiescence-cli.mjs --preview-write-issue 55
```

Telegram remains sole Human Authority until an explicit cutover. Discord transport is not implemented by this quiescence capability.

Maintenance cutover window: after idea-foundry Operator Pause reaches `PAUSED` and kit live Write/Merge gates are deferred (or absent) with stale decisions reconciled, Discord migration work may proceed without new candidate generation. Do not cut over while live Write/Merge approvals remain pending.

## 20. Smoke test design

Pre-cutover Discord smoke is **non-authoritative**:

```text
[TEST] example-habit-tracker
Notification transport smoke test
```

If buttons are rendered for UX check, they must be disabled / labeled non-authoritative and must **not** create approval artifacts.

## 21. Cutover procedure

1. Verify idle via readiness checker → `DISCORD_CUTOVER_READY`
2. Verify channel mappings for all ACTIVE repos
3. Discord smoke test (notification-only)
4. Freeze **new** Telegram interactive decisions (config flag / transport selector)
5. Re-verify no Telegram interactive pending
6. Enable Discord interactive transport — one atomic step: set `channels.discord.agentComponents.ttlMs = 86400000` (schema: integer, `> 0`, `<= 86400000`; default 1800000) in the OpenClaw config, restart the gateway (`openclaw gateway restart`), then write `<stateRoot>/human-decision/authority.json` (`0600`) with `authorityTransport: "discord"`. Components are registered with the TTL in effect at send time, so the TTL must be live before the first Discord card.
7. Controlled test decision — the dedicated `cutover-smoke` decision type (see below)
8. Verify Discord callback → authority artifact → lifecycle effect
9. Mark `DISCORD_ACTIVE`
10. Keep Telegram disabled for new interactive decisions; leave receive-side reject for stale Telegram buttons

Failure mid-procedure: freeze new decisions; do not leave dual authority; follow rollback if Discord authority already created pending decisions.

### Controlled cutover smoke (step 7)

`cutover-smoke` is a test-only canonical decision with a single `ACKNOWLEDGE` action. It is minted in the canonical action ledger and delivered by the normal Discord reconcile, so a human click goes through Fleet routing, the authority gate, the guild / allowed-user checks, the delivery binding and the canonical consume. The canonical processor handles it before every business path: acknowledging never builds a GitHub client and writes no label, comment, dispatch request, claim or Codex request. Business actions on a smoke card, and `ACKNOWLEDGE` on any other decision, are rejected.

```bash
npm run human-decision:cutover-smoke -- send --runtime-config <runtime-config.json> --repo-key <repoKey> --dry-run
npm run human-decision:cutover-smoke -- send --runtime-config <runtime-config.json> --repo-key <repoKey>
# human clicks "🧪 ACKNOWLEDGE (TEST ONLY)" on Discord
npm run human-decision:cutover-smoke -- status --runtime-config <runtime-config.json>
```

- Precondition: the OpenClaw gateway loads the kit plugin from the live checkout, so after updating the checkout run `openclaw gateway restart` before `send`. A gateway still running older kit code does not know the smoke type.
- `send` refuses (exit 2, nothing minted) unless Discord is the authority, the repository has a valid Fleet route, and no other smoke is pending.
- `status` is read-only: canonical state, Discord attempts and the delivery audit (no tokens or digests).
- A pending smoke is a Discord-origin decision, so the rollback check blocks until it is acknowledged or cancelled (`cancel` marks it superseded).

### Resuming a DEFERRED decision (operator)

A human DEFER parks a decision without granting or denying authority. When its binding is still valid, an operator can resume it on Discord as a new **generation** of the same canonical decision:

```text
generation N:   APPROVE / DECLINE / ANSWER / DEFER  → DEFER used → DEFERRED
operator resume (explicit, re-validated)
generation N+1: fresh APPROVE / DECLINE / ANSWER / DEFER, same hd_… id, subject, analysis run, fingerprint
```

```bash
npm run human-decision:resume-deferred -- --runtime-config <runtime-config.json> --decision-id <hd_id> --dry-run
npm run human-decision:resume-deferred -- --runtime-config <runtime-config.json> --decision-id <hd_id>
```

- Eligibility (all re-checked live, fail closed, nothing written on refusal): Discord is the authority; the decision group has exactly one DEFERRED member and no approved / declined / rejected / expired / processing member (a used ANSWER does not count) and no unknown state; no other pending decision exists for the same issue; the repository is `ACTIVE` with a unique Fleet Discord route; `deferredRedeliveryForTransport` is eligible; then for a write approval the read-only claim is `analyzed` with the **same run id** the decision was minted for (`analysis-superseded` otherwise), the issue has exactly `agent:analyzed`, the bound approval-context digest (when the decision has one) matches exactly, there is no write claim and no open / merged implementation PR (`agent/issue-<n>-implementation`); for a merge approval the issue has exactly `agent:pr-open`, the write claim is `pr-open` with the same run id, PR and commit, and the open PR HEAD equals the reviewed HEAD. Only write and merge approvals are resumable.
- Generation model: the new members copy only the binding fields of the deferred generation, get fresh interaction ids and canonical tokens, `decisionGeneration: N+1` and `resumedFrom { resumeId, interactionId, generation }`, and are delivered by the normal Discord reconcile (no separate sender, no Telegram card). The DEFERRED member becomes `superseded` with `reasonCode: "deferred-resumed"`; its `deferredAt`, `resultAction: "defer"`, `deferredBinding` and Telegram message reference are kept and a `deferredResume` record (operator trigger, authority transport, previous / new generation, analysis run) is added. The delivery audit records one `deferred-resumed` event with the same details.
- Crash / idempotency: new members are written first and the DEFERRED member is superseded last (single atomic write), all under the per-decision lock. Until that commit the group still holds a DEFERRED member, so no card can be delivered; re-running the command completes the same resume (`would-complete-resume` in dry-run) without duplicates. After a successful resume the command answers `already-resumed` and changes nothing (a missing audit line from a crash right after the commit is added once). A failed Discord send leaves the resumed generation pending with no active card (`resumed-delivery-pending`, exit 1); the scanner / `discord-delivery-cli.mjs reconcile` delivers it once.
- `--dry-run` runs the full validation and prints decision, subject, generations, eligibility reason and target channel; it takes no lock and writes, audits and sends nothing. Output never contains tokens or token digests.
- Old Telegram buttons stay `NOT_AUTHORITATIVE` under Discord authority; an old Discord card of the deferred generation stays resolved.
- A resumed generation exists only on Discord, so the rollback check blocks until it is resolved, even though the decision was first created on Telegram.

## 22. Rollback

```text
DISCORD_ACTIVE
  → freeze new Discord decisions
  → ensure no pending Discord authority (complete or archive)
  → explicit rollback approval
  → TELEGRAM_ACTIVE
```

What happens to pending decisions on rollback (verified by the isolated rehearsal tests in both repos):

- idea-foundry: every pending decision (loop Product, Issue Ready, completion-feedback Product, still-observed recovery) is reissued on Telegram with the **same** canonical decision identity; the Discord card is superseded and rejected by the authority gate.
- kit decisions first delivered on Telegram: the original Telegram card (canonical token) consumes again; the Discord delivery attempt stays recorded but is rejected by the authority gate, and becomes the single active card again on a later re-cutover while it is unexpired.
- kit decisions **minted under Discord authority** have no Telegram card, and only the canonical token digest is persisted, so the same decision cannot be re-sent to Telegram. Resolve them on Discord before rollback, or archive them and let the scanner mint a fresh Telegram decision (`resend`). Treat any such pending decision as a rollback blocker.
- The same holds for a **resumed generation** of a decision first created on Telegram: the actionable generation exists only on Discord. Rollback safety is judged on the current actionable generation, never on where the decision identity was first created.

Hard precondition, checked read-only before the authority file is changed back:

```bash
npm run human-decision:rollback-check -- --runtime-config <runtime-config.json>
```

`PASS` (exit 0): every unresolved kit decision's current generation still has its Telegram card. `BLOCK` (exit 2) lists each unresolved decision (decision id, repository, issue/PR, event type, actions, generation and `blocker`: `resumed-generation`, `discord-origin-generation` or `telegram-card-missing`; no tokens). Any error (exit 1) counts as `BLOCK`.

## 23. Runtime / deployment impact

| Component | Likely need | Notes |
| --- | --- | --- |
| OpenClaw gateway | restart or config reload | Discord channel enable; confirm hot reload vs restart in slice D2 |
| kit fleet-scanner LaunchAgent | reload/restart after binary/config change | Avoid during active write |
| idea-foundry supervisor | restart after IF transport change | Avoid during active gates |
| Fleet Registry file | hot read possible | Prefer re-read per tick; document caching |

**Active run restart prohibition:** do not restart OpenClaw / scanner / supervisor while `agent:implementing`, write claim `codex-running`, or Merge interaction `processing`.

## 24. Tests required (implementation phase)

- Transport abstraction: Telegram unchanged; Discord send; delivery reconcile
- Routing: A→channel A; B→channel B; missing/duplicate mapping blocked
- Authority: APPROVE/REJECT; stale; duplicate; wrong channel/repo; transport mismatch
- Gates: Product, Initial Issue, Write, Merge, Recovery, off-path
- Migration: blocked while active run; blocked with pending Telegram; idle→ready; non-authoritative smoke; cutover; rollback
- Regression: existing Telegram tests green while `TELEGRAM_ACTIVE`

## 25. Implementation slices

| Slice | Scope | Behavior change |
| --- | --- | --- |
| D1 | Transport interface + Telegram adapter behind it | None (behavior-preserving) |
| D2 | Discord notification-only + Fleet channel routing | Optional non-authority smoke only |
| D3 | Discord decision presentation + interaction ingress | Still behind flag; not live authority |
| D4 | Human Gate adapter tests (IF + kit) | Test-only until flag |
| D5 | Cutover readiness checker | Read-only |
| D6 | Controlled cutover + rollback runbook execution | Live cutover (idle window only) |

No single mega-PR.

## 26. Current transition timing / blockers

**Implementation start condition:** this design merged; live Discord coding still waits for idle.

### Current status (observed while drafting)

`DISCORD_CUTOVER_NOT_READY`

| Check | Observed |
| --- | --- |
| Habit Issue #5 | `OPEN` / `agent:pr-open` (not `agent:done`) |
| Implementation PR | draft PR `#6` open (not `MERGED`) |
| Write claim | `pr-open` / PR `#6` |
| PV1 Habit run | `WAITING_FINAL_MERGE` (`cfb-IDEA-2026-002-i3`) |
| Pending Merge Approval | expected once Merge Telegram is live for PR #6 — treat as active human gate path |
| BookShelf Issue Ready | `WAITING_AGENT_READY_CONFIRMATION`; ledger pending message **813** |
| Active implementation-ish runs | Habit merge wait + BookShelf issue-ready wait ≠ 0 idle |
| Discord OpenClaw config | Discord channel **not configured** |
| Continuous loop | `ACTIVE_RUN` (not idle) |

### Next trigger for implementation / cutover work

Habit #5 → `agent:done` **and** PR `#6` (or successor) **MERGED** **and** all pending Write/Merge/Recovery/Product/Issue Ready decisions cleared or explicitly deferred **and** readiness checker green.

## 27. Deliverables in this change

- `docs/adr/ADR-0006-discord-human-decision-transport.md`
- `docs/discord-human-decision-transport-migration.md` (this file)

No production source, config, daemon, or decision mutations.
