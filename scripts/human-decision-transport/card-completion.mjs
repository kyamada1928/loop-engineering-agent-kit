/**
 * Discord Human Decision card completion.
 * After a decision is recorded, the source card is rewritten into a button-less result card so
 * the human sees the outcome in place. Display only: the decision result, the canonical ledger
 * and the exactly-once guards never depend on this edit.
 * `status` stays the canonical English label (logs); `text` is the ja-JP presentation with the
 * English text as fallback.
 */

import {
  DEFAULT_DISCORD_LOCALE,
  ENGLISH_FALLBACK_LOCALE,
  discordContextCallbackData,
  parseIdeaFoundryCallback,
  renderDecisionResultText,
  renderWithFallback,
  resolveDiscordLocale,
} from "./discord-presenter.mjs";

const KIT_RESULT_STATUS = Object.freeze({
  approved: "✅ APPROVED",
  declined: "❌ REJECTED",
  deferred: "⏸ DEFERRED",
  merged: "✅ MERGED",
  "merge-attempting": "✅ MERGE APPROVED — merging",
  "merge-blocked": "⚠️ MERGE BLOCKED — conflict repair in progress",
  reanalyzed: "🔁 REANALYZE REQUESTED",
  "blocked-stopped": "⏹ STOPPED",
  "stop-requested": "⏹ STOP REQUESTED",
  "smoke-acknowledged": "🧪 CUTOVER SMOKE ACKNOWLEDGED (TEST ONLY)",
});

const KIT_RESULT_KEY = Object.freeze({
  approved: "APPROVED",
  declined: "REJECTED",
  deferred: "DEFERRED",
  merged: "MERGED",
  "merge-attempting": "MERGE_ATTEMPTING",
  "merge-blocked": "MERGE_BLOCKED",
  reanalyzed: "REANALYZE_REQUESTED",
  "blocked-stopped": "STOPPED",
  "stop-requested": "STOP_REQUESTED",
  "smoke-acknowledged": "SMOKE_ACKNOWLEDGED",
});

const IDEA_FOUNDRY_ACTION_STATUS = Object.freeze({
  approve: "✅ APPROVED",
  reject: "❌ REJECTED",
  defer: "⏸ DEFERRED",
  ready: "✅ ISSUE READY",
  duplicate: "♻️ DUPLICATE",
});

const IDEA_FOUNDRY_RESULT_KEY = Object.freeze({
  approve: "APPROVED",
  reject: "REJECTED",
  defer: "DEFERRED",
  ready: "ISSUE_READY",
  duplicate: "DUPLICATE",
});

const IDEA_FOUNDRY_KIND_RESULT_KEY = Object.freeze({
  recovery: { approve: "RECOVERY_APPROVED", reject: "RECOVERY_STOPPED" },
  "completion-feedback": { approve: "NEXT_APPROVED" },
});

const ALREADY_PROCESSED_RESULTS = new Set(["already-consumed", "already-completed", "already-deferred", "already-merged"]);
const ALREADY_PROCESSED_STATUS = "✔️ ALREADY PROCESSED";

function subjectLine(subject) {
  if (!subject || typeof subject.repository !== "string") return null;
  const parts = [subject.repository];
  if (Number.isInteger(subject.issueNumber)) parts.push(`Issue #${subject.issueNumber}`);
  if (Number.isInteger(subject.pullRequestNumber)) parts.push(`PR #${subject.pullRequestNumber}`);
  return parts.join(" · ");
}

function ideaFoundryIdentity(context) {
  const parsed = parseIdeaFoundryCallback(discordContextCallbackData(context));
  if (!parsed) return null;
  return { action: parsed.action, label: parsed.namespace === "pv1:issue" ? `Run: ${parsed.id}` : `Decision: ${parsed.id}` };
}

function ideaFoundryResultKey(context) {
  const parsed = parseIdeaFoundryCallback(discordContextCallbackData(context));
  if (!parsed) return "RECORDED";
  return IDEA_FOUNDRY_KIND_RESULT_KEY[parsed.kind]?.[parsed.action] ?? IDEA_FOUNDRY_RESULT_KEY[parsed.action] ?? "RECORDED";
}

function kitResultKey(result) {
  if (result.result === "merge-blocked" && result.reasonCode === "merge-conflict") return "MERGE_BLOCKED_CONFLICT";
  return KIT_RESULT_KEY[result.result];
}

function japaneseIdentity(identity) {
  return typeof identity === "string" ? identity.replace(/^Decision: /, "判断ID: ") : null;
}

/**
 * Result card for an interaction handler outcome, or null when the source card must stay as is
 * (rejections, SHADOW, stale cards, ANSWER and anything that did not settle the decision).
 * @param {object} options
 * @param {object} options.result handleOpenClawDiscordInteractive result
 * @param {object} options.context OpenClaw Discord interactive context
 * @param {() => Date} [options.now]
 * @param {string} [options.locale] default ja-JP
 * @returns {{ status: string, text: string } | null}
 */
export function discordCardCompletion({ result, context, now = () => new Date(), locale = DEFAULT_DISCORD_LOCALE }) {
  if (result?.handled !== true) return null;
  let status = null;
  let resultKey = null;
  let identity = null;
  let reasonCode = null;
  if (result.consumed === true && result.result === "idea-foundry-decision-written") {
    const parsed = ideaFoundryIdentity(context);
    status = IDEA_FOUNDRY_ACTION_STATUS[parsed?.action] ?? "✅ RECORDED";
    resultKey = ideaFoundryResultKey(context);
    identity = parsed?.label ?? null;
  } else if (result.consumed === true && Object.hasOwn(KIT_RESULT_STATUS, result.result)) {
    status = KIT_RESULT_STATUS[result.result];
    resultKey = kitResultKey(result);
    identity = subjectLine(result.subject);
    if (result.result === "merge-blocked" && typeof result.reasonCode === "string") reasonCode = result.reasonCode;
  } else if (ALREADY_PROCESSED_RESULTS.has(result.result)) {
    status = ALREADY_PROCESSED_STATUS;
    resultKey = "ALREADY_PROCESSED";
    identity = subjectLine(result.subject) ?? ideaFoundryIdentity(context)?.label ?? null;
  }
  if (!status) return null;
  const at = now();
  const english = () => {
    const recordedAt = at.toISOString().slice(0, 16).replace("T", " ");
    const lines = [`**${status}**`];
    if (identity) lines.push(identity);
    lines.push(`Discord Human Authority · ${recordedAt} UTC`);
    return lines.join("\n");
  };
  const text = resolveDiscordLocale(locale) === ENGLISH_FALLBACK_LOCALE
    ? english()
    : renderWithFallback(() => renderDecisionResultText({ resultKey, identity: japaneseIdentity(identity), recordedAt: at, reasonCode }), english);
  return { status, text };
}

/**
 * Components for `respond.editMessage`: one Components V2 container holding the result text and
 * no interactive components.
 */
export function discordCompletionComponents(text) {
  const container = { type: 17, components: [{ type: 10, content: text }] };
  // OpenClaw 2026.7 serializes editMessage components via `serialize()` and flags the edit as
  // Components V2 from `isV2`; decision cards are V2 containers, which reject plain `content`.
  return [{ type: 17, isV2: true, serialize: () => structuredClone(container) }];
}
