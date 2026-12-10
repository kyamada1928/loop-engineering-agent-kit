/**
 * Durable Discord delivery lifecycle for canonical Human Decisions.
 *
 * The canonical action ledger (notifications/actions) stays the source of truth. A Discord
 * delivery is a transport artifact: per attempt it mints fresh opaque delivery tokens that map
 * to the canonical interactions by token digest. Exactly one attempt per decision is actionable;
 * older attempts are superseded / expired / abandoned and can never consume.
 *
 * Component expiry (OpenClaw registry TTL, max 24h) is not decision expiry: a pending decision
 * whose active card expires is redelivered with the same decision identity and binding.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { readActionInteractions } from "../telegram-actions/bridge.mjs";
import { transportMayConsume } from "./authority-config.mjs";
import { buildDiscordDecisionCard } from "./cards.mjs";
import { createDecisionEnvelope } from "./contract.mjs";
import { resolveDiscordChannel } from "./routing.mjs";

export const DEFAULT_REDELIVER_MARGIN_MS = 10 * 60 * 1000;
const LOCK_STALE_MS = 10 * 60 * 1000;

// ANSWER is delivered as a bound modal form (see cards.mjs) and never resolves the decision.
const DISCORD_ACTIONS = Object.freeze({
  approve: "APPROVE",
  decline: "DECLINE",
  defer: "DEFER",
  merge: "MERGE",
  reanalyze: "REANALYZE",
  stop: "STOP",
  answer: "ANSWER",
  acknowledge: "ACKNOWLEDGE",
});

export function isAnswerInteraction(interaction) {
  return interaction?.allowedActions?.length === 1 && interaction.allowedActions[0] === "answer";
}

export const DECISION_TYPE_BY_EVENT = Object.freeze({
  "approval-needed": "write-approval",
  "pr-open": "merge-approval",
  blocked: "recovery",
  failed: "recovery",
  implementing: "recovery",
  running: "recovery",
  "cutover-smoke": "cutover-smoke",
});

// States that belong to an older delivery generation and do not resolve the decision.
const GENERATION_STATES = new Set(["replaced", "superseded"]);

function deliveriesRoot(stateRoot) {
  const root = path.join(stateRoot, "notifications", "discord-deliveries");
  const relative = path.relative(stateRoot, root);
  if (relative.startsWith("..") || path.isAbsolute(relative)) throw new Error("Discord delivery path escaped state root");
  return root;
}

function decisionDir(stateRoot, decisionId) {
  if (!/^hd_[a-f0-9]{40}$/.test(decisionId)) throw new Error("Invalid decision id");
  return path.join(deliveriesRoot(stateRoot), decisionId);
}

function sha256(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function tokenIndexPath(stateRoot, digest) {
  if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error("Invalid delivery token digest");
  return path.join(deliveriesRoot(stateRoot), "_tokens", digest.slice(0, 2), `${digest}.json`);
}

function atomicJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = path.join(path.dirname(file), `${path.basename(file)}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString("hex")}.tmp`);
  fs.writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temp, file);
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

// The fingerprint is part of the identity: a new approval context / head SHA is a new decision.
export function decisionGroupKey(interaction) {
  const fingerprint = fingerprintForInteraction(interaction);
  return [
    `${interaction.repositoryOwner}/${interaction.repositoryName}`,
    interaction.repoKey ?? "",
    `issue-${interaction.issueNumber}`,
    interaction.notificationEventType ?? "",
    interaction.notificationDeliveryKey ?? "",
    Number.isInteger(interaction.pullRequestNumber) ? `pr-${interaction.pullRequestNumber}` : "no-pr",
    fingerprint.approvalContextDigest ?? "",
    fingerprint.expectedHeadSha ?? "",
  ].join("\0");
}

export function decisionIdForInteraction(interaction) {
  return `hd_${sha256(decisionGroupKey(interaction)).slice(0, 40)}`;
}

export function fingerprintForInteraction(interaction) {
  return {
    approvalContextDigest: interaction.approvalContextDigest ?? null,
    expectedHeadSha: interaction.expectedHeadSha ?? interaction.reviewedHeadSha ?? null,
  };
}

function sameFingerprint(a, b) {
  return (a?.approvalContextDigest ?? null) === (b?.approvalContextDigest ?? null)
    && (a?.expectedHeadSha ?? null) === (b?.expectedHeadSha ?? null);
}

export function fingerprintMatches(recordFingerprint, interaction) {
  return sameFingerprint(recordFingerprint, fingerprintForInteraction(interaction));
}

/**
 * Canonical decisions that are actionable right now: every member of the current generation is
 * pending. A consumed / processing / deferred / rejected / expired member resolves the decision,
 * so DEFERRED decisions are never picked up by transport redelivery. A used ANSWER only drops
 * out of the card: supplementary text does not decide anything.
 */
