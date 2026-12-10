import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { normalizeProductRepoIdentity } from "../repository-identity/product-loop.mjs";
import { normalizeDispatchState } from "../dispatch-consumer/state.mjs";
import { acquireDispatchStateLock, acquireIssueDispatchLock, acquireIssueWriteClaimLock } from "../dispatch-consumer/state-lock.mjs";
import { isActiveOwnership, isUnknownOwnership } from "./ownership.mjs";

export const RECONCILIATION_CLASSIFICATIONS = Object.freeze([
  "SAFE_TO_RECONCILE",
  "ACTIVE",
  "AMBIGUOUS",
  "INSUFFICIENT_EVIDENCE",
  "ALREADY_RECONCILED",
]);

export const TERMINAL_REASON = "downstream_lifecycle_already_completed";

function labelsOf(issue) {
  return (issue?.labels ?? []).map((label) => (typeof label === "string" ? label : label?.name)).filter(Boolean);
}

function sameProductIdentity(left, right) {
  try {
    return normalizeProductRepoIdentity(left).matchedIdentity !== "unknown" && normalizeProductRepoIdentity(right).matchedIdentity !== "unknown";
  } catch {
    return false;
  }
}

function sha(value) {
  return typeof value === "string" && /^[0-9a-f]{40}$/i.test(value) ? value.toLowerCase() : null;
}

function artifactTime(artifact) {
  const value = artifact?.createdAt ?? artifact?.created_at;
  return typeof value === "string" && !Number.isNaN(Date.parse(value)) ? Date.parse(value) : null;
}

function result(classification, reasonCode, input, extra = {}) {
  return {
    classification,
    reasonCode,
    issueNumber: input.issue?.number ?? input.writeClaim?.issueNumber ?? null,
    repository: input.repository ?? null,
    terminalAt: input.pullRequest?.mergedAt ?? null,
    artifacts: input.artifacts ?? [],
    ...extra,
  };
}

/**
 * Read-only, fail-closed terminal evidence evaluation.
 * GitHub is supplied by an adapter so this function cannot mutate it.
 */
