import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { isInside } from "../codex-runner/worktree.mjs";
import {
  CLAIM_METADATA_FIELDS,
  CLAIM_OPTIONAL_FIELDS,
  CLAIM_REQUIRED_FIELDS,
  CLAIM_SCHEMA_VERSION,
  CLAIM_STATES,
  CLAIM_TRANSITIONS,
  GITHUB_REPO_PATTERN,
  OWNER_NAME_PATTERN,
} from "./constants.mjs";
import { claimsDir } from "./state-root.mjs";
import { isProductRepoIdentity, resolveProductClaimPath } from "../repository-identity/product-loop.mjs";

/**
 * @param {string} githubRepo
 */
export function splitGitHubRepo(githubRepo) {
  if (!GITHUB_REPO_PATTERN.test(githubRepo)) throw new Error("GitHub repository slug is invalid");
  const [owner, name] = githubRepo.split("/");
  if (!OWNER_NAME_PATTERN.test(owner) || !OWNER_NAME_PATTERN.test(name)) {
    throw new Error("GitHub repository owner/name is invalid");
  }
  if (owner.includes("..") || name.includes("..")) throw new Error("GitHub repository slug rejects traversal");
  return { owner, name };
}

/**
 * @param {string} owner
 * @param {string} name
 */
export function claimRepoDirName(owner, name) {
  return `${owner}--${name}`;
}

/**
 * @param {string} stateRoot
 * @param {string} owner
 * @param {string} name
 * @param {number} issueNumber
 */
export function claimPath(stateRoot, owner, name, issueNumber) {
  if (!Number.isInteger(issueNumber) || issueNumber < 1) throw new Error("Issue number must be a positive integer");
  const githubRepo = `${owner}/${name}`;
  const target = isProductRepoIdentity(githubRepo)
    ? resolveProductClaimPath({ stateRoot, identity: githubRepo, issueNumber, kind: "claims" })
    : path.join(claimsDir(stateRoot), claimRepoDirName(owner, name), `issue-${issueNumber}`);
  if (!isInside(target, stateRoot)) throw new Error("Claim path escaped the state root");
  return target;
}

/**
 * @param {unknown} value
 * @param {string} field
 */
function assertOptionalIso(value, field) {
  if (value === undefined) return;
  if (typeof value !== "string" || Number.isNaN(Date.parse(value))) {
    throw new Error(`Claim ${field} must be an ISO timestamp`);
  }
}

/**
 * @param {unknown} metadata
 */
