import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { isInside } from "../codex-runner/worktree.mjs";
import { writeClaimsDir } from "../issue-scanner/state-root.mjs";
import { approvalContextDigest, issueBodyDigest } from "../write-pipeline/resume.mjs";
import { isProductRepoIdentity, resolveProductClaimPath } from "../repository-identity/product-loop.mjs";
import { acquireDurableArtifactLock, acquireIssueWriteClaimLock } from "../dispatch-consumer/state-lock.mjs";

export { writeClaimsDir };
import {
  GITHUB_REPO_PATTERN,
  OWNER_NAME_PATTERN,
  implementationBranchName,
  WRITE_CLAIM_METADATA_FIELDS,
  WRITE_CLAIM_OPTIONAL_FIELDS,
  WRITE_CLAIM_REQUIRED_FIELDS,
  WRITE_CLAIM_SCHEMA_VERSION,
  WRITE_CLAIM_STATES,
  WRITE_CLAIM_TRANSITIONS,
} from "./constants.mjs";

/**
 * @param {string} githubRepo
 */
export function splitGitHubRepo(githubRepo) {
  if (typeof githubRepo !== "string" || !GITHUB_REPO_PATTERN.test(githubRepo)) {
    throw new Error("GitHub repository slug is invalid");
  }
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
export function writeClaimRepoDirName(owner, name) {
  return `${owner}--${name}`;
}

/**
 * @param {string} stateRoot
 * @param {string} owner
 * @param {string} name
 * @param {number} issueNumber
 */
export function writeClaimPath(stateRoot, owner, name, issueNumber) {
  for (const segment of [owner, name]) {
    if (typeof segment !== "string" || !OWNER_NAME_PATTERN.test(segment) || segment.includes("..")) {
      throw new Error("GitHub repository owner/name is invalid");
    }
  }
  if (!Number.isInteger(issueNumber) || issueNumber < 1) throw new Error("Issue number must be a positive integer");
  const githubRepo = `${owner}/${name}`;
  const target = isProductRepoIdentity(githubRepo)
    ? resolveProductClaimPath({ stateRoot, identity: githubRepo, issueNumber, kind: "write-claims" })
    : path.join(writeClaimsDir(stateRoot), writeClaimRepoDirName(owner, name), `issue-${issueNumber}`);
  if (!isInside(target, stateRoot)) throw new Error("Write claim path escaped the state root");
  return target;
}

/**
 * @param {unknown} value
 * @param {string} field
 */
function assertOptionalIso(value, field) {
  if (value === undefined) return;
  if (typeof value !== "string" || Number.isNaN(Date.parse(value))) {
    throw new Error(`Write claim ${field} must be an ISO timestamp`);
  }
}

/**
 * @param {unknown} value
 * @param {string} field
 */
function assertOptionalNonNegativeInteger(value, field) {
  if (value === undefined) return;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new Error(`Write claim ${field} must be a non-negative integer`);
  }
}

/**
 * Accept both SHA-1 and SHA-256 object formats so a repository that has moved
 * to `objectformat=sha256` is not rejected at the handoff boundary.
 * @param {unknown} value
 */
function isCommitSha(value) {
  return typeof value === "string" && (/^[0-9a-f]{40}$/.test(value) || /^[0-9a-f]{64}$/.test(value));
}

/**
 * @param {unknown} metadata
 */