export function classifyTerminalState(input = {}) {
  const repository = input.repository;
  const issue = input.issue;
  const pullRequest = input.pullRequest;
  const claim = input.writeClaim;
  const ownership = input.ownership ?? {};
  const artifacts = input.artifacts ?? [];

  if (artifacts.some((artifact) => !["pending", "processing", "reconciled", "consumed", "abandoned", "superseded", "cancelled", "failed"].includes(artifact.state))) {
    return result("INSUFFICIENT_EVIDENCE", "unknown-artifact-state", input);
  }

  if (!sameProductIdentity(repository, pullRequest?.repository) || !sameProductIdentity(repository, `${claim?.repositoryOwner ?? ""}/${claim?.repositoryName ?? ""}`)) {
    return result("INSUFFICIENT_EVIDENCE", "repository-identity-mismatch", input);
  }
  if (isUnknownOwnership(ownership)) return result("INSUFFICIENT_EVIDENCE", "runtime-ownership-unknown", input);
  if (!issue || !Number.isInteger(issue.number) || !Number.isInteger(claim?.issueNumber) || issue.number !== claim.issueNumber) {
    return result("AMBIGUOUS", "issue-mismatch", input);
  }
  if (!pullRequest || pullRequest.state !== "MERGED") return result("INSUFFICIENT_EVIDENCE", "pull-request-not-merged", input);
  if (!Number.isInteger(pullRequest.number) || pullRequest.number < 1) return result("INSUFFICIENT_EVIDENCE", "pull-request-number-missing", input);
  if (claim.pullRequestNumber !== undefined && claim.pullRequestNumber !== pullRequest.number) return result("AMBIGUOUS", "pull-request-number-mismatch", input);
  const headSha = sha(pullRequest.headSha ?? pullRequest.headRefOid);
  const mergeSha = sha(pullRequest.mergeSha ?? pullRequest.mergeCommitOid);
  if (!headSha || !mergeSha) return result("INSUFFICIENT_EVIDENCE", "pull-request-sha-missing", input);
  if (claim.commitSha !== undefined && sha(claim.commitSha) !== headSha) return result("AMBIGUOUS", "head-sha-mismatch", input);
  if (claim.mergedCommitSha !== undefined && sha(claim.mergedCommitSha) !== mergeSha) return result("AMBIGUOUS", "merge-sha-mismatch", input);
  if (claim.state !== "merged") return result("INSUFFICIENT_EVIDENCE", "write-claim-not-terminal", input);
  const labels = labelsOf(issue);
  if (issue.state !== "OPEN" || labels.length !== 1 || labels[0] !== "agent:done") return result("INSUFFICIENT_EVIDENCE", "issue-not-terminal", input);
  if (!pullRequest.mergedAt || Number.isNaN(Date.parse(pullRequest.mergedAt))) return result("INSUFFICIENT_EVIDENCE", "merge-time-missing", input);
  if (!Array.isArray(pullRequest.linkedIssues) || !pullRequest.linkedIssues.some((linked) => linked.number === issue.number && sameProductIdentity(repository, linked.repository))) return result("INSUFFICIENT_EVIDENCE", "issue-not-linked-to-pull-request", input);
  const terminalAt = Date.parse(pullRequest.mergedAt);
  const legacyUnspecifiedDispatches = artifacts.filter((artifact) => artifact.kind === "dispatch" && (artifact.serializedState === "MISSING" || artifact.serializedState === null));
  if (legacyUnspecifiedDispatches.length > 0) {
    const exactClaimRepository = `${claim.repositoryOwner}/${claim.repositoryName}`.toLowerCase();
    const exactPrRepository = String(pullRequest.repository ?? "").toLowerCase();
    if (exactClaimRepository !== exactPrRepository || !Number.isInteger(claim.pullRequestNumber) || claim.pullRequestNumber !== pullRequest.number) {
      return result("AMBIGUOUS", "legacy-dispatch-terminal-identity-mismatch", input);
    }
    if (legacyUnspecifiedDispatches.some((artifact) =>
      artifact.state !== "pending" || artifact.issueNumber !== issue.number ||
      artifact.repositoryOwner !== claim.repositoryOwner || artifact.repositoryName !== claim.repositoryName ||
      !(artifact.serializedState === "MISSING" || artifact.serializedState === null) || artifact.effectiveStateBefore !== "pending"
    )) return result("AMBIGUOUS", "legacy-dispatch-artifact-identity-mismatch", input);
    if (claim.commitSha === undefined || sha(claim.commitSha) !== headSha || claim.mergedCommitSha === undefined || sha(claim.mergedCommitSha) !== mergeSha) {
      return result("AMBIGUOUS", "legacy-dispatch-write-claim-sha-mismatch", input);
    }
    if (artifacts.some((artifact) => artifact.kind === "interaction" && artifact.state === "pending")) {
      return result("INSUFFICIENT_EVIDENCE", "pending-interaction-present", input);
    }
  }
  if (isActiveOwnership(ownership) || artifacts.some((artifact) => artifact.state === "processing")) return result("ACTIVE", "live-ownership-present", input);
  if (artifacts.some((artifact) => artifact.state === "pending" && artifactTime(artifact) === null)) {
    return result("INSUFFICIENT_EVIDENCE", "pending-artifact-time-missing", input);
  }
  if (artifacts.some((artifact) => artifact.state === "pending" && artifactTime(artifact) !== null && artifactTime(artifact) > terminalAt)) {
    return result("AMBIGUOUS", "pending-artifact-after-terminal", input);
  }
  const pending = artifacts.filter((artifact) => artifact.state === "pending");
  if (pending.length === 0) return result("ALREADY_RECONCILED", "no-pending-artifacts", input, { headSha, mergeSha });
  return result("SAFE_TO_RECONCILE", TERMINAL_REASON, input, {
    headSha,
    mergeSha,
    ownership,
    evidence: {
      githubHeadSha: headSha,
      githubMergeSha: mergeSha,
      writeClaimHeadSha: claim.commitSha ?? null,
      writeClaimMergeSha: claim.mergedCommitSha ?? null,
      pullRequestNumber: pullRequest.number,
      githubIssueLink: pullRequest.linkedIssues.find((linked) => linked.number === issue.number && sameProductIdentity(repository, linked.repository)),
      mergedAt: pullRequest.mergedAt,
      writeClaimSha256: input.writeClaimSnapshot?.sha256 ?? null,
    },
    writeClaimSnapshot: input.writeClaimSnapshot ?? null,
    dispatchSnapshot: input.dispatchSnapshot ?? null,
  });
}