export function assertClaimMetadata(metadata) {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) {
    throw new Error("Claim metadata must be an object");
  }
  const record = /** @type {Record<string, unknown>} */ (metadata);
  for (const key of Object.keys(record)) {
    if (!CLAIM_METADATA_FIELDS.includes(key)) throw new Error(`Unknown claim metadata field: ${key}`);
  }
  for (const key of CLAIM_REQUIRED_FIELDS) {
    if (!Object.hasOwn(record, key)) throw new Error(`Missing claim metadata field: ${key}`);
  }
  if (record.schemaVersion !== CLAIM_SCHEMA_VERSION) throw new Error("Claim metadata schemaVersion must be 1");
  if (typeof record.runId !== "string" || record.runId.length === 0) throw new Error("Claim runId is required");
  if (typeof record.pid !== "number" || !Number.isInteger(record.pid) || record.pid <= 0) {
    throw new Error("Claim pid must be a positive integer");
  }
  if (typeof record.createdAt !== "string" || Number.isNaN(Date.parse(record.createdAt))) {
    throw new Error("Claim createdAt must be an ISO timestamp");
  }
  if (typeof record.state !== "string" || !CLAIM_STATES.includes(record.state)) {
    throw new Error("Claim state is invalid");
  }
  if (typeof record.repositoryOwner !== "string" || !OWNER_NAME_PATTERN.test(record.repositoryOwner)) {
    throw new Error("Claim repositoryOwner is invalid");
  }
  if (typeof record.repositoryName !== "string" || !OWNER_NAME_PATTERN.test(record.repositoryName)) {
    throw new Error("Claim repositoryName is invalid");
  }
  if (typeof record.issueNumber !== "number" || !Number.isInteger(record.issueNumber) || record.issueNumber < 1) {
    throw new Error("Claim issueNumber must be a positive integer");
  }
  assertOptionalIso(record.updatedAt, "updatedAt");
  assertOptionalIso(record.startedAt, "startedAt");
  assertOptionalIso(record.finishedAt, "finishedAt");
  if (record.result !== undefined && (typeof record.result !== "string" || record.result.length === 0)) {
    throw new Error("Claim result must be a non-empty string");
  }
  if (record.reasonCode !== undefined && (typeof record.reasonCode !== "string" || record.reasonCode.length === 0)) {
    throw new Error("Claim reasonCode must be a non-empty string");
  }
  if (
    record.runnerExitCode !== undefined &&
    (typeof record.runnerExitCode !== "number" || !Number.isInteger(record.runnerExitCode))
  ) {
    throw new Error("Claim runnerExitCode must be an integer");
  }
  if (
    record.cleanupResult !== undefined &&
    (typeof record.cleanupResult !== "string" || record.cleanupResult.length === 0)
  ) {
    throw new Error("Claim cleanupResult must be a non-empty string");
  }
  if (record.recoveryAttemptCount !== undefined) {
    if (
      typeof record.recoveryAttemptCount !== "number" ||
      !Number.isInteger(record.recoveryAttemptCount) ||
      record.recoveryAttemptCount < 0
    ) {
      throw new Error("Claim recoveryAttemptCount must be a non-negative integer");
    }
  }
  assertOptionalIso(record.lastRecoveryAt, "lastRecoveryAt");
  if (record.lastError !== undefined && (typeof record.lastError !== "string" || record.lastError.length === 0)) {
    throw new Error("Claim lastError must be a non-empty string");
  }
  for (const key of CLAIM_OPTIONAL_FIELDS) {
    if (record[key] === null) throw new Error(`Claim ${key} must not be null`);
  }
  return record;
}

/**
 * @param {string} claimDir
 */
export function readClaimMetadata(claimDir) {
  if (fs.lstatSync(claimDir).isSymbolicLink()) throw new Error("Claim path must not be a symlink");
  if (!fs.statSync(claimDir).isDirectory()) throw new Error("Claim path must be a directory");
  const raw = fs.readFileSync(path.join(claimDir, "claim.json"), "utf8");
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("Claim metadata is invalid JSON");
  }
  return assertClaimMetadata(parsed);
}

/**
 * Historical claims used `resumeAttempts`; current schema uses `recoveryAttemptCount`.
 * Missing or null counts start at 0.
 * @param {unknown} metadata
 */
export function recoveryAttemptCountFrom(metadata) {
  const record = metadata && typeof metadata === "object" && !Array.isArray(metadata) ? metadata : {};
  const current = /** @type {{ recoveryAttemptCount?: unknown, resumeAttempts?: unknown }} */ (record).recoveryAttemptCount;
  if (typeof current === "number" && Number.isInteger(current) && current >= 0) return current;
  const legacy = /** @type {{ resumeAttempts?: unknown }} */ (record).resumeAttempts;
  if (typeof legacy === "number" && Number.isInteger(legacy) && legacy >= 0) return legacy;
  return 0;
}

/**
 * Read a claim for stale-running recovery. Reconstructs identity from the
 * durable path, ignores unknown historical fields, and treats null optionals
 * as absent so pre-#89 bodies remain recoverable.
 * @param {string} claimDir
 * @param {{ owner: string, name: string, issueNumber: number }} pathIdentity
 */
