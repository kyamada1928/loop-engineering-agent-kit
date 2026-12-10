import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export const FLEET_REGISTRY_SCHEMA_VERSION = 1;
export const FLEET_REGISTRY_STATES = ["DISCOVERED", "ONBOARDING", "ACTIVE", "BLOCKED", "DISABLED"];
export const DEFAULT_REGISTRY_PATH = path.join(os.homedir(), ".config", "koki-agent-kit", "fleet-registry.json");

const ownerRepoPattern = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/;
const repoKeyPattern = /^[a-z0-9-]+$/;
const registryKeys = new Set(["schemaVersion", "repositories"]);
const repositoryKeys = new Set([
  "repoKey",
  "owner",
  "repo",
  "identity",
  "local",
  "defaultBranch",
  "state",
  "discoveredAt",
  "activatedAt",
  "lastHealthCheckAt",
  "reasonCode",
  // Optional Discord Human Decision Transport routing (channel ids only; never tokens).
  "discordChannelId",
  "routing",
]);
const localKeys = new Set(["path", "realPath"]);
const routingKeys = new Set(["discordChannelId"]);
const discordChannelIdPattern = /^[0-9]{5,32}$/;
const allowedTransitions = new Map([
  ["DISCOVERED", new Set(["ONBOARDING", "BLOCKED", "DISABLED"])],
  ["ONBOARDING", new Set(["ACTIVE", "BLOCKED", "DISABLED"])],
  ["ACTIVE", new Set(["BLOCKED", "DISABLED"])],
  ["BLOCKED", new Set(["ONBOARDING", "DISABLED"])],
  ["DISABLED", new Set(["DISCOVERED"])],
]);

