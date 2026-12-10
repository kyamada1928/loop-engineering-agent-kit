/**
 * Transport-neutral bridge to the idea-foundry canonical Human Decision ingress
 * (`m8:` / `pv1:` Product, Recovery and Issue Ready callbacks). Decision semantics live in
 * idea-foundry; transports only supply a verified delivery binding.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { normalizeProductRepoIdentity } from "../repository-identity/product-loop.mjs";

const PRODUCTION_V1 = "production-v1";
const LEGACY_STATE_DIRECTORY = "idea-foundry";
const INGRESS_FILES = Object.freeze({
  pendingContext: "production-v1-current-pending-decision-context.json",
  decisionLog: "m8-telegram-product-decisions-log.json",
  output: "production-v1-product-decision-callback.json",
  issueReadyPending: "production-v1-current-pending-issue-ready-context.json",
  issueReadyLog: "production-v1-issue-ready-decisions-log.json",
  issueReadyOutput: "production-v1-issue-ready-callback.json",
});

function firstString(...values) {
  for (const value of values) {
    if (typeof value === "string" && value.length > 0) return value;
  }
  return null;
}

function expandUserPath(value, home) {
  if (typeof value !== "string" || value.length === 0) return null;
  if (value === "~") return home;
  if (value.startsWith("~/")) return path.join(home, value.slice(2));
  return value;
}

/**
 * Resolve the idea-foundry production-v1 runtime state root.
 * Order matches idea-foundry `resolve_product_loop_state_root`, with kit
 * `ideaFoundryM8.stateDir` as an explicit override:
 * 1. configured stateDir
 * 2. LOOP_ENGINEERING_PRODUCT_STATE_ROOT or IDEA_FOUNDRY_STATE_ROOT / production-v1
 * 3. XDG_STATE_HOME/idea-foundry/production-v1
 * 4. ~/.local/state/idea-foundry/production-v1
 *
 * Deprecated repo `docs/` copies are not a primary path.
 */
export function resolveIdeaFoundryProductionV1StateDir({ config, env = process.env } = {}) {
  const configured = config?.integrations?.ideaFoundryM8 ?? config?.ideaFoundryM8;
  const home = expandUserPath(firstString(env?.HOME), os.homedir()) ?? os.homedir();
  const explicitDir = expandUserPath(firstString(configured?.stateDir), home);
  if (explicitDir) return explicitDir;

  const explicitRoot = expandUserPath(
    firstString(env?.LOOP_ENGINEERING_PRODUCT_STATE_ROOT, env?.IDEA_FOUNDRY_STATE_ROOT),
    home,
  );
  if (explicitRoot) return path.join(explicitRoot, PRODUCTION_V1);

  const xdg = expandUserPath(firstString(env?.XDG_STATE_HOME), home);
  if (xdg) return path.join(xdg, LEGACY_STATE_DIRECTORY, PRODUCTION_V1);

  return path.join(home, ".local", "state", LEGACY_STATE_DIRECTORY, PRODUCTION_V1);
}

export function isIdeaFoundryCallback(data) {
  return typeof data === "string" && (data.startsWith("m8:") || data.startsWith("pv1:"));
}

export function ideaFoundryIngressConfig(config, env = process.env) {
  const configured = config?.integrations?.ideaFoundryM8 ?? config?.ideaFoundryM8;
  const identity = normalizeProductRepoIdentity(
    firstString(configured?.repoKey, configured?.githubRepo, configured?.identity) ??
      "idea-foundry",
  );
  const repoRoot = firstString(configured?.repoRoot) ?? "/Users/example/workplaces/idea-foundry";
  const stateDir = resolveIdeaFoundryProductionV1StateDir({ config, env });
  return {
    repoKey: identity.repoKey,
    githubRepo: identity.githubRepo,
    architectureRole: identity.architectureRole,
    repoRoot,
    script:
      firstString(configured?.script) ?? path.join(repoRoot, "scripts", "m8_callback_ingress.py"),
    pendingContext:
      firstString(configured?.pendingContext) ?? path.join(stateDir, INGRESS_FILES.pendingContext),
    decisionLog:
      firstString(configured?.decisionLog) ?? path.join(stateDir, INGRESS_FILES.decisionLog),
    output: firstString(configured?.output) ?? path.join(stateDir, INGRESS_FILES.output),
    issueReadyPending:
      firstString(configured?.issueReadyPending) ??
      path.join(stateDir, INGRESS_FILES.issueReadyPending),
    issueReadyLog:
      firstString(configured?.issueReadyLog) ?? path.join(stateDir, INGRESS_FILES.issueReadyLog),
    issueReadyOutput:
      firstString(configured?.issueReadyOutput) ??
      path.join(stateDir, INGRESS_FILES.issueReadyOutput),
    stateDir,
  };
}

