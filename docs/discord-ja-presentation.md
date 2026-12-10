# Discord Human-Facing Presentation (ja-JP)

Discord に人間向けに表示するメッセージ（Human Decision card / 結果カード / ephemeral ACK / operational notification / 将来の HABIT Operations Loop notification）は、既定ロケール **ja-JP** の presentation layer を通して表示する。

## 開発ルール

- 新しい Discord human-facing message は、producer に日本語文言を直接書かず、presentation layer を使う。
  - koki-agent-kit: `scripts/human-decision-transport/discord-presenter.mjs`
  - idea-foundry: `scripts/discord_presentation.py`（同じ文言契約の Python 実装）
- 文言の追加・変更は presenter 内のカタログ（ボタン、結果、ACK、reason code、operational notice）で行う。
- 日本語レンダリングに失敗した場合は canonical English にフォールバックする。フォールバックは表示だけの問題で、decision の consume / authority / ledger には影響させない。
- Telegram の表示は変更しない。日本語 presenter は Discord transport でだけ使う。

## 変更しないもの（canonical / machine-readable）

decision id、interaction id、delivery id、run / proposal / product / work item / candidate id、repository、branch、commit SHA、Issue / PR 番号、callback token namespace、`authorityTransport`、`reasonCode`、enum、state machine の値、lifecycle label、audit event 名、JSON key / schema field、CLI の machine-readable 出力、ledger 表現、internal log。

日本語は canonical value の **横に** presentation label として付ける。

```text
状態: Product Decision の判断待ち（`WAITING_PRODUCT_DECISION`）
詳細: reasonCode = `verification-failed`
```

## Architecture

```text
Canonical Domain Data (envelope / ledger / run state)
        ↓
Human Message Model (decisionType, subject, summary facts, presentation context)
        ↓
Discord Presenter (locale = ja-JP, English fallback)
        ↓
OpenClaw Discord send / respond.followUp / respond.editMessage
```

| API (`discord-presenter.mjs`) | 用途 |
| --- | --- |
| `renderDecisionCard({ locale, envelope, shadow, context, fallback })` | Human Decision card 本文 |
| `actionLabel(action, { decisionType })` | ボタン表示名（`value` / canonical action は不変） |
| `renderDecisionResultText` / `decisionResultLabel` | 判断後の結果カード |
| `renderInteractionAck({ locale, result, context, fallback })` | ephemeral ACK |
| `renderOperationalNotice({ locale, noticeType, context })` | operational / HABIT Ops notification |
| `renderPublishApprovalCard({ locale, model })` | 将来の HABIT Ops Publish Approval |
| `reasonCodeLabel(reasonCode)` | reason code の日本語説明（code 自体も必ず表示） |
| `formatJst(value)` | 表示用 JST（保存は UTC のまま） |

カード本文の順序: タイトル → 対象（Repository / Issue / PR / 判断ID）→ 内容（実装内容・分析結果・検証結果・停止理由など）→ 原文 → 識別情報 → この判断のあと。英語の JSON / payload をそのまま本文に貼らない。

### Source text

- 既知のテンプレート文（例: `Agent analysis completed`, `Verification: PASS`）は日本語に置き換え、値は `` `PASS` `` のように原文のまま残す。
- 未知の文・自由記述（Issue タイトル、提案の目的、受け入れ条件など）は推測で翻訳・補完せず、そのまま、または「原文:」として表示する。リスク・受け入れ条件・今回やらないことを弱めたり削ったりしない。

### ボタン

| canonical action | 表示 |
| --- | --- |
| `APPROVE` | ✅ 承認（Write Approval: ✅ 実装を承認 / Issue Ready: ✅ Issue作成を承認） |
| `REJECT` / `DECLINE` | ❌ 却下 |
| `DEFER` | ⏸ 保留 |
| `MERGE` | ✅ マージ |
| `ANSWER` | 💬 補足を送る |
| `PUBLISH` | 📣 投稿を承認 |
| `RECOVER` | ♻️ 復旧を承認 |
| `CANCEL` | 🚫 キャンセル |
| `ACKNOWLEDGE` | ✅ 確認（cutover smoke: 🧪 確認（テスト専用）） |
| `REANALYZE` / `STOP` | 🔁 再分析 / ⏹ 停止 |