export function assertWriteClaimMetadata(metadata) {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) {
    throw new Error("Write claim metadata must be an object");
  }
  const record = /** @type {Record<string, unknown>} */ (metadata);
  for (const key of Object.keys(record)) {
    if (!WRITE_CLAIM_METADATA_FIELDS.includes(key)) throw new Error(`Unknown write claim metadata field: ${key}`);
  }
  for (const key of WRITE_CLAIM_REQUIRED_FIELDS) {
    if (!Object.hasOwn(record, key)) throw new Error(`Missing write claim metadata field: ${key}`);
  }
  for (const key of WRITE_CLAIM_OPTIONAL_FIELDS) {
    if (record[key] === null) throw new Error(`Write claim ${key} must not be null`);
  }
  if (record.schemaVersion !== WRITE_CLAIM_SCHEMA_VERSION) throw new Error("Write claim schemaVersion must be 1");
  if (typeof record.runId !== "string" || record.runId.length === 0) throw new Error("Write claim runId is required");
  if (typeof record.pid !== "number" || !Number.isInteger(record.pid) || record.pid <= 0) {
    throw new Error("Write claim pid must be a positive integer");
  }
  if (typeof record.createdAt !== "string" || Number.isNaN(Date.parse(record.createdAt))) {
    throw new Error("Write claim createdAt must be an ISO timestamp");
  }
  if (typeof record.state !== "string" || !WRITE_CLAIM_STATES.includes(record.state)) {
    throw new Error("Write claim state is invalid");
  }
  if (typeof record.repositoryOwner !== "string" || !OWNER_NAME_PATTERN.test(record.repositoryOwner)) {
    throw new Error("Write claim repositoryOwner is invalid");
  }
  if (typeof record.repositoryName !== "string" || !OWNER_NAME_PATTERN.test(record.repositoryName)) {
    throw new Error("Write claim repositoryName is invalid");
  }
  if (typeof record.issueNumber !== "number" || !Number.isInteger(record.issueNumber) || record.issueNumber < 1) {
    throw new Error("Write claim issueNumber must be a positive integer");
  }
  assertOptionalIso(record.updatedAt, "updatedAt");
  if (record.reasonCode !== undefined && (typeof record.reasonCode !== "string" || record.reasonCode.length === 0)) {
    throw new Error("Write claim reasonCode must be a non-empty string");
  }
  if (record.baseCommitSha !== undefined && !isCommitSha(record.baseCommitSha)) {
    throw new Error("Write claim baseCommitSha must be a 40 or 64 character hex SHA");
  }
  if (
    record.codexExitCode !== undefined &&
    (typeof record.codexExitCode !== "number" || !Number.isInteger(record.codexExitCode))
  ) {
    throw new Error("Write claim codexExitCode must be an integer");
  }
  if (
    record.codexTerminationKind !== undefined &&
    (typeof record.codexTerminationKind !== "string" ||
      ![
        "exit-zero",
        "exit-nonzero",
        "spawn-failed",
        "timeout",
        "signal",
        "output-overflow",
        "invalid-output",
      ].includes(record.codexTerminationKind))
  ) {
    throw new Error("Write claim codexTerminationKind is invalid");
  }
  assertOptionalNonNegativeInteger(record.codexElapsedMs, "codexElapsedMs");
  if (record.codexOutputTruncated !== undefined && typeof record.codexOutputTruncated !== "boolean") {
    throw new Error("Write claim codexOutputTruncated must be boolean");
  }
  assertOptionalNonNegativeInteger(record.codexRetainedOutputBytes, "codexRetainedOutputBytes");
  if (
    record.changeSetDigest !== undefined &&
    (typeof record.changeSetDigest !== "string" || !/^[0-9a-f]{64}$/.test(record.changeSetDigest))
  ) {
    throw new Error("Write claim changeSetDigest must be a SHA-256 hex digest");
  }
  if (
    record.approvalContextDigest !== undefined &&
    (typeof record.approvalContextDigest !== "string" || !/^[0-9a-f]{64}$/.test(record.approvalContextDigest))
  ) {
    throw new Error("Write claim approvalContextDigest must be a SHA-256 hex digest");
  }
  if (record.repairEligible !== undefined && typeof record.repairEligible !== "boolean") {
    throw new Error("Write claim repairEligible must be boolean");
  }
  assertOptionalNonNegativeInteger(record.repairAttemptCount, "repairAttemptCount");
  assertOptionalNonNegativeInteger(record.repairAttemptLimit, "repairAttemptLimit");
  if (
    record.repairState !== undefined &&
    (typeof record.repairState !== "string" ||
      !["not-needed", "eligible", "repairing", "verification-pending", "succeeded", "exhausted", "blocked"].includes(record.repairState))
  ) {
    throw new Error("Write claim repairState is invalid");
  }
  for (const key of ["lastFailedCommandId", "lastFailureClassification", "lastRepairResult", "verificationCheckpoint"]) {
    if (record[key] !== undefined && (typeof record[key] !== "string" || record[key].length === 0)) {
      throw new Error(`Write claim ${key} must be a non-empty string`);
    }
  }
  if (
    record.executionStage !== undefined &&
    (typeof record.executionStage !== "string" ||
      ![
        "claim-created",
        "issue-transitioned",
        "worktree-created",
        "codex-starting",
        "codex-running",
        "implementation-completed",
      ].includes(record.executionStage))
  ) {
    throw new Error("Write claim executionStage is invalid");
  }
  for (const key of ["lastFailureOutputDigest", "preRepairDiffDigest", "postRepairDiffDigest"]) {
    if (record[key] !== undefined && (typeof record[key] !== "string" || !/^[0-9a-f]{64}$/.test(record[key]))) {
      throw new Error(`Write claim ${key} must be a SHA-256 hex digest`);
    }
  }
  assertOptionalIso(record.lastRepairStartedAt, "lastRepairStartedAt");
  assertOptionalIso(record.lastRepairCompletedAt, "lastRepairCompletedAt");
  assertOptionalNonNegativeInteger(record.changedFileCount, "changedFileCount");
  assertOptionalNonNegativeInteger(record.addedLines, "addedLines");
  assertOptionalNonNegativeInteger(record.deletedLines, "deletedLines");
  if (record.branchName !== undefined && (typeof record.branchName !== "string" || record.branchName.length === 0)) {
    throw new Error("Write claim branchName must be a non-empty string");
  }
  if (record.commitSha !== undefined && !isCommitSha(record.commitSha)) {
    throw new Error("Write claim commitSha must be a 40 or 64 character hex SHA");
  }
  if (record.mergedCommitSha !== undefined && !isCommitSha(record.mergedCommitSha)) {
    throw new Error("Write claim mergedCommitSha must be a 40 or 64 character hex SHA");
  }
  assertOptionalIso(record.mergedAt, "mergedAt");
  if (record.expectedReviewedHeadSha !== undefined && !isCommitSha(record.expectedReviewedHeadSha)) {
    throw new Error("Write claim expectedReviewedHeadSha must be a 40 or 64 character hex SHA");
  }
  if (record.mergeMethod !== undefined && !["merge", "squash", "rebase"].includes(record.mergeMethod)) {
    throw new Error("Write claim mergeMethod is invalid");
  }
  if (record.cleanupStatus !== undefined && !["pending", "removed", "preserved", "skipped"].includes(record.cleanupStatus)) {
    throw new Error("Write claim cleanupStatus is invalid");
  }
  for (const key of ["attemptId", "supersededByAttemptId", "supersededReasonCode", "oldWorktreePreservation"]) {
    if (record[key] !== undefined && (typeof record[key] !== "string" || record[key].length === 0)) {
      throw new Error(`Write claim ${key} must be a non-empty string`);
    }
  }
  assertOptionalIso(record.supersededAt, "supersededAt");
  if (record.state === "implemented" || record.state === "committed" || record.state === "pushed" || record.state === "pr-open" || record.state === "merged") {
    // M-11c re-validates the preserved worktree against these fields, so a
    // claim that reaches `implemented` without them cannot be handed off, and a
    // claim that reaches `committed` cannot lose the handoff evidence.
    if (record.baseCommitSha === undefined) {
      throw new Error(`Write claim baseCommitSha is required when state=${record.state}`);
    }
    if (record.codexExitCode !== 0) {
      throw new Error(`Write claim codexExitCode must be 0 when state=${record.state}`);
    }
    if (record.changeSetDigest === undefined) {
      throw new Error(`Write claim changeSetDigest is required when state=${record.state}`);
    }
  }
  if (record.state === "committed") {
    if (record.branchName !== implementationBranchName(record.issueNumber)) {
      throw new Error("Write claim branchName must be the fixed implementation branch when state=committed");
    }
    if (record.commitSha === undefined) {
      throw new Error("Write claim commitSha is required when state=committed");
    }
  }
  if (record.pullRequestNumber !== undefined) {
    if (
      typeof record.pullRequestNumber !== "number" ||
      !Number.isInteger(record.pullRequestNumber) ||
      record.pullRequestNumber < 1
    ) {
      throw new Error("Write claim pullRequestNumber must be a positive integer");
    }
  }
  if (record.state === "pushed" || record.state === "pr-open") {
    if (record.branchName !== implementationBranchName(record.issueNumber)) {
      throw new Error(`Write claim branchName must be the fixed implementation branch when state=${record.state}`);
    }
    if (record.commitSha === undefined) {
      throw new Error(`Write claim commitSha is required when state=${record.state}`);
    }
  }
  if ((record.state === "pr-open" || record.state === "merged") && record.pullRequestNumber === undefined) {
    throw new Error(`Write claim pullRequestNumber is required when state=${record.state}`);
  }
  if (record.state === "merged") {
    for (const key of ["mergedCommitSha", "mergedAt", "expectedReviewedHeadSha", "mergeMethod", "cleanupStatus"]) {
      if (record[key] === undefined) throw new Error(`Write claim ${key} is required when state=merged`);
    }
  }
  return record;
}

