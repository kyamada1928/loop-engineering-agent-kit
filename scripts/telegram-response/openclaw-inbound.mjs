import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { validateInboundTelegramResponse } from "./input.mjs";
import { processTelegramResponse } from "./bridge.mjs";
import { processAnswerModeMessage, processTelegramActionCallback } from "../telegram-actions/bridge.mjs";
import { deliverTelegramNotification } from "../telegram-notify/delivery.mjs";
import { sendTelegramViaOpenClaw } from "../telegram-notify/transport.mjs";
import { authorityForRuntimeConfig, readHumanDecisionAuthority, transportMayConsume } from "../human-decision-transport/authority-config.mjs";
import {
  ideaFoundryIngressConfig,
  parseIdeaFoundryIngressStdout,
  processIdeaFoundryDecisionCallback,
} from "../human-decision-transport/idea-foundry-ingress.mjs";

const TELEGRAM_NOT_AUTHORITATIVE_ACK = "NOT_AUTHORITATIVE — Telegram is not the Human Authority; decision not consumed";

function telegramNotAuthoritative(authority) {
  const reasonCode = authority?.ok ? "telegram-not-authoritative" : authority?.reasonCode ?? "human-decision-config-invalid";
  return {
    handled: true,
    reasonCode,
    ack: TELEGRAM_NOT_AUTHORITATIVE_ACK,
    result: { result: "not-authoritative", reasonCode, mutated: false, consume: false },
  };
}

function firstString(...values) {
  for (const value of values) {
    if (typeof value === "string" && value.length > 0) return value;
    if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return String(value);
  }
  return null;
}

function isObject(value) {
  return value && typeof value === "object" && !Array.isArray(value);
}

function hasAttachmentMetadata(metadata) {
  if (!isObject(metadata)) return false;
  return ["attachment", "attachments", "photo", "file", "audio", "media", "sticker", "document"].some(
    (key) => metadata[key] !== undefined,
  );
}

function openClawReplyContextFromContent(content) {
  const match = /\n{2,}\[Replying to [^\]\n]* id:([^\]\s]+)[^\]\n]*\]\n[\s\S]*?\n\[\/Replying\]\s*$/u.exec(content);
  if (!match) return { replyToMessageId: null, text: content };
  return {
    replyToMessageId: match[1],
    text: content.slice(0, match.index).trimEnd(),
  };
}

function diagnosticsDir(stateRoot) {
  const dir = path.join(stateRoot, "notifications", "responses", "_diagnostics");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

function readDiagnostics(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return { schemaVersion: 1, counters: {}, lastReasonCode: null, lastUpdatedAt: null };
  }
}

export function recordInboundDiagnostic({ stateRoot, counter, reasonCode }) {
  if (typeof counter !== "string" || !/^[a-z][a-zA-Z0-9]*$/.test(counter)) return;
  const file = path.join(diagnosticsDir(stateRoot), "telegram-inbound.json");
  const current = readDiagnostics(file);
  const next = {
    schemaVersion: 1,
    counters: {
      ...(current.counters ?? {}),
      [counter]: Number(current.counters?.[counter] ?? 0) + 1,
    },
    lastReasonCode: reasonCode ?? current.lastReasonCode ?? null,
    lastUpdatedAt: new Date().toISOString(),
  };
  const temp = path.join(path.dirname(file), `telegram-inbound.json.${process.pid}.${Date.now()}.tmp`);
  fs.writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temp, file);
}

export function safeTelegramInboundFromOpenClaw(event, ctx) {
  return telegramInboundFromOpenClaw(event, ctx).inbound;
}