function assertPlainObject(value, label) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${label} must be an object`);
}

function assertKnownKeys(value, allowed, label) {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw new Error(`Unknown ${label} field: ${key}`);
  }
}

function parseOwnerRepo(identity) {
  const match = ownerRepoPattern.exec(String(identity || ""));
  if (!match) throw new Error("Malformed GitHub owner/repo");
  return { owner: match[1], repo: match[2], identity: `${match[1]}/${match[2]}` };
}

function canonicalLocalPath(localPath) {
  if (typeof localPath !== "string" || !path.isAbsolute(localPath)) throw new Error("Local repository path must be absolute");
  return fs.existsSync(localPath) ? fs.realpathSync(localPath) : path.resolve(localPath);
}

function assertTimestampOrNull(value, field) {
  if (value === null) return;
  if (typeof value !== "string" || Number.isNaN(Date.parse(value))) throw new Error(`${field} must be an ISO timestamp or null`);
}

function normalizeTimestamp(value, fallback) {
  if (value === undefined || value === null) return fallback;
  assertTimestampOrNull(value, "timestamp");
  return value;
}

function validateRepository(repository) {
  assertPlainObject(repository, "Fleet repository");
  assertKnownKeys(repository, repositoryKeys, "Fleet repository");
  if (!repoKeyPattern.test(repository.repoKey)) throw new Error("Invalid repoKey");
  const identity = parseOwnerRepo(repository.identity);
  if (repository.owner !== identity.owner || repository.repo !== identity.repo) {
    throw new Error("Repository identity fields do not match");
  }
  assertPlainObject(repository.local, "Fleet repository local identity");
  assertKnownKeys(repository.local, localKeys, "Fleet repository local identity");
  if (typeof repository.local.path !== "string" || !path.isAbsolute(repository.local.path)) {
    throw new Error("Local repository path must be absolute");
  }
  if (typeof repository.local.realPath !== "string" || !path.isAbsolute(repository.local.realPath)) {
    throw new Error("Local repository realPath must be absolute");
  }
  if (repository.defaultBranch !== null && typeof repository.defaultBranch !== "string") {
    throw new Error("defaultBranch must be a string or null");
  }
  if (!FLEET_REGISTRY_STATES.includes(repository.state)) throw new Error("Invalid Fleet state");
  repository.activatedAt ??= null;
  repository.lastHealthCheckAt ??= null;
  repository.reasonCode ??= null;
  assertTimestampOrNull(repository.discoveredAt, "discoveredAt");
  assertTimestampOrNull(repository.activatedAt, "activatedAt");
  assertTimestampOrNull(repository.lastHealthCheckAt, "lastHealthCheckAt");
  if (repository.reasonCode !== null && typeof repository.reasonCode !== "string") {
    throw new Error("reasonCode must be a string or null");
  }
  if (Object.hasOwn(repository, "discordChannelId") && repository.discordChannelId != null) {
    if (typeof repository.discordChannelId !== "string" || !discordChannelIdPattern.test(repository.discordChannelId)) {
      throw new Error("discordChannelId must be a numeric Discord channel id string or null");
    }
  }
  if (Object.hasOwn(repository, "routing")) {
    if (repository.routing === null) {
      // allow explicit null clear
    } else {
      assertPlainObject(repository.routing, "Fleet repository routing");
      assertKnownKeys(repository.routing, routingKeys, "Fleet repository routing");
      if (Object.hasOwn(repository.routing, "discordChannelId") && repository.routing.discordChannelId != null) {
        if (
          typeof repository.routing.discordChannelId !== "string"
          || !discordChannelIdPattern.test(repository.routing.discordChannelId)
        ) {
          throw new Error("routing.discordChannelId must be a numeric Discord channel id string or null");
        }
      }
    }
  }
  return repository;
}

export function createEmptyRegistry() {
  return { schemaVersion: FLEET_REGISTRY_SCHEMA_VERSION, repositories: [] };
}

export function validateRegistry(registry) {
  assertPlainObject(registry, "Fleet registry");
  assertKnownKeys(registry, registryKeys, "Fleet registry");
  if (registry.schemaVersion !== FLEET_REGISTRY_SCHEMA_VERSION) throw new Error("Unsupported Fleet registry schemaVersion");
  if (!Array.isArray(registry.repositories)) throw new Error("Fleet registry repositories must be an array");

  const repoKeys = new Set();
  const identities = new Set();
  const localIdentities = new Set();
  const discordChannels = new Map();
  for (const repository of registry.repositories) {
    validateRepository(repository);
    if (repoKeys.has(repository.repoKey)) throw new Error("Duplicate repoKey");
    repoKeys.add(repository.repoKey);
    const identity = repository.identity.toLowerCase();
    if (identities.has(identity)) throw new Error("Duplicate GitHub identity");
    identities.add(identity);
    const localIdentity = repository.local.realPath;
    if (localIdentities.has(localIdentity)) throw new Error("Duplicate local identity");
    localIdentities.add(localIdentity);
    const channelId = repositoryDiscordChannelId(repository);
    if (channelId && repository.state === "ACTIVE") {
      if (discordChannels.has(channelId)) {
        throw new Error(`Duplicate Discord channel mapping: ${channelId}`);
      }
      discordChannels.set(channelId, repository.repoKey);
    }
  }
  return registry;
}

export async function loadRegistry(options = {}) {
  const registryPath = options.registryPath || DEFAULT_REGISTRY_PATH;
  try {
    const source = await fsp.readFile(registryPath, "utf8");
    let parsed;
    try {
      parsed = JSON.parse(source);
    } catch {
      throw new Error("Fleet registry is corrupted JSON");
    }
    return validateRegistry(parsed);
  } catch (error) {
    if (error && error.code === "ENOENT") return createEmptyRegistry();
    throw error;
  }
}

export function listRepositories(registry) {
  return [...validateRegistry(registry).repositories].sort((a, b) => a.repoKey.localeCompare(b.repoKey));
}

export function getRepository(registry, repoKeyOrIdentity) {
  validateRegistry(registry);
  const key = String(repoKeyOrIdentity);
  return registry.repositories.find(
    (repository) => repository.repoKey === key || repository.identity.toLowerCase() === key.toLowerCase(),
  );
}

function cloneRegistry(registry) {
  return JSON.parse(JSON.stringify(validateRegistry(registry)));
}

export function registerDiscoveredRepository(registry, discovered, options = {}) {
  const next = cloneRegistry(registry);
  if (typeof discovered.repoKey !== "string" || !repoKeyPattern.test(discovered.repoKey)) throw new Error("Invalid repoKey");
  const identity = parseOwnerRepo(discovered.githubOwnerRepo);
  const localPath = String(discovered.localPath || "");
  const localRealPath = canonicalLocalPath(localPath);
  const now = options.now || discovered.discoveredAt || new Date().toISOString();
  assertTimestampOrNull(now, "discoveredAt");

  if (next.repositories.some((repository) => repository.repoKey === discovered.repoKey)) throw new Error("Duplicate repoKey");
  if (next.repositories.some((repository) => repository.identity.toLowerCase() === identity.identity.toLowerCase())) {
    throw new Error("Duplicate GitHub identity");
  }
  if (next.repositories.some((repository) => repository.local.realPath === localRealPath)) throw new Error("Duplicate local identity");

  next.repositories.push({
    repoKey: discovered.repoKey,
    owner: identity.owner,
    repo: identity.repo,
    identity: identity.identity,
    local: {
      path: localPath,
      realPath: localRealPath,
    },
    defaultBranch: discovered.defaultBranch ?? null,
    state: "DISCOVERED",
    discoveredAt: now,
    activatedAt: null,
    lastHealthCheckAt: null,
    reasonCode: null,
  });
  return validateRegistry(next);
}

export function transitionRepositoryState(registry, repoKey, targetState, options = {}) {
  if (!FLEET_REGISTRY_STATES.includes(targetState)) throw new Error("Invalid Fleet state");
  const next = cloneRegistry(registry);
  const repository = getRepository(next, repoKey);
  if (!repository) throw new Error("Fleet repository not found");
  if (!allowedTransitions.get(repository.state)?.has(targetState)) throw new Error("Invalid Fleet state transition");
  repository.state = targetState;
  repository.reasonCode = options.reasonCode ?? repository.reasonCode;
  if (targetState === "ACTIVE") repository.activatedAt = normalizeTimestamp(options.now, new Date().toISOString());
  if (targetState === "DISCOVERED") repository.activatedAt = null;
  return validateRegistry(next);
}

export function disableRepository(registry, repoKey, reasonCode = "disabled", options = {}) {
  return transitionRepositoryState(registry, repoKey, "DISABLED", { ...options, reasonCode });
}

export function repositoryDiscordChannelId(repository) {
  return (
    (typeof repository.discordChannelId === "string" && repository.discordChannelId)
    || (typeof repository.routing?.discordChannelId === "string" && repository.routing.discordChannelId)
    || null
  );
}

export function setRepositoryDiscordChannel(registry, repoKey, channelId) {
  const next = cloneRegistry(registry);
  const repository = getRepository(next, repoKey);
  if (!repository) throw new Error("Fleet repository not found");
  if (repository.state !== "ACTIVE") throw new Error("Discord channel routing requires an ACTIVE Fleet repository");
  if (typeof channelId !== "string" || !discordChannelIdPattern.test(channelId)) {
    throw new Error("discordChannelId must be a numeric Discord channel id string");
  }
  const nested = repository.routing?.discordChannelId;
  if (typeof nested === "string" && nested && nested !== channelId) {
    throw new Error("Conflicting routing.discordChannelId already set");
  }
  const sharedWith = next.repositories.find(
    (other) => other.repoKey !== repository.repoKey && repositoryDiscordChannelId(other) === channelId,
  );
  if (sharedWith) throw new Error(`Duplicate Discord channel mapping: ${channelId}`);
  repository.discordChannelId = channelId;
  return validateRegistry(next);
}

export function detectDrift(repository, observed) {
  validateRepository(repository);
  const drift = [];
  if (observed.localPath && canonicalLocalPath(observed.localPath) !== repository.local.realPath) drift.push("path-drift");
  if (observed.githubOwnerRepo) {
    const observedIdentity = parseOwnerRepo(observed.githubOwnerRepo).identity;
    if (observedIdentity.toLowerCase() !== repository.identity.toLowerCase()) drift.push("repository-identity-drift");
  }
  return drift;
}

function sortRepository(repository) {
  const sorted = {
    repoKey: repository.repoKey,
    owner: repository.owner,
    repo: repository.repo,
    identity: repository.identity,
    local: {
      path: repository.local.path,
      realPath: repository.local.realPath,
    },
    defaultBranch: repository.defaultBranch,
    state: repository.state,
    discoveredAt: repository.discoveredAt,
    activatedAt: repository.activatedAt ?? null,
    lastHealthCheckAt: repository.lastHealthCheckAt ?? null,
    reasonCode: repository.reasonCode ?? null,
  };
  // Emitted only when set so registries without Discord routing serialize byte-identically.
  if (typeof repository.discordChannelId === "string" && repository.discordChannelId) {
    sorted.discordChannelId = repository.discordChannelId;
  }
  if (typeof repository.routing?.discordChannelId === "string" && repository.routing.discordChannelId) {
    sorted.routing = { discordChannelId: repository.routing.discordChannelId };
  }
  return sorted;
}

export function serializeRegistry(registry) {
  const validated = validateRegistry(registry);
  const serializable = {
    schemaVersion: FLEET_REGISTRY_SCHEMA_VERSION,
    repositories: listRepositories(validated).map(sortRepository),
  };
  return `${JSON.stringify(serializable, null, 2)}\n`;
}

export async function persistRegistry(registry, options = {}) {
  const registryPath = options.registryPath || DEFAULT_REGISTRY_PATH;
  if (!path.isAbsolute(registryPath)) throw new Error("Fleet registry path must be absolute");
  const dir = path.dirname(registryPath);
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
  await fsp.chmod(dir, 0o700);
  const tempPath = path.join(dir, `.fleet-registry-${process.pid}-${Date.now()}.tmp`);
  const source = serializeRegistry(registry);
  const handle = await fsp.open(tempPath, "wx", 0o600);
  try {
    await handle.writeFile(source, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  await fsp.chmod(tempPath, 0o600);
  await fsp.rename(tempPath, registryPath);
  await fsp.chmod(registryPath, 0o600);
}
