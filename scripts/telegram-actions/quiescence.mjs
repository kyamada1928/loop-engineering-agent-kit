/**
 * Generic Human Decision quiescence for maintenance / transport migration.
 * Classify LIVE vs STALE, reconcile evidence-backed stale pending decisions,
 * and support DEFER without granting or denying authority.
 */

import fs from "node:fs";
import path from "node:path";

export const CLASSIFICATION = Object.freeze({
  LIVE: "LIVE",
  STALE: "STALE",
  SUPERSEDED: "SUPERSEDED",
  CONSUMED: "CONSUMED",
  DEFERRED: "DEFERRED",
  INCONSISTENT: "INCONSISTENT",
  EXPIRED: "EXPIRED",
  REJECTED: "REJECTED",
});

function labelNames(labels) {
  return (labels ?? [])
    .map((label) => (typeof label === "string" ? label : label?.name))
    .filter((name) => typeof name === "string" && name.length > 0);
}

function activeLabels(labels) {
  return labelNames(labels).filter((label) => /^agent:/.test(label));
}

function hasHumanDone(issue) {
  return labelNames(issue?.labels).includes("human:done");
}

function isMergeInteraction(interaction) {
  return Boolean(interaction?.allowedActions?.includes("merge") && Number.isInteger(interaction.pullRequestNumber));
}

function isWriteApprovalInteraction(interaction) {
  return Boolean(
    interaction?.notificationEventType === "approval-needed"
      && Array.isArray(interaction.allowedActions)
      && interaction.allowedActions.some((action) => ["approve", "decline", "answer", "defer"].includes(action)),
  );
}

function isMergeDeferInteraction(interaction) {
  return Boolean(
    interaction?.notificationEventType === "pr-open"
      && Array.isArray(interaction.allowedActions)
      && interaction.allowedActions.includes("defer")
      && Number.isInteger(interaction.pullRequestNumber),
  );
}

function isRecoveryInteraction(interaction) {
  return Boolean(
    ["blocked", "failed"].includes(interaction?.notificationEventType)
      && Array.isArray(interaction?.allowedActions)
      && interaction.allowedActions.some((action) => ["stop", "reanalyze"].includes(action)),
  );
}

/** Bound failed write attempt is still the active recovery subject. */
function recoverySubjectActive(interaction, evidence = {}) {
  const claim = evidence.writeClaim;
  if (!claim || typeof claim !== "object") return false;
  if (!["blocked", "failed"].includes(String(claim.state ?? ""))) return false;
  if (interaction.failedClaimRunId && String(claim.runId ?? "") !== String(interaction.failedClaimRunId)) return false;
  return true;
}

/**
 * Strong terminal evidence for a Recovery decision target.
 * Label alone is insufficient; require claim/PR/superseded-failed identity.
 */
function recoveryTargetTerminal(interaction, evidence = {}) {
  const claim = evidence.writeClaim;
  const claimMerged = claim?.state === "merged";
  const implPr = evidence.implementationPullRequest;
  const prMerged = implPr?.state === "MERGED";
  const failedSuperseded = evidence.failedWriteClaimSuperseded === true;
  // agent:done alone is not enough.
  if (!(claimMerged || prMerged || failedSuperseded)) return false;
  if (recoverySubjectActive(interaction, evidence)) return false;
  return true;
}

function implementationAlreadyMerged(evidence = {}) {
  const implPr = evidence.implementationPullRequest;
  if (!implPr || implPr.state !== "MERGED") return false;
  const claim = evidence.writeClaim;
  if (claim && Number.isInteger(claim.pullRequestNumber) && Number.isInteger(implPr.number)) {
    return claim.pullRequestNumber === implPr.number;
  }
  // Allow explicit evidence when caller already bound the implementation PR.
  return evidence.implementationPullRequestBound === true;
}

/**
 * Classify one interaction against optional external evidence.
 * Evidence may include: issue, pullRequest, readOnlyClaim, writeClaimExists, writeClaim,
 * implementationPullRequest, failedWriteClaimSuperseded.
 */
