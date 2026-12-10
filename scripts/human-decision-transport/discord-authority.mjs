/**
 * Discord authoritative consume path (authorityTransport = discord).
 * Every check fails closed before the canonical ledger is touched; the canonical action
 * processor (shared with Telegram) performs the actual APPROVE / DECLINE / DEFER / MERGE / ...
 * semantics. Discord message / interaction ids are delivery evidence, never decision identity.
 */

import { processHumanDecisionActionByDigest, readActionInteractionByDigest } from "../telegram-actions/bridge.mjs";
import { transportMayConsume } from "./authority-config.mjs";
import {
  activeAttempt,
  appendDeliveryAudit,
  decisionIdForInteraction,
  fingerprintMatches,
  markDeliveryAttemptSpent,
  readDeliveryRecord,
  resolveDeliveryAttempt,
  resolveDeliveryToken,
  withDecisionLock,
} from "./discord-delivery.mjs";
import { DISCORD_ANSWER_FIELD } from "./cards.mjs";
import { isIdeaFoundryCallback } from "./idea-foundry-ingress.mjs";
import { isProductRepoIdentity } from "../repository-identity/product-loop.mjs";
import { discordChannelIdFromRepositoryEntry, resolveDiscordChannel } from "./routing.mjs";

export const DEFAULT_IDEA_FOUNDRY_REPO_KEY = "idea-foundry";

const CONSUMED_RESULTS = new Set([
  "answer-written",
  "approved",
  "declined",
  "deferred",
  "merge-attempting",
  "merged",
  "merge-blocked",
  "reanalyzed",
  "blocked-stopped",
  "stop-requested",
  "smoke-acknowledged",
]);
const SIBLING_RESOLVED_STATES = new Set(["consumed", "processing", "deferred", "rejected", "expired", "merge_blocked"]);
const RESOLVED_CANONICAL_STATES = new Set(["consumed", "processing", "deferred", "rejected", "expired", "merge_blocked", "superseded", "replaced"]);

function reject(reasonCode, extra = {}) {
  return {
    handled: true,
    result: "rejected",
    reasonCode,
    mutated: false,
    consumed: false,
    ack: extra.ack ?? `Rejected (${reasonCode}) — decision not consumed`,
    ...extra,
  };
}

function channelIdFromContext(context) {
  const raw = typeof context?.conversationId === "string" ? context.conversationId : "";
  const match = /^channel:([1-9]\d{15,20})$/.exec(raw);
  return match?.[1] ?? null;
}

function callbackDataFromContext(context) {
  const interaction = context?.interaction ?? {};
  if (typeof interaction.data === "string" && interaction.data) return interaction.data;
  if (typeof interaction.namespace === "string" && interaction.namespace) return `${interaction.namespace}:${interaction.payload ?? ""}`;
  return null;
}

function modalAnswerText(context) {
  const fields = Array.isArray(context?.interaction?.fields) ? context.interaction.fields : [];
  const field = fields.find((entry) => entry?.name === DISCORD_ANSWER_FIELD);
  const values = Array.isArray(field?.values) ? field.values : [];
  return values.length === 1 && typeof values[0] === "string" ? values[0] : null;
}

function ideaFoundryAck(result) {
  if (typeof result?.ack === "string" && result.ack) return result.ack;
  return `Rejected (${result?.reasonCode ?? "idea-foundry-ingress-failed"}) — decision not consumed`;
}

/**
 * idea-foundry Product / Recovery / Issue Ready decisions: the canonical semantics and ledger
 * live in idea-foundry; the kit only proves the Discord delivery binding and forwards it.
 */
async function handleIdeaFoundryCallback({ options, context, data, channelId, route, senderId }) {
  const expectedRepoKey = options.ideaFoundryRepoKey ?? DEFAULT_IDEA_FOUNDRY_REPO_KEY;
  if (!isProductRepoIdentity(route?.repoKey) || !isProductRepoIdentity(expectedRepoKey)) return reject("wrong-channel");
  if (context?.interaction?.kind === "modal") return reject("action-not-allowed");
  const messageId = typeof context?.interaction?.messageId === "string" ? context.interaction.messageId : null;
  if (!messageId || !/^[1-9]\d{15,20}$/.test(messageId)) return reject("delivery-unbound");
  if (typeof options.ideaFoundry !== "function") return reject("idea-foundry-ingress-unavailable");
  const result = await options.ideaFoundry({
    data,
    delivery: { messageId, channelId, guildId: context.guildId, userId: senderId },
  });
  const written = result?.reasonCode === "m8-decision-written" || result?.reasonCode === "pv1-issue-decision-written";
  const replayed = written && result?.appendStatus === "replayed";
  return {
    handled: true,
    result: written ? (replayed ? "already-consumed" : "idea-foundry-decision-written") : "rejected",
    reasonCode: result?.reasonCode ?? null,
    mutated: written && !replayed,
    consumed: written && !replayed,
    ack: written ? (result?.ack ?? (replayed ? "Already processed" : "Recorded")) : ideaFoundryAck(result),
  };
}

