import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isInside } from "../codex-runner/worktree.mjs";
import { splitGitHubRepo } from "../issue-scanner/claim.mjs";
import { RECONCILED_STATE } from "../terminal-state-reconciler/states.mjs";

const ALLOWED_EVENTS = new Set(["approval-needed", "pr-open", "blocked", "failed"]);
const INTERACTION_STATE_HASH = new WeakMap();

export function interactionStateHash(interaction) {
  return INTERACTION_STATE_HASH.get(interaction) ?? null;
}

function readInteractionFile(file) {
  const bytes = fs.readFileSync(file);
  const metadata = assertInteractionMetadata(JSON.parse(bytes.toString("utf8")));
  INTERACTION_STATE_HASH.set(metadata, crypto.createHash("sha256").update(bytes).digest("hex"));
  return metadata;
}

export function interactionIdFor({ githubRepo, issueNumber, notificationEventType, notificationDeliveryKey }) {
  const digest = crypto
    .createHash("sha256")
    .update([githubRepo, String(issueNumber), notificationEventType, notificationDeliveryKey].join("\0"))
    .digest("hex");
  return `ri_${digest}`;
}

export function responseIdFor({ interactionId, replyToMessageId }) {
  const digest = crypto.createHash("sha256").update([interactionId, replyToMessageId].join("\0")).digest("hex");
  return `hr_${digest}`;
}

export function responsesRoot(stateRoot) {
  const dir = path.join(stateRoot, "notifications", "responses");
  if (!isInside(dir, stateRoot)) throw new Error("Response state path escaped the state root");
  return dir;
}

export function interactionDir(stateRoot, interactionId) {
  if (typeof interactionId !== "string" || !/^ri_[a-f0-9]{64}$/.test(interactionId)) throw new Error("Interaction id is invalid");
  const dir = path.join(responsesRoot(stateRoot), interactionId);
  if (!isInside(dir, stateRoot)) throw new Error("Response interaction path escaped the state root");
  return dir;
}

export function assertTelegramMessageReference(ref) {
  if (!ref || typeof ref !== "object" || Array.isArray(ref)) throw new Error("Telegram message reference is invalid");
  if (ref.provider !== "telegram") throw new Error("Telegram message reference provider is invalid");
  if (typeof ref.messageId !== "string" || ref.messageId.length === 0 || ref.messageId.length > 160 || /[\r\n\u0000]/u.test(ref.messageId)) {
    throw new Error("Telegram message reference id is invalid");
  }
  return { provider: "telegram", messageId: ref.messageId };
}

export function assertInteractionMetadata(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Interaction metadata must be an object");
  const item = value;
  if (item.schemaVersion !== 1) throw new Error("Interaction schemaVersion must be 1");
  if (typeof item.interactionId !== "string" || !/^ri_[a-f0-9]{64}$/.test(item.interactionId)) throw new Error("Interaction id is invalid");
  if (typeof item.createdAt !== "string" || Number.isNaN(Date.parse(item.createdAt))) throw new Error("Interaction createdAt is invalid");
  if (item.updatedAt !== undefined && (typeof item.updatedAt !== "string" || Number.isNaN(Date.parse(item.updatedAt)))) {
    throw new Error("Interaction updatedAt is invalid");
  }
  if (typeof item.repositoryOwner !== "string" || typeof item.repositoryName !== "string") throw new Error("Interaction repository is invalid");
  splitGitHubRepo(`${item.repositoryOwner}/${item.repositoryName}`);
  if (!Number.isInteger(item.issueNumber) || item.issueNumber < 1) throw new Error("Interaction issue number is invalid");
  if (!ALLOWED_EVENTS.has(item.notificationEventType)) throw new Error("Interaction event type is invalid");
  if (typeof item.notificationDeliveryKey !== "string" || item.notificationDeliveryKey.length === 0) {
    throw new Error("Interaction delivery key is invalid");
  }
  assertTelegramMessageReference(item.telegramMessageReference);
  if (!["pending", "consumed", "failed", RECONCILED_STATE].includes(item.state)) throw new Error("Interaction state is invalid");
  return item;
}

export function createPendingResponseInteraction({ stateRoot, event, telegramMessageReference, notificationDeliveryKey, now = new Date() }) {
  if (!event || !ALLOWED_EVENTS.has(event.eventType)) throw new Error("Notification event cannot accept replies");
  const { owner, name } = splitGitHubRepo(event.githubRepo);
  const ref = assertTelegramMessageReference(telegramMessageReference);
  const interactionId = interactionIdFor({
    githubRepo: event.githubRepo,
    issueNumber: event.issueNumber,
    notificationEventType: event.eventType,
    notificationDeliveryKey,
  });
  const dir = interactionDir(stateRoot, interactionId);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const metadata = {
    schemaVersion: 1,
    interactionId,
    createdAt: now.toISOString(),
    repositoryOwner: owner,
    repositoryName: name,
    repoKey: event.repoKey,
    issueNumber: event.issueNumber,
    notificationEventType: event.eventType,
    notificationDeliveryKey,
    telegramMessageReference: ref,
    state: "pending",
  };
  assertInteractionMetadata(metadata);
  const file = path.join(dir, "interaction.json");
  if (!fs.existsSync(file)) {
    const temp = path.join(dir, `interaction.json.${process.pid}.${Date.now()}.tmp`);
    fs.writeFileSync(temp, `${JSON.stringify(metadata, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(temp, file);
  }
  return metadata;
}

export function findInteractionByReplyMessageId(stateRoot, replyToMessageId) {
  const root = responsesRoot(stateRoot);
  if (!fs.existsSync(root)) return null;
  for (const entry of fs.readdirSync(root)) {
    if (!/^ri_[a-f0-9]{64}$/.test(entry)) continue;
    const file = path.join(root, entry, "interaction.json");
    if (!fs.existsSync(file)) continue;
    const metadata = readInteractionFile(file);
    if (metadata.telegramMessageReference.messageId === replyToMessageId) return metadata;
  }
  return null;
}

export function readInteraction(stateRoot, interactionId) {
  return readInteractionFile(path.join(interactionDir(stateRoot, interactionId), "interaction.json"));
}

export async function markInteractionConsumed({ stateRoot, interactionId, responseId, now = new Date() }) {
  const dir = interactionDir(stateRoot, interactionId);
  const current = readInteraction(stateRoot, interactionId);
  const next = { ...current, state: "consumed", responseId, updatedAt: now.toISOString() };
  assertInteractionMetadata(next);
  const temp = path.join(dir, `interaction.json.${process.pid}.${Date.now()}.tmp`);
  fs.writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temp, path.join(dir, "interaction.json"));
  return next;
}