function sha256(bytes) {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function syncDirectory(directory) {
  const descriptor = fs.openSync(directory, fs.constants.O_RDONLY);
  try { fs.fsyncSync(descriptor); } finally { fs.closeSync(descriptor); }
}

function atomicWrite(file, value, expectedCurrentHash) {
  const temp = `${file}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  const bytes = `${JSON.stringify(value, null, 2)}\n`;
  const descriptor = fs.openSync(temp, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
  try {
    fs.writeFileSync(descriptor, bytes);
    fs.fsyncSync(descriptor);
  } finally {
    fs.closeSync(descriptor);
  }
  try {
    if (expectedCurrentHash === undefined) {
      fs.linkSync(temp, file);
      fs.unlinkSync(temp);
    } else {
      const current = fs.readFileSync(file);
      if (sha256(current) !== expectedCurrentHash) throw new Error("Artifact changed before atomic replacement");
      fs.renameSync(temp, file);
    }
    syncDirectory(path.dirname(file));
  } catch (error) {
    try { fs.unlinkSync(temp); } catch {}
    throw error;
  }
}

function assertArtifactPath(stateRoot, file) {
  if (typeof file !== "string" || !path.isAbsolute(file)) throw new Error("Artifact path must be absolute");
  const relative = path.relative(stateRoot, file);
  if (relative.startsWith("..") || path.isAbsolute(relative)) throw new Error("Artifact path escaped state root");
  if (fs.lstatSync(file).isSymbolicLink()) throw new Error("Artifact path must not be a symlink");
}

function receiptRoot(stateRoot) {
  return path.join(stateRoot, "recovery-ledger", "terminal-state-reconciliation");
}

/** Apply only a prior SAFE_TO_RECONCILE classification. Never calls GitHub. */
export function applyTerminalStateReconciliation({ stateRoot, classification, now = new Date(), receiptWriter = atomicWrite }) {
  if (!stateRoot || !path.isAbsolute(stateRoot)) throw new Error("stateRoot must be absolute");
  if (classification.classification === "ALREADY_RECONCILED") return { result: "ALREADY_RECONCILED", receipt: null };
  if (classification.classification !== "SAFE_TO_RECONCILE") return { result: classification.classification, receipt: null };
  const writeClaimSnapshot = classification.writeClaimSnapshot;
  if (!writeClaimSnapshot || !path.isAbsolute(writeClaimSnapshot.path) || !/^[a-f0-9]{64}$/i.test(writeClaimSnapshot.sha256 ?? "")) throw new Error("Write-claim classification snapshot is required");
  assertArtifactPath(stateRoot, writeClaimSnapshot.path);
  const selectedArtifacts = classification.artifacts.filter((artifact) => !classification.artifactId || artifact.id === classification.artifactId);
  if (classification.artifactId && selectedArtifacts.length !== 1) throw new Error("Selected artifact ID must match exactly one artifact");
  if (selectedArtifacts.length !== 1) throw new Error("Terminal reconciliation requires one artifact per apply");
  const issueArtifacts = classification.artifacts;
  issueArtifacts.forEach((artifact) => assertArtifactPath(stateRoot, artifact.path));
  if (issueArtifacts.some((artifact) => !/^[a-f0-9]{64}$/i.test(artifact.observedSha256 ?? ""))) throw new Error("Artifact classification hash is required");
  const issueArtifactPaths = new Set(issueArtifacts.map((artifact) => artifact.path));
  if (issueArtifactPaths.size !== issueArtifacts.length || issueArtifactPaths.has(writeClaimSnapshot.path)) throw new Error("Duplicate artifact path");
  const artifactPaths = new Set([...issueArtifactPaths, writeClaimSnapshot.path]);
  const artifact = selectedArtifacts[0];
  if (artifact.kind === "dispatch" && (!Array.isArray(classification.dispatchSnapshot?.directories) || !Array.isArray(classification.dispatchSnapshot?.entries))) throw new Error("Dispatch directory membership snapshot is required");
  fs.mkdirSync(receiptRoot(stateRoot), { recursive: true, mode: 0o700 });
  const releases = [];
  try {
    const firstIdentity = issueArtifacts[0];
    if (!firstIdentity?.repositoryOwner || !firstIdentity?.repositoryName) throw new Error("Issue dispatch lock identity is required");
    const releaseIssue = acquireIssueDispatchLock(stateRoot, firstIdentity.repositoryOwner, firstIdentity.repositoryName, classification.issueNumber);
    if (!releaseIssue) throw new Error("Issue dispatch lifecycle lock already exists");
    releases.push(releaseIssue);
    const releaseWriteClaimIssue = acquireIssueWriteClaimLock(stateRoot, firstIdentity.repositoryOwner, firstIdentity.repositoryName, classification.issueNumber);
    if (!releaseWriteClaimIssue) throw new Error("Issue write-claim lifecycle lock already exists");
    releases.push(releaseWriteClaimIssue);
    for (const pathToLock of [...artifactPaths].sort()) {
      const release = acquireDispatchStateLock(pathToLock);
      if (!release) throw new Error("Artifact lifecycle lock already exists");
      releases.push(release);
    }
    for (const currentArtifact of issueArtifacts) {
      const currentBytes = fs.readFileSync(currentArtifact.path);
      if (sha256(currentBytes) !== currentArtifact.observedSha256) throw new Error("Artifact changed after classification");
      const current = JSON.parse(currentBytes.toString("utf8"));
      const effectiveState = currentArtifact.kind === "dispatch" ? normalizeDispatchState(current).effectiveState : current.state;
      const serializedState = Object.hasOwn(current, "state") ? current.state : "MISSING";
      if (effectiveState !== currentArtifact.effectiveStateBefore || serializedState !== currentArtifact.serializedState) throw new Error("Artifact state changed after classification");
      if (currentArtifact.kind === "interaction" && current.state !== "pending") throw new Error("Interaction is no longer pending");
    }
    if (artifact.kind === "dispatch") {
      const currentDirectories = [...classification.dispatchSnapshot.directories].sort();
      const currentMembership = [];
      for (const issueDir of currentDirectories) {
        const directoryRelative = path.relative(stateRoot, issueDir);
        if (!path.isAbsolute(issueDir) || directoryRelative.startsWith("..") || path.isAbsolute(directoryRelative)) throw new Error("Dispatch directory escaped state root");
        if (!fs.existsSync(issueDir)) continue;
        const directoryStat = fs.lstatSync(issueDir);
        if (directoryStat.isSymbolicLink() || !directoryStat.isDirectory()) throw new Error("Dispatch issue directory is not a trusted directory");
        for (const name of fs.readdirSync(issueDir).filter((entry) => entry.endsWith(".json")).sort()) {
          const file = path.join(issueDir, name);
          const stat = fs.lstatSync(file);
          if (stat.isSymbolicLink() || !stat.isFile()) throw new Error("Dispatch artifact is not a trusted regular file");
          currentMembership.push({ path: file, sha256: sha256(fs.readFileSync(file)) });
        }
      }
      currentMembership.sort((left, right) => left.path.localeCompare(right.path));
      const expectedMembership = [...classification.dispatchSnapshot.entries].sort((left, right) => left.path.localeCompare(right.path));
      if (JSON.stringify(currentMembership) !== JSON.stringify(expectedMembership)) throw new Error("Dispatch directory membership changed after classification");
    }
    if (sha256(fs.readFileSync(writeClaimSnapshot.path)) !== writeClaimSnapshot.sha256) throw new Error("Write claim changed after classification");
    const originalBytes = fs.readFileSync(artifact.path);
    const beforeHash = sha256(originalBytes);
    const original = JSON.parse(originalBytes.toString("utf8"));
    const reconciledAt = now.toISOString();
    const nextBytes = Buffer.from(`${JSON.stringify({
      ...original,
      state: "reconciled",
      terminalReason: TERMINAL_REASON,
      reconciledAt,
      reconciliationEvidence: classification.evidence,
    }, null, 2)}\n`);
    const afterHash = sha256(nextBytes);
    const serializedStateBefore = Object.hasOwn(original, "state") ? original.state : "MISSING";
    const receipt = {
      schema_version: 1,
      operation: "terminal_state_reconciliation",
      receipt_state: "write_ahead",
      repository: classification.repository,
      issue_number: classification.issueNumber,
      pull_request_number: classification.evidence.pullRequestNumber,
      evidence: classification.evidence,
      ownership_evidence: classification.ownership ?? null,
      artifacts: [{
        kind: artifact.kind,
        id: artifact.id,
        path: artifact.path,
        serialized_state_before: serializedStateBefore,
        effective_state_before: artifact.effectiveStateBefore ?? artifact.state,
        state_after: "reconciled",
      }],
      classification: classification.classification,
      terminal_reason: TERMINAL_REASON,
      before_hashes: [{ path: artifact.path, sha256: beforeHash }],
      after_hashes: [{ path: artifact.path, sha256: afterHash }],
      reconciled_at: reconciledAt,
    };
    const receiptKey = artifact.id.replace(/[^A-Za-z0-9_.-]/g, "_") || "artifact";
    const receiptPath = path.join(receiptRoot(stateRoot), `${reconciledAt.replace(/[:.]/g, "-")}-${classification.issueNumber}-${receiptKey}-${crypto.randomBytes(4).toString("hex")}.json`);
    receiptWriter(receiptPath, receipt);
    if (receiptWriter === atomicWrite) syncDirectory(receiptRoot(stateRoot));
    if (sha256(fs.readFileSync(writeClaimSnapshot.path)) !== writeClaimSnapshot.sha256) throw new Error("Write claim changed after classification");
    const next = {
      ...original,
      state: "reconciled",
      terminalReason: TERMINAL_REASON,
      reconciledAt,
      reconciliationEvidence: classification.evidence,
    };
    atomicWrite(artifact.path, next, beforeHash);
    if (sha256(fs.readFileSync(artifact.path)) !== afterHash) throw new Error("Reconciled artifact hash verification failed");
    const committedReceipt = { ...receipt, receipt_state: "committed", committed_at: now.toISOString() };
    atomicWrite(receiptPath, committedReceipt, sha256(fs.readFileSync(receiptPath)));
    return { result: "RECONCILED", receipt: receiptPath, receiptState: "committed", receiptData: committedReceipt };
  } finally {
    for (const release of releases.reverse()) release();
  }
}

/** Inspect an interrupted write-ahead receipt without changing either file. */
export function inspectWriteAheadReceipt(receiptPath, stateRoot) {
  if (!path.isAbsolute(receiptPath ?? "") || !path.isAbsolute(stateRoot ?? "")) return { result: "NOT_RECOVERABLE" };
  const receiptRelative = path.relative(receiptRoot(stateRoot), receiptPath);
  if (receiptRelative.startsWith("..") || path.isAbsolute(receiptRelative)) return { result: "NOT_RECOVERABLE" };
  const receiptStat = fs.lstatSync(receiptPath);
  if (receiptStat.isSymbolicLink() || !receiptStat.isFile()) return { result: "NOT_RECOVERABLE" };
  const receipt = JSON.parse(fs.readFileSync(receiptPath, "utf8"));
  let artifactPath;
  let beforeHash;
  let afterHash;
  if (receipt?.operation === "terminal_state_reconciliation" && receipt?.receipt_state === "write_ahead" && Array.isArray(receipt.artifacts) && receipt.artifacts.length === 1) {
    artifactPath = receipt.artifacts[0].path;
    beforeHash = receipt.before_hashes?.find((item) => item.path === artifactPath)?.sha256;
    afterHash = receipt.after_hashes?.find((item) => item.path === artifactPath)?.sha256;
  } else if (receipt?.operation === "terminal_interaction_reconciliation" && ["write_ahead", "prepared"].includes(receipt?.receipt_state)) {
    artifactPath = receipt.artifact_path;
    beforeHash = receipt.before_hash;
    afterHash = receipt.after_hash;
  } else return { result: "NOT_RECOVERABLE" };
  const artifactRelative = path.relative(stateRoot, artifactPath);
  if (!path.isAbsolute(artifactPath ?? "") || artifactRelative.startsWith("..") || path.isAbsolute(artifactRelative)) return { result: "NOT_RECOVERABLE" };
  const artifactStat = fs.lstatSync(artifactPath);
  if (artifactStat.isSymbolicLink() || !artifactStat.isFile()) return { result: "NOT_RECOVERABLE" };
  const currentHash = sha256(fs.readFileSync(artifactPath));
  if (!/^[a-f0-9]{64}$/i.test(beforeHash ?? "") || !/^[a-f0-9]{64}$/i.test(afterHash ?? "")) return { result: "NOT_RECOVERABLE" };
  if (currentHash === afterHash) return { result: "COMMITTED", receipt, artifactPath };
  if (currentHash === beforeHash) return { result: "NOT_APPLIED", receipt, artifactPath };
  return { result: "INDETERMINATE", receipt, artifactPath };
}

/** Resolve an interrupted write-ahead receipt from its exact before/after artifact hashes. */
export function recoverWriteAheadReceipt({ receiptPath, stateRoot, now = new Date() }) {
  const inspected = inspectWriteAheadReceipt(receiptPath, stateRoot);
  if (["NOT_RECOVERABLE", "INDETERMINATE"].includes(inspected.result)) return inspected;
  const receipt = inspected.receipt;
  const artifactPath = inspected.artifactPath;
  const release = acquireDispatchStateLock(artifactPath);
  if (!release) return { result: "LOCKED" };
  try {
    const rechecked = inspectWriteAheadReceipt(receiptPath, stateRoot);
    if (rechecked.result !== inspected.result) return { result: "INDETERMINATE" };
    const receiptState = rechecked.result === "COMMITTED" ? "committed" : "not_applied";
    const resolved = { ...receipt, receipt_state: receiptState, recovered_at: now.toISOString() };
    atomicWrite(receiptPath, resolved, sha256(fs.readFileSync(receiptPath)));
    return { result: receiptState.toUpperCase(), receipt: receiptPath };
  } finally {
    release();
  }
}
