/**
 * Resolve repository → Discord channel from Fleet Registry (preferred SoT).
 * Channel ids only; never tokens. Fail closed on missing/ambiguous mapping.
 */

export function discordChannelIdFromRepositoryEntry(entry) {
  if (!entry || typeof entry !== "object") return null;
  if (typeof entry.discordChannelId === "string" && entry.discordChannelId) return entry.discordChannelId;
  if (typeof entry.routing?.discordChannelId === "string" && entry.routing.discordChannelId) {
    return entry.routing.discordChannelId;
  }
  return null;
}

/**
 * @param {object} options
 * @param {object} options.registry Fleet registry object or { repositories: [...] }
 * @param {string} options.repoKey
 */
export function resolveDiscordChannel({ registry, repoKey }) {
  if (typeof repoKey !== "string" || !repoKey) throw new Error("repoKey is required");
  const repositories = registry?.repositories;
  if (!Array.isArray(repositories)) throw new Error("Fleet registry repositories must be an array");
  const matches = repositories.filter((entry) => entry?.repoKey === repoKey);
  if (matches.length === 0) {
    return { ok: false, reasonCode: "repo-not-in-registry", channelId: null };
  }
  if (matches.length > 1) {
    return { ok: false, reasonCode: "duplicate-repoKey", channelId: null };
  }
  const entry = matches[0];
  if (entry.state !== "ACTIVE") {
    return { ok: false, reasonCode: "repo-not-active", channelId: null, state: entry.state };
  }
  const channelId = discordChannelIdFromRepositoryEntry(entry);
  if (!channelId) {
    return { ok: false, reasonCode: "discord-channel-unmapped", channelId: null };
  }
  // Ambiguity: same channel claimed by another ACTIVE repo
  const collisions = repositories.filter(
    (other) =>
      other?.repoKey !== repoKey
      && other?.state === "ACTIVE"
      && discordChannelIdFromRepositoryEntry(other) === channelId,
  );
  if (collisions.length > 0) {
    return { ok: false, reasonCode: "discord-channel-shared", channelId: null };
  }
  return {
    ok: true,
    reasonCode: null,
    channelId,
    repository: entry.identity,
    repoKey: entry.repoKey,
  };
}