export function readRecoverableClaimMetadata(claimDir, pathIdentity) {
  if (fs.lstatSync(claimDir).isSymbolicLink()) throw new Error("Claim path must not be a symlink");
  if (!fs.statSync(claimDir).isDirectory()) throw new Error("Claim path must be a directory");
  const raw = fs.readFileSync(path.join(claimDir, "claim.json"), "utf8");
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("Claim metadata is invalid JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Claim metadata must be an object");
  }
  const record = /** @type {Record<string, unknown>} */ (parsed);
  if (typeof record.state !== "string" || !CLAIM_STATES.includes(record.state)) {
    throw new Error("Claim state is invalid");
  }
  const owner = typeof record.repositoryOwner === "string" ? record.repositoryOwner : pathIdentity.owner;
  const name = typeof record.repositoryName === "string" ? record.repositoryName : pathIdentity.name;
  const issueNumber =
    typeof record.issueNumber === "number" && Number.isInteger(record.issueNumber)
      ? record.issueNumber
      : pathIdentity.issueNumber;
  if (owner !== pathIdentity.owner || name !== pathIdentity.name) {
    throw new Error("Claim metadata repository mismatch");
  }
  if (issueNumber !== pathIdentity.issueNumber) throw new Error("Claim metadata issue number mismatch");

  /** @type {Record<string, unknown>} */
  const metadata = {
    schemaVersion: CLAIM_SCHEMA_VERSION,
    state: record.state,
    repositoryOwner: owner,
    repositoryName: name,
    issueNumber,
  };
  if (typeof record.runId === "string" && record.runId.length > 0) metadata.runId = record.runId;
  if (typeof record.pid === "number" && Number.isInteger(record.pid) && record.pid > 0) metadata.pid = record.pid;
  if (typeof record.createdAt === "string" && !Number.isNaN(Date.parse(record.createdAt))) {
    metadata.createdAt = record.createdAt;
  }
  for (const key of CLAIM_OPTIONAL_FIELDS) {
    const value = record[key];
    if (value === undefined || value === null) continue;
    metadata[key] = value;
  }
  const attempts = recoveryAttemptCountFrom(record);
  if (attempts > 0 || record.recoveryAttemptCount !== undefined || record.resumeAttempts !== undefined) {
    metadata.recoveryAttemptCount = attempts;
  }
  if (record.state === "running" || record.state === "claimed") {
    if (typeof metadata.runId !== "string") throw new Error("Claim runId is required");
    if (typeof metadata.pid !== "number") throw new Error("Claim pid must be a positive integer");
    if (typeof metadata.createdAt !== "string") throw new Error("Claim createdAt must be an ISO timestamp");
  }
  return metadata;
}

/**
 * Enumerate claims for an authorized repository without failing the whole
 * directory when one historical sibling is unreadable.
 * @param {string} stateRoot
 * @param {string} githubRepo
 */
export function listRecoverableIssueClaims(stateRoot, githubRepo) {
  const { owner, name } = splitGitHubRepo(githubRepo);
  const repoClaims = path.join(claimsDir(stateRoot), claimRepoDirName(owner, name));
  if (!fs.existsSync(repoClaims)) return [];
  if (fs.lstatSync(repoClaims).isSymbolicLink()) throw new Error("Claims repository directory must not be a symlink");
  if (!fs.statSync(repoClaims).isDirectory()) throw new Error("Claims repository path must be a directory");
  const claims = [];
  for (const entry of fs.readdirSync(repoClaims)) {
    const match = /^issue-([1-9]\d*)$/.exec(entry);
    if (!match) continue;
    const claimDir = path.join(repoClaims, entry);
    try {
      if (fs.lstatSync(claimDir).isSymbolicLink()) continue;
      if (!fs.statSync(claimDir).isDirectory()) continue;
      const metadata = readRecoverableClaimMetadata(claimDir, {
        owner,
        name,
        issueNumber: Number(match[1]),
      });
      claims.push({ path: claimDir, metadata });
    } catch {
      continue;
    }
  }
  return claims.sort((left, right) => left.metadata.issueNumber - right.metadata.issueNumber);
}