export function actionableCanonicalDecisions(stateRoot) {
  const groups = new Map();
  for (const interaction of readActionInteractions(stateRoot)) {
    if (GENERATION_STATES.has(interaction.state)) continue;
    if (isAnswerInteraction(interaction) && interaction.state !== "pending") continue;
    const decisionId = decisionIdForInteraction(interaction);
    const group = groups.get(decisionId) ?? { decisionId, members: [], resolved: false };
    if (interaction.state !== "pending") group.resolved = true;
    else group.members.push(interaction);
    groups.set(decisionId, group);
  }
  const out = [];
  for (const group of groups.values()) {
    if (group.resolved || group.members.length === 0) continue;
    const members = group.members
      .filter((member) => member.allowedActions?.length === 1 && DISCORD_ACTIONS[member.allowedActions[0]])
      .sort((a, b) => a.tokenDigest.localeCompare(b.tokenDigest));
    if (members.length === 0) continue;
    if (!members.every((member) => sameFingerprint(fingerprintForInteraction(member), fingerprintForInteraction(members[0])))) continue;
    if (!DECISION_TYPE_BY_EVENT[members[0].notificationEventType]) continue;
    out.push({ decisionId: group.decisionId, members });
  }
  return out;
}

export function readDeliveryRecord(stateRoot, decisionId) {
  return readJson(path.join(decisionDir(stateRoot, decisionId), "delivery.json"));
}

function writeDeliveryRecord(stateRoot, record) {
  atomicJson(path.join(decisionDir(stateRoot, record.decisionId), "delivery.json"), record);
}

export function activeAttempt(record) {
  if (!record || !Number.isInteger(record.activeAttempt)) return null;
  const attempt = record.attempts?.find((entry) => entry.attempt === record.activeAttempt);
  return attempt?.state === "active" ? attempt : null;
}

export function appendDeliveryAudit(stateRoot, decisionId, event) {
  const safe = {
    at: event.at ?? new Date().toISOString(),
    event: event.event,
    decisionId: decisionId ?? null,
    transport: "discord",
    repoKey: event.repoKey ?? null,
    channelId: event.channelId ?? null,
    messageId: event.messageId ?? null,
    deliveryAttempt: event.deliveryAttempt ?? null,
    reasonCode: event.reasonCode ?? null,
    result: event.result ?? null,
    ...(event.resume ? { resume: event.resume } : {}),
  };
  const dir = decisionId ? decisionDir(stateRoot, decisionId) : path.join(deliveriesRoot(stateRoot), "_unresolved");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.appendFileSync(path.join(dir, "audit.jsonl"), `${JSON.stringify(safe)}\n`, { mode: 0o600 });
  return safe;
}

export function readDeliveryAudit(stateRoot, decisionId) {
  const file = path.join(decisionId ? decisionDir(stateRoot, decisionId) : path.join(deliveriesRoot(stateRoot), "_unresolved"), "audit.jsonl");
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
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

/** Per-decision exclusive lock (restart-safe: a dead or stale holder is reclaimed). */
export async function withDecisionLock(stateRoot, decisionId, fn, { now = () => new Date() } = {}) {
  const dir = decisionDir(stateRoot, decisionId);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, "lock");
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let fd;
    try {
      fd = fs.openSync(file, "wx", 0o600);
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      const holder = readJson(file);
      const age = now().getTime() - Date.parse(holder?.createdAt ?? 0);
      if (holder && pidAlive(holder.pid) && age < LOCK_STALE_MS) return { locked: true };
      fs.rmSync(file, { force: true });
      continue;
    }
    try {
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, createdAt: now().toISOString() }));
    } finally {
      fs.closeSync(fd);
    }
    try {
      return { locked: false, value: await fn() };
    } finally {
      fs.rmSync(file, { force: true });
    }
  }
  return { locked: true };
}