function telegramInboundFromOpenClaw(event, ctx) {
  if (!ctx || ctx.channelId !== "telegram") return { inbound: null, reasonCode: "non-telegram" };
  if (!event || typeof event.content !== "string") return { inbound: null, reasonCode: "text-missing" };
  const metadata = isObject(event.metadata) ? event.metadata : {};
  if (hasAttachmentMetadata(metadata)) return { inbound: null, reasonCode: "attachment-unsupported" };
  const replyToMessageId = firstString(
    event.replyToId,
    event.replyToMessageId,
    ctx.replyToId,
    metadata.replyToId,
    metadata.replyToMessageId,
    metadata.reply_to_message_id,
    metadata.ReplyToId,
    metadata.replyContext?.id,
    metadata.replyTo?.messageId,
    metadata.replyTo?.id,
    metadata.reply_to?.message_id,
    metadata.reply?.messageId,
    metadata.reply?.id,
  );
  const openClawReplyContext = openClawReplyContextFromContent(event.content);
  const resolvedReplyToMessageId = replyToMessageId ?? openClawReplyContext.replyToMessageId;
  if (!resolvedReplyToMessageId) return { inbound: null, reasonCode: "reply-missing" };
  const messageId = firstString(metadata.messageId, metadata.message_id, event.messageId);
  const senderId = firstString(event.from, metadata.senderId, metadata.sender?.id);
  try {
    const inbound = validateInboundTelegramResponse({
      messageId,
      replyToMessageId: resolvedReplyToMessageId,
      text: openClawReplyContext.text,
      fromBot: false,
    });
    return { inbound: { ...inbound, messageId, senderId }, reasonCode: "reply-observed" };
  } catch {
    return { inbound: null, reasonCode: "text-invalid" };
  }
}

export function normalizeTelegramSenderId(value) {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const raw = String(value).trim();
  const match = /^(?:telegram:|tg:)?([1-9]\d*)$/.exec(raw);
  return match?.[1] ?? null;
}

export function allowedTelegramSenderIds(config) {
  const values = [];
  const telegram = config?.channels?.telegram;
  if (Array.isArray(telegram?.allowFrom)) values.push(...telegram.allowFrom);
  if (Array.isArray(telegram?.groupAllowFrom)) values.push(...telegram.groupAllowFrom);
  if (Array.isArray(config?.commands?.ownerAllowFrom)) values.push(...config.commands.ownerAllowFrom);
  return new Set(values.map(normalizeTelegramSenderId).filter(Boolean));
}

export function isAllowedTelegramSender({ senderId, config }) {
  const normalized = normalizeTelegramSenderId(senderId);
  if (!normalized) return false;
  const allowed = allowedTelegramSenderIds(config);
  return allowed.has(normalized);
}

export function readRuntimeConfig(configPath) {
  if (typeof configPath !== "string" || !path.isAbsolute(configPath)) throw new Error("Runtime config path must be absolute");
  const stat = fs.statSync(configPath);
  if (!stat.isFile()) throw new Error("Runtime config path must be a file");
  if ((stat.mode & 0o777) !== 0o600 || stat.uid !== process.getuid()) throw new Error("Runtime config must be owner-only");
  const parsed = JSON.parse(fs.readFileSync(configPath, "utf8"));
  if (parsed.schemaVersion !== 1) throw new Error("Runtime config schemaVersion must be 1");
  if (typeof parsed.stateRoot !== "string" || !path.isAbsolute(parsed.stateRoot)) throw new Error("Runtime config stateRoot is invalid");
  return parsed;
}

