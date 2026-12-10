/**
 * Discord interaction ingress.
 * Parses wire callbacks, validates transport binding, enforces single authority.
 * When authorityTransport !== discord, mutations are refused (SHADOW / NOT_AUTHORITATIVE).
 */

import { isAuthoritativeInteraction, normalizeAuthorityConfig } from "./authority.mjs";

export function parseDiscordCallbackData(data) {
  if (typeof data !== "string" || data.length === 0) return null;
  if (data.startsWith("ak:")) {
    return { kind: "kit-token", token: data.slice(3), wire: data };
  }
  if (data.startsWith("m8:") || data.startsWith("pv1:")) {
    return { kind: "idea-foundry", wire: data };
  }
  return null;
}

/**
 * Handle a Discord button interaction against a pending decision lookup.
 * @param {object} options
 * @param {string} options.callbackData
 * @param {string} [options.channelId]
 * @param {string} [options.interactionId] Discord interaction id (delivery evidence only)
 * @param {string} [options.messageId] Discord message id (delivery evidence only)
 * @param {object} [options.authorityConfig]
 * @param {function} [options.lookupDecision] async/sync ({ token, wire }) => decision|null
 * @param {function} [options.consumeDecision] only called when authoritative
 * @param {Set<string>|string[]} [options.seenInteractionIds] replay set
 * @param {string} [options.expectedChannelId]
 * @param {object} [options.currentFingerprint] { expectedHeadSha, analysisId, approvalContextDigest }
 */
export async function handleDiscordInteraction(options = {}) {
  const parsed = parseDiscordCallbackData(options.callbackData);
  if (!parsed) {
    return { handled: true, result: "rejected", reasonCode: "not-agent-kit-callback", mutated: false };
  }

  const auth = normalizeAuthorityConfig(options.authorityConfig ?? { authorityTransport: "telegram" });
  const interactionId = options.interactionId ?? null;

  // Authority is checked before any decision lookup so a non-authoritative transport never reads or mutates the ledger.
  if (!isAuthoritativeInteraction("discord", auth)) {
    return {
      handled: true,
      result: "not-authoritative",
      reasonCode: "shadow-or-wrong-authority",
      mutated: false,
      authorityTransport: auth.authorityTransport,
      interactionTransport: "discord",
      // Discord message / interaction ids are evidence only.
      deliveryEvidence: {
        transport: "discord",
        interactionId,
        messageId: options.messageId ?? null,
        channelId: options.channelId ?? null,
      },
      decisionId: null,
      ack: "SHADOW / NOT_AUTHORITATIVE — Discord is not the Human Authority; decision not consumed",
    };
  }

  const seen = options.seenInteractionIds;
  if (interactionId && seen) {
    const set = seen instanceof Set ? seen : new Set(seen);
    if (set.has(interactionId)) {
      return {
        handled: true,
        result: "already-processed",
        reasonCode: "duplicate-interaction",
        mutated: false,
        ack: "Already processed",
      };
    }
    set.add(interactionId);
  }

  if (options.expectedChannelId && options.channelId && options.channelId !== options.expectedChannelId) {
    return { handled: true, result: "rejected", reasonCode: "wrong-channel", mutated: false };
  }

  const decision = options.lookupDecision
    ? await options.lookupDecision({ token: parsed.token, wire: parsed.wire, kind: parsed.kind })
    : options.decision ?? null;

  if (!decision) {
    return { handled: true, result: "rejected", reasonCode: "unknown-decision", mutated: false };
  }

  // Stale fingerprint / HEAD / analysis
  const current = options.currentFingerprint ?? {};
  const bound = decision.fingerprint ?? {};
  if (bound.expectedHeadSha && current.expectedHeadSha && bound.expectedHeadSha !== current.expectedHeadSha) {
    return { handled: true, result: "rejected", reasonCode: "stale-head", mutated: false, ack: "Stale HEAD" };
  }
  if (bound.analysisId && current.analysisId && bound.analysisId !== current.analysisId) {
    return { handled: true, result: "rejected", reasonCode: "stale-analysis", mutated: false, ack: "Stale analysis" };
  }
  if (
    bound.approvalContextDigest
    && current.approvalContextDigest
    && bound.approvalContextDigest !== current.approvalContextDigest
  ) {
    return {
      handled: true,
      result: "rejected",
      reasonCode: "stale-analysis",
      mutated: false,
      ack: "Stale analysis",
    };
  }

  if (typeof options.consumeDecision !== "function") {
    return { handled: true, result: "rejected", reasonCode: "consume-handler-missing", mutated: false };
  }
  const consumed = await options.consumeDecision({
    decision,
    parsed,
    interactionId,
    messageId: options.messageId ?? null,
    channelId: options.channelId ?? null,
  });
  return {
    handled: true,
    result: consumed?.result ?? "consumed",
    reasonCode: consumed?.reasonCode ?? null,
    mutated: consumed?.mutated !== false,
    decisionId: decision.decisionId ?? null,
    ack: consumed?.ack ?? "Accepted",
  };
}

/**
 * Telegram-side guard for post-cutover: refuse mutation when authority is Discord.
 */
export function assertTelegramMayMutate(authorityConfig = {}) {
  if (!isAuthoritativeInteraction("telegram", authorityConfig)) {
    return {
      allowed: false,
      reasonCode: "telegram-not-authoritative",
      authorityTransport: normalizeAuthorityConfig(authorityConfig).authorityTransport,
    };
  }
  return { allowed: true, reasonCode: null };
}