export function resolveDeliveryToken(stateRoot, token) {
  if (typeof token !== "string" || !/^[A-Za-z0-9_-]{6,160}$/.test(token)) return { ok: false, reasonCode: "unknown-delivery" };
  const index = readJson(tokenIndexPath(stateRoot, sha256(token)));
  if (!index || typeof index.decisionId !== "string") return { ok: false, reasonCode: "unknown-delivery" };
  const record = readDeliveryRecord(stateRoot, index.decisionId);
  const attempt = record?.attempts?.find((entry) => entry.attempt === index.attempt && entry.deliveryId === index.deliveryId);
  const actionEntry = attempt?.actions?.find((entry) => entry.deliveryTokenDigest === sha256(token));
  if (!record || !attempt || !actionEntry) return { ok: false, reasonCode: "unknown-delivery", decisionId: index.decisionId };
  return { ok: true, decisionId: index.decisionId, record, attempt, actionEntry };
}

function canonicalSetKey(entries) {
  return entries.map((entry) => `${entry.action}:${entry.canonicalTokenDigest}`).sort().join("|");
}

const SUMMARY_MAX = 900;
const TITLE_MAX = 200;

function boundedText(value, max) {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.length > max ? `${trimmed.slice(0, max - 1)}…` : trimmed;
}

function buildCard({ record, members, tokens, answerAllowedUsers }) {
  const first = members[0];
  const decisionType = DECISION_TYPE_BY_EVENT[first.notificationEventType];
  const actions = members.map((member) => DISCORD_ACTIONS[member.allowedActions[0]]);
  const envelope = createDecisionEnvelope({
    decisionType,
    repoKey: record.repoKey,
    repository: record.repository,
    decisionId: record.decisionId,
    issueNumber: record.issueNumber,
    pullRequestNumber: record.pullRequestNumber ?? undefined,
    actions,
    approvalContextDigest: record.fingerprint.approvalContextDigest ?? undefined,
    expectedHeadSha: record.fingerprint.expectedHeadSha ?? undefined,
    title: boundedText(first.decisionContext?.title, TITLE_MAX),
    summary: boundedText(first.decisionContext?.summary, SUMMARY_MAX),
  });
  const issueUrl = Number.isInteger(record.issueNumber) ? `https://github.com/${record.repository}/issues/${record.issueNumber}` : undefined;
  const prUrl = Number.isInteger(record.pullRequestNumber) ? `https://github.com/${record.repository}/pull/${record.pullRequestNumber}` : undefined;
  const presentationContext = {
    eventType: first.notificationEventType ?? null,
    reasonCode: typeof first.failureReasonCode === "string" ? first.failureReasonCode : null,
  };
  return buildDiscordDecisionCard({ envelope, tokens, shadow: false, issueUrl, prUrl, answerAllowedUsers, presentationContext });
}

function newRecord(decisionId, first) {
  return {
    schemaVersion: 1,
    decisionId,
    repoKey: first.repoKey,
    repository: `${first.repositoryOwner}/${first.repositoryName}`,
    issueNumber: first.issueNumber,
    pullRequestNumber: Number.isInteger(first.pullRequestNumber) ? first.pullRequestNumber : null,
    notificationEventType: first.notificationEventType,
    notificationDeliveryKey: first.notificationDeliveryKey ?? null,
    fingerprint: fingerprintForInteraction(first),
    channelId: null,
    activeAttempt: null,
    attempts: [],
  };
}

