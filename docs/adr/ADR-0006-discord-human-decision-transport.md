# ADR-0006: Discord Human Decision Transport

## Status

Accepted (implementation in progress — Discord transport code lands behind non-authoritative / dry-run defaults; Telegram remains sole Human Authority until explicit cutover)

## Context

Production V1.1 currently uses Telegram + OpenClaw as the Human Decision Interface for both:

- `idea-foundry` product/lifecycle gates (Product Decision, Issue Ready, completion feedback, continuous-loop recovery)
- `koki-agent-kit` coding gates (Write Approval, Merge Approval, blocked recovery, failed notifications)

OpenClaw already exposes Discord as a send channel (`openclaw message send --channel discord`) and shared button `presentation` payloads. Discord is not yet configured in the local OpenClaw channel set (Telegram-only today).

Telegram identity (`message_id`, `chat_id`, `m8:v1:*` / `ak:*` callback strings) has leaked into lifecycle wording and delivery ledgers. A Discord migration must not recreate dual authority or mid-run transport mixing.

## Decision

1. Introduce a transport-neutral Human Decision contract. Canonical decisions carry `decision_id`, `repoKey` / repository identity, `decision_type`, actions, fingerprint / authority binding, and status. Transport delivery evidence (`messageId`, `channelId` / `chat_id`, provider) is subordinate and never becomes decision identity.

2. Operating model after cutover: **one repository = one Discord channel**. All human decisions and repository-scoped status notifications for that repo route to its mapped channel.

3. After cutover, **Discord interaction is Human Authority**. Telegram is disabled for **new** interactive decisions. No dual-active interactive decisions across Telegram and Discord.

4. Cutover is **idle-only**. While any active implementation, pending Write/Merge/Recovery/Product/Issue Ready decision, or unresolved off-path incident exists, status is `DISCORD_CUTOVER_NOT_READY`.

5. Pending Telegram interactive decisions are **migration blockers**. They are finished on Telegram or cancelled/archived and replaced by a **new** Discord decision identity. No silent copy of Telegram pending buttons into Discord.

6. Interactive Human Gates do **not** automatic-fallback to Telegram on Discord send failure. Operator recovery only.

7. Fleet Registry (`~/.config/koki-agent-kit/fleet-registry.json`) is the preferred SoT extension point for `repoKey → discordChannelId` routing. Missing / duplicate / ambiguous mapping fails closed.

8. Implementation is deferred to post-idle slices documented in `docs/discord-human-decision-transport-migration.md`. This ADR does not authorize live Discord traffic, Telegram disablement, or runtime mutation.

## Consequences

- kit and idea-foundry must adapt notify/action/ingress layers behind a shared transport contract before Discord authority is enabled.
- Existing Telegram tests and behavior remain the sole live path until an explicit cutover state transition.
- OpenClaw Discord channel configuration and bot credentials remain outside git; mapping stores channel IDs only.
- ADR-0001’s Telegram mobile interface role is superseded for interactive gates only after `DISCORD_ACTIVE`; GitHub remains development lifecycle SoT.

## References

- `docs/discord-human-decision-transport-migration.md`
- ADR-0001 (self-hosted orchestration / Telegram interface history)
- ADR-0005 (Fleet Registry as routing extension point)
- `docs/production-v1-system-spec.md` (Human Gate inventory)
- idea-foundry: `scripts/m8_callback_ingress.py`, `scripts/production_v1_telegram_ledger.py`, `docs/OPERATIONS.md`