export function classifyHumanDecision(interaction, evidence = {}) {
  if (!interaction || typeof interaction !== "object") {
    return { classification: CLASSIFICATION.INCONSISTENT, reasonCode: "missing-interaction", recommended: "fail-closed" };
  }
  const state = interaction.state;
  if (state === "deferred") {
    return { classification: CLASSIFICATION.DEFERRED, reasonCode: "deferred", recommended: "redeliver-if-identity-matches" };
  }
  if (state === "consumed") {
    return { classification: CLASSIFICATION.CONSUMED, reasonCode: "consumed", recommended: "none" };
  }
  if (state === "superseded" || state === "replaced") {
    return { classification: CLASSIFICATION.SUPERSEDED, reasonCode: state, recommended: "none" };
  }
  if (state === "expired") {
    return { classification: CLASSIFICATION.EXPIRED, reasonCode: "expired", recommended: "none" };
  }
  if (state === "rejected") {
    return { classification: CLASSIFICATION.REJECTED, reasonCode: interaction.reasonCode ?? "rejected", recommended: "none" };
  }
  if (state !== "pending" && state !== "processing" && state !== "merge_blocked") {
    return { classification: CLASSIFICATION.INCONSISTENT, reasonCode: `unknown-state:${state}`, recommended: "fail-closed" };
  }
  if (interaction.notificationEventType === "cutover-smoke") {
    return { classification: CLASSIFICATION.LIVE, reasonCode: "cutover-smoke-pending", recommended: "acknowledge-on-discord-or-cancel" };
  }

  const issue = evidence.issue;
  const pr = evidence.pullRequest;
  const labels = activeLabels(issue?.labels);

  if (isMergeInteraction(interaction) || isMergeDeferInteraction(interaction)) {
    if (pr && pr.state === "MERGED") {
      return {
        classification: CLASSIFICATION.STALE,
        reasonCode: "pr-already-merged",
        recommended: "reconcile-finalize-merged",
      };
    }
    if (pr && pr.state === "CLOSED" && pr.state !== "MERGED") {
      return { classification: CLASSIFICATION.STALE, reasonCode: "pr-closed", recommended: "reconcile-supersede" };
    }
    if (issue && (issue.state !== "OPEN" || (labels[0] && labels[0] !== "agent:pr-open" && labels[0] !== "agent:done"))) {
      if (labels.includes("agent:done") || labels[0] === "agent:done") {
        return { classification: CLASSIFICATION.STALE, reasonCode: "issue-already-done", recommended: "reconcile-finalize-merged" };
      }
    }
    if (pr?.headRefOid && interaction.expectedHeadSha && pr.headRefOid !== interaction.expectedHeadSha) {
      if (state === "pending") {
        return { classification: CLASSIFICATION.STALE, reasonCode: "head-sha-changed", recommended: "reconcile-supersede-or-replace" };
      }
    }
    if (!evidence.issue && !evidence.pullRequest) {
      return { classification: CLASSIFICATION.LIVE, reasonCode: "pending-merge-insufficient-evidence", recommended: "observe" };
    }
    if (issue && issue.state === "OPEN" && labels[0] === "agent:pr-open" && pr && pr.state === "OPEN") {
      return { classification: CLASSIFICATION.LIVE, reasonCode: "live-merge-approval", recommended: "defer-or-decide" };
    }
    if (issue || pr) {
      return { classification: CLASSIFICATION.INCONSISTENT, reasonCode: "merge-evidence-ambiguous", recommended: "fail-closed" };
    }
    return { classification: CLASSIFICATION.LIVE, reasonCode: "pending-merge", recommended: "observe" };
  }

  if (isRecoveryInteraction(interaction)) {
    if (recoverySubjectActive(interaction, evidence)) {
      const labelsLive = activeLabels(evidence.issue?.labels);
      if (labelsLive.includes("agent:blocked") || labelsLive.includes("agent:failed") || labelsLive[0] === "agent:blocked" || labelsLive[0] === "agent:failed") {
        return { classification: CLASSIFICATION.LIVE, reasonCode: "live-recovery", recommended: "observe" };
      }
      return { classification: CLASSIFICATION.INCONSISTENT, reasonCode: "recovery-active-label-mismatch", recommended: "fail-closed" };
    }
    if (recoveryTargetTerminal(interaction, evidence)) {
      return {
        classification: CLASSIFICATION.STALE,
        reasonCode: "recovery-target-terminal",
        recommended: "reconcile-supersede",
      };
    }
    if (evidence.issue || evidence.writeClaim || evidence.implementationPullRequest) {
      return { classification: CLASSIFICATION.INCONSISTENT, reasonCode: "recovery-evidence-ambiguous", recommended: "fail-closed" };
    }
    return { classification: CLASSIFICATION.LIVE, reasonCode: "pending-recovery-insufficient-evidence", recommended: "observe" };
  }

  if (isWriteApprovalInteraction(interaction)) {
    if (issue && issue.state !== "OPEN") {
      return { classification: CLASSIFICATION.STALE, reasonCode: "issue-not-open", recommended: "reconcile-supersede" };
    }
    if (labels.includes("agent:done") || labels[0] === "agent:done") {
      return { classification: CLASSIFICATION.STALE, reasonCode: "issue-already-done", recommended: "reconcile-supersede" };
    }
    if (labels.includes("agent:blocked") || labels[0] === "agent:blocked") {
      return { classification: CLASSIFICATION.STALE, reasonCode: "issue-blocked", recommended: "reconcile-supersede" };
    }
    if (implementationAlreadyMerged(evidence)) {
      return {
        classification: CLASSIFICATION.STALE,
        reasonCode: "implementation-pr-already-merged",
        recommended: "reconcile-supersede",
      };
    }
    if (evidence.writeClaimExists === true) {
      return { classification: CLASSIFICATION.STALE, reasonCode: "write-claim-exists", recommended: "reconcile-supersede" };
    }
    if (hasHumanDone(issue)) {
      // human:done is not kit agent lifecycle; require terminal implementation evidence.
      if (evidence.writeClaim?.state === "merged") {
        return {
          classification: CLASSIFICATION.STALE,
          reasonCode: "human-done-implementation-terminal",
          recommended: "reconcile-supersede",
        };
      }
      return {
        classification: CLASSIFICATION.INCONSISTENT,
        reasonCode: "human-done-insufficient-evidence",
        recommended: "fail-closed",
      };
    }
    if (labels.length === 1 && labels[0] === "agent:analyzed") {
      const claim = evidence.readOnlyClaim;
      if (claim && interaction.approvalContextDigest && claim.approvalContextDigest
        && claim.approvalContextDigest !== interaction.approvalContextDigest) {
        return { classification: CLASSIFICATION.STALE, reasonCode: "approval-context-digest-mismatch", recommended: "reconcile-supersede" };
      }
      return { classification: CLASSIFICATION.LIVE, reasonCode: "live-write-approval", recommended: "defer-or-decide" };
    }
    if (issue) {
      return { classification: CLASSIFICATION.INCONSISTENT, reasonCode: "write-label-mismatch", recommended: "fail-closed" };
    }
    return { classification: CLASSIFICATION.LIVE, reasonCode: "pending-write-insufficient-evidence", recommended: "observe" };
  }

  if (state === "pending") {
    return { classification: CLASSIFICATION.LIVE, reasonCode: "pending-other", recommended: "observe" };
  }
  return { classification: CLASSIFICATION.INCONSISTENT, reasonCode: "unclassified", recommended: "fail-closed" };
}

