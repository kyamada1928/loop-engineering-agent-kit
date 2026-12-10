/**
 * Operator-visible lifecycle stop notice (`agent:blocked` / `agent:failed` without a Recovery
 * Decision) for the repository's Discord channel. Informational only: the card carries the
 * GitHub Issue link and never decision buttons, so it cannot become a second Human Decision.
 */

import { loadRegistry } from "../fleet-registry/registry.mjs";
import { renderOperationalNotice } from "./discord-presenter.mjs";
import { sendDiscordCard } from "./discord-transport.mjs";
import { resolveDiscordChannel } from "./routing.mjs";

const STATE_LABEL_JA = Object.freeze({ blocked: "停止中", failed: "失敗" });

const REPOSITORY_STATE_REASONS = new Set([
  "repository-ahead",
  "repository-diverged",
  "repository-dirty",
  "default-branch-mismatch",
]);

/** Stop events that already carry a Discord Recovery Decision are excluded. */
export function isLifecycleStopNotice(event) {
  return ["blocked", "failed"].includes(event?.eventType) && event.humanRecovery !== true;
}

function noticeType(event) {
  return typeof event.reasonCode === "string" && event.reasonCode.startsWith("verification") ? "verification-failed" : "agent-stopped";
}

function nextAction(reasonCode) {
  if (reasonCode === "repository-behind") {
    return "対象リポジトリのローカル main を origin に fast-forward（`git pull --ff-only`）してから、koki-agent-kit の再実行手順で Issue を再開してください。";
  }
  if (REPOSITORY_STATE_REASONS.has(reasonCode)) {
    return "対象リポジトリの状態を確認して原因を解消してから、koki-agent-kit の再実行手順で Issue を再開してください。自動では修復しません。";
  }
  return "GitHub Issue と koki-agent-kit のログで原因を確認し、再実行するか停止するかを判断してください。";
}

export function renderLifecycleStopNotice(event, at) {
  const label = event.eventType === "failed" ? "agent:failed" : "agent:blocked";
  return renderOperationalNotice({
    noticeType: noticeType(event),
    context: {
      repository: event.githubRepo,
      issueNumber: event.issueNumber,
      runId: event.claimRunId && event.claimRunId !== "none" ? event.claimRunId : undefined,
      state: label,
      stateLabel: STATE_LABEL_JA[event.eventType],
      reasonCode: event.reasonCode && event.reasonCode !== "unknown" ? event.reasonCode : undefined,
      nextAction: nextAction(event.reasonCode),
      at,
    },
    fallback: () => event.message,
  });
}

/**
 * @param {{
 *   event: object,
 *   authority: { ok: boolean, authorityTransport?: string } | null,
 *   now?: () => Date,
 *   env?: NodeJS.ProcessEnv,
 *   loadFleetRegistry?: () => Promise<object>,
 *   send?: (input: { channelId: string, card: object }) => Promise<{ ok: boolean, messageId?: string|null, reasonCode?: string|null }>,
 * }} options
 * @returns {Promise<{ result: string, reasonCode?: string|null, channelId?: string, messageId?: string|null }>}
 */
export async function deliverDiscordLifecycleNotice(options) {
  const { event, authority } = options;
  if (!isLifecycleStopNotice(event)) return { result: "not-applicable", reasonCode: null };
  if (!authority?.ok || authority.authorityTransport !== "discord") return { result: "skipped", reasonCode: "discord-not-authority" };
  let route;
  try {
    const registry = await (options.loadFleetRegistry ?? (() => loadRegistry()))();
    route = resolveDiscordChannel({ registry, repoKey: event.repoKey });
  } catch {
    return { result: "failed", reasonCode: "fleet-registry-invalid" };
  }
  if (!route.ok) return { result: "failed", reasonCode: route.reasonCode };
  if (route.repository && route.repository !== event.githubRepo) return { result: "failed", reasonCode: "repository-route-mismatch" };
  const now = options.now ?? (() => new Date());
  const card = {
    message: renderLifecycleStopNotice(event, now()),
    presentation: { blocks: [{ type: "buttons", buttons: [{ label: "GitHub Issue", url: `https://github.com/${event.githubRepo}/issues/${event.issueNumber}` }] }] },
  };
  const env = options.env ?? process.env;
  let sent;
  try {
    sent = await (options.send ?? (async (input) => sendDiscordCard({ ...input, env })))({ channelId: route.channelId, card });
  } catch {
    sent = null;
  }
  if (!sent?.ok) return { result: "failed", reasonCode: sent?.reasonCode ?? "discord-send-failed", channelId: route.channelId };
  return { result: "delivered", reasonCode: null, channelId: route.channelId, messageId: sent.messageId ?? null };
}