function deliverySubject(record) {
  return {
    repository: typeof record.repository === "string" ? record.repository : null,
    issueNumber: Number.isInteger(record.issueNumber) ? record.issueNumber : null,
    pullRequestNumber: Number.isInteger(record.pullRequestNumber) ? record.pullRequestNumber : null,
  };
}

function ackForResult(result) {
  switch (result?.result) {
    case "answer-written":
    case "answer-reconciled":
      return "📝 補足を Issue に記録しました (Discord Human Authority)";
    case "approved":
      return "✅ Approved — recorded (Discord Human Authority)";
    case "declined":
      return "❌ Declined — recorded (Discord Human Authority)";
    case "deferred":
      return "⏸ Deferred — parked; no automatic resume";
    case "merge-attempting":
      return "✅ Merge approved — merging";
    case "merged":
      return "✅ Merge approved";
    case "already-merged":
      return "Already merged";
    case "merge-blocked":
      return "Merge blocked by conflict — repairing";
    case "reanalyzed":
      return "Reanalysis requested — a fresh Write Approval will follow";
    case "blocked-stopped":
    case "stop-requested":
      return "Stop recorded";
    case "smoke-acknowledged":
      return "🧪 CUTOVER SMOKE acknowledged (Discord Human Authority) — TEST ONLY: nothing approved, no GitHub change, no Codex";
    case "already-consumed":
    case "already-completed":
    case "already-deferred":
      return "Already processed";
    default:
      return `Rejected (${result?.reasonCode ?? result?.result ?? "unknown"}) — decision not consumed`;
  }
}

/**
 * @param {object} options
 * @param {object} options.context OpenClaw Discord interactive handler context
 * @param {object} options.authority resolved runtime authority (see authority-config.mjs)
 * @param {string} options.stateRoot kit state root (canonical ledger + delivery ledger)
 * @param {object} options.registry Fleet registry
 * @param {object} [options.consumeOptions] extra canonical processor options (github, deliver, env)
 * @param {function} [options.consume] canonical processor (tests)
 */