async function ensureDecisionDelivery({ stateRoot, decisionId, registry, componentTtlMs, redeliverMarginMs, now, send, dryRun, answerAllowedUsers }) {
  const at = now();
  // Re-read under the decision lock: another process may have consumed / deferred it since the scan.
  const decision = actionableCanonicalDecisions(stateRoot).find((entry) => entry.decisionId === decisionId);
  if (!decision) return { decisionId, result: "not-actionable" };
  const first = decision.members[0];
  let record = readDeliveryRecord(stateRoot, decision.decisionId) ?? newRecord(decision.decisionId, first);
  if (!sameFingerprint(record.fingerprint, fingerprintForInteraction(first))) {
    return { decisionId: decision.decisionId, result: "blocked", reasonCode: "fingerprint-mismatch" };
  }
  const audit = (event) => appendDeliveryAudit(stateRoot, decision.decisionId, { at: at.toISOString(), repoKey: record.repoKey, ...event });

  // Orphaned sends (crash between send and activation) are never actionable.
  let changed = false;
  for (const attempt of record.attempts) {
    if (attempt.state === "sending") {
      attempt.state = "abandoned";
      attempt.closedAt = at.toISOString();
      changed = true;
    }
  }
  let active = activeAttempt(record);
  if (active && Date.parse(active.expiresAt) <= at.getTime()) {
    active.state = "expired";
    active.closedAt = at.toISOString();
    record.activeAttempt = null;
    changed = true;
    if (!dryRun) audit({ event: "delivery-expired", channelId: active.channelId, messageId: active.messageId, deliveryAttempt: active.attempt });
    active = null;
  }
  if (changed && !dryRun) writeDeliveryRecord(stateRoot, record);

  const route = resolveDiscordChannel({ registry, repoKey: record.repoKey });
  if (!route.ok || route.repository !== record.repository) {
    return { decisionId: decision.decisionId, result: "blocked", reasonCode: route.ok ? "route-repository-mismatch" : route.reasonCode };
  }
  const desired = decision.members.map((member) => ({
    action: member.allowedActions[0],
    canonicalTokenDigest: member.tokenDigest,
    canonicalInteractionId: member.interactionId,
  }));
  let reason = null;
  if (!active) reason = record.attempts.length === 0 ? "initial" : "no-active-delivery";
  else if (active.channelId !== route.channelId) reason = "route-changed";
  else if (canonicalSetKey(active.actions) !== canonicalSetKey(desired)) reason = "canonical-changed";
  else if (Date.parse(active.expiresAt) - redeliverMarginMs <= at.getTime()) reason = "component-expiring";
  if (!reason) return { decisionId: decision.decisionId, result: "active", deliveryAttempt: active.attempt };
  if (dryRun) return { decisionId: decision.decisionId, result: "would-deliver", reasonCode: reason };

  const attemptNumber = record.attempts.reduce((max, entry) => Math.max(max, entry.attempt), 0) + 1;
  const deliveryId = crypto.randomBytes(12).toString("hex");
  const tokens = {};
  const actions = desired.map((entry) => {
    const token = crypto.randomBytes(24).toString("base64url");
    tokens[DISCORD_ACTIONS[entry.action]] = token;
    return { ...entry, deliveryTokenDigest: sha256(token) };
  });
  const attempt = {
    attempt: attemptNumber,
    deliveryId,
    state: "sending",
    channelId: route.channelId,
    messageId: null,
    createdAt: at.toISOString(),
    expiresAt: new Date(at.getTime() + componentTtlMs).toISOString(),
    actions,
  };
  for (const entry of actions) {
    atomicJson(tokenIndexPath(stateRoot, entry.deliveryTokenDigest), { decisionId: record.decisionId, attempt: attemptNumber, deliveryId });
  }
  record = { ...record, attempts: [...record.attempts, attempt] };
  writeDeliveryRecord(stateRoot, record);

  const card = buildCard({ record, members: decision.members, tokens, answerAllowedUsers });
  let sent;
  try {
    sent = await send({ channelId: route.channelId, card });
  } catch {
    sent = { ok: false };
  }
  const saved = readDeliveryRecord(stateRoot, record.decisionId) ?? record;
  const current = saved.attempts.find((entry) => entry.attempt === attemptNumber);
  if (!sent?.ok) {
    current.state = "failed";
    current.closedAt = now().toISOString();
    writeDeliveryRecord(stateRoot, saved);
    audit({ event: "delivery-failed", channelId: route.channelId, deliveryAttempt: attemptNumber, reasonCode: "discord-send-failed" });
    return { decisionId: record.decisionId, result: "failed", reasonCode: "discord-send-failed", deliveryAttempt: attemptNumber };
  }
  const previous = activeAttempt(saved);
  if (previous) {
    previous.state = "superseded";
    previous.closedAt = now().toISOString();
    previous.supersededByAttempt = attemptNumber;
  }
  current.state = "active";
  current.messageId = sent.messageId ?? null;
  saved.activeAttempt = attemptNumber;
  saved.channelId = route.channelId;
  writeDeliveryRecord(stateRoot, saved);
  audit({
    event: attemptNumber === 1 ? "delivered" : "redelivered",
    channelId: route.channelId,
    messageId: current.messageId,
    deliveryAttempt: attemptNumber,
    reasonCode: reason,
  });
  return { decisionId: record.decisionId, result: attemptNumber === 1 ? "delivered" : "redelivered", reasonCode: reason, deliveryAttempt: attemptNumber, messageId: current.messageId };
}

