import { validateAgentStateLabels } from "../agent-state-validator.mjs";
import { isHumanRecoveryReason } from "../telegram-actions/blocked-recovery.mjs";

const EVENT_TYPES = Object.freeze(["approval-needed", "pr-open", "blocked", "failed"]);

function repoName(githubRepo) {
  const match = /^[^/]+\/([^/]+)$/.exec(String(githubRepo));
  if (!match) throw new Error("GitHub repository slug is invalid");
  return match[1];
}

function safeReasonCode(value) {
  const cleaned = String(value ?? "unknown").replace(/[^A-Za-z0-9_.:-]+/g, "-").replace(/^-+|-+$/g, "");
  return cleaned.length > 0 ? cleaned.slice(0, 80) : "unknown";
}

function claimRunId(claim) {
  return typeof claim?.runId === "string" && claim.runId.length > 0 ? claim.runId : "none";
}

function stoppedReason(readOnlyClaim, writeClaim) {
  if (typeof writeClaim?.reasonCode === "string") return safeReasonCode(writeClaim.reasonCode);
  if (typeof readOnlyClaim?.reasonCode === "string") return safeReasonCode(readOnlyClaim.reasonCode);
  return "unknown";
}

function baseEvent(context, eventType, claim) {
  if (!EVENT_TYPES.includes(eventType)) throw new Error("Notification event type is invalid");
  return {
    repoKey: context.repoKey,
    githubRepo: context.githubRepo,
    repositoryName: repoName(context.githubRepo),
    issueNumber: context.issue.number,
    issueTitle: typeof context.issue.title === "string" ? context.issue.title : null,
    eventType,
    claimRunId: claimRunId(claim),
  };
}

export function deriveTelegramNotificationEvent(context) {
  const issue = context.issue;
  if (!issue || issue.state !== "OPEN" || issue.isPullRequest) return null;
  const validation = validateAgentStateLabels(issue.labels ?? []);
  if (validation.status !== "exact") return null;
  const agentState = validation.agentLabels[0];
  if (agentState === "agent:analyzed") {
    if (context.readOnlyClaim?.state !== "analyzed" || context.writeClaim) return null;
    return {
      ...baseEvent(context, "approval-needed", context.readOnlyClaim),
      message:
        `Agent analysis completed\n` +
        `Repository: ${repoName(context.githubRepo)}\n` +
        `Issue: #${issue.number}\n` +
        `State: approval needed\n` +
        `Action: review the Issue and approve write if appropriate`,
    };
  }
  if (agentState === "agent:pr-open") {
    if (context.writeClaim?.state !== "pr-open" || !Number.isInteger(context.writeClaim.pullRequestNumber) || context.writeClaim.pullRequestNumber < 1) return null;
    const verification = context.writeClaim.verificationResult ?? "PASS";
    const qualityGate = context.writeClaim.qualityGateResult ?? "WARN";
    return {
      ...baseEvent(context, "pr-open", context.writeClaim),
      pullRequestNumber: context.writeClaim.pullRequestNumber,
      expectedHeadSha: context.writeClaim.commitSha,
      baseBranch: "main",
      approvalContextDigest: context.writeClaim.approvalContextDigest,
      qualityGateResult: qualityGate,
      verificationResult: verification,
      failureCount: context.writeClaim.failureCount ?? 0,
      message:
        `Agent PR ready\n` +
        `Repository: ${repoName(context.githubRepo)}\n` +
        `Issue: #${issue.number}\n` +
        `PR: #${context.writeClaim.pullRequestNumber}\n` +
        `Verification: ${verification}\n` +
        `Quality Gate: ${qualityGate}\n` +
        `Human review required`,
    };
  }
  if (agentState === "agent:blocked" || agentState === "agent:failed") {
    const eventType = agentState === "agent:blocked" ? "blocked" : "failed";
    const claim = context.writeClaim?.state === eventType ? context.writeClaim : context.readOnlyClaim?.state === eventType ? context.readOnlyClaim : context.writeClaim ?? context.readOnlyClaim;
    const reason = stoppedReason(context.readOnlyClaim, context.writeClaim);
    const humanRecovery = Boolean(context.writeClaim?.state === eventType && isHumanRecoveryReason(reason));
    const message = humanRecovery
      ? `Agent implementation stopped\n` +
        `Repository: ${repoName(context.githubRepo)}\n` +
        `Issue: #${issue.number}\n` +
        `State: ${agentState}\n` +
        `Reason: ${reason}\n` +
        `PR: none\n` +
        `Codex finished without commit-ready changes\n` +
        `Choose recovery action`
      : `Agent stopped\n` +
        `Repository: ${repoName(context.githubRepo)}\n` +
        `Issue: #${issue.number}\n` +
        `State: ${eventType}\n` +
        `Reason: ${reason}`;
    return {
      ...baseEvent(context, eventType, claim),
      reasonCode: reason,
      humanRecovery,
      failedClaimRunId: humanRecovery ? claimRunId(context.writeClaim) : null,
      baseCommitSha: humanRecovery && typeof context.writeClaim?.baseCommitSha === "string" ? context.writeClaim.baseCommitSha : null,
      approvalContextDigest: humanRecovery ? context.writeClaim?.approvalContextDigest ?? null : null,
      message,
    };
  }
  return null;
}
