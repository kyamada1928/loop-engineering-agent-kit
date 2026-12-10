import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { isInside } from "../codex-runner/worktree.mjs";
import { buildGitHubCommentBody, hasResponseMarker } from "../telegram-response/github.mjs";
import { validateHumanResponseText } from "../telegram-response/input.mjs";
import { terminalCleanupHook } from "../workspace-janitor/janitor.mjs";
import { editTelegramMessageViaOpenClaw } from "../telegram-notify/transport.mjs";
import { acquireDurableArtifactLock, acquireIssueDispatchLock, acquireIssueWriteClaimLock } from "../dispatch-consumer/state-lock.mjs";
import {
  archiveFailedWriteClaim,
  deliverFreshWriteApprovalAfterReanalyze,
  isHumanRecoveryReason,
  persistBlockedStopDecision,
} from "./blocked-recovery.mjs";

const DEFAULT_TTL_MS = null;
const ANSWER_TTL_MS = 5 * 60 * 1000;
const ACTION_STATE_HASH = Symbol("action-state-hash");

export const CUTOVER_SMOKE_EVENT_TYPE = "cutover-smoke";

export function isCutoverSmokeInteraction(interaction) {
  return interaction?.notificationEventType === CUTOVER_SMOKE_EVENT_TYPE;
}

function nowDate(now) {
  return now instanceof Date ? now : new Date();
}

function safeRepoDir(owner, name) {
  return `${owner}--${name}`.replace(/[^A-Za-z0-9_.-]/g, "-");
}

function actionRoot(stateRoot) {
  const dir = path.join(stateRoot, "notifications", "actions");
  if (!isInside(dir, stateRoot)) throw new Error("Action state path escaped state root");
  return dir;
}

function atomicJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = path.join(path.dirname(file), `${path.basename(file)}.${process.pid}.${Date.now()}.tmp`);
  fs.writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temp, file);
}

function tokenDigest(token) {
  return crypto.createHash("sha256").update(token).digest("hex");
}

function splitRepo(repo) {
  const match = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(repo);
  if (!match) throw new Error("Invalid repository");
  return { owner: match[1], name: match[2] };
}

function interactionPath(stateRoot, digest) {
  if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error("Invalid token digest");
  return path.join(actionRoot(stateRoot), digest.slice(0, 2), digest, "interaction.json");
}

function readInteractionByToken(stateRoot, token) {
  if (typeof token !== "string" || token.length < 6 || token.length > 160) return null;
  return readInteractionByDigest(stateRoot, tokenDigest(token));
}

function readInteractionByDigest(stateRoot, digest) {
  if (typeof digest !== "string" || !/^[a-f0-9]{64}$/.test(digest)) return null;
  const file = interactionPath(stateRoot, digest);
  if (!fs.existsSync(file)) return null;
  const bytes = fs.readFileSync(file);
  const interaction = JSON.parse(bytes.toString("utf8"));
  Object.defineProperty(interaction, ACTION_STATE_HASH, { value: crypto.createHash("sha256").update(bytes).digest("hex") });
  return interaction;
}

export function readActionInteractionByDigest({ stateRoot, tokenDigest: digest }) {
  return readInteractionByDigest(stateRoot, digest);
}

function writeInteraction(stateRoot, interaction) {
  atomicJson(interactionPath(stateRoot, interaction.tokenDigest), interaction);
}

export function updateActionInteractionMessageReference({ stateRoot, interaction, telegramMessageReference }) {
  const updated = { ...interaction, telegramMessageReference };
  writeInteraction(stateRoot, updated);
  return updated;
}

function readActionInteractions(stateRoot) {
  const root = actionRoot(stateRoot);
  if (!fs.existsSync(root)) return [];
  const interactions = [];
  for (const shard of fs.readdirSync(root, { withFileTypes: true })) {
    if (!shard.isDirectory() || !/^[a-f0-9]{2}$/.test(shard.name)) continue;
    const shardDir = path.join(root, shard.name);
    for (const entry of fs.readdirSync(shardDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^[a-f0-9]{64}$/.test(entry.name)) continue;
      const file = path.join(shardDir, entry.name, "interaction.json");
      try {
        const interaction = JSON.parse(fs.readFileSync(file, "utf8"));
        if (interaction?.tokenDigest === entry.name) interactions.push(interaction);
      } catch {
        // Corrupt action state is ignored here; callback validation still safe-stops on unknown tokens.
      }
    }
  }
  return interactions;
}

export function replacePendingActionInteractionsForEvent({ stateRoot, event, now = new Date() }) {
  const { owner, name } = splitRepo(event.githubRepo);
  let replaced = 0;
  for (const interaction of readActionInteractions(stateRoot)) {
    if (interaction.state !== "pending") continue;
    if (interaction.repositoryOwner !== owner || interaction.repositoryName !== name) continue;
    if (interaction.repoKey !== event.repoKey || interaction.issueNumber !== event.issueNumber) continue;
    if (interaction.notificationEventType !== event.eventType) continue;
    if (interaction.notificationDeliveryKey !== (event.claimRunId ?? null)) continue;
    writeInteraction(stateRoot, {
      ...interaction,
      state: "replaced",
      replacedAt: nowDate(now).toISOString(),
      reasonCode: "notification-resent",
    });
    replaced += 1;
  }
  return replaced;
}

export function supersedePendingActionInteractionsForIssue({ stateRoot, githubRepo, repoKey, issueNumber, reasonCode = "write-attempt-recovered", now = new Date() }) {
  const { owner, name } = splitRepo(githubRepo);
  let superseded = 0;
  for (const interaction of readActionInteractions(stateRoot)) {
    if (interaction.state !== "pending") continue;
    if (interaction.repositoryOwner !== owner || interaction.repositoryName !== name) continue;
    if (repoKey && interaction.repoKey !== repoKey) continue;
    if (interaction.issueNumber !== issueNumber) continue;
    writeInteraction(stateRoot, {
      ...interaction,
      state: "superseded",
      supersededAt: nowDate(now).toISOString(),
      reasonCode,
    });
    superseded += 1;
  }
  return superseded;
}

/**
 * Supersede sibling pending tokens for the same Human Gate delivery
 * (e.g. approve/decline/answer when one DEFER is recorded).
 */
export function supersedeSiblingPendingInteractions({ stateRoot, interaction, reasonCode = "deferred", now = new Date() }) {
  let superseded = 0;
  for (const other of readActionInteractions(stateRoot)) {
    if (other.state !== "pending") continue;
    if (other.tokenDigest === interaction.tokenDigest) continue;
    if (other.repositoryOwner !== interaction.repositoryOwner || other.repositoryName !== interaction.repositoryName) continue;
    if (other.repoKey !== interaction.repoKey || other.issueNumber !== interaction.issueNumber) continue;
    if (other.notificationEventType !== interaction.notificationEventType) continue;
    if ((other.notificationDeliveryKey ?? null) !== (interaction.notificationDeliveryKey ?? null)) continue;
    if (Number.isInteger(interaction.pullRequestNumber) && other.pullRequestNumber !== interaction.pullRequestNumber) continue;
    writeInteraction(stateRoot, {
      ...other,
      state: "superseded",
      supersededAt: nowDate(now).toISOString(),
      reasonCode,
    });
    superseded += 1;
  }
  return superseded;
}

/** Operator cancel for an unacknowledged cutover smoke (clears the rollback blocker). */
export function cancelPendingCutoverSmokeInteractions({ stateRoot, now = new Date() }) {
  const cancelled = [];
  for (const interaction of readActionInteractions(stateRoot)) {
    if (!isCutoverSmokeInteraction(interaction) || interaction.state !== "pending") continue;
    const updated = { ...interaction, state: "superseded", supersededAt: nowDate(now).toISOString(), reasonCode: "cutover-smoke-cancelled" };
    writeInteraction(stateRoot, updated);
    cancelled.push(updated);
  }
  return cancelled;
}

export const DEFERRED_RESUMED_REASON = "deferred-resumed";

// Binding fields a resumed generation inherits; everything else (state, timestamps, results,
// message references, tokens) belongs to the historical generation.
const RESUMED_GENERATION_FIELDS = Object.freeze([
  "schemaVersion",
  "repositoryOwner",
  "repositoryName",
  "repoKey",
  "issueNumber",
  "pullRequestNumber",
  "notificationEventType",
  "allowedActions",
  "approvalContextDigest",
  "notificationDeliveryKey",
  "failedClaimRunId",
  "failureReasonCode",
  "baseCommitSha",
  "expectedHeadSha",
  "reviewedHeadSha",
  "baseBranch",
  "qualityGateResult",
  "qualityGateDigest",
  "verificationResult",
  "verificationDigest",
  "failureCount",
  "decisionContext",
]);

/**
 * Build (not write) one fresh pending member of a resumed generation from a member of the
 * deferred generation: same binding, fresh interaction id and canonical token. The canonical token
 * is discarded; under Discord authority the delivery ledger mints its own opaque tokens.
 */
export function prepareResumedGenerationMember({ template, generation, resumedFrom, now = new Date() }) {
  const interaction = {};
  for (const field of RESUMED_GENERATION_FIELDS) {
    if (Object.hasOwn(template, field)) interaction[field] = template[field];
  }
  const prefix = /^mi_/.test(template.interactionId ?? "") ? "mi" : "ai";
  return {
    ...interaction,
    interactionId: `${prefix}_${crypto.randomBytes(16).toString("hex")}`,
    tokenDigest: tokenDigest(crypto.randomBytes(24).toString("base64url")),
    createdAt: nowDate(now).toISOString(),
    expiresAt: null,
    telegramMessageReference: { provider: "discord", messageId: "pending" },
    decisionGeneration: generation,
    resumedFrom,
    state: "pending",
  };
}

export function writeResumedGenerationMember({ stateRoot, interaction }) {
  if (interaction?.state !== "pending" || !interaction.resumedFrom?.resumeId) throw new Error("Not a resumed generation member");
  if (fs.existsSync(interactionPath(stateRoot, interaction.tokenDigest))) throw new Error("Resumed generation member already exists");
  writeInteraction(stateRoot, interaction);
  return interaction;
}

