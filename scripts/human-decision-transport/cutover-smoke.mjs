#!/usr/bin/env node
/**
 * Controlled Discord cutover smoke: one canonical test-only decision ("cutover-smoke") minted in the
 * canonical action ledger and delivered by the normal Discord reconcile. Acknowledging it on Discord
 * exercises Fleet routing → authority → allowed user → canonical consume, and records nothing else
 * (no approval, GitHub change, dispatch, claim or Codex). Output never contains tokens or digests.
 *
 * Usage:
 *   node scripts/human-decision-transport/cutover-smoke.mjs send --runtime-config <path> --repo-key <key> [--dry-run]
 *   node scripts/human-decision-transport/cutover-smoke.mjs status --runtime-config <path>
 *   node scripts/human-decision-transport/cutover-smoke.mjs cancel --runtime-config <path>
 * Exit code: 0 = ok, 2 = blocked (nothing minted / nothing to do), 1 = error.
 */
import crypto from "node:crypto";
import { pathToFileURL } from "node:url";
import { loadRegistry } from "../fleet-registry/registry.mjs";
import {
  CUTOVER_SMOKE_EVENT_TYPE,
  cancelPendingCutoverSmokeInteractions,
  createActionInteraction,
  isCutoverSmokeInteraction,
  readActionInteractions,
} from "../telegram-actions/bridge.mjs";
import { readRuntimeConfig } from "../telegram-response/openclaw-inbound.mjs";
import { readHumanDecisionAuthority, transportMayConsume } from "./authority-config.mjs";
import { decisionIdForInteraction, readDeliveryAudit, readDeliveryRecord } from "./discord-delivery.mjs";
import { reconcileDiscordForStateRoot } from "./discord-delivery-runtime.mjs";
import { resolveDiscordChannel } from "./routing.mjs";

const USAGE = "Usage: cutover-smoke.mjs <send|status|cancel> --runtime-config <path> [--repo-key <key>] [--dry-run]";
const CHECK = "human-decision-cutover-smoke";
export const CUTOVER_SMOKE_TITLE = "CUTOVER SMOKE / TEST ONLY";
const CUTOVER_SMOKE_SUMMARY = "Controlled Discord Human Authority smoke. ACKNOWLEDGE records only the acknowledgement.";

class CutoverSmokeError extends Error {
  constructor(reasonCode) {
    super(reasonCode);
    this.reasonCode = reasonCode;
  }
}

function smokeInteractions(stateRoot) {
  return readActionInteractions(stateRoot).filter(isCutoverSmokeInteraction);
}

export function pendingCutoverSmokes(stateRoot) {
  return smokeInteractions(stateRoot).filter((interaction) => interaction.state === "pending");
}

/**
 * Mint exactly one smoke decision and deliver it through the canonical Discord reconcile.
 * Every precondition is checked before anything is written.
 */
export async function sendCutoverSmoke({ stateRoot, authority, registry, repoKey, reconcile, now = () => new Date(), dryRun = false }) {
  if (!transportMayConsume(authority, "discord")) return { result: "blocked", reasonCode: "discord-not-authoritative" };
  const route = resolveDiscordChannel({ registry, repoKey });
  if (!route.ok) return { result: "blocked", reasonCode: route.reasonCode, repoKey };
  const pending = pendingCutoverSmokes(stateRoot);
  if (pending.length > 0) {
    return { result: "blocked", reasonCode: "cutover-smoke-already-pending", decisionIds: [...new Set(pending.map(decisionIdForInteraction))] };
  }
  if (dryRun) return { result: "would-send", repoKey, repository: route.repository, channelId: route.channelId };
  const interaction = createActionInteraction({
    stateRoot,
    event: {
      githubRepo: route.repository,
      repoKey,
      issueNumber: null,
      eventType: CUTOVER_SMOKE_EVENT_TYPE,
      claimRunId: `smoke-${crypto.randomBytes(8).toString("hex")}`,
      issueTitle: CUTOVER_SMOKE_TITLE,
      message: CUTOVER_SMOKE_SUMMARY,
    },
    telegramMessageReference: { provider: "discord", messageId: "pending" },
    allowedActions: ["acknowledge"],
    now: now(),
  });
  const decisionId = decisionIdForInteraction(interaction);
  let delivery = null;
  try {
    const reconciled = await reconcile({ decisionId });
    delivery = reconciled?.deliveries?.find((entry) => entry.decisionId === decisionId) ?? null;
  } catch {
    delivery = null;
  }
  const delivered = delivery?.result === "delivered";
  return {
    result: delivered ? "delivered" : "delivery-failed",
    reasonCode: delivered ? null : delivery?.reasonCode ?? "discord-delivery-failed",
    decisionId,
    repoKey,
    repository: route.repository,
    channelId: route.channelId,
    messageId: delivery?.messageId ?? null,
    deliveryAttempt: delivery?.deliveryAttempt ?? null,
  };
}