export async function handleOpenClawTelegramMessageReceived({ event, ctx, openclawConfig, runtimeConfigPath, writeback = processTelegramResponse }) {
  let runtimeConfig = null;
  try {
    runtimeConfig = readRuntimeConfig(runtimeConfigPath);
  } catch {
    return { handled: false, reasonCode: "runtime-config-invalid" };
  }
  recordInboundDiagnostic({ stateRoot: runtimeConfig.stateRoot, counter: "gatewayMessageObserved", reasonCode: "observed" });
  if (ctx?.channelId === "telegram") {
    recordInboundDiagnostic({ stateRoot: runtimeConfig.stateRoot, counter: "telegramMessageObserved", reasonCode: "telegram-observed" });
  }
  const { inbound, reasonCode: inboundReasonCode } = telegramInboundFromOpenClaw(event, ctx);
  if (!inbound) {
    recordInboundDiagnostic({ stateRoot: runtimeConfig.stateRoot, counter: "inboundIgnored", reasonCode: inboundReasonCode });
    return { handled: false, reasonCode: inboundReasonCode };
  }
  recordInboundDiagnostic({ stateRoot: runtimeConfig.stateRoot, counter: "replyObserved", reasonCode: "reply-observed" });
  if (!isAllowedTelegramSender({ senderId: inbound.senderId, config: openclawConfig })) {
    recordInboundDiagnostic({ stateRoot: runtimeConfig.stateRoot, counter: "senderRejected", reasonCode: "sender-not-allowed" });
    return { handled: false, reasonCode: "sender-not-allowed" };
  }
  recordInboundDiagnostic({ stateRoot: runtimeConfig.stateRoot, counter: "senderAccepted", reasonCode: "sender-accepted" });
  const emergencyText = typeof inbound.text === "string" ? inbound.text.trim() : "";
  if ((emergencyText === "承認" || emergencyText === "却下") && (openclawConfig?.integrations?.ideaFoundryM8 || openclawConfig?.ideaFoundryM8)) {
    const authority = authorityForRuntimeConfig(runtimeConfig);
    if (!transportMayConsume(authority, "telegram")) return telegramNotAuthoritative(authority);
    const emergency = processM8TextReply({
      text: emergencyText,
      replyToMessageId: inbound.replyToMessageId,
      senderId: inbound.senderId,
      config: openclawConfig,
    });
    if (emergency.handled) {
      recordInboundDiagnostic({ stateRoot: runtimeConfig.stateRoot, counter: "bridgeInvoked", reasonCode: emergency.reasonCode });
      return { handled: true, reasonCode: emergency.reasonCode, result: emergency, ack: emergency.ack };
    }
  }
  recordInboundDiagnostic({ stateRoot: runtimeConfig.stateRoot, counter: "bridgeInvoked", reasonCode: "bridge-invoked" });
  const result = await writeback({
    stateRoot: runtimeConfig.stateRoot,
    inbound: {
      replyToMessageId: inbound.replyToMessageId,
      text: inbound.text,
      fromBot: false,
    },
  });
  if (result.result === "rejected") {
    recordInboundDiagnostic({ stateRoot: runtimeConfig.stateRoot, counter: "bridgeRejected", reasonCode: result.reasonCode ?? "bridge-rejected" });
  }
  if (result.result === "written" || result.result === "reconciled" || result.result === "already-consumed") {
    recordInboundDiagnostic({ stateRoot: runtimeConfig.stateRoot, counter: "writebackSucceeded", reasonCode: result.result });
  }
  return {
    handled: result.result === "written" || result.result === "reconciled" || result.result === "already-consumed",
    reasonCode: result.reasonCode ?? result.result,
    result,
  };
}

export function extractOpenClawCallbackData(event) {
  const metadata = isObject(event?.metadata) ? event.metadata : {};
  const message = event?.message && typeof event.message === "object" ? event.message : {};
  const candidates = [
    event?.callbackData,
    event?.data,
    metadata.callbackData,
    metadata.callback_data,
    metadata.data,
    message.callbackData,
    message.data,
    event?.content,
    event?.body,
    message.content,
    message.body,
  ];
  for (const value of candidates) {
    const raw = firstString(value);
    if (!raw) continue;
    const match = /^callback_data:\s*((?:ak|m8|pv1):[^\s]+)\s*$/u.exec(raw);
    if (match) return match[1];
    if (raw.startsWith("ak:") || raw.startsWith("m8:") || raw.startsWith("pv1:")) return raw;
  }
  return null;
}

function callbackDataFromOpenClaw(event) {
  return extractOpenClawCallbackData(event);
}

