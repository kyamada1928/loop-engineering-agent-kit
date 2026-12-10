/**
 * Single authoritative Human Decision transport.
 * Transport delivery and authority are separate concepts.
 */

export const TRANSPORTS = Object.freeze(["telegram", "discord"]);
export const DELIVERY_MODES = Object.freeze(["authoritative", "shadow"]);

export function normalizeAuthorityConfig(config = {}) {
  const authorityTransport = config.authorityTransport ?? config.authority_transport ?? "telegram";
  const telegramEnabled = config.telegramEnabled ?? config.telegram?.enabled ?? true;
  const discordEnabled = config.discordEnabled ?? config.discord?.enabled ?? false;
  if (!TRANSPORTS.includes(authorityTransport)) {
    throw new Error(`Invalid authorityTransport: ${authorityTransport}`);
  }
  // Fail closed on dual authority.
  if (config.authorityTransportTelegram === true && config.authorityTransportDiscord === true) {
    throw new Error("Dual authoritative transports are forbidden");
  }
  if (Array.isArray(config.authorityTransports) && config.authorityTransports.length > 1) {
    throw new Error("Dual authoritative transports are forbidden");
  }
  return {
    authorityTransport,
    telegramEnabled: Boolean(telegramEnabled),
    discordEnabled: Boolean(discordEnabled),
  };
}

export function assertSingleAuthority(config = {}) {
  return normalizeAuthorityConfig(config);
}

/**
 * Whether an inbound interaction on `interactionTransport` may mutate canonical decisions.
 */
export function isAuthoritativeInteraction(interactionTransport, config = {}) {
  const normalized = normalizeAuthorityConfig(config);
  if (!TRANSPORTS.includes(interactionTransport)) return false;
  return normalized.authorityTransport === interactionTransport;
}

export function deliveryModeForTransport(transport, config = {}) {
  const normalized = normalizeAuthorityConfig(config);
  if (transport === normalized.authorityTransport) return "authoritative";
  if (transport === "discord" && normalized.discordEnabled) return "shadow";
  if (transport === "telegram" && normalized.telegramEnabled && normalized.authorityTransport !== "telegram") {
    return "shadow";
  }
  return null;
}
