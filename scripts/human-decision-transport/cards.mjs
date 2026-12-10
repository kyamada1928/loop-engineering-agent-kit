/**
 * Discord / transport-neutral Human Decision card presentation.
 * Uses OpenClaw shared presentation button blocks (same shape as Telegram).
 * Human-facing text comes from the ja-JP Discord presenter; the English text below is the safe
 * canonical fallback when Japanese rendering fails.
 */

import { actionsForDecisionType } from "./contract.mjs";
import { actionLabel, renderDecisionCard } from "./discord-presenter.mjs";

const ACTION_LABELS = Object.freeze({
  APPROVE: { label: "✅ 承認", style: "success" },
  REJECT: { label: "❌ 却下", style: "danger" },
  DECLINE: { label: "❌ 却下", style: "secondary" },
  DEFER: { label: "⏸ 保留", style: "secondary" },
  REANALYZE: { label: "再分析", style: "primary" },
  STOP: { label: "停止", style: "danger" },
  ANSWER: { label: "補足を送る", style: "primary" },
  MERGE: { label: "✅ マージ承認", style: "success" },
  ACKNOWLEDGE: { label: "🧪 ACKNOWLEDGE (TEST ONLY)", style: "primary" },
});

function buttonLabel(action, decisionType) {
  try {
    return actionLabel(action, { decisionType });
  } catch {
    return ACTION_LABELS[action].label;
  }
}

export const CUTOVER_SMOKE_BANNER = "🧪 CUTOVER SMOKE / TEST ONLY — acknowledging records only the acknowledgement: no approval, no GitHub change, no Codex";

function wireValue(token, action) {
  if (typeof token !== "string" || !/^[A-Za-z0-9_-]{6,160}$/.test(token)) {
    throw new Error("Invalid Discord action card token");
  }
  // Prefer ak: opaque tokens for kit gates; decision-scoped values for IF-style gates.
  if (action === "APPROVE" || action === "REJECT" || action === "DECLINE" || action === "DEFER"
    || action === "REANALYZE" || action === "STOP" || action === "ANSWER" || action === "MERGE" || action === "ACKNOWLEDGE") {
    return `ak:${token}`;
  }
  return `ak:${token}`;
}

function linesForEnvelope(envelope, { shadow = false } = {}) {
  const subject = envelope.subject ?? {};
  const lines = [];
  if (shadow) lines.push("⚠️ SHADOW / NON-AUTHORITATIVE — Discord delivery only; Telegram remains Human Authority");
  if (envelope.decisionType === "cutover-smoke") lines.push(CUTOVER_SMOKE_BANNER);
  lines.push(`Repository: ${envelope.repository}`);
  lines.push(`Decision: ${envelope.decisionType}`);
  if (envelope.decisionId) lines.push(`Decision ID: ${envelope.decisionId}`);
  if (Number.isInteger(subject.issueNumber)) lines.push(`Issue: #${subject.issueNumber}`);
  if (Number.isInteger(subject.pullRequestNumber)) lines.push(`PR: #${subject.pullRequestNumber}`);
  if (subject.title) lines.push(`Title: ${subject.title}`);
  if (subject.summary) lines.push(`Summary: ${subject.summary}`);
  const fp = envelope.fingerprint ?? {};
  if (fp.expectedHeadSha) lines.push(`HEAD: ${fp.expectedHeadSha}`);
  if (fp.analysisId) lines.push(`Analysis: ${fp.analysisId}`);
  if (fp.approvalContextDigest) lines.push(`Digest: ${String(fp.approvalContextDigest).slice(0, 16)}…`);
  if (envelope.question) lines.push("", envelope.question);
  else if (envelope.audience === "decision") lines.push("", "Human decision required.");
  return lines.join("\n");
}

export const DISCORD_ANSWER_MAX_LENGTH = 4000;
export const DISCORD_ANSWER_FIELD = "answer";