export function telegramCallbackAckText(payload) {
  const nested = payload?.result && typeof payload.result === "object" ? payload.result : payload;
  const stdout = parseIdeaFoundryIngressStdout(nested?.stdout ?? payload?.stdout);
  if (typeof stdout.ack === "string" && stdout.ack) return stdout.ack;
  const code = firstString(nested?.reasonCode, payload?.reasonCode, nested?.result, payload?.result);
  const appendStatus = stdout.append_status;
  if (code === "answer-session-created" || code === "stop-requested" || code === "declined" || code === "reanalyzed" || code === "blocked-stopped") {
    return null;
  }
  if (code === "telegram-not-authoritative" || nested?.result === "not-authoritative") return TELEGRAM_NOT_AUTHORITATIVE_ACK;
  if (appendStatus === "replayed" || code === "already-consumed" || code === "already-completed") return "Already processed";
  if (code === "deferred") return "Deferred — parked for maintenance";
  if (code === "already-deferred") return "Already deferred";
  if (code === "approved") return "Write approved";
  if (code === "merge-attempting") return "Merge approved — merging";
  if (
    code === "merge-blocked" ||
    code === "merge-conflict" ||
    code === "merge-failed" ||
    code === "pr-not-mergeable" ||
    code === "required-checks-not-passing" ||
    code === "merge-not-confirmed"
  ) {
    return "Merge blocked by conflict — repairing";
  }
  if (code === "head-sha-changed" || code === "merge-approval-invalidated") return "Updated PR requires approval";
  if (code === "already-merged") return "Already merged";
  if (code === "merged") return "Merge approved";
  if (code === "pv1-issue-decision-written") return "Ready approved";
  if (code === "m8-decision-written") return "Approved";
  if (code === "conflicting-decision") return "Conflicting decision already recorded";
  if (code === "stale-action" || code === "failed-execution-mismatch" || code === "recovery-reason-not-allowed") {
    return "This recovery request is no longer valid";
  }
  return "This request is no longer active";
}

function processM8Callback({ data, senderId, messageId, event, config }) {
  return processIdeaFoundryDecisionCallback({
    data,
    transport: "telegram",
    delivery: { messageId, senderId },
    observedAt: firstString(event?.timestamp, event?.metadata?.timestamp, event?.metadata?.observedAt, event?.metadata?.observed_at),
    config,
  });
}

function processM8TextReply({ text, replyToMessageId, senderId, config }) {
  const ingress = ideaFoundryIngressConfig(config);
  if (!fs.existsSync(ingress.script)) return { handled: false, reasonCode: "m8-ingress-missing" };
  const argv = [
    ingress.script,
    "--text-reply",
    "--text",
    text,
    "--reply-to-message-id",
    String(replyToMessageId),
    "--pending-context",
    ingress.pendingContext,
    "--decision-log",
    ingress.decisionLog,
    "--output",
    ingress.output,
    "--state-dir",
    ingress.stateDir,
  ];
  if (senderId) argv.push("--telegram-sender-id", senderId);
  const result = spawnSync("python3", argv, { cwd: ingress.repoRoot, encoding: "utf8", timeout: 30_000 });
  const parsed = parseIdeaFoundryIngressStdout(result.stdout ?? "");
  if (result.status !== 0) {
    const reason = parsed.reason_code ?? "m8-ingress-failed";
    if (reason === "message-mismatch" || reason === "reply-missing") return { handled: false, reasonCode: reason };
    return { handled: true, reasonCode: reason, ack: parsed.ack ?? "This request is no longer active", result: parsed };
  }
  return { handled: true, reasonCode: parsed.append_status === "replayed" ? "already-processed" : "m8-decision-written", ack: parsed.ack ?? "Approved", result: parsed };
}

function callbackActionFromOpenClaw(event) {
  const metadata = isObject(event?.metadata) ? event.metadata : {};
  const text = firstString(event?.buttonText, metadata.buttonText, metadata.text);
  if (text === "承認して実行") return "approve";
  if (text === "今回は見送る") return "decline";
  if (text === "補足を送る") return "answer";
  if (text === "再分析") return "reanalyze";
  if (text === "停止要求" || text === "停止") return "stop";
  if (text === "キャンセル") return "cancel";
  return firstString(event?.action, metadata.action);
}

