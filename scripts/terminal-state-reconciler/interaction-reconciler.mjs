import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { normalizeProductRepoIdentity } from "../repository-identity/product-loop.mjs";
import { isTerminalInteractionState } from "./states.mjs";
import { OWNERSHIP_STATUS } from "./ownership.mjs";
import { acquireDurableArtifactLock } from "../dispatch-consumer/state-lock.mjs";

export const INTERACTION_RECONCILIATION_CLASSIFICATIONS = Object.freeze([
  "SAFE_TO_RECONCILE",
  "ACTIVE",
  "AMBIGUOUS",
  "INSUFFICIENT_EVIDENCE",
  "ALREADY_RECONCILED",
]);

export const INTERACTION_TERMINAL_REASON = "downstream_lifecycle_already_terminal";
export const SUPPORTED_INTERACTION_TYPES = Object.freeze(new Set(["approval-needed", "pr-open"]));

function identity(value) {
  try {
    return normalizeProductRepoIdentity(value).repoKey;
  } catch {
    return null;
  }
}

function sha(value) {
  return typeof value === "string" && /^[0-9a-f]{40}$/i.test(value) ? value.toLowerCase() : null;
}

function result(classification, reasonCode, input, extra = {}) {
  return {
    classification,
    reasonCode,
    repository: input.repository ?? null,
    issueNumber: input.issue?.number ?? input.interaction?.issueNumber ?? null,
    interactionId: input.interaction?.interactionId ?? null,
    interactionType: input.interaction?.notificationEventType ?? null,
    humanResponseRecorded: false,
    claimConsistency: input.claimConsistency ?? { status: "UNKNOWN" },
    ...extra,
  };
}

function commonEvidence(input, headSha, mergeSha) {
  return {
    repository: input.repository,
    issueNumber: input.issue.number,
    interactionId: input.interaction.interactionId,
    interactionType: input.interaction.notificationEventType,
    githubIssueLink: input.pullRequest.linkedIssues.find((linked) => linked.number === input.issue.number && identity(linked.repository) === identity(input.repository)),
    pullRequestNumber: input.pullRequest.number,
    githubHeadSha: headSha,
    githubMergeSha: mergeSha,
    mergedAt: input.pullRequest.mergedAt,
    dispatchId: input.dispatch?.id ?? null,
    dispatchState: input.dispatch?.state ?? null,
    dispatchSha256: input.dispatch?.observedSha256 ?? null,
    ownership: input.ownership,
    claimConsistency: input.claimConsistency ?? { status: "UNKNOWN" },
  };
}

/**
 * Classifies a pending Product interaction without treating workflow claims as
 * runtime ownership and without ever implying that a human answered it.
 */