/**
 * Commit point of a deferred resume: the DEFERRED member leaves the actionable set as an older
 * generation. Its DEFER record (deferredAt, resultAction, deferredBinding) is kept verbatim.
 */
export function commitDeferredResume({ stateRoot, deferred, resume, now = new Date() }) {
  const current = readInteractionByDigest(stateRoot, deferred.tokenDigest);
  if (!current || current.state !== "deferred" || current.interactionId !== deferred.interactionId) throw new Error("Deferred member changed");
  const committed = {
    ...current,
    state: "superseded",
    supersededAt: nowDate(now).toISOString(),
    reasonCode: DEFERRED_RESUMED_REASON,
    deferredResume: { ...resume, previousState: "deferred" },
  };
  writeInteraction(stateRoot, committed);
  return committed;
}

export { readActionInteractions };

function safeResult(fields) {
  return {
    schemaVersion: 1,
    timestamp: (fields.now ?? (() => new Date()))().toISOString(),
    interactionId: fields.interaction?.interactionId ?? null,
    actionType: fields.actionType ?? null,
    repoKey: fields.interaction?.repoKey ?? null,
    issueNumber: fields.interaction?.issueNumber ?? null,
    result: fields.result,
    reasonCode: fields.reasonCode ?? null,
    canonicalMutationAttempted: Boolean(fields.canonicalMutationAttempted),
    canonicalMutationSucceeded: Boolean(fields.canonicalMutationSucceeded),
    dispatchRequested: Boolean(fields.dispatchRequested),
    deduplicated: Boolean(fields.deduplicated),
    interactionState: fields.interactionState ?? fields.interaction?.state ?? null,
    messageUpdated: Boolean(fields.messageUpdated),
  };
}

const DECISION_CONTEXT_TITLE_MAX = 200;
const DECISION_CONTEXT_SUMMARY_MAX = 900;
const IDENTITY_LINE = /^(Repository|Issue|PR):/;

/** Bounded, human-facing decision context for transports that render their own card (no payload copy). */
export function decisionContextForEvent(event) {
  const title = typeof event?.issueTitle === "string" ? event.issueTitle.trim().slice(0, DECISION_CONTEXT_TITLE_MAX) : "";
  const summary = typeof event?.message === "string"
    ? event.message.split("\n").filter((line) => line.trim() && !IDENTITY_LINE.test(line.trim())).join("\n").slice(0, DECISION_CONTEXT_SUMMARY_MAX)
    : "";
  return { title: title || null, summary: summary || null };
}

export function createActionInteraction({ stateRoot, event, telegramMessageReference, allowedActions, now = new Date(), ttlMs = DEFAULT_TTL_MS }) {
  const createdAt = nowDate(now);
  const token = crypto.randomBytes(24).toString("base64url");
  const digest = tokenDigest(token);
  const { owner, name } = splitRepo(event.githubRepo);
  const interaction = {
    schemaVersion: 1,
    interactionId: `ai_${crypto.randomBytes(16).toString("hex")}`,
    tokenDigest: digest,
    createdAt: createdAt.toISOString(),
    expiresAt: ttlMs == null ? null : new Date(createdAt.getTime() + ttlMs).toISOString(),
    repositoryOwner: owner,
    repositoryName: name,
    repoKey: event.repoKey,
    issueNumber: event.issueNumber,
    notificationEventType: event.eventType,
    allowedActions,
    approvalContextDigest: event.approvalContextDigest ?? null,
    notificationDeliveryKey: event.claimRunId ?? null,
    failedClaimRunId: event.failedClaimRunId ?? (event.humanRecovery ? event.claimRunId : null) ?? null,
    failureReasonCode: event.humanRecovery ? event.reasonCode ?? null : null,
    baseCommitSha: event.baseCommitSha ?? null,
    decisionContext: decisionContextForEvent(event),
    telegramMessageReference,
    state: "pending",
  };
  writeInteraction(stateRoot, interaction);
  return { ...interaction, token };
}


export function createMergeInteraction({ stateRoot, event, telegramMessageReference, now = new Date(), ttlMs = DEFAULT_TTL_MS, allowedActions = ["merge"] }) {
  const createdAt = nowDate(now);
  const token = crypto.randomBytes(24).toString("base64url");
  const digest = tokenDigest(token);
  const { owner, name } = splitRepo(event.githubRepo);
  const actions = Array.isArray(allowedActions) && allowedActions.length > 0 ? allowedActions : ["merge"];
  const interaction = {
    schemaVersion: 1,
    interactionId: `mi_${crypto.randomBytes(16).toString("hex")}`,
    tokenDigest: digest,
    createdAt: createdAt.toISOString(),
    expiresAt: ttlMs == null ? null : new Date(createdAt.getTime() + ttlMs).toISOString(),
    repositoryOwner: owner,
    repositoryName: name,
    repoKey: event.repoKey,
    issueNumber: event.issueNumber,
    pullRequestNumber: event.pullRequestNumber,
    notificationEventType: "pr-open",
    allowedActions: actions,
    expectedHeadSha: event.expectedHeadSha,
    reviewedHeadSha: event.expectedHeadSha,
    baseBranch: event.baseBranch ?? "main",
    approvalContextDigest: event.approvalContextDigest ?? null,
    qualityGateResult: event.qualityGateResult ?? "WARN",
    qualityGateDigest: event.qualityGateDigest ?? null,
    verificationResult: event.verificationResult ?? "PASS",
    verificationDigest: event.verificationDigest ?? null,
    failureCount: event.failureCount ?? 0,
    notificationDeliveryKey: event.claimRunId ?? null,
    decisionContext: decisionContextForEvent(event),
    telegramMessageReference,
    state: "pending",
  };
  writeInteraction(stateRoot, interaction);
  return { ...interaction, token };
}

const RECOVERABLE_MERGE_REASONS = new Set([
  "merge-conflict",
  "merge-failed",
  "merge-not-confirmed",
  "pr-not-mergeable",
  "required-checks-not-passing",
]);

