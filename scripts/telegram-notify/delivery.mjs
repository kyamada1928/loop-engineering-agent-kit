import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isInside } from "../codex-runner/worktree.mjs";
import { createPendingResponseInteraction } from "../telegram-response/state.mjs";
import { buildTelegramActionCard } from "../telegram-actions/cards.mjs";
import { createActionInteraction, createMergeInteraction, replacePendingActionInteractionsForEvent, updateActionInteractionMessageReference } from "../telegram-actions/bridge.mjs";
import { readHumanDecisionAuthorityFromStateRoot } from "../human-decision-transport/authority-config.mjs";
import { decisionIdForInteraction } from "../human-decision-transport/discord-delivery.mjs";
import { reconcileDiscordForStateRoot } from "../human-decision-transport/discord-delivery-runtime.mjs";
import { deliverDiscordLifecycleNotice, isLifecycleStopNotice } from "../human-decision-transport/discord-lifecycle-notice.mjs";

function eventKey(event) {
  const parts = [
    event.githubRepo,
    `issue-${event.issueNumber}`,
    event.eventType,
    `run-${event.claimRunId}`,
    event.pullRequestNumber ? `pr-${event.pullRequestNumber}` : "no-pr",
    event.expectedHeadSha ? `head-${event.expectedHeadSha}` : "no-head",
  ];
  return crypto.createHash("sha256").update(parts.join("\0")).digest("hex");
}

function notificationDeliveryKey(event) {
  return eventKey(event);
}

function eventDir(stateRoot, event) {
  const digest = eventKey(event);
  const dir = path.join(stateRoot, "notifications", event.githubRepo.replace("/", "--"), `issue-${event.issueNumber}`, event.eventType, digest);
  if (!isInside(dir, stateRoot)) throw new Error("Notification state path escaped the state root");
  return dir;
}

function isActionableEvent(event) {
  return ["approval-needed", "implementing", "running", "pr-open"].includes(event.eventType)
    || (event.humanRecovery === true && ["blocked", "failed"].includes(event.eventType));
}

function writeRecord(dir, name, record) {
  const temp = path.join(dir, `${name}.${process.pid}.${Date.now()}.tmp`);
  fs.writeFileSync(temp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temp, path.join(dir, name));
}

function safeResult(fields) {
  const now = fields.now ?? (() => new Date());
  const result = {
    schemaVersion: 1,
    timestamp: now().toISOString(),
    repoKey: fields.event.repoKey,
    issueNumber: fields.event.issueNumber,
    eventType: fields.event.eventType,
    result: fields.result,
    reasonCode: fields.reasonCode ?? null,
    deliveryAttempted: Boolean(fields.deliveryAttempted),
    delivered: Boolean(fields.delivered),
    deduplicated: Boolean(fields.deduplicated),
    responseInteractionCreated: Boolean(fields.responseInteractionCreated),
    interactionId: fields.interactionId ?? null,
    actionInteractionCreated: Boolean(fields.actionInteractionCreated),
    actionInteractionId: fields.actionInteractionId ?? null,
    replacedActionInteractions: fields.replacedActionInteractions ?? 0,
    actionableTransport: fields.actionableTransport ?? null,
  };
  if (fields.event.eventType === "pr-open") result.pullRequestNumber = fields.event.pullRequestNumber;
  if (fields.discordNotice) result.discordNotice = fields.discordNotice;
  return result;
}

/** One Discord stop notice per event key, independent of the Telegram outcome and of resend. */
async function deliverDiscordStopNoticeOnce(options, event, dir, now) {
  const noticeFile = path.join(dir, "discord-notice.json");
  if (fs.existsSync(noticeFile)) return { result: "already-delivered", reasonCode: null };
  const notice = await deliverDiscordLifecycleNotice({
    event,
    authority: options.authority ?? readHumanDecisionAuthorityFromStateRoot(options.stateRoot),
    now,
    loadFleetRegistry: options.loadFleetRegistry,
    send: options.discordNotify,
  });
  const record = { schemaVersion: 1, timestamp: now().toISOString(), ...notice };
  if (notice.result === "delivered") writeRecord(dir, "discord-notice.json", record);
  else if (notice.result === "failed") writeRecord(dir, "last-discord-notice-failure.json", record);
  return notice;
}