export function classifyPendingInteractionTerminality(input = {}) {
  const interaction = input.interaction;
  const issue = input.issue;
  const pullRequest = input.pullRequest;
  const repositoryKey = identity(input.repository);

  if (!interaction || !issue || !pullRequest || !repositoryKey) return result("INSUFFICIENT_EVIDENCE", "missing-terminal-evidence", input);
  if (!SUPPORTED_INTERACTION_TYPES.has(interaction.notificationEventType)) return result("INSUFFICIENT_EVIDENCE", "unsupported-interaction-type", input);
  if (isTerminalInteractionState(interaction.state)) return result("ALREADY_RECONCILED", "already-reconciled", input);
  if (interaction.state !== "pending") return result("INSUFFICIENT_EVIDENCE", "interaction-not-pending", input);
  if (identity(`${interaction.repositoryOwner ?? ""}/${interaction.repositoryName ?? ""}`) !== repositoryKey) return result("INSUFFICIENT_EVIDENCE", "repository-identity-mismatch", input);
  if (identity(pullRequest.repository) !== repositoryKey) return result("INSUFFICIENT_EVIDENCE", "pull-request-repository-mismatch", input);
  if (!Number.isInteger(issue.number) || issue.number !== interaction.issueNumber) return result("AMBIGUOUS", "issue-mismatch", input);
  if (pullRequest.state !== "MERGED") return result("INSUFFICIENT_EVIDENCE", "pull-request-not-merged", input);
  if (!Number.isInteger(pullRequest.number) || pullRequest.number < 1) return result("INSUFFICIENT_EVIDENCE", "pull-request-number-missing", input);
  if (!Array.isArray(pullRequest.linkedIssues) || !pullRequest.linkedIssues.some((linked) => linked.number === issue.number && identity(linked.repository) === repositoryKey)) return result("INSUFFICIENT_EVIDENCE", "issue-not-linked-to-pull-request", input);
  if (interaction.pullRequestNumber !== undefined && interaction.pullRequestNumber !== pullRequest.number) return result("AMBIGUOUS", "pull-request-number-mismatch", input);

  const headSha = sha(pullRequest.headSha ?? pullRequest.headRefOid);
  const mergeSha = sha(pullRequest.mergeSha ?? pullRequest.mergeCommitOid);
  if (!headSha || !mergeSha || typeof pullRequest.mergedAt !== "string" || Number.isNaN(Date.parse(pullRequest.mergedAt))) {
    return result("INSUFFICIENT_EVIDENCE", "pull-request-terminal-evidence-missing", input);
  }
  if (typeof interaction.createdAt !== "string" || Number.isNaN(Date.parse(interaction.createdAt))) return result("INSUFFICIENT_EVIDENCE", "interaction-time-missing", input);
  if (Date.parse(interaction.createdAt) > Date.parse(pullRequest.mergedAt)) return result("AMBIGUOUS", "interaction-after-terminal", input);
  if (input.newerNonTerminalLifecycle) return result("AMBIGUOUS", "newer-nonterminal-lifecycle", input);

  const ownership = input.ownership ?? {};
  if (ownership.status === OWNERSHIP_STATUS.ACTIVE || input.activeRecovery || input.activeLock || input.activeHeartbeat) return result("ACTIVE", "live-ownership-present", input);
  if (ownership.status === OWNERSHIP_STATUS.UNKNOWN) return result("INSUFFICIENT_EVIDENCE", "runtime-ownership-unknown", input);
  if (ownership.status !== OWNERSHIP_STATUS.NONE) return result("INSUFFICIENT_EVIDENCE", "runtime-ownership-missing", input);

  if (input.dispatch?.state === "pending" || input.dispatch?.state === "processing") return result("ACTIVE", "dispatch-not-terminal", input);
  if (input.dispatch && !["consumed", "none-required", "reconciled"].includes(input.dispatch.state)) return result("INSUFFICIENT_EVIDENCE", "dispatch-evidence-insufficient", input);
  if (!input.dispatch) return result("INSUFFICIENT_EVIDENCE", "dispatch-evidence-missing", input);

  return result("SAFE_TO_RECONCILE", INTERACTION_TERMINAL_REASON, input, {
    artifact: input.artifact ?? null,
    evidence: commonEvidence(input, headSha, mergeSha),
    headSha,
    mergeSha,
  });
}

