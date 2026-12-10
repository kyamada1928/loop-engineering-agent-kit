/**
 * Discord transport adapter via OpenClaw message send --channel discord.
 * Does not own authority; callers decide authoritative vs shadow mode.
 */

import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import { createDeliveryEvidence } from "./contract.mjs";
import { deliveryModeForTransport, normalizeAuthorityConfig } from "./authority.mjs";
import { resolveDiscordChannel } from "./routing.mjs";
import { buildDiscordDecisionCard } from "./cards.mjs";

function extractDiscordMessageReference(raw) {
  if (typeof raw !== "string" || raw.trim().length === 0) return null;
  try {
    const start = raw.indexOf("{");
    const end = raw.lastIndexOf("}");
    if (start < 0 || end <= start) return null;
    const parsed = JSON.parse(raw.slice(start, end + 1));
    const stack = [parsed];
    while (stack.length > 0) {
      const current = stack.pop();
      if (!current || typeof current !== "object") continue;
      for (const key of ["messageId", "message_id", "id"]) {
        const value = current[key];
        if (typeof value === "string" && value.length > 0 && value.length <= 160) {
          return { provider: "discord", messageId: value };
        }
        if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) {
          return { provider: "discord", messageId: String(value) };
        }
      }
      for (const value of Object.values(current)) {
        if (value && typeof value === "object") stack.push(value);
      }
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Parse the gateway `message.action` (Discord send) reply, verified live against OpenClaw:
 * `{ ok: true, result: { messageId, channelId, receipt: { primaryPlatformMessageId, ... } }, components: true }`.
 * Only this shape is accepted; `components: true` proves the form was not silently dropped.
 */
export function parseDiscordComponentsSendResponse(raw, { channelId }) {
  let parsed;
  try {
    parsed = JSON.parse(typeof raw === "string" ? raw : "");
  } catch {
    return { ok: false, reasonCode: "discord-send-response-invalid" };
  }
  const result = parsed?.result;
  if (parsed?.ok !== true || !result || typeof result !== "object") return { ok: false, reasonCode: "discord-send-response-invalid" };
  const messageId = typeof result.messageId === "string" && /^[1-9]\d{15,20}$/.test(result.messageId) ? result.messageId : null;
  if (!messageId || result.receipt?.primaryPlatformMessageId !== messageId) return { ok: true, messageId: null, reasonCode: "discord-message-id-unavailable" };
  if (result.channelId !== channelId) return { ok: false, reasonCode: "discord-send-channel-mismatch" };
  if (parsed.components !== true) return { ok: true, messageId, reasonCode: "discord-components-not-applied" };
  return { ok: true, messageId, reasonCode: null };
}

function sendDiscordComponentsCard({ channelId, card, env, spawn }) {
  const openclaw = env.AGENT_KIT_OPENCLAW_BIN || "openclaw";
  // `openclaw message send` has no component-spec flag; the gateway message.action RPC feeds
  // the same Discord send action (params.components) that presentation cards use.
  const request = {
    channel: "discord",
    action: "send",
    params: { to: `channel:${channelId}`, message: card.message, components: card.components },
    idempotencyKey: `agent-kit-discord-${crypto.randomBytes(12).toString("hex")}`,
  };
  const result = spawn(openclaw, ["gateway", "call", "message.action", "--json", "--timeout", "30000", "--params", JSON.stringify(request)], {
    env,
    encoding: "utf8",
    timeout: 35_000,
    shell: false,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.error || result.status !== 0) return null;
  const parsed = parseDiscordComponentsSendResponse(result.stdout, { channelId });
  // A delivered-but-unparseable reply must not trigger a second (fallback) card.
  if (!parsed.ok) return { ok: false, messageId: null, reasonCode: parsed.reasonCode, answerForm: false };
  return { ok: true, messageId: parsed.messageId, reasonCode: parsed.reasonCode, answerForm: parsed.reasonCode !== "discord-components-not-applied" };
}

/**
 * Send a prebuilt decision card to a Discord channel. Cards with a component spec (ANSWER form)
 * go through the gateway message.action RPC; if that fails the presentation card (all decision
 * buttons, no ANSWER form) is sent instead so the decision itself stays deliverable.
 * @returns {{ ok: boolean, messageId: string|null, reasonCode: string|null, answerForm?: boolean }}
 */
export function sendDiscordCard({ channelId, card, env = process.env, spawnSync: spawn = spawnSync }) {
  if (card.components) {
    const sent = sendDiscordComponentsCard({ channelId, card, env, spawn });
    if (sent) return sent;
  }
  const openclaw = env.AGENT_KIT_OPENCLAW_BIN || "openclaw";
  const args = [
    "message",
    "send",
    "--channel",
    "discord",
    "--target",
    `channel:${channelId}`,
    "--message",
    card.message,
    "--json",
    "--presentation",
    JSON.stringify(card.presentation),
  ];
  const result = spawn(openclaw, args, {
    env,
    encoding: "utf8",
    timeout: 30_000,
    shell: false,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.error || result.status !== 0) return { ok: false, messageId: null, reasonCode: "discord-send-failed" };
  return { ok: true, messageId: extractDiscordMessageReference(result.stdout)?.messageId ?? null, reasonCode: null, answerForm: false };
}

/**
 * Preview / dry-run Discord decision payload without sending.
 */
export function previewDiscordDecision({ envelope, tokens, registry, authorityConfig, issueUrl, prUrl }) {
  const auth = normalizeAuthorityConfig(authorityConfig ?? { authorityTransport: "telegram", discordEnabled: true });
  const mode = deliveryModeForTransport("discord", auth);
  if (!mode) {
    return { ok: false, reasonCode: "discord-delivery-disabled" };
  }
  const route = resolveDiscordChannel({ registry, repoKey: envelope.repoKey });
  if (!route.ok) return { ok: false, reasonCode: route.reasonCode, route };
  const card = buildDiscordDecisionCard({
    envelope,
    tokens,
    shadow: mode === "shadow",
    issueUrl,
    prUrl,
  });
  return {
    ok: true,
    transport: "discord",
    mode,
    authorityTransport: auth.authorityTransport,
    channelId: route.channelId,
    repository: route.repository,
    card,
    // Discord message id is delivery evidence only — never authority identity.
    authorityIdentity: {
      decisionId: envelope.decisionId,
      repository: envelope.repository,
      fingerprint: envelope.fingerprint,
    },
  };
}

/**
 * Send Discord decision via OpenClaw. Live send requires discordEnabled and a real channel mapping.
 * When dryRun=true (default for safety in this slice), returns preview only.
 */
export async function sendDiscordDecision(options = {}) {
  const dryRun = options.dryRun !== false; // default true until cutover ops enable live
  const preview = previewDiscordDecision(options);
  if (!preview.ok) return preview;
  if (dryRun) {
    return {
      ...preview,
      delivered: false,
      dryRun: true,
      delivery: createDeliveryEvidence({
        transport: "discord",
        deliveryId: crypto.randomBytes(16).toString("hex"),
        messageId: null,
        destinationId: preview.channelId,
        sendStatus: "dry-run",
        mode: preview.mode,
      }),
    };
  }
  const sent = sendDiscordCard({ channelId: preview.channelId, card: preview.card, env: options.env, spawnSync: options.spawnSync });
  if (!sent.ok) {
    return { ...preview, ok: false, reasonCode: "discord-send-failed", delivered: false };
  }
  const reference = sent.messageId ? { messageId: sent.messageId } : null;
  return {
    ...preview,
    delivered: true,
    dryRun: false,
    delivery: createDeliveryEvidence({
      transport: "discord",
      deliveryId: crypto.randomBytes(16).toString("hex"),
      messageId: reference?.messageId ?? null,
      destinationId: preview.channelId,
      sendStatus: "sent",
      mode: preview.mode,
    }),
  };
}