function closeResolvedDeliveries({ stateRoot, actionableIds, now, dryRun }) {
  const root = deliveriesRoot(stateRoot);
  if (!fs.existsSync(root)) return [];
  const closed = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^hd_[a-f0-9]{40}$/.test(entry.name) || actionableIds.has(entry.name)) continue;
    const record = readDeliveryRecord(stateRoot, entry.name);
    const active = activeAttempt(record);
    if (!active) continue;
    closed.push(entry.name);
    if (dryRun) continue;
    active.state = "resolved";
    active.closedAt = now().toISOString();
    active.resolution = "decision-not-pending";
    writeDeliveryRecord(stateRoot, record);
    appendDeliveryAudit(stateRoot, entry.name, {
      at: now().toISOString(),
      event: "delivery-closed",
      repoKey: record.repoKey,
      channelId: active.channelId,
      messageId: active.messageId,
      deliveryAttempt: active.attempt,
      reasonCode: "decision-not-pending",
    });
  }
  return closed;
}

/**
 * Ensure exactly one actionable Discord delivery per actionable canonical decision.
 * Idempotent and restart-safe: re-running with a live, unexpired delivery is a no-op.
 */
export async function reconcileDiscordDeliveries(options) {
  const now = options.now ?? (() => new Date());
  if (!transportMayConsume(options.authority, "discord")) {
    return { result: "not-authoritative", authorityTransport: options.authority?.authorityTransport ?? null, deliveries: [], closed: [] };
  }
  const redeliverMarginMs = options.redeliverMarginMs ?? DEFAULT_REDELIVER_MARGIN_MS;
  const componentTtlMs = options.componentTtlMs;
  if (!Number.isInteger(componentTtlMs) || componentTtlMs <= redeliverMarginMs) throw new Error("componentTtlMs must exceed the redelivery margin");
  const decisions = actionableCanonicalDecisions(options.stateRoot).filter(
    (decision) => !options.decisionId || decision.decisionId === options.decisionId,
  );
  const deliveries = [];
  for (const decision of decisions) {
    const locked = await withDecisionLock(options.stateRoot, decision.decisionId, () => ensureDecisionDelivery({
      stateRoot: options.stateRoot,
      decisionId: decision.decisionId,
      registry: options.registry,
      componentTtlMs,
      redeliverMarginMs,
      now,
      send: options.send,
      dryRun: Boolean(options.dryRun),
      answerAllowedUsers: options.authority?.discord?.allowedUserIds ?? [],
    }), { now });
    deliveries.push(locked.locked ? { decisionId: decision.decisionId, result: "locked" } : locked.value);
  }
  const closed = options.decisionId
    ? []
    : closeResolvedDeliveries({ stateRoot: options.stateRoot, actionableIds: new Set(decisions.map((d) => d.decisionId)), now, dryRun: Boolean(options.dryRun) });
  return { result: "reconciled", deliveries, closed };
}

/** The attempt's component group was consumed by a click that did not resolve the decision. */
export function markDeliveryAttemptSpent(stateRoot, decisionId, attemptNumber, now = new Date()) {
  const record = readDeliveryRecord(stateRoot, decisionId);
  const attempt = record?.attempts?.find((entry) => entry.attempt === attemptNumber);
  if (!attempt || attempt.state !== "active") return false;
  attempt.state = "spent";
  attempt.closedAt = now.toISOString();
  record.activeAttempt = null;
  writeDeliveryRecord(stateRoot, record);
  return true;
}

/** Mark the attempt resolved after its decision left the pending state (consumed / deferred / rejected). */
export function resolveDeliveryAttempt(stateRoot, decisionId, attemptNumber, resolution, now = new Date()) {
  const record = readDeliveryRecord(stateRoot, decisionId);
  const attempt = record?.attempts?.find((entry) => entry.attempt === attemptNumber);
  if (!attempt || attempt.state !== "active") return false;
  attempt.state = "resolved";
  attempt.closedAt = now.toISOString();
  attempt.resolution = resolution;
  writeDeliveryRecord(stateRoot, record);
  return true;
}