function hashFile(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function atomicWrite(file, value, expectedHash) {
  const temp = `${file}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  const descriptor = fs.openSync(temp, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
  try {
    fs.writeFileSync(descriptor, `${JSON.stringify(value, null, 2)}\n`);
    fs.fsyncSync(descriptor);
  } finally {
    fs.closeSync(descriptor);
  }
  try {
    if (expectedHash !== undefined && hashFile(file) !== expectedHash) throw new Error("Interaction changed after classification");
    fs.renameSync(temp, file);
    const directory = fs.openSync(path.dirname(file), fs.constants.O_RDONLY);
    try { fs.fsyncSync(directory); } finally { fs.closeSync(directory); }
  } catch (error) {
    try { fs.unlinkSync(temp); } catch {}
    throw error;
  }
}

function assertPath(stateRoot, file) {
  if (!path.isAbsolute(stateRoot) || !path.isAbsolute(file)) throw new Error("State paths must be absolute");
  const relative = path.relative(stateRoot, file);
  if (relative.startsWith("..") || path.isAbsolute(relative) || fs.lstatSync(file).isSymbolicLink()) throw new Error("Interaction path escaped state root");
}

/** Testable apply primitive for R4.1; this function is never called by the R4 production dry-run. */
export function applyPendingInteractionReconciliation({ stateRoot, classification, now = new Date() }) {
  if (classification.classification === "ALREADY_RECONCILED") return { result: "ALREADY_RECONCILED", receipt: null };
  if (classification.classification !== "SAFE_TO_RECONCILE") return { result: classification.classification, receipt: null };
  const artifact = classification.artifact;
  if (!artifact?.path) throw new Error("Interaction artifact path is required");
  assertPath(stateRoot, artifact.path);
  if (!/^[a-f0-9]{64}$/i.test(artifact.observedSha256 ?? "")) throw new Error("Interaction classification hash is required");
  const dispatchArtifact = artifact.dispatchArtifact ?? null;
  if (dispatchArtifact) assertPath(stateRoot, dispatchArtifact.path);
  const releases = [];
  for (const file of [artifact.path, ...(dispatchArtifact ? [dispatchArtifact.path] : [])].sort()) {
    const release = acquireDurableArtifactLock(file);
    if (!release) {
      for (const held of releases.reverse()) held();
      throw new Error("Interaction lifecycle lock already exists");
    }
    releases.push(release);
  }
  try {
  const beforeBytes = fs.readFileSync(artifact.path);
  const beforeHash = crypto.createHash("sha256").update(beforeBytes).digest("hex");
  if (beforeHash !== artifact.observedSha256) throw new Error("Interaction changed after classification");
  const current = JSON.parse(beforeBytes.toString("utf8"));
  if (current.state !== "pending") throw new Error("Interaction is no longer pending");
  if (dispatchArtifact) {
    const dispatchBytes = fs.readFileSync(dispatchArtifact.path);
    if (crypto.createHash("sha256").update(dispatchBytes).digest("hex") !== dispatchArtifact.observedSha256) throw new Error("Dispatch evidence changed after classification");
    const dispatchCurrent = JSON.parse(dispatchBytes.toString("utf8"));
    if (dispatchCurrent.state !== dispatchArtifact.state) throw new Error("Dispatch evidence state changed after classification");
  }
  const reconciledAt = now.toISOString();
  const next = {
    ...current,
    state: "reconciled",
    reconciledAt,
    reconcileReason: INTERACTION_TERMINAL_REASON,
    reconciliationEvidence: classification.evidence,
  };
  const nextBytes = Buffer.from(`${JSON.stringify(next, null, 2)}\n`);
  const afterHash = crypto.createHash("sha256").update(nextBytes).digest("hex");
  const receipt = {
    schema_version: 1,
    operation: "terminal_interaction_reconciliation",
    repository: classification.repository,
    issue_number: classification.issueNumber,
    interaction_id: classification.interactionId,
    interaction_type: classification.interactionType,
    before_hash: beforeHash,
    after_hash: afterHash,
    artifact_path: artifact.path,
    evidence: classification.evidence,
    claim_consistency: classification.claimConsistency,
    terminal_reason: INTERACTION_TERMINAL_REASON,
    receipt_state: "write_ahead",
    reconciled_at: reconciledAt,
  };
  const receiptRoot = path.join(stateRoot, "recovery-ledger", "terminal-state-reconciliation", "interactions");
  fs.mkdirSync(receiptRoot, { recursive: true, mode: 0o700 });
  const receiptPath = path.join(receiptRoot, `${reconciledAt.replace(/[:.]/g, "-")}-${classification.issueNumber}-${classification.interactionId}.json`);
  atomicWrite(receiptPath, receipt);
  const receiptDirectory = fs.openSync(receiptRoot, fs.constants.O_RDONLY);
  try { fs.fsyncSync(receiptDirectory); } finally { fs.closeSync(receiptDirectory); }
  atomicWrite(artifact.path, next, beforeHash);
  if (hashFile(artifact.path) !== afterHash) throw new Error("Reconciled interaction hash verification failed");
  let receiptState = "prepared";
  let receiptWarning = null;
  try {
    const committed = { ...receipt, receipt_state: "committed", committed_at: now.toISOString() };
    atomicWrite(receiptPath, committed, hashFile(receiptPath));
    receiptState = "committed";
  } catch (error) {
    receiptWarning = error instanceof Error ? error.message : String(error);
  }
  return { result: "RECONCILED", receipt: receiptPath, receiptState: receiptState === "prepared" ? "write_ahead" : receiptState, receiptWarning, receiptData: { ...receipt, receipt_state: receiptState === "prepared" ? "write_ahead" : receiptState } };
  } finally {
    for (const release of releases.reverse()) release();
  }
}
