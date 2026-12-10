import { buildGitHubCommentBody, defaultGitHubClient, hasResponseMarker } from "./github.mjs";
import { validateInboundTelegramResponse } from "./input.mjs";
import { findInteractionByReplyMessageId, interactionDir, interactionStateHash, markInteractionConsumed as defaultMarkConsumed, readInteraction, responseIdFor } from "./state.mjs";
import { acquireDurableArtifactLock } from "../dispatch-consumer/state-lock.mjs";

function safeResult(fields) {
  return {
    schemaVersion: 1,
    timestamp: (fields.now ?? (() => new Date()))().toISOString(),
    interactionId: fields.interaction?.interactionId ?? null,
    repoKey: fields.interaction?.repoKey ?? null,
    issueNumber: fields.interaction?.issueNumber ?? null,
    result: fields.result,
    reasonCode: fields.reasonCode ?? null,
    responseAccepted: Boolean(fields.responseAccepted),
    githubWriteAttempted: Boolean(fields.githubWriteAttempted),
    githubCommentCreated: Boolean(fields.githubCommentCreated),
    deduplicated: Boolean(fields.deduplicated),
    interactionState: fields.interactionState ?? fields.interaction?.state ?? null,
  };
}

export async function processTelegramResponse(options) {
  return processTelegramResponseInternal(options, false);
}

async function processTelegramResponseInternal(options, lockHeld) {
  const now = options.now ?? (() => new Date());
  let inbound;
  try {
    inbound = validateInboundTelegramResponse(options.inbound);
  } catch {
    return safeResult({ now, result: "rejected", reasonCode: "invalid-inbound", responseAccepted: false, githubWriteAttempted: false });
  }

  const interaction = findInteractionByReplyMessageId(options.stateRoot, inbound.replyToMessageId);
  if (!interaction) {
    return safeResult({ now, result: "rejected", reasonCode: "unknown-interaction", responseAccepted: false, githubWriteAttempted: false });
  }
  if (interaction.state === "consumed") {
    return safeResult({ now, interaction, result: "already-consumed", responseAccepted: true, githubWriteAttempted: false, githubCommentCreated: false, deduplicated: true, interactionState: "consumed" });
  }
  if (interaction.state !== "pending") {
    return safeResult({ now, interaction, result: "rejected", reasonCode: "interaction-not-pending", responseAccepted: false, githubWriteAttempted: false });
  }

  if (!lockHeld) {
    const release = acquireDurableArtifactLock(`${interactionDir(options.stateRoot, interaction.interactionId)}/interaction.json`);
    if (!release) return safeResult({ now, interaction, result: "rejected", reasonCode: "interaction-busy", responseAccepted: false, githubWriteAttempted: false });
    try {
      const current = readInteraction(options.stateRoot, interaction.interactionId);
      if (interactionStateHash(current) !== interactionStateHash(interaction)) {
        return safeResult({ now, interaction: current, result: "rejected", reasonCode: current.state === "pending" ? "interaction-changed" : "interaction-not-pending", responseAccepted: false, githubWriteAttempted: false });
      }
      return await processTelegramResponseInternal(options, true);
    } finally {
      release();
    }
  }

  const githubRepo = `${interaction.repositoryOwner}/${interaction.repositoryName}`;
  const github = options.github ?? defaultGitHubClient({ githubRepo, env: options.env ?? process.env });
  const responseId = responseIdFor({ interactionId: interaction.interactionId, replyToMessageId: inbound.replyToMessageId });
  const comments = await github.listComments({ issueNumber: interaction.issueNumber });
  const existing = hasResponseMarker(comments, responseId);
  let created = false;
  if (!existing) {
    await github.createComment({
      issueNumber: interaction.issueNumber,
      body: buildGitHubCommentBody({ responseId, text: inbound.text }),
    });
    created = true;
  }
  const verifyComments = created ? await github.listComments({ issueNumber: interaction.issueNumber }) : comments;
  if (!hasResponseMarker(verifyComments, responseId)) {
    return safeResult({ now, interaction, result: "failed", reasonCode: "github-comment-not-verified", responseAccepted: true, githubWriteAttempted: true, githubCommentCreated: created, deduplicated: existing });
  }
  try {
    const markConsumed = options.markConsumed ?? defaultMarkConsumed;
    const consumed = await markConsumed({ stateRoot: options.stateRoot, interactionId: interaction.interactionId, responseId, now: now() });
    return safeResult({ now, interaction: consumed ?? { ...interaction, state: "consumed" }, result: existing ? "reconciled" : "written", responseAccepted: true, githubWriteAttempted: true, githubCommentCreated: created, deduplicated: existing, interactionState: "consumed" });
  } catch {
    return safeResult({ now, interaction, result: "failed", reasonCode: "interaction-state-update-failed", responseAccepted: true, githubWriteAttempted: true, githubCommentCreated: created, deduplicated: existing, interactionState: "failed" });
  }
}