function isMergeInteraction(interaction) {
  return Boolean(interaction?.allowedActions?.includes("merge") && Number.isInteger(interaction.pullRequestNumber));
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function persistInteraction(stateRoot, interaction, patch) {
  let current = interaction;
  try {
    const file = interactionPath(stateRoot, interaction.tokenDigest);
    if (fs.existsSync(file)) current = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    current = interaction;
  }
  const next = { ...current, ...interaction, ...patch };
  writeInteraction(stateRoot, next);
  return next;
}

function mergeTransactionStateFor(reasonCode, status) {
  if (status === "merged" || status === "consumed") return "MERGED";
  if (reasonCode === "merge-conflict") return "PR_CONFLICT_DETECTED";
  if (status === "merge_blocked" || RECOVERABLE_MERGE_REASONS.has(reasonCode) || reasonCode === "head-sha-changed") return "MERGE_BLOCKED";
  if (status === "processing") return "MERGE_ATTEMPTING";
  if (status === "approved") return "MERGE_APPROVED";
  return status ?? null;
}

async function mergeReject({ options, now, interaction, actionType, reasonCode, extra = {} }) {
  const recoverable = RECOVERABLE_MERGE_REASONS.has(reasonCode) || reasonCode === "head-sha-changed";
  const next = persistInteraction(options.stateRoot, interaction, {
    state: recoverable ? "merge_blocked" : "rejected",
    reasonCode,
    mergeAttemptError: reasonCode,
    mergeAttemptFinishedAt: now().toISOString(),
    mergeLockPid: null,
    mergeTransactionState: mergeTransactionStateFor(reasonCode, recoverable ? "merge_blocked" : "rejected"),
    ...extra,
  });
  const github = options.github ?? defaultGitHubActionClient({ stateRoot: options.stateRoot, interaction: next, env: options.env ?? process.env });
  const messageUpdated = await updateTerminalTelegramMessage({
    github,
    interaction: next,
    status: recoverable ? "merge_blocked" : "rejected",
    details: { reasonCode },
  });
  const result = RECOVERABLE_MERGE_REASONS.has(reasonCode) ? "merge-blocked" : "rejected";
  return safeResult({
    now,
    interaction: next,
    actionType,
    result,
    reasonCode,
    canonicalMutationAttempted: Boolean(extra.canonicalMutationAttempted),
    interactionState: next.state,
    messageUpdated,
  });
}

function finalizationResult(fields) {
  const safe = safeResult(fields);
  return {
    ...safe,
    repoKey: fields.repoKey ?? safe.repoKey,
    issueNumber: fields.issueNumber ?? safe.issueNumber,
    pullRequestNumber: fields.pullRequestNumber ?? null,
  };
}

function terminalPresentationText(interaction, status, details = {}) {
  if (status === "merged") {
    return [
      "✅ マージ完了",
      "",
      `${interaction.repositoryName} PR #${interaction.pullRequestNumber}`,
      "",
      "Reviewed SHA:",
      interaction.expectedHeadSha,
      `Base: ${interaction.baseBranch}`,
    ].join("\n");
  }
  if (status === "expired") return `⌛ 期限切れ\n\n${interaction.repositoryName} Issue #${interaction.issueNumber}`;
  if (status === "replaced" || status === "superseded") return `↪️ 新しい操作に置き換え済み\n\n${interaction.repositoryName} Issue #${interaction.issueNumber}`;
  if (status === "deferred") {
    if (Number.isInteger(interaction.pullRequestNumber)) {
      return `⏸ 保留（メンテナンス）\n\n${interaction.repositoryName} PR #${interaction.pullRequestNumber}\nAuthority neither granted nor denied.\nSame HEAD may be re-prompted later.`;
    }
    return `⏸ 保留（メンテナンス）\n\n${interaction.repositoryName} Issue #${interaction.issueNumber}\nAuthority neither granted nor denied.\nAnalysis evidence retained for later re-delivery.`;
  }
  if (status === "rejected") return `❌ 却下済み\n\n${interaction.repositoryName} Issue #${interaction.issueNumber}\nReason: ${details.reasonCode ?? "rejected"}`;
  if (status === "merge_blocked" && details.reasonCode === "merge-conflict") {
    return [
      "⚠️ Merge blocked by conflict — repairing",
      "",
      `${interaction.repositoryName} PR #${interaction.pullRequestNumber}`,
      "",
      "Reviewed SHA:",
      interaction.reviewedHeadSha ?? interaction.expectedHeadSha,
    ].join("\n");
  }
  if (status === "merge_blocked") {
    return [
      "⚠️ Merge blocked",
      "",
      `${interaction.repositoryName} PR #${interaction.pullRequestNumber}`,
      `Reason: ${details.reasonCode ?? "merge-failed"}`,
    ].join("\n");
  }
  if (status === "superseded") return `↪️ Updated PR requires approval\n\n${interaction.repositoryName} PR #${interaction.pullRequestNumber}`;
  return `⚠️ 処理できませんでした\n\n${interaction.repositoryName} Issue #${interaction.issueNumber}`;
}

async function updateTerminalTelegramMessage({ github, interaction, status, details = {} }) {
  try {
    await github.updateTelegramMessage?.({
      telegramMessageReference: interaction.telegramMessageReference,
      text: terminalPresentationText(interaction, status, details),
      presentation: { blocks: [] },
    });
    return true;
  } catch {
    return false;
  }
}

async function terminalReject({ options, now, interaction, actionType, reasonCode, status = "rejected" }) {
  const github = options.github ?? defaultGitHubActionClient({ stateRoot: options.stateRoot, interaction, env: options.env ?? process.env });
  const terminal = {
    ...interaction,
    state: status === "expired" ? "expired" : "rejected",
    reasonCode,
    terminalAt: now().toISOString(),
  };
  writeInteraction(options.stateRoot, terminal);
  const messageUpdated = await updateTerminalTelegramMessage({ github, interaction: terminal, status, details: { reasonCode } });
  return safeResult({ now, interaction: terminal, actionType, result: "rejected", reasonCode, canonicalMutationAttempted: false, interactionState: terminal.state, messageUpdated });
}

/** Merge audit wording; recovery of a legacy interaction without a recorded transport stays neutral. */
export function mergedAuditText(interaction) {
  const transport = interaction?.approvalTransport;
  if (transport === "Discord" || transport === "Telegram") return `Agent PR merged after human review via ${transport}.`;
  return "Agent PR merged after human review (approval transport not recorded).";
}

async function finalizeMerged({ now, stateRoot, github, interaction, merged }) {
  const mergedCommitSha = merged?.mergeCommit?.oid ?? merged?.mergedCommitSha ?? null;
  const mergedAt = merged?.mergedAt ?? new Date().toISOString();
  await github.ensureAgentDoneLabel?.();
  const cleanup = terminalCleanupHook({
    claim: { state: "merged", cleanupStatus: "pending" },
    cleanup: () => github.cleanupMergedWorktree?.({ interaction, merged }) ?? { action: "PRESERVE_UNKNOWN", cleanupStatus: "skipped" },
  });
  await github.updateWriteClaimTerminal?.({
    state: "merged",
    pullRequestNumber: interaction.pullRequestNumber,
    mergedCommitSha,
    mergedAt,
    expectedReviewedHeadSha: interaction.expectedHeadSha,
    mergeMethod: merged?.mergeMethod ?? "merge",
    cleanupStatus: cleanup.cleanupStatus,
  });
  await github.transitionLabels?.({ issueNumber: interaction.issueNumber, remove: "agent:pr-open", add: "agent:done" });
  await addAuditCommentOnce(github, interaction.issueNumber, `agent-kit-telegram-merge:${interaction.pullRequestNumber}`, mergedAuditText(interaction));
  const consumed = {
    ...interaction,
    state: "consumed",
    consumedAt: now().toISOString(),
    resultAction: "merge",
    mergeTransactionState: "MERGED",
    mergeLockPid: null,
    mergeAttemptFinishedAt: now().toISOString(),
    mergeAttemptHeadSha: interaction.reviewedHeadSha ?? interaction.expectedHeadSha,
  };
  writeInteraction(stateRoot, consumed);
  const messageUpdated = await updateTerminalTelegramMessage({ github, interaction: consumed, status: "merged" });
  return safeResult({ now, interaction: consumed, actionType: "merge", result: "merged", canonicalMutationAttempted: true, canonicalMutationSucceeded: true, interactionState: "consumed", messageUpdated });
}

function exactRecoveryInteraction({ repoKey, githubRepo, issueNumber, pullRequestNumber, claim, pr, now }) {
  const { owner, name } = splitRepo(githubRepo);
  const interactionId = `rf_${crypto
    .createHash("sha256")
    .update([githubRepo, String(issueNumber), String(pullRequestNumber), String(claim.runId ?? ""), "merged-finalization"].join("\0"))
    .digest("hex")
    .slice(0, 32)}`;
  return {
    schemaVersion: 1,
    interactionId,
    tokenDigest: crypto.createHash("sha256").update(interactionId).digest("hex"),
    createdAt: now().toISOString(),
    expiresAt: now().toISOString(),
    repositoryOwner: owner,
    repositoryName: name,
    repoKey,
    issueNumber,
    pullRequestNumber,
    notificationEventType: "pr-open",
    allowedActions: ["merge"],
    expectedHeadSha: pr.headRefOid ?? claim.expectedReviewedHeadSha ?? claim.commitSha,
    baseBranch: pr.baseRefName ?? "main",
    approvalContextDigest: claim.approvalContextDigest ?? null,
    qualityGateResult: "PASS",
    qualityGateDigest: null,
    verificationResult: "PASS",
    verificationDigest: claim.changeSetDigest ?? null,
    failureCount: 0,
    notificationDeliveryKey: claim.runId ?? null,
    telegramMessageReference: null,
    state: "processing",
    processingAt: now().toISOString(),
    resultAction: "merge",
    recovery: true,
  };
}

function validateRecoveryClaim({ githubRepo, issueNumber, pullRequestNumber, claim }) {
  if (!claim) return "claim-missing";
  const { owner, name } = splitRepo(githubRepo);
  if (claim.repositoryOwner !== owner || claim.repositoryName !== name || claim.issueNumber !== issueNumber) return "claim-identity-mismatch";
  if (claim.pullRequestNumber !== pullRequestNumber) return "claim-mismatch";
  if (claim.state !== "pr-open" && claim.state !== "merged") return "claim-mismatch";
  if (claim.codexExitCode !== 0 || typeof claim.changeSetDigest !== "string" || !/^[0-9a-f]{64}$/.test(claim.changeSetDigest)) return "implementation-evidence-missing";
  if (claim.state === "pr-open" && (typeof claim.commitSha !== "string" || claim.commitSha.length === 0)) return "implementation-evidence-missing";
  return null;
}

function validateRecoveryPr({ pullRequestNumber, claim, pr }) {
  if (!pr || pr.number !== undefined && pr.number !== pullRequestNumber) return "pr-identity-mismatch";
  if (pr.state !== "MERGED") return "pr-not-merged";
  if (!pr.mergeCommit?.oid && !pr.mergedCommitSha) return "merge-evidence-missing";
  return null;
}

export async function recoverMergedPullRequestFinalization(options) {
  const now = options.now ?? (() => new Date());
  const { repoKey, githubRepo, issueNumber, pullRequestNumber } = options;
  if (typeof repoKey !== "string" || repoKey.length === 0) throw new Error("repoKey is required");
  splitRepo(githubRepo);
  if (!Number.isInteger(issueNumber) || issueNumber < 1) throw new Error("issueNumber must be a positive integer");
  if (!Number.isInteger(pullRequestNumber) || pullRequestNumber < 1) throw new Error("pullRequestNumber must be a positive integer");
  const interactionSeed = {
    repositoryOwner: githubRepo.split("/")[0],
    repositoryName: githubRepo.split("/")[1],
    repoKey,
    issueNumber,
    pullRequestNumber,
  };
  const github =
    options.github ??
    defaultGitHubActionClient({
      stateRoot: options.stateRoot,
      interaction: interactionSeed,
      env: options.env ?? process.env,
    });
  const issue = await github.getIssue({ issueNumber });
  if (!issue || issue.number !== undefined && issue.number !== issueNumber) {
    return finalizationResult({ now, repoKey, issueNumber, pullRequestNumber, result: "blocked", reasonCode: "issue-identity-mismatch", canonicalMutationAttempted: false });
  }
  if (issue.state !== "OPEN") {
    return finalizationResult({ now, repoKey, issueNumber, pullRequestNumber, result: "blocked", reasonCode: "issue-not-open", canonicalMutationAttempted: false });
  }
  const labels = activeLabels(issue.labels);
  if (labels.length !== 1 || !["agent:pr-open", "agent:done"].includes(labels[0])) {
    return finalizationResult({ now, repoKey, issueNumber, pullRequestNumber, result: "blocked", reasonCode: "issue-state-mismatch", canonicalMutationAttempted: false });
  }
  const claim = await github.readWriteClaim({ issueNumber });
  const claimReason = validateRecoveryClaim({ githubRepo, issueNumber, pullRequestNumber, claim });
  if (claimReason) return finalizationResult({ now, repoKey, issueNumber, pullRequestNumber, result: "blocked", reasonCode: claimReason, canonicalMutationAttempted: false });
  const pr = await github.getPullRequest({ pullRequestNumber });
  const prReason = validateRecoveryPr({ pullRequestNumber, claim, pr });
  if (prReason) return finalizationResult({ now, repoKey, issueNumber, pullRequestNumber, result: "blocked", reasonCode: prReason, canonicalMutationAttempted: false });
  if (labels[0] === "agent:done" && claim.state === "merged") {
    return finalizationResult({ now, repoKey, issueNumber, pullRequestNumber, result: "already-finalized", canonicalMutationAttempted: false, canonicalMutationSucceeded: true, deduplicated: true });
  }
  if (labels[0] !== "agent:pr-open" || claim.state !== "pr-open") {
    return finalizationResult({ now, repoKey, issueNumber, pullRequestNumber, result: "blocked", reasonCode: "terminal-state-incomplete", canonicalMutationAttempted: false });
  }
  const interaction = exactRecoveryInteraction({ repoKey, githubRepo, issueNumber, pullRequestNumber, claim, pr, now });
  const finalized = await finalizeMerged({ now, stateRoot: options.stateRoot, github, interaction, merged: pr });
  return finalizationResult({ ...finalized, now, repoKey, issueNumber, pullRequestNumber, result: "finalized" });
}

async function processMergeCallback(options, interaction, actionType, now) {
  const github = options.github ?? defaultGitHubActionClient({ stateRoot: options.stateRoot, interaction, env: options.env ?? process.env });
  let mergeInvoked = false;
  try {
    if (!interaction.humanApprovedAt) {
      interaction = persistInteraction(options.stateRoot, interaction, {
        humanApprovedAt: interaction.processingAt ?? now().toISOString(),
        reviewedHeadSha: interaction.reviewedHeadSha ?? interaction.expectedHeadSha,
        mergeTransactionState: "MERGE_APPROVED",
      });
    }
    interaction = persistInteraction(options.stateRoot, interaction, {
      state: "processing",
      processingAt: interaction.processingAt ?? now().toISOString(),
      mergeLockPid: process.pid,
      mergeAttemptStartedAt: now().toISOString(),
      mergeAttemptHeadSha: interaction.reviewedHeadSha ?? interaction.expectedHeadSha,
      mergeTransactionState: "MERGE_ATTEMPTING",
    });
    const pr = await github.getPullRequest({ pullRequestNumber: interaction.pullRequestNumber });
    interaction = persistInteraction(options.stateRoot, interaction, {
      currentHeadSha: pr.headRefOid ?? null,
      mergeableAtAttempt: pr.mergeable ?? null,
      mergeStateStatusAtAttempt: pr.mergeStateStatus ?? null,
    });
    if (pr.state === "MERGED") {
      const result = await finalizeMerged({ now, stateRoot: options.stateRoot, github, interaction, merged: pr });
      return { ...result, result: "already-merged", deduplicated: true };
    }
    const issue = await github.getIssue({ issueNumber: interaction.issueNumber });
    const labels = activeLabels(issue.labels);
    if (issue.state !== "OPEN" || labels.length !== 1 || labels[0] !== "agent:pr-open") {
      return mergeReject({ options, now, interaction, actionType, reasonCode: "issue-state-mismatch" });
    }
    const claim = await github.readWriteClaim({ issueNumber: interaction.issueNumber });
    if (!claim || claim.state !== "pr-open" || claim.pullRequestNumber !== interaction.pullRequestNumber) {
      return mergeReject({ options, now, interaction, actionType, reasonCode: "claim-mismatch" });
    }
    if (interaction.approvalContextDigest && claim.approvalContextDigest !== interaction.approvalContextDigest) {
      return mergeReject({ options, now, interaction, actionType, reasonCode: "approval-context-digest-mismatch" });
    }
    if (await github.cancellationRequested?.({ issueNumber: interaction.issueNumber })) {
      return mergeReject({ options, now, interaction, actionType, reasonCode: "cancellation-requested" });
    }
    if (interaction.verificationResult !== "PASS") {
      return mergeReject({ options, now, interaction, actionType, reasonCode: "verification-invalid" });
    }
    if (!["PASS", "WARN"].includes(interaction.qualityGateResult) || interaction.failureCount !== 0) {
      return mergeReject({ options, now, interaction, actionType, reasonCode: "quality-gate-failed" });
    }
    if (pr.state !== "OPEN") return mergeReject({ options, now, interaction, actionType, reasonCode: "pr-not-open" });
    if (pr.baseRefName !== interaction.baseBranch) {
      return mergeReject({ options, now, interaction, actionType, reasonCode: "base-branch-mismatch" });
    }
    if (pr.headRefName !== claim.branchName) {
      return mergeReject({ options, now, interaction, actionType, reasonCode: "head-branch-mismatch" });
    }
    const reviewed = interaction.reviewedHeadSha ?? interaction.expectedHeadSha;
    if (pr.headRefOid !== reviewed) {
      return mergeReject({
        options,
        now,
        interaction,
        actionType,
        reasonCode: "head-sha-changed",
        extra: { currentHeadSha: pr.headRefOid },
      });
    }
    if ((await github.commitExists?.({ sha: reviewed })) === false) {
      return mergeReject({ options, now, interaction, actionType, reasonCode: "commit-missing" });
    }
    if (pr.mergeable === "CONFLICTING" || pr.mergeStateStatus === "DIRTY") {
      return mergeReject({
        options,
        now,
        interaction,
        actionType,
        reasonCode: "merge-conflict",
        extra: { mergeableAtAttempt: pr.mergeable, mergeStateStatusAtAttempt: pr.mergeStateStatus },
      });
    }
    if (pr.requiredChecksStatus && pr.requiredChecksStatus !== "PASS") {
      return mergeReject({ options, now, interaction, actionType, reasonCode: "required-checks-not-passing" });
    }
    if (pr.mergeable && !["MERGEABLE", "UNKNOWN"].includes(pr.mergeable)) {
      return mergeReject({ options, now, interaction, actionType, reasonCode: "pr-not-mergeable" });
    }
    if (pr.isDraft) {
      await github.markReadyForReview({ pullRequestNumber: interaction.pullRequestNumber });
      const readyPr = await github.getPullRequest({ pullRequestNumber: interaction.pullRequestNumber });
      if (readyPr.headRefOid !== reviewed) {
        return mergeReject({
          options,
          now,
          interaction,
          actionType,
          reasonCode: "head-sha-changed",
          extra: { currentHeadSha: readyPr.headRefOid },
        });
      }
      if (readyPr.requiredChecksStatus && readyPr.requiredChecksStatus !== "PASS") {
        return mergeReject({ options, now, interaction, actionType, reasonCode: "required-checks-not-passing" });
      }
    }
    mergeInvoked = true;
    const mergeResult = await github.mergePullRequest({
      pullRequestNumber: interaction.pullRequestNumber,
      expectedHeadSha: reviewed,
      method: "merge",
    });
    const merged = await github.getMergedPullRequest({ pullRequestNumber: interaction.pullRequestNumber, mergeResult });
    if (merged.state !== "MERGED") {
      return mergeReject({
        options,
        now,
        interaction,
        actionType,
        reasonCode: "merge-not-confirmed",
        extra: { canonicalMutationAttempted: true },
      });
    }
    return finalizeMerged({ now, stateRoot: options.stateRoot, github, interaction, merged: { ...merged, ...mergeResult } });
  } catch (error) {
    return mergeReject({
      options,
      now,
      interaction,
      actionType,
      reasonCode: "merge-failed",
      extra: {
        canonicalMutationAttempted: mergeInvoked,
        mergeAttemptErrorText: error instanceof Error ? error.message.slice(0, 200) : "merge-failed",
      },
    });
  }
}

function replacementMergeEvent(interaction, pr) {
  return {
    repoKey: interaction.repoKey,
    githubRepo: `${interaction.repositoryOwner}/${interaction.repositoryName}`,
    repositoryName: interaction.repositoryName,
    issueNumber: interaction.issueNumber,
    eventType: "pr-open",
    claimRunId: interaction.notificationDeliveryKey,
    pullRequestNumber: interaction.pullRequestNumber,
    expectedHeadSha: pr.headRefOid,
    baseBranch: interaction.baseBranch ?? "main",
    approvalContextDigest: interaction.approvalContextDigest,
    qualityGateResult: interaction.qualityGateResult ?? "WARN",
    verificationResult: interaction.verificationResult ?? "PASS",
    failureCount: interaction.failureCount ?? 0,
    message: [
      "Updated PR requires approval",
      "",
      `Repository: ${interaction.repositoryName}`,
      `Issue: #${interaction.issueNumber}`,
      `PR: #${interaction.pullRequestNumber}`,
      `HEAD: ${pr.headRefOid}`,
      "Human review required",
    ].join("\n"),
  };
}

async function requestReplacementMergeApproval({ options, now, interaction, pr, github }) {
  persistInteraction(options.stateRoot, interaction, {
    reasonCode: "head-sha-changed",
    currentHeadSha: pr.headRefOid,
    mergeLockPid: null,
    mergeTransactionState: "PR_READY",
  });
  if (typeof options.deliver !== "function") {
    return persistInteraction(options.stateRoot, interaction, {
      state: "merge_blocked",
      reasonCode: "head-sha-changed",
      replacementDeliveryResult: "deliver-missing",
    });
  }
  const delivery = await options.deliver({ event: replacementMergeEvent(interaction, pr), resend: true });
  if (delivery?.result !== "delivered") {
    return persistInteraction(options.stateRoot, interaction, {
      state: "merge_blocked",
      reasonCode: "head-sha-changed",
      replacementDeliveryResult: delivery?.result ?? "delivery-failed",
    });
  }
  const superseded = persistInteraction(options.stateRoot, interaction, {
    state: "superseded",
    reasonCode: "head-sha-changed",
    supersededAt: now().toISOString(),
    replacementRequestedAt: now().toISOString(),
    replacementHeadSha: pr.headRefOid,
    currentHeadSha: pr.headRefOid,
    mergeLockPid: null,
    mergeTransactionState: "PR_READY",
    replacementDeliveryResult: "delivered",
  });
  await updateTerminalTelegramMessage({ github, interaction: superseded, status: "superseded", details: { reasonCode: "head-sha-changed" } });
  return superseded;
}

export async function recoverIncompleteMergeApprovals(options) {
  const now = options.now ?? (() => new Date());
  const interactions = readActionInteractions(options.stateRoot).filter((item) => isMergeInteraction(item));
  let merged = 0;
  let replaced = 0;
  let alreadyReplaced = 0;
  let blocked = 0;
  let lastResult = "none";

  for (let interaction of interactions) {
    if (interaction.state === "superseded" && interaction.replacementRequestedAt) {
      alreadyReplaced += 1;
      if (lastResult !== "replacement-requested" && lastResult !== "merged") lastResult = "already-replaced";
      continue;
    }
    if (!["processing", "merge_blocked"].includes(interaction.state)) continue;
    if (interaction.state === "processing" && pidAlive(interaction.mergeLockPid)) continue;
    const github = options.githubFor?.({ interaction }) ?? options.github ?? defaultGitHubActionClient({
      stateRoot: options.stateRoot,
      interaction,
      env: options.env ?? process.env,
    });
    const pr = await github.getPullRequest({ pullRequestNumber: interaction.pullRequestNumber });
    const reviewed = interaction.reviewedHeadSha ?? interaction.expectedHeadSha;
    if (pr.state === "MERGED") {
      await finalizeMerged({ now, stateRoot: options.stateRoot, github, interaction, merged: pr });
      merged += 1;
      lastResult = "merged";
      continue;
    }
    if (typeof github.getIssue === "function") {
      const issue = await github.getIssue({ issueNumber: interaction.issueNumber });
      const labels = activeLabels(issue?.labels);
      if (!issue || issue.state !== "OPEN" || labels[0] !== "agent:pr-open") continue;
    }
    if (pr.headRefOid && reviewed && pr.headRefOid !== reviewed) {
      const requested = await requestReplacementMergeApproval({ options, now, interaction, pr, github });
      if (requested?.state === "superseded" && requested.replacementRequestedAt) {
        replaced += 1;
        lastResult = "replacement-requested";
      } else {
        blocked += 1;
        lastResult = lastResult === "replacement-requested" || lastResult === "merged" ? lastResult : "merge-blocked";
      }
      continue;
    }
    if ((pr.mergeable === "CONFLICTING" || pr.mergeStateStatus === "DIRTY") && !interaction.updateBranchAttempted && github.updatePullRequestBranch) {
      interaction = persistInteraction(options.stateRoot, interaction, { updateBranchAttempted: true, mergeTransactionState: "CONFLICT_RECOVERY" });
      try {
        await github.updatePullRequestBranch({ pullRequestNumber: interaction.pullRequestNumber });
      } catch {
        persistInteraction(options.stateRoot, interaction, {
          state: "merge_blocked",
          reasonCode: "merge-conflict",
          mergeTransactionState: "PR_CONFLICT_DETECTED",
          mergeAttemptError: "update-branch-failed",
        });
        blocked += 1;
        lastResult = "merge-blocked";
        continue;
      }
      const updated = await github.getPullRequest({ pullRequestNumber: interaction.pullRequestNumber });
      if (updated.headRefOid && updated.headRefOid !== reviewed) {
        const requested = await requestReplacementMergeApproval({ options, now, interaction, pr: updated, github });
        if (requested?.state === "superseded" && requested.replacementRequestedAt) {
          replaced += 1;
          lastResult = "replacement-requested";
        } else {
          blocked += 1;
          lastResult = lastResult === "replacement-requested" || lastResult === "merged" ? lastResult : "merge-blocked";
        }
        continue;
      }
    }
    const resumed = await processMergeCallback({ ...options, github }, interaction, "merge", now);
    if (resumed.result === "merged" || resumed.result === "already-merged") {
      merged += 1;
      lastResult = "merged";
    } else if (resumed.reasonCode === "head-sha-changed") {
      const latest = await github.getPullRequest({ pullRequestNumber: interaction.pullRequestNumber });
      const requested = await requestReplacementMergeApproval({
        options,
        now,
        interaction: persistInteraction(options.stateRoot, interaction, {}),
        pr: latest,
        github,
      });
      if (requested?.state === "superseded" && requested.replacementRequestedAt) {
        replaced += 1;
        lastResult = "replacement-requested";
      } else {
        blocked += 1;
        lastResult = lastResult === "replacement-requested" || lastResult === "merged" ? lastResult : "merge-blocked";
      }
    } else if (resumed.result === "merge-blocked") {
      blocked += 1;
      lastResult = lastResult === "replacement-requested" || lastResult === "merged" ? lastResult : "merge-blocked";
    }
  }

  if (replaced > 0) return { result: "replacement-requested", merged, replaced, alreadyReplaced, blocked };
  if (alreadyReplaced > 0 && merged === 0) return { result: "already-replaced", merged, replaced: 0, alreadyReplaced, blocked };
  if (merged > 0) return { result: "merged", merged, replaced, alreadyReplaced, blocked };
  if (blocked > 0) return { result: "merge-blocked", merged, replaced, alreadyReplaced, blocked };
  return { result: lastResult, merged, replaced, alreadyReplaced, blocked };
}

async function runMergeAndRecover(options, interaction, actionType, now) {
  const result = await processMergeCallback(options, interaction, actionType, now);
  if (result.reasonCode === "head-sha-changed" || result.result === "merge-blocked") {
    try {
      await recoverIncompleteMergeApprovals(options);
    } catch {
      // Human approval is already persisted; later scanner ticks retry recovery.
    }
  }
  return result;
}

function transportLabel(options) {
  return options?.transportLabel === "Discord" ? "Discord" : "Telegram";
}

function parseCallback(callback) {
  const match = /^ak:([A-Za-z0-9_-]{6,160})$/.exec(callback?.data ?? "");
  if (!match) return null;
  return { token: match[1], action: callback.action };
}

function activeLabels(labels) {
  return (labels ?? []).filter((label) => /^agent:/.test(label));
}

async function addAuditCommentOnce(github, issueNumber, marker, text) {
  const comments = await github.listComments({ issueNumber });
  if (comments.some((comment) => typeof comment.body === "string" && comment.body.includes(marker))) return false;
  await github.createComment({ issueNumber, body: `<!-- ${marker} -->\n\n${text}\n` });
  return true;
}

function dispatchFile(stateRoot, interaction, suffix) {
  const dir = path.join(stateRoot, "dispatch-requests", safeRepoDir(interaction.repositoryOwner, interaction.repositoryName), `issue-${interaction.issueNumber}`);
  if (!isInside(dir, stateRoot)) throw new Error("Dispatch path escaped state root");
  return path.join(dir, `${suffix}.json`);
}

function createDispatchRequest(stateRoot, interaction) {
  const key = crypto.createHash("sha256").update([interaction.interactionId, "write"].join("\0")).digest("hex");
  const file = dispatchFile(stateRoot, interaction, key);
  if (fs.existsSync(file)) return false;
  atomicJson(file, {
    schemaVersion: 1,
    createdAt: new Date().toISOString(),
    repositoryOwner: interaction.repositoryOwner,
    repositoryName: interaction.repositoryName,
    issueNumber: interaction.issueNumber,
    source: "telegram-action",
    nonExecutableTestMarker: Boolean(interaction.nonExecutableTestMarker),
  });
  return true;
}

function createCancellationRequest(stateRoot, interaction) {
  const file = path.join(stateRoot, "cancellation-requests", safeRepoDir(interaction.repositoryOwner, interaction.repositoryName), `issue-${interaction.issueNumber}`, "cancel.json");
  if (!isInside(file, stateRoot)) throw new Error("Cancellation path escaped state root");
  if (fs.existsSync(file)) return false;
  atomicJson(file, { schemaVersion: 1, createdAt: new Date().toISOString(), reasonCode: "human-stop-requested", repositoryOwner: interaction.repositoryOwner, repositoryName: interaction.repositoryName, issueNumber: interaction.issueNumber });
  return true;
}

async function validateApprovalLike({ github, interaction, action }) {
  const issue = await github.getIssue({ issueNumber: interaction.issueNumber });
  if (issue.state !== "OPEN") return "stale-action";
  const labels = activeLabels(issue.labels);
  if (action === "stop" && ["blocked", "failed"].includes(interaction.notificationEventType)) {
    return validateBlockedRecoveryLike({ github, interaction, issue, labels, action });
  }
  if (action === "reanalyze") {
    return validateBlockedRecoveryLike({ github, interaction, issue, labels, action });
  }
  if (action === "stop") {
    if (!["agent:running", "agent:implementing"].includes(labels[0]) || labels.length !== 1) return "stale-action";
    return null;
  }
  if (labels.length !== 1 || labels[0] !== "agent:analyzed") return "stale-action";
  const claim = await github.readOnlyClaim({ issueNumber: interaction.issueNumber });
  if (!claim || claim.state !== "analyzed") return "missing-claim";
  if (interaction.approvalContextDigest && claim.approvalContextDigest !== interaction.approvalContextDigest) return "approval-context-digest-mismatch";
  if (await github.writeClaimExists({ issueNumber: interaction.issueNumber })) return "write-claim-exists";
  return null;
}

async function validateMergeDeferLike({ github, interaction }) {
  if (!Number.isInteger(interaction.pullRequestNumber)) return "action-not-allowed";
  const issue = await github.getIssue({ issueNumber: interaction.issueNumber });
  if (issue.state !== "OPEN") return "stale-action";
  const labels = activeLabels(issue.labels);
  if (labels.length !== 1 || labels[0] !== "agent:pr-open") return "stale-action";
  const pr = await github.getPullRequest({ pullRequestNumber: interaction.pullRequestNumber });
  if (!pr || pr.state !== "OPEN") return "stale-action";
  if (pr.state === "MERGED") return "stale-action";
  const expected = interaction.expectedHeadSha ?? interaction.reviewedHeadSha;
  if (expected && pr.headRefOid && expected !== pr.headRefOid) return "head-sha-changed";
  return null;
}

/**
 * DEFER: park authority without Approve/Decline/Merge.
 * No write claim, no Codex dispatch, no label transition, no merge.
 */
async function finalizeDeferAction({ options, now, interaction, github, actionType }) {
  const isMergeGate = Number.isInteger(interaction.pullRequestNumber)
    && (interaction.notificationEventType === "pr-open" || isMergeInteraction(interaction) || interaction.allowedActions?.includes("defer"));
  let reason;
  if (isMergeGate && interaction.notificationEventType === "pr-open") {
    reason = await validateMergeDeferLike({ github, interaction });
  } else {
    reason = await validateApprovalLike({ github, interaction, action: "defer" });
  }
  if (reason) return terminalReject({ options, now, interaction, actionType, reasonCode: reason, status: "rejected" });

  const deferred = {
    ...interaction,
    state: "deferred",
    deferredAt: now().toISOString(),
    resultAction: "defer",
    authorityGranted: false,
    authorityDenied: false,
    // Preserve identity for later transport re-delivery (not Telegram message id).
    deferredBinding: {
      repositoryOwner: interaction.repositoryOwner,
      repositoryName: interaction.repositoryName,
      issueNumber: interaction.issueNumber,
      pullRequestNumber: interaction.pullRequestNumber ?? null,
      approvalContextDigest: interaction.approvalContextDigest ?? null,
      expectedHeadSha: interaction.expectedHeadSha ?? interaction.reviewedHeadSha ?? null,
      notificationEventType: interaction.notificationEventType,
    },
  };
  writeInteraction(options.stateRoot, deferred);
  const siblings = supersedeSiblingPendingInteractions({
    stateRoot: options.stateRoot,
    interaction: deferred,
    reasonCode: "deferred",
    now: now(),
  });
  const messageUpdated = await updateTerminalTelegramMessage({
    github,
    interaction: deferred,
    status: "deferred",
    details: { reasonCode: "maintenance-defer" },
  });
  return safeResult({
    now,
    interaction: deferred,
    actionType,
    result: "deferred",
    canonicalMutationAttempted: false,
    canonicalMutationSucceeded: false,
    dispatchRequested: false,
    interactionState: "deferred",
    messageUpdated,
    siblingsSuperseded: siblings,
  });
}

async function validateBlockedRecoveryLike({ github, interaction, issue, labels, action }) {
  if (!["blocked", "failed"].includes(interaction.notificationEventType)) return "action-not-allowed";
  if (!isHumanRecoveryReason(interaction.failureReasonCode)) return "recovery-reason-not-allowed";
  if (labels.length !== 1 || !["agent:blocked", "agent:failed"].includes(labels[0])) return "stale-action";
  const writeClaim = await github.readWriteClaim?.({ issueNumber: interaction.issueNumber });
  if (!writeClaim) return "write-claim-missing";
  if (!["blocked", "failed"].includes(writeClaim.state)) return "stale-action";
  if (String(writeClaim.runId) !== String(interaction.failedClaimRunId ?? "")) return "failed-execution-mismatch";
  if (String(writeClaim.reasonCode ?? "") !== String(interaction.failureReasonCode ?? "")) return "failed-execution-mismatch";
  if (interaction.baseCommitSha && writeClaim.baseCommitSha && interaction.baseCommitSha !== writeClaim.baseCommitSha) return "failed-execution-mismatch";
  if (interaction.approvalContextDigest && writeClaim.approvalContextDigest && interaction.approvalContextDigest !== writeClaim.approvalContextDigest) {
    return "approval-context-digest-mismatch";
  }
  if (action === "reanalyze") {
    const readOnly = await github.readOnlyClaim({ issueNumber: interaction.issueNumber });
    if (!readOnly || readOnly.state !== "analyzed") return "read-only-analysis-missing";
  }
  return null;
}

export async function processTelegramActionCallback(options) {
  const now = options.now ?? (() => new Date());
  const parsed = parseCallback(options.callback);
  if (!parsed) return safeResult({ now, result: "rejected", reasonCode: "not-agent-kit-callback" });
  return processActionInteraction(options, readInteractionByToken(options.stateRoot, parsed.token), parsed.action, now);
}

/**
 * Transport-neutral entry into the canonical action ledger for a delivery that maps to a
 * canonical interaction by token digest (e.g. a Discord delivery token). Callers must have
 * enforced transport authority before calling; semantics are identical to Telegram callbacks.
 */
export async function processHumanDecisionActionByDigest(options) {
  const now = options.now ?? (() => new Date());
  return processActionInteraction(options, readInteractionByDigest(options.stateRoot, options.tokenDigest), options.callback?.action ?? null, now);
}

/**
 * Bound free-text ANSWER (e.g. a Discord modal submission): the text arrives together with the
 * canonical answer token, so no "next message" session exists. Written to the Issue once.
 */
async function finalizeBoundAnswer({ options, now, pending, interaction, actionType, text }) {
  const responseId = `hr_${crypto.createHash("sha256").update([interaction.interactionId, "answer"].join("\0")).digest("hex")}`;
  const github = options.answerGithub ?? defaultAnswerGitHubClient({ session: interaction, env: options.env ?? process.env });
  let existing;
  try {
    const comments = await github.listComments({ issueNumber: interaction.issueNumber });
    existing = hasResponseMarker(comments, responseId);
    if (!existing) await github.createComment({ issueNumber: interaction.issueNumber, body: buildGitHubCommentBody({ responseId, text }) });
  } catch {
    writeInteraction(options.stateRoot, pending);
    return safeResult({ now, interaction: pending, actionType, result: "rejected", reasonCode: "answer-write-failed", interactionState: pending.state });
  }
  const consumed = {
    ...interaction,
    state: "consumed",
    consumedAt: now().toISOString(),
    resultAction: "answer",
    answerTransport: transportLabel(options),
    answerResponseId: responseId,
  };
  writeInteraction(options.stateRoot, consumed);
  return safeResult({ now, interaction: consumed, actionType, result: existing ? "answer-reconciled" : "answer-written", interactionState: "consumed" });
}

/**
 * Cutover smoke: proves transport → authority → allowed user → canonical consume with no business
 * effect. Handled before every generic path, so it never builds a GitHub client and never writes a
 * label, comment, dispatch request, claim or Codex request.
 */
function finalizeCutoverSmoke({ options, now, interaction, actionType }) {
  if (interaction.state === "consumed") {
    return safeResult({ now, interaction, actionType, result: "already-consumed", deduplicated: true, interactionState: "consumed" });
  }
  if (interaction.state !== "pending") {
    return safeResult({ now, interaction, actionType, result: "rejected", reasonCode: interaction.reasonCode ?? "interaction-not-pending", deduplicated: true, interactionState: interaction.state });
  }
  if (transportLabel(options) !== "Discord") {
    return safeResult({ now, interaction, actionType, result: "rejected", reasonCode: "cutover-smoke-discord-only", interactionState: interaction.state });
  }
  if (actionType !== "acknowledge" || interaction.allowedActions?.length !== 1 || interaction.allowedActions[0] !== "acknowledge") {
    return safeResult({ now, interaction, actionType, result: "rejected", reasonCode: "action-not-allowed", interactionState: interaction.state });
  }
  const consumed = { ...interaction, state: "consumed", consumedAt: now().toISOString(), resultAction: "acknowledge", acknowledgedVia: transportLabel(options) };
  writeInteraction(options.stateRoot, consumed);
  return safeResult({ now, interaction: consumed, actionType, result: "smoke-acknowledged", interactionState: "consumed" });
}

async function processActionInteraction(options, loadedInteraction, requestedAction, now) {
  if (loadedInteraction?.state === "pending") {
    const issueBound = Number.isInteger(loadedInteraction.issueNumber) && loadedInteraction.issueNumber > 0;
    const releaseIssue = issueBound
      ? acquireIssueDispatchLock(options.stateRoot, loadedInteraction.repositoryOwner, loadedInteraction.repositoryName, loadedInteraction.issueNumber)
      : () => {};
    if (!releaseIssue) return safeResult({ now, interaction: loadedInteraction, actionType: requestedAction, result: "rejected", reasonCode: "issue-lifecycle-busy", interactionState: "pending" });
    const file = interactionPath(options.stateRoot, loadedInteraction.tokenDigest);
    const release = acquireDurableArtifactLock(file);
    if (!release) {
      releaseIssue();
      return safeResult({ now, interaction: loadedInteraction, actionType: requestedAction, result: "rejected", reasonCode: "interaction-busy", interactionState: "pending" });
    }
    try {
      const current = readInteractionByDigest(options.stateRoot, loadedInteraction.tokenDigest);
      if (!current) return safeResult({ now, interaction: loadedInteraction, actionType: requestedAction, result: "rejected", reasonCode: "unknown-token" });
      if (current[ACTION_STATE_HASH] !== loadedInteraction[ACTION_STATE_HASH]) {
        return safeResult({ now, interaction: current, actionType: requestedAction, result: "rejected", reasonCode: current.state === "pending" ? "interaction-changed" : "interaction-not-pending", interactionState: current.state });
      }
      return await processActionInteractionUnlocked(options, current, requestedAction, now);
    } finally {
      release();
      releaseIssue();
    }
  }
  return processActionInteractionUnlocked(options, loadedInteraction, requestedAction, now);
}

async function processActionInteractionUnlocked(options, loadedInteraction, requestedAction, now) {
  let interaction = loadedInteraction;
  if (!interaction) return safeResult({ now, result: "rejected", reasonCode: "unknown-token" });
  const actionType = requestedAction ?? (interaction.allowedActions.length === 1 ? interaction.allowedActions[0] : null);
  if (!new Set((options.trustedSenderIds ?? []).map(String)).has(String(options.callback.senderId))) {
    return safeResult({ now, interaction, actionType, result: "rejected", reasonCode: "sender-not-allowed" });
  }
  if (isCutoverSmokeInteraction(interaction)) return finalizeCutoverSmoke({ options, now, interaction, actionType });
  if (interaction.state === "consumed") {
    if (actionType === "merge") return safeResult({ now, interaction, actionType, result: "already-completed", deduplicated: true, interactionState: "consumed" });
    return safeResult({ now, interaction, actionType, result: "already-consumed", deduplicated: true, dispatchRequested: false, interactionState: "consumed" });
  }
  if (interaction.state === "deferred") {
    return safeResult({
      now,
      interaction,
      actionType,
      result: "already-deferred",
      deduplicated: true,
      dispatchRequested: false,
      interactionState: "deferred",
    });
  }
  if (interaction.state === "replaced" || interaction.state === "superseded") {
    if (actionType === "merge") {
      return safeResult({
        now,
        interaction,
        actionType,
        result: "rejected",
        reasonCode: interaction.reasonCode ?? interaction.state,
        deduplicated: true,
        interactionState: interaction.state,
      });
    }
    return terminalReject({ options, now, interaction, actionType, reasonCode: interaction.reasonCode ?? interaction.state, status: interaction.state });
  }
  if (interaction.state === "expired" || interaction.state === "rejected") {
    return safeResult({ now, interaction, actionType, result: "already-completed", reasonCode: interaction.reasonCode ?? null, deduplicated: true, interactionState: interaction.state });
  }
  if (actionType === "merge" && interaction.state === "processing" && pidAlive(interaction.mergeLockPid)) {
    return safeResult({ now, interaction, actionType, result: "merge-attempting", deduplicated: true, interactionState: "processing" });
  }
  if (actionType === "merge" && (interaction.state === "processing" || interaction.state === "merge_blocked")) {
    return runMergeAndRecover(options, interaction, actionType, now);
  }
  if (interaction.state === "processing") {
    return safeResult({ now, interaction, actionType, result: "already-completed", deduplicated: true, interactionState: "processing" });
  }
  if (interaction.state !== "pending") return safeResult({ now, interaction, actionType, result: "rejected", reasonCode: "interaction-not-pending" });
  if (interaction.expiresAt && Date.parse(interaction.expiresAt) <= now().getTime()) return terminalReject({ options, now, interaction, actionType, reasonCode: "expired", status: "expired" });
  if (!interaction.allowedActions.includes(actionType)) return terminalReject({ options, now, interaction, actionType, reasonCode: "action-not-allowed", status: "rejected" });
  let boundAnswerText = null;
  if (actionType === "answer" && options.answerText !== undefined) {
    try {
      boundAnswerText = validateHumanResponseText(options.answerText);
    } catch {
      return safeResult({ now, interaction, actionType, result: "rejected", reasonCode: "invalid-answer", interactionState: interaction.state });
    }
  }
  const processing = {
    ...interaction,
    state: "processing",
    processingAt: now().toISOString(),
    ...(actionType === "merge"
      ? {
          humanApprovedAt: now().toISOString(),
          approvalTransport: transportLabel(options),
          reviewedHeadSha: interaction.reviewedHeadSha ?? interaction.expectedHeadSha,
          mergeLockPid: process.pid,
          mergeTransactionState: "MERGE_ATTEMPTING",
        }
      : {}),
  };
  writeInteraction(options.stateRoot, processing);
  interaction = processing;
  if (actionType === "merge") return runMergeAndRecover(options, interaction, actionType, now);
  const github = options.github ?? defaultGitHubActionClient({ stateRoot: options.stateRoot, interaction, env: options.env ?? process.env });

  if (actionType === "answer" && boundAnswerText !== null) {
    return finalizeBoundAnswer({ options, now, pending: loadedInteraction, interaction, actionType, text: boundAnswerText });
  }
  if (actionType === "answer") {
    createAnswerSession({ stateRoot: options.stateRoot, interaction, senderId: options.callback.senderId, now: now() });
    const consumed = { ...interaction, state: "consumed", consumedAt: now().toISOString(), resultAction: "answer" };
    writeInteraction(options.stateRoot, consumed);
    return safeResult({ now, interaction: consumed, actionType, result: "answer-session-created", interactionState: "consumed" });
  }

  if (actionType === "defer") {
    return finalizeDeferAction({ options, now, interaction, github, actionType });
  }

  const reason = await validateApprovalLike({ github, interaction, action: actionType });
  if (reason) return terminalReject({ options, now, interaction, actionType, reasonCode: reason, status: "rejected" });

  if (actionType === "reanalyze") {
    const writeClaim = await github.readWriteClaim({ issueNumber: interaction.issueNumber });
    const githubRepo = `${interaction.repositoryOwner}/${interaction.repositoryName}`;
    const archived = options.archiveFailedWriteClaim
      ? await options.archiveFailedWriteClaim({
          stateRoot: options.stateRoot,
          githubRepo,
          issueNumber: interaction.issueNumber,
          claim: writeClaim,
          reasonCode: interaction.failureReasonCode,
          now: now(),
        })
      : archiveFailedWriteClaim({
          stateRoot: options.stateRoot,
          githubRepo,
          issueNumber: interaction.issueNumber,
          claim: writeClaim,
          reasonCode: interaction.failureReasonCode,
          now: now(),
        });
    const currentLabel = (await github.getIssue({ issueNumber: interaction.issueNumber })).labels;
    const remove = activeLabels(currentLabel).find((label) => ["agent:blocked", "agent:failed"].includes(label)) ?? "agent:blocked";
    await github.transitionLabels({ issueNumber: interaction.issueNumber, remove, add: "agent:analyzed" });
    await addAuditCommentOnce(
      github,
      interaction.issueNumber,
      `agent-kit-telegram-blocked-reanalyze:${interaction.interactionId}`,
      `Blocked implementation recovery requested via ${transportLabel(options)}. Previous Write Approval remains consumed; fresh write approval is required.`,
    );
    const readOnlyClaim = await github.readOnlyClaim({ issueNumber: interaction.issueNumber });
    const approvalInput = {
      stateRoot: options.stateRoot,
      repoKey: interaction.repoKey,
      githubRepo,
      issue: { number: interaction.issueNumber, state: "OPEN", labels: ["agent:analyzed"], isPullRequest: false },
      readOnlyClaim,
      failureReasonCode: interaction.failureReasonCode,
      now,
      env: options.env,
    };
    const approval = options.deliverFreshWriteApproval
      ? await options.deliverFreshWriteApproval(approvalInput)
      : await deliverFreshWriteApprovalAfterReanalyze(approvalInput);
    const consumed = {
      ...interaction,
      state: "consumed",
      consumedAt: now().toISOString(),
      resultAction: "reanalyze",
      claimArchived: Boolean(archived?.archived),
      freshWriteApprovalDelivered: approval?.delivered === true,
    };
    writeInteraction(options.stateRoot, consumed);
    return safeResult({
      now,
      interaction: consumed,
      actionType,
      result: "reanalyzed",
      canonicalMutationAttempted: true,
      canonicalMutationSucceeded: true,
      dispatchRequested: false,
      interactionState: "consumed",
    });
  }

  if (actionType === "stop" && ["blocked", "failed"].includes(interaction.notificationEventType)) {
    const writeClaim = await github.readWriteClaim({ issueNumber: interaction.issueNumber });
    const githubRepo = `${interaction.repositoryOwner}/${interaction.repositoryName}`;
    (options.persistBlockedStopDecision ?? persistBlockedStopDecision)({
      stateRoot: options.stateRoot,
      githubRepo,
      issueNumber: interaction.issueNumber,
      claim: writeClaim,
      interaction,
      now: now(),
    });
    await addAuditCommentOnce(
      github,
      interaction.issueNumber,
      `agent-kit-telegram-blocked-stop:${interaction.interactionId}`,
      `Blocked implementation stop confirmed via ${transportLabel(options)}. No Codex retry and no fresh Write Approval were requested.`,
    );
    const consumed = { ...interaction, state: "consumed", consumedAt: now().toISOString(), resultAction: "stop" };
    writeInteraction(options.stateRoot, consumed);
    return safeResult({
      now,
      interaction: consumed,
      actionType,
      result: "blocked-stopped",
      canonicalMutationAttempted: true,
      canonicalMutationSucceeded: true,
      dispatchRequested: false,
      interactionState: "consumed",
    });
  }

  if (actionType === "approve") {
    await github.transitionLabels({ issueNumber: interaction.issueNumber, remove: "agent:analyzed", add: "agent:write-approved" });
    await addAuditCommentOnce(github, interaction.issueNumber, `agent-kit-telegram-action-approved:${interaction.interactionId}`, `Agent action approved via ${transportLabel(options)}.`);
    const dispatchRequested = createDispatchRequest(options.stateRoot, interaction);
    const consumed = { ...interaction, state: "consumed", consumedAt: now().toISOString(), resultAction: "approve" };
    writeInteraction(options.stateRoot, consumed);
    return safeResult({ now, interaction: consumed, actionType, result: "approved", canonicalMutationAttempted: true, canonicalMutationSucceeded: true, dispatchRequested, interactionState: "consumed" });
  }
  if (actionType === "decline") {
    await github.transitionLabels({ issueNumber: interaction.issueNumber, remove: "agent:analyzed", add: "agent:blocked", reasonCode: "human-declined" });
    await addAuditCommentOnce(github, interaction.issueNumber, `agent-kit-telegram-action-declined:${interaction.interactionId}`, `Agent action declined via ${transportLabel(options)}.`);
    const consumed = { ...interaction, state: "consumed", consumedAt: now().toISOString(), resultAction: "decline" };
    writeInteraction(options.stateRoot, consumed);
    return safeResult({ now, interaction: consumed, actionType, result: "declined", canonicalMutationAttempted: true, canonicalMutationSucceeded: true, dispatchRequested: false, interactionState: "consumed" });
  }
  if (actionType === "stop") {
    createCancellationRequest(options.stateRoot, interaction);
    const consumed = { ...interaction, state: "consumed", consumedAt: now().toISOString(), resultAction: "stop" };
    writeInteraction(options.stateRoot, consumed);
    return safeResult({ now, interaction: consumed, actionType, result: "stop-requested", interactionState: "consumed" });
  }
  return safeResult({ now, interaction, actionType, result: "rejected", reasonCode: "action-not-allowed" });
}

export function defaultGitHubActionClient({ stateRoot, interaction, env = process.env }) {
  const githubRepo = `${interaction.repositoryOwner}/${interaction.repositoryName}`;
  const repoPath = safeRepoDir(interaction.repositoryOwner, interaction.repositoryName);
  return {
    getIssue: async ({ issueNumber }) => {
      const raw = execFileSync("gh", ["issue", "view", String(issueNumber), "--repo", githubRepo, "--json", "number,state,labels,body"], { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], shell: false });
      const parsed = JSON.parse(raw);
      return { ...parsed, labels: (parsed.labels ?? []).map((label) => (typeof label === "string" ? label : label.name)).filter(Boolean) };
    },
    readOnlyClaim: async ({ issueNumber }) => {
      const file = path.join(stateRoot, "claims", repoPath, `issue-${issueNumber}`, "claim.json");
      if (!fs.existsSync(file)) return null;
      return JSON.parse(fs.readFileSync(file, "utf8"));
    },
    writeClaimExists: async ({ issueNumber }) => fs.existsSync(path.join(stateRoot, "write-claims", repoPath, `issue-${issueNumber}`, "claim.json")),
    readWriteClaim: async ({ issueNumber }) => {
      const file = path.join(stateRoot, "write-claims", repoPath, `issue-${issueNumber}`, "claim.json");
      if (!fs.existsSync(file)) return null;
      return JSON.parse(fs.readFileSync(file, "utf8"));
    },
    cancellationRequested: async ({ issueNumber }) => fs.existsSync(path.join(stateRoot, "cancellation-requests", repoPath, `issue-${issueNumber}`, "cancel.json")),
    getPullRequest: async ({ pullRequestNumber }) => {
      const raw = execFileSync("gh", ["pr", "view", String(pullRequestNumber), "--repo", githubRepo, "--json", "number,state,isDraft,baseRefName,headRefName,headRefOid,mergeable,mergeStateStatus,mergeCommit,mergedAt"], { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], shell: false });
      const parsed = JSON.parse(raw);
      let requiredChecksStatus = "PASS";
      try {
        const checks = execFileSync("gh", ["pr", "checks", String(pullRequestNumber), "--repo", githubRepo, "--json", "name,state,bucket"], { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], shell: false });
        const parsedChecks = JSON.parse(checks);
        if (parsedChecks.some((check) => ["fail", "cancel", "skipping"].includes(String(check.bucket)))) requiredChecksStatus = "FAIL";
        else if (parsedChecks.some((check) => !["pass", "skip"].includes(String(check.bucket)))) requiredChecksStatus = "PENDING";
      } catch {
        requiredChecksStatus = "PASS";
      }
      return { ...parsed, requiredChecksStatus };
    },
    commitExists: async ({ sha }) => {
      try {
        execFileSync("gh", ["api", `repos/${githubRepo}/commits/${sha}`, "--jq", ".sha"], { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], shell: false });
        return true;
      } catch {
        return false;
      }
    },
    markReadyForReview: async ({ pullRequestNumber }) => {
      execFileSync("gh", ["pr", "ready", String(pullRequestNumber), "--repo", githubRepo], { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], shell: false });
    },
    mergePullRequest: async ({ pullRequestNumber, expectedHeadSha }) => {
      const raw = execFileSync("gh", ["api", `repos/${githubRepo}/pulls/${pullRequestNumber}/merge`, "--method", "PUT", "-f", `sha=${expectedHeadSha}`, "-f", "merge_method=merge"], { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], shell: false });
      const parsed = JSON.parse(raw);
      return { mergedCommitSha: parsed.sha, mergedAt: new Date().toISOString(), mergeMethod: "merge" };
    },
    updatePullRequestBranch: async ({ pullRequestNumber }) => {
      const raw = execFileSync("gh", ["api", `repos/${githubRepo}/pulls/${pullRequestNumber}/update-branch`, "--method", "PUT"], { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], shell: false });
      try {
        return JSON.parse(raw);
      } catch {
        return { updated: true };
      }
    },
    getMergedPullRequest: async ({ pullRequestNumber }) => {
      const raw = execFileSync("gh", ["pr", "view", String(pullRequestNumber), "--repo", githubRepo, "--json", "state,mergeCommit,mergedAt"], { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], shell: false });
      return JSON.parse(raw);
    },
    updateWriteClaimTerminal: async (patch) => {
      const file = path.join(stateRoot, "write-claims", repoPath, `issue-${interaction.issueNumber}`, "claim.json");
      const releaseIssue = acquireIssueWriteClaimLock(stateRoot, interaction.repositoryOwner, interaction.repositoryName, interaction.issueNumber);
      if (!releaseIssue) throw new Error("Write claim Issue lifecycle is locked by another operation");
      const release = acquireDurableArtifactLock(file);
      if (!release) { releaseIssue(); throw new Error("Write claim is locked by another lifecycle operation"); }
      try {
      const current = JSON.parse(fs.readFileSync(file, "utf8"));
      atomicJson(file, { ...current, ...patch, updatedAt: new Date().toISOString() });
      } finally {
        release();
        releaseIssue();
      }
    },
    ensureAgentDoneLabel: async () => {
      try {
        execFileSync("gh", ["label", "create", "agent:done", "--repo", githubRepo, "--description", "Agent implementation PR merged; Issue remains open for audit", "--color", "5319E7"], { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], shell: false });
      } catch {
        // Existing label is acceptable; merge reconciliation must be idempotent.
      }
    },
    transitionLabels: async ({ issueNumber, remove, add }) => {
      execFileSync("gh", ["issue", "edit", String(issueNumber), "--repo", githubRepo, "--remove-label", remove, "--add-label", add], { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], shell: false });
    },
    listComments: async ({ issueNumber }) => {
      const raw = execFileSync("gh", ["api", `repos/${githubRepo}/issues/${issueNumber}/comments?per_page=100`, "--paginate"], { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], shell: false });
      return JSON.parse(raw).map((comment) => ({ id: comment.id, body: comment.body }));
    },
    createComment: async ({ issueNumber, body }) => {
      const raw = execFileSync("gh", ["api", `repos/${githubRepo}/issues/${issueNumber}/comments`, "-f", `body=${body}`], { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], shell: false });
      return JSON.parse(raw);
    },
    updateTelegramMessage: async ({ telegramMessageReference, text, presentation }) => editTelegramMessageViaOpenClaw(text, { telegramMessageReference, presentation, env }),
  };
}

