/**
 * Transport-neutral Human Decision envelope (ADR-0006).
 * Transport message ids are delivery evidence only — never decision identity.
 */

export const DECISION_TYPES = Object.freeze([
  "product-decision",
  "issue-ready",
  "write-approval",
  "merge-approval",
  "recovery",
  "cutover-smoke",
  "notification",
]);

export const CANONICAL_ACTIONS = Object.freeze([
  "APPROVE",
  "REJECT",
  "DECLINE",
  "DEFER",
  "REANALYZE",
  "STOP",
  "ANSWER",
  "MERGE",
  "ACKNOWLEDGE",
]);

const ACTIONS_BY_TYPE = Object.freeze({
  "product-decision": ["APPROVE", "REJECT", "DEFER"],
  "issue-ready": ["APPROVE", "REJECT", "DEFER"],
  "write-approval": ["APPROVE", "DECLINE", "DEFER", "ANSWER"],
  "merge-approval": ["MERGE", "DEFER"],
  recovery: ["REANALYZE", "STOP"],
  // Test-only: acknowledging grants nothing (no approval, GitHub change, dispatch or Codex).
  "cutover-smoke": ["ACKNOWLEDGE"],
  notification: [],
});

export function actionsForDecisionType(decisionType) {
  if (!DECISION_TYPES.includes(decisionType)) throw new Error(`Unknown decisionType: ${decisionType}`);
  return [...(ACTIONS_BY_TYPE[decisionType] ?? [])];
}

/**
 * @param {object} input
 */
export function createDecisionEnvelope(input) {
  if (!input || typeof input !== "object") throw new Error("Decision envelope requires an object");
  const decisionType = input.decisionType;
  if (!DECISION_TYPES.includes(decisionType)) throw new Error(`Unknown decisionType: ${decisionType}`);
  const repoKey = input.repoKey;
  if (typeof repoKey !== "string" || !/^[a-z0-9-]+$/.test(repoKey)) throw new Error("Invalid repoKey");
  const repository = input.repository;
  if (typeof repository !== "string" || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)) {
    throw new Error("Invalid repository identity");
  }
  const decisionId = input.decisionId;
  if (decisionType !== "notification") {
    if (typeof decisionId !== "string" || decisionId.length < 6 || decisionId.length > 200) {
      throw new Error("Interactive decisions require decisionId");
    }
  }
  const allowed = new Set(actionsForDecisionType(decisionType));
  const actions = Array.isArray(input.actions) ? input.actions : [...allowed];
  for (const action of actions) {
    if (!allowed.has(action) && decisionType !== "notification") {
      throw new Error(`Action ${action} is not allowed for ${decisionType}`);
    }
  }
  return {
    schemaVersion: 1,
    decisionId: decisionId ?? null,
    decisionType,
    repoKey,
    repository,
    subject: {
      issueNumber: Number.isInteger(input.issueNumber) ? input.issueNumber : null,
      pullRequestNumber: Number.isInteger(input.pullRequestNumber) ? input.pullRequestNumber : null,
      title: typeof input.title === "string" ? input.title : null,
      summary: typeof input.summary === "string" ? input.summary : null,
    },
    actions,
    fingerprint: {
      analysisId: input.analysisId ?? input.approvalContextDigest ?? null,
      approvalContextDigest: input.approvalContextDigest ?? null,
      expectedHeadSha: input.expectedHeadSha ?? null,
      failedClaimRunId: input.failedClaimRunId ?? null,
    },
    audience: input.audience === "notification" ? "notification" : "decision",
    dedupeKey: typeof input.dedupeKey === "string" && input.dedupeKey ? input.dedupeKey : `${repoKey}:${decisionType}:${decisionId ?? "notify"}`,
    question: typeof input.question === "string" ? input.question : null,
    status: input.status ?? "pending",
  };
}

export function createDeliveryEvidence({ transport, deliveryId, messageId, destinationId, sendStatus, sentAt, mode }) {
  if (!["telegram", "discord"].includes(transport)) throw new Error("Invalid transport");
  return {
    schemaVersion: 1,
    transport,
    deliveryId: deliveryId ?? null,
    messageId: messageId ?? null,
    destinationId: destinationId ?? null,
    sendStatus: sendStatus ?? "sent",
    sentAt: sentAt ?? new Date().toISOString(),
    mode: mode === "shadow" ? "shadow" : "authoritative",
  };
}
