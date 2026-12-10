/**
 * Deferred decision redelivery eligibility for transport migration.
 * Telegram message ids are never authority identity.
 * After authority switches to Discord, same-subject fingerprints may redeliver.
 */

import { normalizeAuthorityConfig } from "./authority.mjs";

/**
 * @param {object} deferredDecision deferred write/merge-like record
 * @param {object} currentEvidence { issue, readOnlyClaim, writeClaimExists, pullRequest }
 * @param {object} [options] { authorityConfig, targetTransport }
 */
export function deferredRedeliveryForTransport(deferredDecision, currentEvidence = {}, options = {}) {
  if (!deferredDecision || deferredDecision.state !== "deferred") {
    return { eligible: false, reasonCode: "not-deferred", mode: "fresh-required" };
  }
  const auth = normalizeAuthorityConfig(options.authorityConfig ?? { authorityTransport: "telegram" });
  const target = options.targetTransport ?? "discord";
  if (target !== auth.authorityTransport) {
    return {
      eligible: false,
      reasonCode: "target-transport-not-authoritative",
      mode: "wait-for-cutover",
      authorityTransport: auth.authorityTransport,
      targetTransport: target,
    };
  }

  const issue = currentEvidence.issue;
  const labels = (issue?.labels ?? [])
    .map((label) => (typeof label === "string" ? label : label?.name))
    .filter(Boolean);
  const agentLabels = labels.filter((label) => /^agent:/.test(label));

  // Write-like deferred
  if (
    deferredDecision.notificationEventType === "approval-needed"
    || deferredDecision.decisionType === "write-approval"
  ) {
    if (!issue || issue.state !== "OPEN" || agentLabels[0] !== "agent:analyzed") {
      return { eligible: false, reasonCode: "issue-not-analyzed", mode: "fresh-required" };
    }
    const claim = currentEvidence.readOnlyClaim;
    const boundDigest =
      deferredDecision.approvalContextDigest
      ?? deferredDecision.fingerprint?.approvalContextDigest
      ?? deferredDecision.deferredBinding?.approvalContextDigest
      ?? null;
    if (boundDigest && claim?.approvalContextDigest && boundDigest !== claim.approvalContextDigest) {
      return { eligible: false, reasonCode: "analysis-fingerprint-drift", mode: "fresh-required" };
    }
    if (currentEvidence.writeClaimExists) {
      return { eligible: false, reasonCode: "write-claim-exists", mode: "fresh-required" };
    }
    return {
      eligible: true,
      reasonCode: "same-subject-same-analysis",
      mode: "redeliver-same-subject",
      targetTransport: target,
      // New delivery id will be minted; decision binding preserved.
      binding: {
        repository: deferredDecision.repository
          ?? `${deferredDecision.repositoryOwner}/${deferredDecision.repositoryName}`,
        issueNumber: deferredDecision.issueNumber,
        approvalContextDigest: boundDigest,
        decisionId: deferredDecision.decisionId ?? deferredDecision.interactionId ?? null,
      },
    };
  }

  // Merge-like deferred
  if (
    deferredDecision.notificationEventType === "pr-open"
    || deferredDecision.decisionType === "merge-approval"
    || Number.isInteger(deferredDecision.pullRequestNumber)
  ) {
    const pr = currentEvidence.pullRequest;
    if (!pr || pr.state !== "OPEN") {
      return { eligible: false, reasonCode: "pr-not-open", mode: "fresh-required" };
    }
    const expected =
      deferredDecision.expectedHeadSha
      ?? deferredDecision.reviewedHeadSha
      ?? deferredDecision.fingerprint?.expectedHeadSha
      ?? null;
    if (expected && pr.headRefOid && expected !== pr.headRefOid) {
      return { eligible: false, reasonCode: "head-sha-changed", mode: "fresh-required" };
    }
    return {
      eligible: true,
      reasonCode: "same-pr-same-head",
      mode: "redeliver-same-subject",
      targetTransport: target,
      binding: {
        repository: deferredDecision.repository
          ?? `${deferredDecision.repositoryOwner}/${deferredDecision.repositoryName}`,
        pullRequestNumber: deferredDecision.pullRequestNumber,
        expectedHeadSha: expected,
        decisionId: deferredDecision.decisionId ?? deferredDecision.interactionId ?? null,
      },
    };
  }

  return { eligible: false, reasonCode: "unsupported-gate", mode: "fresh-required" };
}
