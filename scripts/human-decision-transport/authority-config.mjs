/**
 * Human Decision authority configuration.
 * The single switch is `<stateRoot>/human-decision/authority.json` (owner-only), shared by
 * the OpenClaw plugin, every scanner runtime config that uses the same state root, and
 * idea-foundry. A missing file keeps the legacy Telegram authority; a present but invalid
 * or ambiguous file resolves to no authority so neither transport may consume or receive
 * actionable cards.
 */

import fs from "node:fs";
import path from "node:path";

const SNOWFLAKE = /^[1-9]\d{15,20}$/;
const TRANSPORTS = new Set(["telegram", "discord"]);
const ALLOWED_KEYS = new Set(["schemaVersion", "authorityTransport", "discord"]);
const ALLOWED_DISCORD_KEYS = new Set(["guildId", "allowedUserIds"]);
export const AUTHORITY_FILE_RELATIVE_PATH = path.join("human-decision", "authority.json");
export const DEFAULT_DISCORD_COMPONENT_TTL_MS = 30 * 60 * 1000;
export const MAX_DISCORD_COMPONENT_TTL_MS = 24 * 60 * 60 * 1000;

function invalid(reasonCode) {
  return { ok: false, authorityTransport: null, discord: null, reasonCode, source: "authority-file" };
}

const DEFAULT_AUTHORITY = Object.freeze({ ok: true, authorityTransport: "telegram", discord: null, reasonCode: null, source: "default" });

/** Validate an authority document (`{ schemaVersion: 1, authorityTransport, discord? }`). */
export function resolveHumanDecisionAuthority(document) {
  if (!document || typeof document !== "object" || Array.isArray(document)) return invalid("human-decision-authority-invalid");
  if (Object.keys(document).some((key) => !ALLOWED_KEYS.has(key))) return invalid("human-decision-authority-ambiguous");
  if (document.schemaVersion !== 1 || !TRANSPORTS.has(document.authorityTransport)) return invalid("human-decision-authority-invalid");
  let discord = null;
  if (document.discord !== undefined) {
    const block = document.discord;
    if (!block || typeof block !== "object" || Array.isArray(block) || Object.keys(block).some((key) => !ALLOWED_DISCORD_KEYS.has(key))) {
      return invalid("discord-authority-config-invalid");
    }
    const { guildId, allowedUserIds } = block;
    if (typeof guildId !== "string" || !SNOWFLAKE.test(guildId)) return invalid("discord-guild-invalid");
    if (!Array.isArray(allowedUserIds) || allowedUserIds.length === 0) return invalid("discord-allowlist-invalid");
    if (!allowedUserIds.every((id) => typeof id === "string" && SNOWFLAKE.test(id))) return invalid("discord-allowlist-invalid");
    discord = { guildId, allowedUserIds: [...new Set(allowedUserIds)] };
  }
  if (document.authorityTransport === "discord" && !discord) return invalid("discord-authority-config-missing");
  return { ok: true, authorityTransport: document.authorityTransport, discord, reasonCode: null, source: "authority-file" };
}

export function humanDecisionAuthorityPath(stateRoot) {
  return path.join(stateRoot, AUTHORITY_FILE_RELATIVE_PATH);
}

/** Read the shared authority switch from a kit state root. */
export function readHumanDecisionAuthorityFromStateRoot(stateRoot) {
  if (typeof stateRoot !== "string" || !path.isAbsolute(stateRoot)) return invalid("state-root-invalid");
  const file = humanDecisionAuthorityPath(stateRoot);
  let info;
  try {
    info = fs.lstatSync(file);
  } catch (error) {
    if (error?.code === "ENOENT") return { ...DEFAULT_AUTHORITY };
    return invalid("human-decision-authority-unreadable");
  }
  if (!info.isFile()) return invalid("human-decision-authority-invalid");
  if ((info.mode & 0o077) !== 0) return invalid("human-decision-authority-permissions");
  let document;
  try {
    document = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return invalid("human-decision-authority-invalid");
  }
  return resolveHumanDecisionAuthority(document);
}

/**
 * @param {string|null|undefined} runtimeConfigPath
 * @param {(path: string) => object} readConfig owner-only runtime config reader
 */
export function readHumanDecisionAuthority(runtimeConfigPath, readConfig) {
  if (typeof runtimeConfigPath !== "string" || runtimeConfigPath.length === 0) {
    return { ...DEFAULT_AUTHORITY, source: "no-runtime-config", runtimeConfig: null };
  }
  let runtimeConfig;
  try {
    runtimeConfig = readConfig(runtimeConfigPath);
  } catch {
    return { ...invalid("runtime-config-invalid"), runtimeConfig: null };
  }
  return { ...authorityForRuntimeConfig(runtimeConfig), runtimeConfig };
}

/** Authority for an already-validated runtime config (uses its state root). */
export function authorityForRuntimeConfig(runtimeConfig) {
  // A per-runtime-config switch would let scanners disagree; only the state-root file is honored.
  if (runtimeConfig?.humanDecision !== undefined) return invalid("human-decision-config-relocated");
  return readHumanDecisionAuthorityFromStateRoot(runtimeConfig?.stateRoot);
}

export function transportMayConsume(authority, transport) {
  return Boolean(authority?.ok) && authority.authorityTransport === transport;
}

/** Effective OpenClaw component TTL (`channels.discord.agentComponents.ttlMs`, max 24h). */
export function resolveDiscordComponentTtlMs(openclawConfig) {
  const ttlMs = openclawConfig?.channels?.discord?.agentComponents?.ttlMs;
  if (typeof ttlMs !== "number" || !Number.isFinite(ttlMs) || ttlMs <= 0) return DEFAULT_DISCORD_COMPONENT_TTL_MS;
  return Math.min(Math.floor(ttlMs), MAX_DISCORD_COMPONENT_TTL_MS);
}