/**
 * Preview applying DEFER to a LIVE write approval without mutating.
 */
export function previewWriteDefer(interaction, evidence = {}) {
  const classified = classifyHumanDecision(interaction, evidence);
  if (classified.classification !== CLASSIFICATION.LIVE) {
    return {
      applicable: false,
      reasonCode: classified.reasonCode,
      classification: classified.classification,
      expected: null,
    };
  }
  if (!isWriteApprovalInteraction(interaction) || !interaction.allowedActions.includes("defer")) {
    // Live write siblings may be approve-only tokens; defer applies to the gate family.
    if (!(interaction.notificationEventType === "approval-needed" && interaction.state === "pending")) {
      return { applicable: false, reasonCode: "not-write-approval", classification: classified.classification, expected: null };
    }
  }
  return {
    applicable: true,
    classification: classified.classification,
    reasonCode: classified.reasonCode,
    expected: {
      decisionState: "deferred",
      resultAction: "defer",
      writeClaim: "none",
      codex: "none",
      issueLabelsUnchanged: true,
      expectedLabels: ["agent:analyzed"],
      analysisEvidenceRetained: true,
      approvalContextDigest: interaction.approvalContextDigest ?? null,
      redeliveryEligibility: "same-subject-same-analysis-fingerprint",
      telegramPending: "cleared-for-sibling-gate",
    },
  };
}