/**
 * @param {{ stateRoot: string, githubRepo: string, issueNumber: number }} options
 */
export function writeClaimExists(options) {
  const { owner, name } = splitGitHubRepo(options.githubRepo);
  const dir = writeClaimPath(options.stateRoot, owner, name, options.issueNumber);
  if (!fs.existsSync(dir)) return false;
  if (fs.lstatSync(dir).isSymbolicLink()) throw new Error("Write claim path must not be a symlink");
  return true;
}

/**
 * @param {string} claimDir
 */
function readWriteClaimDir(claimDir) {
  if (fs.lstatSync(claimDir).isSymbolicLink()) throw new Error("Write claim path must not be a symlink");
  if (!fs.statSync(claimDir).isDirectory()) throw new Error("Write claim path must be a directory");
  const file = path.join(claimDir, "claim.json");
  if (fs.lstatSync(file).isSymbolicLink()) throw new Error("Write claim file must not be a symlink");
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    throw new Error("Write claim metadata is invalid JSON");
  }
  return assertWriteClaimMetadata(parsed);
}

/**
 * @param {{ stateRoot: string, githubRepo: string, issueNumber: number }} options
 */
export function readWriteClaim(options) {
  const { owner, name } = splitGitHubRepo(options.githubRepo);
  const dir = writeClaimPath(options.stateRoot, owner, name, options.issueNumber);
  return readWriteClaimDir(dir);
}