export async function handleDiscordAuthoritativeInteraction(options) {
  const now = options.now ?? (() => new Date());
  const context = options.context ?? {};
  const authority = options.authority;
  // 1. transport
  if (context.channel !== "discord") return reject("wrong-transport");
  // 2. configured authority
  if (!transportMayConsume(authority, "discord")) {
    return {
      handled: true,
      result: "not-authoritative",
      reasonCode: "shadow-or-wrong-authority",
      mutated: false,
      consumed: false,
      ack: "SHADOW / NOT_AUTHORITATIVE — Discord is not the Human Authority; decision not consumed",
    };
  }
  // 3. guild binding
  if (typeof context.guildId !== "string" || context.guildId !== authority.discord.guildId) return reject("wrong-guild");
  // 4. allowed human user
  const senderId = typeof context.senderId === "string" ? context.senderId : null;
  if (!senderId || !authority.discord.allowedUserIds.includes(senderId)) return reject("sender-not-allowed");
  // 5a. channel must be a Fleet-routed repository channel
  const channelId = channelIdFromContext(context);
  if (!channelId) return reject("wrong-channel");
  const routedRepos = (options.registry?.repositories ?? []).filter(
    (entry) => entry?.state === "ACTIVE" && discordChannelIdFromRepositoryEntry(entry) === channelId,
  );
  if (routedRepos.length !== 1) return reject(routedRepos.length === 0 ? "wrong-channel" : "discord-channel-shared");
  // 6. opaque canonical callback token (idea-foundry callbacks go to the idea-foundry ingress)
  const data = callbackDataFromContext(context);
  if (isIdeaFoundryCallback(data)) {
    return handleIdeaFoundryCallback({ options, context, data, channelId, route: routedRepos[0], senderId });
  }
  const match = /^ak:([A-Za-z0-9_-]{6,160})$/.exec(data ?? "");
  if (!match) return reject("not-agent-kit-callback");
  const resolved = resolveDeliveryToken(options.stateRoot, match[1]);
  if (!resolved.ok) {
    appendDeliveryAudit(options.stateRoot, null, { at: now().toISOString(), event: "interaction-received", channelId, reasonCode: resolved.reasonCode });
    return reject(resolved.reasonCode);
  }
  const { decisionId } = resolved;
  const baseAudit = { repoKey: resolved.record.repoKey, channelId, messageId: resolved.attempt.messageId, deliveryAttempt: resolved.attempt.attempt };
  const audit = (event, extra = {}) => appendDeliveryAudit(options.stateRoot, decisionId, { at: now().toISOString(), ...baseAudit, event, ...extra });
  audit("interaction-received");
  // 5b. channel matches the Fleet route for the decision repository and the delivery artifact
  const route = resolveDiscordChannel({ registry: options.registry, repoKey: resolved.record.repoKey });
  if (!route.ok) {
    audit("stale-delivery", { reasonCode: route.reasonCode });
    return reject(route.reasonCode);
  }
  if (route.channelId !== channelId || resolved.attempt.channelId !== channelId || route.repository !== resolved.record.repository) {
    audit("stale-delivery", { reasonCode: "wrong-channel" });
    return reject("wrong-channel");
  }

  const locked = await withDecisionLock(options.stateRoot, decisionId, async () => {
    const record = readDeliveryRecord(options.stateRoot, decisionId);
    const attempt = record?.attempts?.find((entry) => entry.attempt === resolved.attempt.attempt);
    if (!record || !attempt) return reject("unknown-delivery");
    const subject = deliverySubject(record);
    if (attempt.state === "resolved") {
      audit("already-consumed", { reasonCode: attempt.resolution ?? null });
      return { handled: true, result: "already-consumed", reasonCode: "delivery-resolved", mutated: false, consumed: false, decisionId, subject, ack: "Already processed" };
    }
    if (activeAttempt(record)?.attempt !== attempt.attempt) {
      audit("stale-delivery", { reasonCode: `delivery-${attempt.state}` });
      return reject("stale-delivery", { decisionId, ack: "This card was replaced or expired — use the latest card. Decision not consumed" });
    }
    // 7. decision identity / fingerprint binding
    const actionEntry = attempt.actions.find((entry) => entry.deliveryTokenDigest === resolved.actionEntry.deliveryTokenDigest);
    const canonical = actionEntry ? readActionInteractionByDigest({ stateRoot: options.stateRoot, tokenDigest: actionEntry.canonicalTokenDigest }) : null;
    // 8. canonical lookup
    if (!canonical) return reject("unknown-decision", { decisionId });
    if (decisionIdForInteraction(canonical) !== decisionId || canonical.interactionId !== actionEntry.canonicalInteractionId) {
      return reject("decision-identity-mismatch", { decisionId });
    }
    if (!fingerprintMatches(record.fingerprint, canonical)) return reject("fingerprint-mismatch", { decisionId });
    if (canonical.allowedActions?.length !== 1 || canonical.allowedActions[0] !== actionEntry.action) {
      return reject("action-not-allowed", { decisionId });
    }
    // ANSWER is only accepted as the bound modal submission; a modal never carries another action.
    const isModal = context.interaction?.kind === "modal";
    const isAnswer = actionEntry.action === "answer";
    if (isAnswer !== isModal) return reject("action-not-allowed", { decisionId });
    const answerText = isAnswer ? modalAnswerText(context) : null;
    if (isAnswer && answerText === null) return reject("invalid-answer", { decisionId });
    const siblingResolved = attempt.actions
      .filter((entry) => entry.canonicalTokenDigest !== actionEntry.canonicalTokenDigest && entry.action !== "answer")
      .map((entry) => readActionInteractionByDigest({ stateRoot: options.stateRoot, tokenDigest: entry.canonicalTokenDigest }))
      .some((sibling) => sibling && SIBLING_RESOLVED_STATES.has(sibling.state));
    if (siblingResolved) {
      resolveDeliveryAttempt(options.stateRoot, decisionId, attempt.attempt, "decision-already-resolved", now());
      audit("already-consumed", { reasonCode: "decision-already-resolved" });
      return { handled: true, result: "already-consumed", reasonCode: "decision-already-resolved", mutated: false, consumed: false, decisionId, subject, ack: "Already processed" };
    }
    // 9 + 10. canonical claim / consume with existing semantics
    const before = canonical.state;
    const consume = options.consume ?? processHumanDecisionActionByDigest;
    const result = await consume({
      ...(options.consumeOptions ?? {}),
      stateRoot: options.stateRoot,
      tokenDigest: actionEntry.canonicalTokenDigest,
      callback: { action: actionEntry.action, senderId },
      trustedSenderIds: authority.discord.allowedUserIds,
      transportLabel: "Discord",
      ...(isAnswer ? { answerText } : {}),
      now,
    });
    const after = readActionInteractionByDigest({ stateRoot: options.stateRoot, tokenDigest: actionEntry.canonicalTokenDigest });
    const mutated = Boolean(after && after.state !== before) || Boolean(result?.canonicalMutationAttempted);
    if (isAnswer) {
      // Supplementary text never resolves the decision; the reusable card stays active for the
      // remaining actions and the next reconcile reissues it without ANSWER.
    } else if (after && RESOLVED_CANONICAL_STATES.has(after.state)) {
      resolveDeliveryAttempt(options.stateRoot, decisionId, attempt.attempt, result?.result ?? after.state, now());
    } else {
      // OpenClaw consumes the whole component group on the first click, so an unresolved decision needs a fresh card.
      markDeliveryAttemptSpent(options.stateRoot, decisionId, attempt.attempt, now());
    }
    const consumed = CONSUMED_RESULTS.has(result?.result);
    const deduplicated = Boolean(result?.deduplicated);
    audit(consumed ? "consumed" : deduplicated ? "already-consumed" : "consume-rejected", {
      result: result?.result ?? null,
      reasonCode: result?.reasonCode ?? null,
    });
    return {
      handled: true,
      result: result?.result ?? "rejected",
      reasonCode: result?.reasonCode ?? null,
      mutated,
      consumed,
      decisionId,
      deliveryAttempt: attempt.attempt,
      subject,
      ack: ackForResult(result),
    };
  }, { now });
  if (locked.locked) return reject("decision-busy", { decisionId });
  return locked.value;
}