### 既送信カード

既に送信済みのカードは編集しない。新規 delivery / replacement / redelivery から日本語が適用される。localization 確認のためだけに Human Decision を作成・再送しない。

## Inventory (Discord human-facing output paths)

| Producer | Message Type | Destination | Before | Human-facing | Localized |
| --- | --- | --- | --- | --- | --- |
| koki-agent-kit `discord-delivery.mjs` → `cards.mjs` | Write Approval card | repo channel (Fleet route) | English body, ja buttons | yes | yes |
| koki-agent-kit `discord-delivery.mjs` → `cards.mjs` | Merge Approval card | repo channel | English body | yes | yes |
| koki-agent-kit `discord-delivery.mjs` → `cards.mjs` | Recovery card (blocked / failed, `REANALYZE` / `STOP`) | repo channel | English body | yes | yes |
| koki-agent-kit `discord-delivery.mjs` → `cards.mjs` | Implementing / running STOP card | repo channel | English body | yes | yes |
| koki-agent-kit `cards.mjs` | ANSWER modal (trigger / title / field) | repo channel | ja | yes | yes |
| koki-agent-kit `cards.mjs` | SHADOW banner (Telegram authority only) | repo channel | English | yes | yes |
| koki-agent-kit `cutover-smoke.mjs` | Cutover smoke card (test only) | repo channel | English | yes | yes |
| koki-agent-kit `deferred-resume.mjs` | Resumed DEFERRED decision (same card builder) | repo channel | English body | yes | yes |
| koki-agent-kit plugin `card-completion.mjs` | Result card (`editMessage`) | clicked card | English | yes | yes |
| koki-agent-kit plugin `discord-authority.mjs` / `openclaw-discord-inbound.mjs` / `ingress.mjs` | ephemeral ACK (consumed / already processed / rejected / NOT_AUTHORITATIVE) | ephemeral `followUp` | English | yes | yes (at the plugin boundary) |
| koki-agent-kit plugin → idea-foundry ingress | ephemeral ACK for `m8:` / `pv1:` | ephemeral `followUp` | English (ingress `ack`) | yes | yes (mapped from `reasonCode` / action; ingress JSON unchanged) |
| koki-agent-kit `preview-cli.mjs` | dry-run preview JSON | stdout | English | no (machine-readable) | no |
| koki-agent-kit plugin logs / audit / CLI JSON | internal | logs / files / stdout | English | no | no |
| koki-agent-kit `telegram-notify` → `discord-lifecycle-notice.mjs` | lifecycle stop notice (`agent:blocked` / `agent:failed` without a Recovery Decision, e.g. `repository-behind`) | repo channel (Fleet route) | none (Telegram only before) | yes | yes |
| koki-agent-kit `telegram-notify` (non-actionable notifications) | operational notification | Telegram | ja / English | Telegram | unchanged (compatibility copy, not authoritative) |
| idea-foundry | Product Decision / Issue Ready / Recovery / Completion Feedback | idea-foundry channel | see idea-foundry `docs/OPERATIONS.md` | yes | yes (idea-foundry PR) |
| example-habit-tracker | (no Discord output yet) | — | — | — | future: use this presenter |

Lifecycle stop notices are the first operational (non-decision) Discord producer.

- **When:** an Issue stops as `agent:blocked` or `agent:failed` and no Discord Recovery Decision exists for it, while Discord holds Human Decision authority.
- **Where:** the repository's Fleet route (`discordChannelId`). A missing, inactive or shared route, or a repository identity mismatch, sends nothing (fail closed).
- **What:** a ja-JP `renderOperationalNotice` text (title, Repository, Issue, Run, state, cause, `reasonCode`, next action, JST time) plus the GitHub Issue link. It has no decision buttons, so it never creates or duplicates a Human Decision.
- **Once:** one notice per notification event key, recorded as `discord-notice.json` in the event's notification directory. Telegram failures and `--resend` do not resend it; a failed Discord send is retried on the next delivery attempt.
- **Telegram:** still gets the ordinary English notice for compatibility. It is not authoritative.

The rest of the operational / HABIT Ops notice catalog exists so that future producers use the same presentation layer.