/**
 * Create the single write claim for an Issue in state `approved`.
 * Directory creation is the atomic conflict gate: EEXIST means another run owns it.
 * @param {{
 *   stateRoot: string,
 *   githubRepo: string,
 *   issueNumber: number,
 *   runId?: string,
 *   now?: Date,
 *   pid?: number,
 *   issueBody?: string,
 *   baseCommitSha?: string,
 *   executionStage?: string,
 * }} options
 */
export function createWriteClaim(options) {
  const { owner, name } = splitGitHubRepo(options.githubRepo);
  const dir = writeClaimPath(options.stateRoot, owner, name, options.issueNumber);
  const releaseIssue = acquireIssueWriteClaimLock(options.stateRoot, owner, name, options.issueNumber);
  if (!releaseIssue) throw new Error("Write claim Issue lifecycle is locked by another operation");
  try {
  fs.mkdirSync(path.dirname(dir), { recursive: true, mode: 0o700 });
  try {
    fs.mkdirSync(dir, { mode: 0o700 });
  } catch (error) {
    if (error && /** @type {{ code?: string }} */ (error).code === "EEXIST") {
      const conflict = new Error("Issue already has a write claim");
      conflict.reasonCode = "write-claim-conflict";
      throw conflict;
    }
    throw error;
  }
  if (fs.lstatSync(dir).isSymbolicLink()) throw new Error("Write claim path must not be a symlink");
  const now = options.now ?? new Date();
  const metadata = {
    schemaVersion: WRITE_CLAIM_SCHEMA_VERSION,
    runId: options.runId ?? randomUUID(),
    pid: options.pid ?? process.pid,
    createdAt: now.toISOString(),
    repositoryOwner: owner,
    repositoryName: name,
    issueNumber: options.issueNumber,
    state: "approved",
  };
  if (options.executionStage !== undefined) metadata.executionStage = options.executionStage;
  if (options.issueBody !== undefined && options.baseCommitSha !== undefined) {
    metadata.approvalContextDigest = approvalContextDigest({
      owner,
      name,
      issueNumber: options.issueNumber,
      issueBodyDigest: issueBodyDigest(options.issueBody),
      baseCommitSha: options.baseCommitSha,
    });
  }
  assertWriteClaimMetadata(metadata);
  fs.writeFileSync(path.join(dir, "claim.json"), `${JSON.stringify(metadata, null, 2)}\n`, { mode: 0o600 });
  return { path: dir, metadata };
  } finally {
    releaseIssue();
  }
}