/**
 * Whether a deferred write/merge decision may be re-delivered on a new transport.
 * Telegram message IDs are never authority identity.
 */
export function redeliveryEligibility(deferredInteraction, currentEvidence = {}) {
  if (!deferredInteraction || deferredInteraction.state !== "deferred") {
    return { eligible: false, reasonCode: "not-deferred", mode: "fresh-required" };
  }
  if (isWriteApprovalInteraction(deferredInteraction) || deferredInteraction.notificationEventType === "approval-needed") {
    const issue = currentEvidence.issue;
    const labels = activeLabels(issue?.labels);
    if (!issue || issue.state !== "OPEN" || labels[0] !== "agent:analyzed") {
      return { eligible: false, reasonCode: "issue-not-analyzed", mode: "fresh-required" };
    }
    const claim = currentEvidence.readOnlyClaim;
    if (deferredInteraction.approvalContextDigest && claim?.approvalContextDigest
      && deferredInteraction.approvalContextDigest !== claim.approvalContextDigest) {
      return { eligible: false, reasonCode: "analysis-fingerprint-drift", mode: "fresh-required" };
    }
    if (currentEvidence.writeClaimExists) {
      return { eligible: false, reasonCode: "write-claim-exists", mode: "fresh-required" };
    }
    return {
      eligible: true,
      reasonCode: "same-subject-same-analysis",
      mode: "redeliver-same-subject",
      binding: {
        repository: `${deferredInteraction.repositoryOwner}/${deferredInteraction.repositoryName}`,
        issueNumber: deferredInteraction.issueNumber,
        approvalContextDigest: deferredInteraction.approvalContextDigest ?? null,
      },
    };
  }
  if (isMergeInteraction(deferredInteraction) || isMergeDeferInteraction(deferredInteraction)) {
    const pr = currentEvidence.pullRequest;
    if (!pr || pr.state !== "OPEN") {
      return { eligible: false, reasonCode: "pr-not-open", mode: "fresh-required" };
    }
    const expected = deferredInteraction.expectedHeadSha ?? deferredInteraction.reviewedHeadSha;
    if (expected && pr.headRefOid && expected !== pr.headRefOid) {
      return { eligible: false, reasonCode: "head-sha-changed", mode: "fresh-required" };
    }
    return {
      eligible: true,
      reasonCode: "same-pr-same-head",
      mode: "redeliver-same-subject",
      binding: {
        repository: `${deferredInteraction.repositoryOwner}/${deferredInteraction.repositoryName}`,
        pullRequestNumber: deferredInteraction.pullRequestNumber,
        expectedHeadSha: expected ?? null,
      },
    };
  }
  return { eligible: false, reasonCode: "unsupported-gate", mode: "fresh-required" };
}

/**
 * Evidence-backed stale reconciliation. Never invents Approve/Decline.
 * Ambiguous evidence → fail closed (no mutation).
 */
