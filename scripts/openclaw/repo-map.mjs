import fs from "node:fs";
import path from "node:path";
import { resolveAllowedRepository } from "../codex-runner/preflight.mjs";

const keyPattern = /^[a-z0-9-]+$/;

function rejectDuplicateRepositoryKeys(source) {
  const repositoriesMatch = /"repositories"\s*:\s*\{([\s\S]*?)\}\s*\}?/m.exec(source);
  if (!repositoriesMatch) return;
  const seen = new Set();
  for (const match of repositoriesMatch[1].matchAll(/"([^"\\]*(?:\\.[^"\\]*)*)"\s*:/g)) {
    const key = JSON.parse(`"${match[1]}"`);
    if (seen.has(key)) throw new Error(`Duplicate repository key: ${key}`);
    seen.add(key);
  }
}

function readStrictJson(file) {
  const source = fs.readFileSync(file, "utf8");
  rejectDuplicateRepositoryKeys(source);
  try {
    return JSON.parse(source);
  } catch {
    throw new Error("Repository map is invalid JSON");
  }
}

export function validateRepoKey(repoKey) {
  if (!keyPattern.test(repoKey)) throw new Error("Invalid repository key");
  return repoKey;
}

export function resolveRepoFromMap(repoKey, env = process.env) {
  validateRepoKey(repoKey);
  const mapFile = env.AGENT_KIT_OPENCLAW_REPO_MAP_FILE;
  if (!mapFile) throw new Error("AGENT_KIT_OPENCLAW_REPO_MAP_FILE is required");
  if (!path.isAbsolute(mapFile)) throw new Error("AGENT_KIT_OPENCLAW_REPO_MAP_FILE must be absolute");
  if (!fs.existsSync(mapFile)) throw new Error("Repository map file does not exist");
  const stat = fs.lstatSync(mapFile);
  if (stat.isSymbolicLink()) throw new Error("Repository map file must not be a symlink");
  if (!stat.isFile()) throw new Error("Repository map path must be a regular file");

  const parsed = readStrictJson(mapFile);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Repository map must be an object");
  for (const key of Object.keys(parsed)) {
    if (key !== "schemaVersion" && key !== "repositories") throw new Error(`Unknown repo map field: ${key}`);
  }
  if (parsed.schemaVersion !== 1) throw new Error("Repository map schemaVersion must be 1");
  if (!parsed.repositories || typeof parsed.repositories !== "object" || Array.isArray(parsed.repositories)) {
    throw new Error("Repository map repositories must be an object");
  }

  const repositories = parsed.repositories;
  for (const [key, value] of Object.entries(repositories)) {
    if (!keyPattern.test(key)) throw new Error("Invalid repository key");
    if (typeof value !== "string") throw new Error("Repository path must be a string");
    if (!path.isAbsolute(value)) throw new Error("Repository path must be absolute");
  }
  const repo = repositories[repoKey];
  if (!repo) throw new Error("Repository key is not configured");
  return resolveAllowedRepository(repo, env);
}