export async function handleOpenClawTelegramCallback({ event, ctx, openclawConfig, runtimeConfigPath, actionHandler = processTelegramActionCallback }) {
  if (ctx?.channelId !== "telegram") return { handled: false, reasonCode: "non-telegram" };
  const data = callbackDataFromOpenClaw(event);
  if (typeof data !== "string" || (!data.startsWith("ak:") && !data.startsWith("m8:") && !data.startsWith("pv1:"))) return { handled: false, reasonCode: "not-agent-kit-callback" };
  // Authority is resolved before any ledger or ingress access so Telegram can never be a second authority.
  const authority = readHumanDecisionAuthority(runtimeConfigPath, readRuntimeConfig);
  if (!transportMayConsume(authority, "telegram")) return telegramNotAuthoritative(authority);
  const senderId = firstString(event?.from, event?.senderId, event?.metadata?.senderId, ctx?.senderId);
  if (!isAllowedTelegramSender({ senderId, config: openclawConfig })) return { handled: true, reasonCode: "sender-not-allowed" };
  // idea-foundry product/issue-ready callbacks do not use kit stateRoot.
  if (data.startsWith("m8:") || data.startsWith("pv1:")) {
    const result = processM8Callback({
      data,
      senderId,
      messageId: firstString(event?.messageId, event?.metadata?.messageId, event?.metadata?.message_id),
      event,
      config: openclawConfig,
    });
    return { handled: true, reasonCode: result.reasonCode ?? result.result, result };
  }
  let runtimeConfig = null;
  try {
    runtimeConfig = readRuntimeConfig(runtimeConfigPath);
  } catch {
    return { handled: true, reasonCode: "runtime-config-invalid" };
  }
  const result = await actionHandler({
    stateRoot: runtimeConfig.stateRoot,
    callback: { data, action: callbackActionFromOpenClaw(event), senderId },
    trustedSenderIds: [...allowedTelegramSenderIds(openclawConfig)],
    deliver: async (payload) =>
      deliverTelegramNotification({
        stateRoot: runtimeConfig.stateRoot,
        event: payload.event,
        resend: Boolean(payload.resend),
        send: (message, sendOptions = {}) => sendTelegramViaOpenClaw(message, { ...sendOptions }),
      }),
  });
  return { handled: true, reasonCode: result.reasonCode ?? result.result, result };
}

export async function handleOpenClawTelegramPlainText({ event, ctx, openclawConfig, runtimeConfigPath, answerHandler = processAnswerModeMessage }) {
  let runtimeConfig = null;
  try {
    runtimeConfig = readRuntimeConfig(runtimeConfigPath);
  } catch {
    return { handled: false, reasonCode: "runtime-config-invalid" };
  }
  if (ctx?.channelId !== "telegram" || typeof event?.content !== "string") return { handled: false, reasonCode: "non-telegram" };
  if (!transportMayConsume(authorityForRuntimeConfig(runtimeConfig), "telegram")) return { handled: false, reasonCode: "telegram-not-authoritative" };
  const metadata = isObject(event.metadata) ? event.metadata : {};
  if (hasAttachmentMetadata(metadata)) return { handled: false, reasonCode: "attachment-unsupported" };
  const senderId = firstString(event.from, event.senderId, metadata.senderId, metadata.sender?.id, ctx.senderId);
  if (!isAllowedTelegramSender({ senderId, config: openclawConfig })) return { handled: false, reasonCode: "sender-not-allowed" };
  return answerHandler({
    stateRoot: runtimeConfig.stateRoot,
    inbound: { senderId, text: event.content, fromBot: false },
    trustedSenderIds: [...allowedTelegramSenderIds(openclawConfig)],
  });
}