export function reconcileStaleHumanDecisions({
  stateRoot,
  interactions,
  evidenceFor,
  writeInteraction,
  now = () => new Date(),
  dryRun = true,
}) {
  const results = [];
  for (const interaction of interactions ?? []) {
    if (!["pending", "processing", "merge_blocked"].includes(interaction.state)) {
      continue;
    }
    let evidence = {};
    try {
      evidence = evidenceFor?.(interaction) ?? {};
    } catch {
      results.push({
        interactionId: interaction.interactionId,
        classification: CLASSIFICATION.INCONSISTENT,
        reasonCode: "evidence-error",
        mutated: false,
        recommended: "fail-closed",
      });
      continue;
    }
    const classified = classifyHumanDecision(interaction, evidence);
    const entry = {
      interactionId: interaction.interactionId,
      repository: `${interaction.repositoryOwner}/${interaction.repositoryName}`,
      issueNumber: interaction.issueNumber,
      pullRequestNumber: interaction.pullRequestNumber ?? null,
      notificationEventType: interaction.notificationEventType,
      allowedActions: interaction.allowedActions,
      state: interaction.state,
      classification: classified.classification,
      reasonCode: classified.reasonCode,
      recommended: classified.recommended,
      mutated: false,
      dryRun,
    };
    if (classified.classification !== CLASSIFICATION.STALE) {
      results.push(entry);
      continue;
    }
    if (dryRun || typeof writeInteraction !== "function") {
      results.push({ ...entry, wouldMutate: true, nextState: "superseded" });
      continue;
    }
    // Fail-closed: only supersede on clear stale reasons (never approve/reject).
    const allowed = new Set([
      "pr-already-merged",
      "pr-closed",
      "issue-already-done",
      "issue-not-open",
      "issue-blocked",
      "write-claim-exists",
      "implementation-pr-already-merged",
      "human-done-implementation-terminal",
      "recovery-target-terminal",
      "approval-context-digest-mismatch",
      "head-sha-changed",
    ]);
    if (!allowed.has(classified.reasonCode)) {
      results.push({ ...entry, recommended: "fail-closed", note: "ambiguous-stale-not-auto-reconciled" });
      continue;
    }
    // MERGED PR with pending merge: mark superseded (finalizeMerged may be called by recovery separately).
    const next = {
      ...interaction,
      state: "superseded",
      supersededAt: now().toISOString(),
      reasonCode: classified.reasonCode,
      reconciledAt: now().toISOString(),
      reconciliation: "evidence-stale",
    };
    writeInteraction(stateRoot, next);
    results.push({ ...entry, mutated: true, nextState: "superseded" });
  }
  return results;
}

export function inventoryHumanDecisions({ interactions, evidenceFor }) {
  return (interactions ?? []).map((interaction) => {
    let evidence = {};
    try {
      evidence = evidenceFor?.(interaction) ?? {};
    } catch {
      evidence = {};
    }
    const classified = classifyHumanDecision(interaction, evidence);
    return {
      interactionId: interaction.interactionId,
      repository: `${interaction.repositoryOwner}/${interaction.repositoryName}`,
      issueNumber: interaction.issueNumber ?? null,
      pullRequestNumber: interaction.pullRequestNumber ?? null,
      type: isMergeInteraction(interaction)
        ? "merge-approval"
        : isMergeDeferInteraction(interaction)
          ? "merge-defer"
          : isWriteApprovalInteraction(interaction)
            ? "write-approval"
            : isRecoveryInteraction(interaction)
              ? "recovery"
              : interaction.notificationEventType,
      allowedActions: interaction.allowedActions,
      state: interaction.state,
      telegramMessageId: interaction.telegramMessageReference?.messageId ?? null,
      approvalContextDigest: interaction.approvalContextDigest ?? null,
      expectedHeadSha: interaction.expectedHeadSha ?? null,
      classification: classified.classification,
      reasonCode: classified.reasonCode,
      recommended: classified.recommended,
      writeDeferPreview: previewWriteDefer(interaction, evidence),
    };
  });
}

export function loadInteractionJsonFiles(stateRoot) {
  const root = path.join(stateRoot, "notifications", "actions");
  if (!fs.existsSync(root)) return [];
  const out = [];
  for (const shard of fs.readdirSync(root, { withFileTypes: true })) {
    if (!shard.isDirectory() || !/^[a-f0-9]{2}$/.test(shard.name)) continue;
    const shardDir = path.join(root, shard.name);
    for (const entry of fs.readdirSync(shardDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^[a-f0-9]{64}$/.test(entry.name)) continue;
      const file = path.join(shardDir, entry.name, "interaction.json");
      try {
        const interaction = JSON.parse(fs.readFileSync(file, "utf8"));
        if (interaction?.tokenDigest === entry.name) out.push(interaction);
      } catch {
        // ignore corrupt
      }
    }
  }
  return out;
}
