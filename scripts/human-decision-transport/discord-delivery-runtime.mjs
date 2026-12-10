/**
 * Runtime wiring for Discord Human Decision delivery (registry, OpenClaw component TTL, send).
 * Shared by the reconcile CLI, the OpenClaw plugin and authority-aware notification delivery.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadRegistry } from "../fleet-registry/registry.mjs";
import { resolveDiscordComponentTtlMs } from "./authority-config.mjs";
import { reconcileDiscordDeliveries } from "./discord-delivery.mjs";
import { sendDiscordCard } from "./discord-transport.mjs";

export function readOpenClawConfig(env = process.env) {
  const file = env.OPENCLAW_CONFIG_PATH || path.join(os.homedir(), ".openclaw", "openclaw.json");
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return {};
  }
}

/**
 * @param {object} options
 * @param {string} options.stateRoot
 * @param {object} options.authority resolved Human Decision authority
 * @param {string|null} [options.decisionId] limit to one decision
 * @param {string|null} [options.registryPath] Fleet registry path (default registry when unset)
 */
export async function reconcileDiscordForStateRoot(options) {
  const env = options.env ?? process.env;
  const registry = await (options.loadFleetRegistry ?? (() => loadRegistry({ registryPath: options.registryPath ?? undefined })))();
  return reconcileDiscordDeliveries({
    stateRoot: options.stateRoot,
    authority: options.authority,
    registry,
    componentTtlMs: options.componentTtlMs ?? resolveDiscordComponentTtlMs(readOpenClawConfig(env)),
    dryRun: Boolean(options.dryRun),
    decisionId: options.decisionId ?? null,
    now: options.now,
    send: options.send ?? (async ({ channelId, card }) => sendDiscordCard({ channelId, card, env })),
  });
}