export async function deliverTelegramNotification(options) {
  const now = options.now ?? (() => new Date());
  const event = options.event;
  if (!event) return null;
  if (options.dryRun) {
    return safeResult({ now, event, result: "dry-run", deliveryAttempted: false, delivered: false, deduplicated: false });
  }
  const dir = eventDir(options.stateRoot, event);
  const deliveredFile = path.join(dir, "delivered.json");
  if (fs.existsSync(deliveredFile) && !options.resend) {
    return safeResult({ now, event, result: "already-delivered", deliveryAttempted: false, delivered: true, deduplicated: true });
  }
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const discordNotice = isLifecycleStopNotice(event) ? await deliverDiscordStopNoticeOnce(options, event, dir, now) : null;
  // Actionable cards go only to the current authority transport; invalid authority sends nothing.
  const authority = isActionableEvent(event) ? options.authority ?? readHumanDecisionAuthorityFromStateRoot(options.stateRoot) : null;
  if (authority && !authority.ok) {
    const record = safeResult({ now, event, result: "delivery-blocked", reasonCode: authority.reasonCode ?? "human-decision-authority-invalid", deliveryAttempted: false, delivered: false, deduplicated: false });
    writeRecord(dir, "last-failure.json", record);
    return record;
  }
  const discordAuthority = authority?.authorityTransport === "discord";
  const pendingReference = { provider: discordAuthority ? "discord" : "telegram", messageId: "pending" };
  try {
    const replacedActionInteractions = options.resend ? replacePendingActionInteractionsForEvent({ stateRoot: options.stateRoot, event, now: now() }) : 0;
    const actions =
      event.eventType === "approval-needed"
        ? ["approve", "decline", "answer", "defer"]
        : ["implementing", "running"].includes(event.eventType)
          ? ["stop"]
          : event.humanRecovery === true && ["blocked", "failed"].includes(event.eventType)
            ? ["reanalyze", "stop"]
            : [];
    const actionTokens = {};
    const actionInteractions = [];
    if (["approval-needed", "implementing", "running"].includes(event.eventType) || (event.humanRecovery === true && ["blocked", "failed"].includes(event.eventType))) {
      for (const actionName of actions) {
        const interaction = createActionInteraction({
          stateRoot: options.stateRoot,
          event,
          telegramMessageReference: pendingReference,
          notificationDeliveryKey: notificationDeliveryKey(event),
          allowedActions: [actionName],
          now: now(),
        });
        actionTokens[actionName] = interaction.token;
        actionInteractions.push(interaction);
      }
    }
    if (event.eventType === "pr-open") {
      const interaction = createMergeInteraction({
        stateRoot: options.stateRoot,
        event,
        telegramMessageReference: pendingReference,
        now: now(),
      });
      actionTokens.merge = interaction.token;
      actionInteractions.push(interaction);
      // Maintenance DEFER twin: same PR/HEAD binding, no merge authority.
      const deferInteraction = createMergeInteraction({
        stateRoot: options.stateRoot,
        event,
        telegramMessageReference: pendingReference,
        allowedActions: ["defer"],
        now: now(),
      });
      actionTokens.defer = deferInteraction.token;
      actionInteractions.push(deferInteraction);
    }
    if (discordAuthority) {
      // Canonical decision is minted; the Discord delivery ledger owns the actionable card.
      let discordDelivery = null;
      try {
        const deliver = options.discordDeliver ?? ((input) => reconcileDiscordForStateRoot(input));
        discordDelivery = await deliver({
          stateRoot: options.stateRoot,
          authority,
          decisionId: actionInteractions.length > 0 ? decisionIdForInteraction(actionInteractions[0]) : null,
        });
      } catch {
        discordDelivery = null;
      }
      const record = safeResult({
        now,
        event,
        result: "minted-for-discord",
        reasonCode: discordDelivery ? null : "discord-delivery-deferred-to-reconcile",
        deliveryAttempted: false,
        delivered: false,
        deduplicated: false,
        actionInteractionCreated: actionInteractions.length > 0,
        actionInteractionId: actionInteractions[0]?.interactionId,
        replacedActionInteractions,
        actionableTransport: "discord",
      });
      writeRecord(dir, "delivered.json", record);
      return record;
    }
    const githubUrl = `https://github.com/${event.githubRepo}/issues/${event.issueNumber}`;
    const prUrl = event.pullRequestNumber ? `https://github.com/${event.githubRepo}/pull/${event.pullRequestNumber}` : null;
    const card = actionInteractions.length > 0 ? buildTelegramActionCard({ event, tokens: actionTokens, issueUrl: githubUrl, prUrl }) : buildTelegramActionCard({ event, token: "unused-token", issueUrl: githubUrl, prUrl });
    const sendResult = await options.send(event.message, { presentation: card });
    if (sendResult?.provider === "telegram" && sendResult?.messageId) {
      for (let index = 0; index < actionInteractions.length; index += 1) {
        actionInteractions[index] = updateActionInteractionMessageReference({
          stateRoot: options.stateRoot,
          interaction: actionInteractions[index],
          telegramMessageReference: sendResult,
        });
      }
    }
    let interaction = null;
    if (sendResult?.provider === "telegram" && sendResult?.messageId) {
      interaction = createPendingResponseInteraction({
        stateRoot: options.stateRoot,
        event,
        telegramMessageReference: sendResult,
        notificationDeliveryKey: notificationDeliveryKey(event),
        now: now(),
      });
    }
    const record = safeResult({
      now,
      event,
      result: "delivered",
      deliveryAttempted: true,
      delivered: true,
      deduplicated: false,
      responseInteractionCreated: Boolean(interaction),
      interactionId: interaction?.interactionId,
      actionInteractionCreated: actionInteractions.length > 0,
      actionInteractionId: actionInteractions[0]?.interactionId,
      replacedActionInteractions,
      actionableTransport: authority ? "telegram" : null,
      discordNotice,
    });
    const temp = path.join(dir, `delivered.json.${process.pid}.${Date.now()}.tmp`);
    fs.writeFileSync(temp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(temp, deliveredFile);
    return record;
  } catch {
    const record = safeResult({ now, event, result: "delivery-failed", reasonCode: "telegram-send-failed", deliveryAttempted: true, delivered: false, deduplicated: false, discordNotice });
    const temp = path.join(dir, `last-failure.json.${process.pid}.${Date.now()}.tmp`);
    fs.writeFileSync(temp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(temp, path.join(dir, "last-failure.json"));
    return record;
  }
}
