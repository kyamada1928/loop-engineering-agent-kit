import fs from "node:fs";
import path from "node:path";
import { isInside } from "../codex-runner/worktree.mjs";
import { deliverTelegramNotification } from "../telegram-notify/delivery.mjs";
import { deriveTelegramNotificationEvent } from "../telegram-notify/derive.mjs";
import { sendTelegramViaOpenClaw } from "../telegram-notify/transport.mjs";
import { writeClaimPath, splitGitHubRepo } from "../write-runner/claim.mjs";
import { acquireDurableArtifactLock, acquireIssueWriteClaimLock } from "../dispatch-consumer/state-lock.mjs";

/** Human recovery required after a write attempt; do not auto-retry Codex. */
export const HUMAN_RECOVERY_REASON_CODES = Object.freeze(["no-changes-produced"]);

export function isHumanRecoveryReason(reasonCode) {
  return HUMAN_RECOVERY_REASON_CODES.includes(String(reasonCode ?? ""));
}

export function isBlockedRecoveryEvent(event) {
  if (!event || !["blocked", "failed"].includes(event.eventType)) return false;
  return isHumanRecoveryReason(event.reasonCode);
}

function archiveRoot(stateRoot) {
  const dir = path.join(stateRoot, "write-claims-superseded");
  if (!isInside(dir, stateRoot)) throw new Error("Superseded claim path escaped the state root");
  return dir;
}

function supersededClaimDir(stateRoot, owner, name, issueNumber, runId) {
  const target = path.join(archiveRoot(stateRoot), `${owner}--${name}`, `issue-${issueNumber}`, String(runId));
  if (!isInside(target, stateRoot)) throw new Error("Superseded claim path escaped the state root");
  return target;
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = path.join(path.dirname(file), `${path.basename(file)}.${process.pid}.${Date.now()}.tmp`);
  fs.writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temp, file);
}

/**
 * Archive a failed write claim so a consumed Write Approval cannot resume it.
 * Leaves the Issue label transition to the caller.
 */
export function archiveFailedWriteClaim({ stateRoot, githubRepo, issueNumber, claim, reasonCode, now = new Date() }) {
  const { owner, name } = splitGitHubRepo(githubRepo);
  const source = writeClaimPath(stateRoot, owner, name, issueNumber);
  if (!fs.existsSync(source)) return { archived: false, target: null };
  const target = supersededClaimDir(stateRoot, owner, name, issueNumber, String(claim.runId));
  if (fs.existsSync(target)) return { archived: false, target };
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  const supersededAt = now.toISOString();
  const claimFile = path.join(source, "claim.json");
  const releaseIssue = acquireIssueWriteClaimLock(stateRoot, owner, name, issueNumber);
  if (!releaseIssue) throw new Error("Write claim Issue lifecycle is locked by another operation");
  const release = acquireDurableArtifactLock(claimFile);
  if (!release) { releaseIssue(); throw new Error("Write claim is locked by another lifecycle operation"); }
  let moved = false;
  try {
  const current = JSON.parse(fs.readFileSync(claimFile, "utf8"));
  if (String(current.runId) !== String(claim.runId) || current.state !== claim.state || current.repositoryOwner !== owner || current.repositoryName !== name || current.issueNumber !== issueNumber) throw new Error("Write claim changed before recovery archive");
  writeJson(claimFile, {
    ...current,
    state: "superseded",
    reasonCode,
    supersededReasonCode: reasonCode,
    supersededAt,
    attemptId: claim.attemptId ?? String(claim.runId),
    supersededByAttemptId: "human-reanalyze",
  });
  writeJson(path.join(source, "recovery.json"), {
    schemaVersion: 1,
    repositoryOwner: owner,
    repositoryName: name,
    issueNumber,
    runId: String(claim.runId),
    recoveryReasonCode: reasonCode,
    recoveryAction: "reanalyze",
    supersededAt,
    committed: false,
    pullRequestNumber: null,
  });
  fs.renameSync(source, target);
  moved = true;
  return { archived: true, target };
  } finally {
    release(moved ? path.join(target, "claim.json") : undefined);
    releaseIssue();
  }
}

export function persistBlockedStopDecision({ stateRoot, githubRepo, issueNumber, claim, interaction, now = new Date() }) {
  const { owner, name } = splitGitHubRepo(githubRepo);
  const dir = path.join(stateRoot, "blocked-recovery", `${owner}--${name}`, `issue-${issueNumber}`, String(claim?.runId ?? interaction.failedClaimRunId ?? "unknown"));
  if (!isInside(dir, stateRoot)) throw new Error("Blocked recovery path escaped the state root");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeJson(path.join(dir, "stop.json"), {
    schemaVersion: 1,
    repositoryOwner: owner,
    repositoryName: name,
    issueNumber,
    failedClaimRunId: interaction.failedClaimRunId ?? claim?.runId ?? null,
    failureReasonCode: interaction.failureReasonCode ?? claim?.reasonCode ?? null,
    interactionId: interaction.interactionId,
    resultAction: "stop",
    decidedAt: now.toISOString(),
  });
  return dir;
}

export async function deliverFreshWriteApprovalAfterReanalyze(options) {
  const event = deriveTelegramNotificationEvent({
    repoKey: options.repoKey,
    githubRepo: options.githubRepo,
    issue: options.issue,
    readOnlyClaim: options.readOnlyClaim,
    writeClaim: null,
  });
  if (!event) return null;
  const message =
    `Agent recovery ready for fresh write approval\n` +
    `Repository: ${event.repositoryName}\n` +
    `Issue: #${event.issueNumber}\n` +
    `Previous failure: ${options.failureReasonCode}\n` +
    `Previous Write Approval was consumed and is not reused\n` +
    `Action: approve only for a fresh implementation attempt`;
  return deliverTelegramNotification({
    stateRoot: options.stateRoot,
    event: { ...event, message },
    // Same analyzed read-only claim would otherwise hit already-delivered for the
    // previous consumed Write Approval; recovery must force a fresh approval card.
    resend: true,
    now: options.now,
    send:
      options.send ??
      ((text, sendOptions = {}) => sendTelegramViaOpenClaw(text, { ...sendOptions, env: options.env ?? process.env })),
  });
}