function answerRoot(stateRoot) {
  const dir = path.join(stateRoot, "notifications", "answer-sessions");
  if (!isInside(dir, stateRoot)) throw new Error("Answer session path escaped state root");
  return dir;
}

function senderDigest(senderId) {
  return crypto.createHash("sha256").update(String(senderId)).digest("hex");
}

function answerFile(stateRoot, senderId) {
  return path.join(answerRoot(stateRoot), senderDigest(senderId), "session.json");
}

export function createAnswerSession({ stateRoot, interaction, senderId, now = new Date() }) {
  const file = answerFile(stateRoot, senderId);
  const current = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : null;
  if (current?.state === "waiting" && Date.parse(current.expiresAt) > now.getTime()) throw new Error("answer session already active");
  const session = {
    schemaVersion: 1,
    sessionId: `as_${crypto.randomBytes(16).toString("hex")}`,
    interactionId: interaction.interactionId,
    repositoryOwner: interaction.repositoryOwner,
    repositoryName: interaction.repositoryName,
    repoKey: interaction.repoKey,
    issueNumber: interaction.issueNumber,
    transport: "telegram",
    createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + ANSWER_TTL_MS).toISOString(),
    state: "waiting",
  };
  atomicJson(file, session);
  return session;
}

export async function processAnswerModeMessage(options) {
  const senderId = String(options.inbound?.senderId ?? "");
  if (!new Set((options.trustedSenderIds ?? []).map(String)).has(senderId)) return { handled: false, reasonCode: "sender-not-allowed" };
  const file = answerFile(options.stateRoot, senderId);
  if (!fs.existsSync(file)) return { handled: false, reasonCode: "no-active-session" };
  const session = JSON.parse(fs.readFileSync(file, "utf8"));
  if (session.state !== "waiting" || Date.parse(session.expiresAt) <= Date.now()) return { handled: false, reasonCode: "no-active-session" };
  // Answer-mode text is a Telegram flow; sessions from any other transport never bind plain text.
  if ((session.transport ?? "telegram") !== "telegram") return { handled: false, reasonCode: "no-active-session" };
  let text;
  try {
    if (options.inbound.fromBot === true || options.inbound.attachment) throw new Error("invalid");
    text = validateHumanResponseText(options.inbound.text);
  } catch {
    return { handled: true, result: "rejected", reasonCode: "invalid-inbound" };
  }
  const responseId = `hr_${crypto.createHash("sha256").update([session.sessionId, "answer"].join("\0")).digest("hex")}`;
  const github = options.github ?? defaultAnswerGitHubClient({ session, env: options.env ?? process.env });
  const comments = await github.listComments({ issueNumber: session.issueNumber });
  const existing = hasResponseMarker(comments, responseId);
  if (!existing) await github.createComment({ issueNumber: session.issueNumber, body: buildGitHubCommentBody({ responseId, text }) });
  atomicJson(file, { ...session, state: "consumed", consumedAt: new Date().toISOString() });
  return { handled: true, result: existing ? "reconciled" : "written", issueNumber: session.issueNumber, repoKey: session.repoKey };
}

function defaultAnswerGitHubClient({ session, env = process.env }) {
  const githubRepo = `${session.repositoryOwner}/${session.repositoryName}`;
  return {
    listComments: async ({ issueNumber }) => {
      const raw = execFileSync("gh", ["api", `repos/${githubRepo}/issues/${issueNumber}/comments?per_page=100`, "--paginate"], { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], shell: false });
      return JSON.parse(raw).map((comment) => ({ id: comment.id, body: comment.body }));
    },
    createComment: async ({ issueNumber, body }) => {
      const raw = execFileSync("gh", ["api", `repos/${githubRepo}/issues/${issueNumber}/comments`, "-f", `body=${body}`], { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], shell: false });
      return JSON.parse(raw);
    },
  };
}