export function parseIdeaFoundryIngressStdout(stdout) {
  if (typeof stdout !== "string" || !stdout.trim()) return {};
  try {
    const parsed = JSON.parse(stdout.trim().split("\n").filter(Boolean).at(-1));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function deliveryArgs(transport, delivery, kitStateRoot) {
  if (transport === "telegram") {
    const args = [];
    if (delivery?.messageId) args.push("--telegram-message-id", delivery.messageId);
    if (delivery?.senderId) args.push("--telegram-sender-id", delivery.senderId);
    return args;
  }
  if (transport === "discord") {
    for (const key of ["messageId", "channelId", "guildId", "userId"]) {
      if (typeof delivery?.[key] !== "string" || !delivery[key]) return null;
    }
    const args = [
      "--transport",
      "discord",
      "--discord-message-id",
      delivery.messageId,
      "--discord-channel-id",
      delivery.channelId,
      "--discord-guild-id",
      delivery.guildId,
      "--discord-user-id",
      delivery.userId,
    ];
    if (kitStateRoot) args.push("--kit-state-root", kitStateRoot);
    return args;
  }
  return null;
}

/**
 * @param {object} options
 * @param {string} options.data `m8:` / `pv1:` callback data
 * @param {"telegram"|"discord"} options.transport verified, authoritative transport
 * @param {object} options.delivery telegram: { messageId, senderId }; discord: { messageId, channelId, guildId, userId }
 * @param {string|null} [options.observedAt]
 * @param {object} options.config OpenClaw config (`integrations.ideaFoundryM8`)
 * @param {NodeJS.ProcessEnv} [options.env] environment used for canonical state-root resolution
 * @param {string|null} [options.kitStateRoot] shared authority state root passed to idea-foundry
 */
export function processIdeaFoundryDecisionCallback({
  data,
  transport,
  delivery,
  observedAt = null,
  config,
  env = process.env,
  kitStateRoot = null,
  spawn = spawnSync,
}) {
  let ingress;
  try {
    ingress = ideaFoundryIngressConfig(config, env);
  } catch {
    return { result: "rejected", reasonCode: "product-identity-unknown" };
  }
  const isIssueReady = data.startsWith("pv1:issue:");
  const isProduct = data.startsWith("m8:") || data.startsWith("pv1:product:");
  const binding = deliveryArgs(transport, delivery, kitStateRoot);
  if (!binding) return { result: "rejected", reasonCode: "delivery-unbound" };
  if (!fs.existsSync(ingress.script)) {
    return { result: "rejected", reasonCode: "m8-ingress-missing" };
  }
  if (isProduct && !fs.existsSync(ingress.pendingContext)) {
    return { result: "rejected", reasonCode: "m8-ingress-missing" };
  }
  if (isIssueReady && !fs.existsSync(ingress.issueReadyPending)) {
    return { result: "rejected", reasonCode: "pv1-issue-ingress-missing" };
  }
  const argv = [
    ingress.script,
    "--callback-data",
    data,
    "--pending-context",
    ingress.pendingContext,
    "--decision-log",
    ingress.decisionLog,
    "--output",
    isIssueReady ? ingress.issueReadyOutput : ingress.output,
  ];
  if (isIssueReady) {
    argv.push(
      "--issue-ready-pending-context",
      ingress.issueReadyPending,
      "--issue-ready-log",
      ingress.issueReadyLog,
      "--issue-ready-output",
      ingress.issueReadyOutput,
      "--state-dir",
      ingress.stateDir,
    );
  } else {
    argv.push("--state-dir", ingress.stateDir);
  }
  argv.push(...binding);
  if (observedAt) argv.push("--observed-at", observedAt);
  const result = spawn("python3", argv, {
    cwd: ingress.repoRoot,
    encoding: "utf8",
    timeout: 30_000,
  });
  const stdout = result.stdout?.slice(0, 500) ?? "";
  const parsed = parseIdeaFoundryIngressStdout(stdout);
  if (result.status !== 0) {
    return {
      result: "rejected",
      reasonCode: parsed.reason_code ?? "m8-ingress-failed",
      ack: parsed.ack ?? "This request is no longer active",
      stderr: result.stderr?.slice(0, 500),
      stdout,
    };
  }
  const reasonCode = isIssueReady ? "pv1-issue-decision-written" : "m8-decision-written";
  return {
    result: reasonCode,
    reasonCode,
    stdout,
    ack: parsed.ack,
    appendStatus: parsed.append_status ?? null,
  };
}