function answerModalSpec({ token, allowedUsers, decisionType }) {
  return {
    title: "補足を送る (ANSWER)",
    callbackData: wireValue(token, "ANSWER"),
    triggerLabel: buttonLabel("ANSWER", decisionType),
    triggerStyle: ACTION_LABELS.ANSWER.style,
    ...(Array.isArray(allowedUsers) && allowedUsers.length > 0 ? { allowedUsers: [...allowedUsers] } : {}),
    fields: [
      {
        type: "text",
        name: DISCORD_ANSWER_FIELD,
        label: "Issue への補足",
        required: true,
        style: "paragraph",
        minLength: 1,
        maxLength: DISCORD_ANSWER_MAX_LENGTH,
      },
    ],
  };
}

/**
 * Build OpenClaw presentation + message text for a canonical decision envelope.
 * @param {object} options
 * @param {object} options.envelope
 * @param {Record<string,string>|string} options.tokens map canonical action → opaque token
 * @param {boolean} [options.shadow]
 * @param {string} [options.issueUrl]
 * @param {string} [options.prUrl]
 * @param {string[]} [options.answerAllowedUsers] Discord user ids allowed to open the ANSWER form
 * @param {{ eventType?: string, reasonCode?: string }} [options.presentationContext] display-only facts
 * @param {string} [options.locale] Discord presentation locale (default ja-JP)
 */
export function buildDiscordDecisionCard(options) {
  const envelope = options?.envelope;
  if (!envelope) throw new Error("envelope is required");
  const shadow = Boolean(options.shadow);
  const allowed = new Set(options.actions ?? actionsForDecisionType(envelope.decisionType));
  const actions = (envelope.actions ?? []).filter((action) => allowed.has(action));
  const buttons = [];
  let answerToken = null;
  for (const action of actions) {
    const meta = ACTION_LABELS[action];
    if (!meta) continue;
    const token = typeof options.tokens === "string" ? options.tokens : options.tokens?.[action];
    if (!token) throw new Error(`Missing token for action ${action}`);
    // ANSWER is a bound modal form (free text); shadow cards never offer it.
    if (action === "ANSWER") {
      if (!shadow) answerToken = token;
      continue;
    }
    const label = buttonLabel(action, envelope.decisionType);
    buttons.push({
      label: shadow ? `${label} (shadow)` : label,
      value: wireValue(token, action),
      style: meta.style,
    });
  }
  const links = [];
  if (options.issueUrl) links.push({ label: "GitHub Issue", url: options.issueUrl });
  if (options.prUrl) links.push({ label: "GitHub PR", url: options.prUrl });
  const card = {
    message: renderDecisionCard({
      locale: options.locale,
      envelope,
      shadow,
      context: options.presentationContext ?? {},
      fallback: () => linesForEnvelope(envelope, { shadow }),
    }),
    presentation: { blocks: buttons.length + links.length > 0 ? [{ type: "buttons", buttons: [...buttons, ...links] }] : [] },
    shadow,
    decisionId: envelope.decisionId,
    decisionType: envelope.decisionType,
    repository: envelope.repository,
    repoKey: envelope.repoKey,
  };
  if (answerToken) {
    // OpenClaw component spec: the same buttons plus a modal whose submit carries the ANSWER token.
    // Reusable so opening and cancelling the form does not consume the decision buttons; the kit
    // delivery ledger (one active attempt, token digests) remains the single-use guard.
    card.components = {
      reusable: true,
      blocks: [
        ...(buttons.length > 0 ? [{ type: "actions", buttons: buttons.map(({ label, value, style }) => ({ label, style, callbackData: value })) }] : []),
        ...(links.length > 0 ? [{ type: "actions", buttons: links.map(({ label, url }) => ({ label, style: "link", url })) }] : []),
      ],
      modal: answerModalSpec({ token: answerToken, allowedUsers: options.answerAllowedUsers, decisionType: envelope.decisionType }),
    };
  }
  return card;
}