/** Read-only view of every smoke decision: canonical state, Discord attempts and audit trail. */
export function cutoverSmokeStatus(stateRoot) {
  const byDecision = new Map();
  for (const interaction of smokeInteractions(stateRoot)) {
    const decisionId = decisionIdForInteraction(interaction);
    if (!byDecision.has(decisionId)) byDecision.set(decisionId, interaction);
  }
  return [...byDecision.entries()].map(([decisionId, interaction]) => {
    const record = readDeliveryRecord(stateRoot, decisionId);
    return {
      decisionId,
      repoKey: interaction.repoKey,
      repository: `${interaction.repositoryOwner}/${interaction.repositoryName}`,
      state: interaction.state,
      reasonCode: interaction.reasonCode ?? null,
      resultAction: interaction.resultAction ?? null,
      acknowledgedVia: interaction.acknowledgedVia ?? null,
      createdAt: interaction.createdAt,
      consumedAt: interaction.consumedAt ?? null,
      deliveryAttempts: (record?.attempts ?? []).map((attempt) => ({
        attempt: attempt.attempt,
        state: attempt.state,
        channelId: attempt.channelId,
        messageId: attempt.messageId,
        resolution: attempt.resolution ?? null,
      })),
      audit: readDeliveryAudit(stateRoot, decisionId).map((event) => ({
        at: event.at,
        event: event.event,
        result: event.result,
        reasonCode: event.reasonCode,
      })),
    };
  });
}

function parseArgs(argv) {
  const [command, ...rest] = argv;
  if (!["send", "status", "cancel"].includes(command)) throw new CutoverSmokeError("usage");
  const out = { command, runtimeConfigPath: null, repoKey: null, dryRun: false };
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    if (arg === "--runtime-config") out.runtimeConfigPath = rest[++index] ?? null;
    else if (arg === "--repo-key" && command === "send") out.repoKey = rest[++index] ?? null;
    else if (arg === "--dry-run" && command === "send") out.dryRun = true;
    else throw new CutoverSmokeError("usage");
  }
  if (!out.runtimeConfigPath || (command === "send" && !out.repoKey)) throw new CutoverSmokeError("usage");
  return out;
}

/** Returns the process exit code. Errors print only a fixed reason code (never file contents). */
export async function main(argv = process.argv.slice(2), options = {}) {
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;
  const now = options.now ?? (() => new Date());
  try {
    const args = parseArgs(argv);
    const authority = readHumanDecisionAuthority(args.runtimeConfigPath, options.readConfig ?? readRuntimeConfig);
    if (!authority.ok) throw new CutoverSmokeError(authority.reasonCode ?? "human-decision-authority-invalid");
    const stateRoot = authority.runtimeConfig?.stateRoot;
    let output;
    if (args.command === "status") {
      output = { result: "ok", smokes: cutoverSmokeStatus(stateRoot) };
    } else if (args.command === "cancel") {
      const cancelled = cancelPendingCutoverSmokeInteractions({ stateRoot, now: now() });
      output = { result: cancelled.length > 0 ? "cancelled" : "nothing-pending", decisionIds: [...new Set(cancelled.map(decisionIdForInteraction))] };
    } else {
      let registry;
      try {
        registry = await (options.loadFleetRegistry ?? (() => loadRegistry({ registryPath: authority.runtimeConfig?.fleetRegistryPath ?? undefined })))();
      } catch {
        throw new CutoverSmokeError("fleet-registry-invalid");
      }
      output = await sendCutoverSmoke({
        stateRoot,
        authority,
        registry,
        repoKey: args.repoKey,
        dryRun: args.dryRun,
        now,
        reconcile: options.reconcile ?? (({ decisionId }) => reconcileDiscordForStateRoot({
          stateRoot,
          authority,
          decisionId,
          env: options.env ?? process.env,
          loadFleetRegistry: async () => registry,
          send: options.send,
          now,
        })),
      });
    }
    stdout.write(`${JSON.stringify({ schemaVersion: 1, check: CHECK, command: args.command, ...output })}\n`);
    if (output.result === "blocked" || output.result === "nothing-pending") return 2;
    return output.result === "delivery-failed" ? 1 : 0;
  } catch (error) {
    const reasonCode = error instanceof CutoverSmokeError ? error.reasonCode : "internal-error";
    if (reasonCode === "usage") stderr.write(`${USAGE}\n`);
    stdout.write(`${JSON.stringify({ schemaVersion: 1, check: CHECK, result: "ERROR", reasonCode })}\n`);
    return 1;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().then((code) => {
    process.exitCode = code;
  });
}