/**
 * @param {{
 *   stateRoot: string,
 *   githubRepo: string,
 *   issueNumber: number,
 *   expectedRunId: string,
 *   expectedState?: string,
 *   toState: string,
 *   now?: Date,
 *   patch?: Record<string, unknown>,
 * }} options
 */
export function updateWriteClaim(options) {
  const { owner, name } = splitGitHubRepo(options.githubRepo);
  const dir = writeClaimPath(options.stateRoot, owner, name, options.issueNumber);
  const releaseIssue = acquireIssueWriteClaimLock(options.stateRoot, owner, name, options.issueNumber);
  if (!releaseIssue) throw new Error("Write claim Issue lifecycle is locked by another operation");
  const file = path.join(dir, "claim.json");
  const release = acquireDurableArtifactLock(file);
  if (!release) { releaseIssue(); throw new Error("Write claim is locked by another lifecycle operation"); }
  try {
  const current = readWriteClaimDir(dir);
  if (current.runId !== options.expectedRunId) throw new Error("Write claim runId mismatch");
  if (current.repositoryOwner !== owner || current.repositoryName !== name) {
    throw new Error("Write claim repository mismatch");
  }
  if (current.issueNumber !== options.issueNumber) throw new Error("Write claim issue number mismatch");
  if (options.expectedState !== undefined && current.state !== options.expectedState) {
    throw new Error(`Write claim expected state ${options.expectedState} but found ${current.state}`);
  }
  const allowed = WRITE_CLAIM_TRANSITIONS[current.state] ?? [];
  if (!allowed.includes(options.toState)) {
    throw new Error(`Write claim transition from ${current.state} to ${options.toState} is not allowed`);
  }
  const now = options.now ?? new Date();
  const patch = options.patch ?? {};
  const next = { ...current };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    next[key] = value;
  }
  next.state = options.toState;
  next.updatedAt = now.toISOString();
  assertWriteClaimMetadata(next);
  const temp = path.join(dir, `claim.json.${process.pid}.${Date.now()}.tmp`);
  fs.writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temp, file);
  return { path: dir, metadata: next };
  } finally {
    release();
    releaseIssue();
  }
}

/**
 * Patch cleanup metadata on a terminal merged claim without changing its
 * lifecycle state. This is intentionally narrower than updateWriteClaim so
 * cleanup cannot be used as a generic state mutation escape hatch.
 * @param {{
 *   stateRoot: string,
 *   githubRepo: string,
 *   issueNumber: number,
 *   expectedRunId: string,
 *   cleanupStatus: "removed" | "preserved" | "skipped",
 *   reasonCode?: string,
 *   now?: Date,
 * }} options
 */
export function updateMergedClaimCleanupStatus(options) {
  const { owner, name } = splitGitHubRepo(options.githubRepo);
  const dir = writeClaimPath(options.stateRoot, owner, name, options.issueNumber);
  const releaseIssue = acquireIssueWriteClaimLock(options.stateRoot, owner, name, options.issueNumber);
  if (!releaseIssue) throw new Error("Write claim Issue lifecycle is locked by another operation");
  const file = path.join(dir, "claim.json");
  const release = acquireDurableArtifactLock(file);
  if (!release) { releaseIssue(); throw new Error("Write claim is locked by another lifecycle operation"); }
  try {
  const current = readWriteClaimDir(dir);
  if (current.runId !== options.expectedRunId) throw new Error("Write claim runId mismatch");
  if (current.state !== "merged") throw new Error("Write claim cleanup can only update merged claims");
  const next = {
    ...current,
    cleanupStatus: options.cleanupStatus,
    updatedAt: (options.now ?? new Date()).toISOString(),
  };
  if (options.reasonCode !== undefined) next.reasonCode = options.reasonCode;
  assertWriteClaimMetadata(next);
  const temp = path.join(dir, `claim.json.${process.pid}.${Date.now()}.tmp`);
  fs.writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temp, file);
  return { path: dir, metadata: next };
  } finally {
    release();
    releaseIssue();
  }
}