function writeClaimFile(dir, metadata) {
  assertClaimMetadata(metadata);
  const file = path.join(dir, "claim.json");
  const temp = path.join(dir, `claim.json.${process.pid}.${Date.now()}.tmp`);
  fs.writeFileSync(temp, `${JSON.stringify(metadata, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temp, file);
}

/**
 * @param {{
 *   stateRoot: string,
 *   githubRepo: string,
 *   issueNumber: number,
 *   runId?: string,
 *   now?: Date,
 *   pid?: number,
 * }} options
 */
export function createIssueClaim(options) {
  const { owner, name } = splitGitHubRepo(options.githubRepo);
  const dir = claimPath(options.stateRoot, owner, name, options.issueNumber);
  fs.mkdirSync(path.dirname(dir), { recursive: true, mode: 0o700 });
  try {
    fs.mkdirSync(dir, { mode: 0o700 });
  } catch (error) {
    if (error && /** @type {{ code?: string }} */ (error).code === "EEXIST") {
      throw new Error("Issue is already claimed");
    }
    throw error;
  }
  if (fs.lstatSync(dir).isSymbolicLink()) throw new Error("Claim path must not be a symlink");
  const now = options.now ?? new Date();
  const metadata = {
    schemaVersion: CLAIM_SCHEMA_VERSION,
    runId: options.runId ?? randomUUID(),
    pid: options.pid ?? process.pid,
    createdAt: now.toISOString(),
    state: "claimed",
    repositoryOwner: owner,
    repositoryName: name,
    issueNumber: options.issueNumber,
  };
  assertClaimMetadata(metadata);
  fs.writeFileSync(path.join(dir, "claim.json"), `${JSON.stringify(metadata, null, 2)}\n`, { mode: 0o600 });
  return { path: dir, metadata };
}

/**
 * @param {{
 *   stateRoot: string,
 *   githubRepo: string,
 *   issueNumber: number,
 *   expectedRunId: string,
 *   toState: string,
 *   now?: Date,
 *   patch?: Record<string, unknown>,
 * }} options
 */
export function updateIssueClaim(options) {
  const { owner, name } = splitGitHubRepo(options.githubRepo);
  const dir = claimPath(options.stateRoot, owner, name, options.issueNumber);
  const current = readRecoverableClaimMetadata(dir, { owner, name, issueNumber: options.issueNumber });
  if (current.runId !== options.expectedRunId) throw new Error("Claim runId mismatch");
  if (current.repositoryOwner !== owner || current.repositoryName !== name) {
    throw new Error("Claim repository mismatch");
  }
  if (current.issueNumber !== options.issueNumber) throw new Error("Claim issue number mismatch");
  const allowed = CLAIM_TRANSITIONS[current.state] ?? [];
  if (!allowed.includes(options.toState)) {
    throw new Error(`Claim transition from ${current.state} to ${options.toState} is not allowed`);
  }
  const now = options.now ?? new Date();
  const next = {
    ...current,
    ...(options.patch ?? {}),
    state: options.toState,
    updatedAt: now.toISOString(),
  };
  for (const key of Object.keys(next)) {
    if (next[key] === null) delete next[key];
  }
  writeClaimFile(dir, next);
  return { path: dir, metadata: next };
}

/**
 * @param {string} stateRoot
 * @param {string} githubRepo
 */
export function listClaimIssueNumbers(stateRoot, githubRepo) {
  const { owner, name } = splitGitHubRepo(githubRepo);
  const repoClaims = path.join(claimsDir(stateRoot), claimRepoDirName(owner, name));
  if (!fs.existsSync(repoClaims)) return [];
  if (fs.lstatSync(repoClaims).isSymbolicLink()) throw new Error("Claims repository directory must not be a symlink");
  if (!fs.statSync(repoClaims).isDirectory()) throw new Error("Claims repository path must be a directory");
  const numbers = [];
  for (const entry of fs.readdirSync(repoClaims)) {
    const match = /^issue-([1-9]\d*)$/.exec(entry);
    if (!match) continue;
    const claimDir = path.join(repoClaims, entry);
    if (fs.lstatSync(claimDir).isSymbolicLink()) throw new Error("Claim path must not be a symlink");
    if (!fs.statSync(claimDir).isDirectory()) continue;
    const metadata = readClaimMetadata(claimDir);
    if (metadata.repositoryOwner !== owner || metadata.repositoryName !== name) {
      throw new Error("Claim metadata repository mismatch");
    }
    if (metadata.issueNumber !== Number(match[1])) throw new Error("Claim metadata issue number mismatch");
    numbers.push(metadata.issueNumber);
  }
  return numbers.sort((left, right) => left - right);
}

/**
 * @param {string} stateRoot
 * @param {string} githubRepo
 */
export function listIssueClaims(stateRoot, githubRepo) {
  const { owner, name } = splitGitHubRepo(githubRepo);
  const repoClaims = path.join(claimsDir(stateRoot), claimRepoDirName(owner, name));
  if (!fs.existsSync(repoClaims)) return [];
  if (fs.lstatSync(repoClaims).isSymbolicLink()) throw new Error("Claims repository directory must not be a symlink");
  if (!fs.statSync(repoClaims).isDirectory()) throw new Error("Claims repository path must be a directory");
  const claims = [];
  for (const entry of fs.readdirSync(repoClaims)) {
    const match = /^issue-([1-9]\d*)$/.exec(entry);
    if (!match) continue;
    const claimDir = path.join(repoClaims, entry);
    if (fs.lstatSync(claimDir).isSymbolicLink()) throw new Error("Claim path must not be a symlink");
    if (!fs.statSync(claimDir).isDirectory()) continue;
    const metadata = readClaimMetadata(claimDir);
    if (metadata.repositoryOwner !== owner || metadata.repositoryName !== name) {
      throw new Error("Claim metadata repository mismatch");
    }
    if (metadata.issueNumber !== Number(match[1])) throw new Error("Claim metadata issue number mismatch");
    claims.push({ path: claimDir, metadata });
  }
  return claims.sort((left, right) => left.metadata.issueNumber - right.metadata.issueNumber);
}

/**
 * Rebind a dead running claim onto the current scanner process without changing claim state.
 * @param {{
 *   stateRoot: string,
 *   githubRepo: string,
 *   issueNumber: number,
 *   expectedRunId: string,
 *   now?: Date,
 *   pid?: number,
 *   lastError?: string,
 * }} options
 */
export function rebindStaleRunningClaim(options) {
  const { owner, name } = splitGitHubRepo(options.githubRepo);
  const dir = claimPath(options.stateRoot, owner, name, options.issueNumber);
  const current = readRecoverableClaimMetadata(dir, { owner, name, issueNumber: options.issueNumber });
  if (current.runId !== options.expectedRunId) throw new Error("Claim runId mismatch");
  if (current.repositoryOwner !== owner || current.repositoryName !== name) {
    throw new Error("Claim repository mismatch");
  }
  if (current.issueNumber !== options.issueNumber) throw new Error("Claim issue number mismatch");
  if (current.state !== "running") throw new Error("Claim rebind requires running state");
  const now = options.now ?? new Date();
  const next = {
    ...current,
    pid: options.pid ?? process.pid,
    updatedAt: now.toISOString(),
    recoveryAttemptCount: recoveryAttemptCountFrom(current) + 1,
    lastRecoveryAt: now.toISOString(),
  };
  if (typeof options.lastError === "string" && options.lastError.length > 0) {
    next.lastError = options.lastError;
  }
  for (const key of Object.keys(next)) {
    if (next[key] === null) delete next[key];
  }
  writeClaimFile(dir, next);
  return { path: dir, metadata: next };
}
