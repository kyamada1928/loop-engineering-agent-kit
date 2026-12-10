#!/usr/bin/env node
/**
 * Read-only rollback preflight for Discord → Telegram Human Decision authority rollback.
 *
 * Only the canonical token digest is persisted, so an actionable generation can survive a rollback
 * only through its original Telegram card. A generation minted under Discord authority (including
 * a resumed generation of a decision first created on Telegram) or one whose Telegram card was never
 * recorded cannot be re-sent with the same identity. Safety is judged on the current actionable
 * generation, never on where the decision identity was first created. This check never writes state.
 *
 * Usage:
 *   node scripts/human-decision-transport/rollback-check.mjs --runtime-config <path>
 * Exit code: 0 = PASS, 2 = BLOCK, 1 = error (treat as BLOCK).
 */
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { readActionInteractions } from "../telegram-actions/bridge.mjs";
import { readRuntimeConfig } from "../telegram-response/openclaw-inbound.mjs";
import { actionableCanonicalDecisions } from "./discord-delivery.mjs";

const USAGE = "Usage: rollback-check.mjs --runtime-config <path>";
const CHECK = "human-decision-rollback";

class RollbackCheckError extends Error {
  constructor(reasonCode) {
    super(reasonCode);
    this.reasonCode = reasonCode;
  }
}

function telegramBlocker(interaction) {
  if (interaction?.resumedFrom) return "resumed-generation";
  const reference = interaction?.telegramMessageReference;
  if (reference?.provider === "discord") return "discord-origin-generation";
  if (reference?.provider !== "telegram" || typeof reference.messageId !== "string" || !reference.messageId || reference.messageId === "pending") {
    return "telegram-card-missing";
  }
  return null;
}

function generationBlocker(members) {
  const reasons = new Set(members.map(telegramBlocker).filter(Boolean));
  for (const reason of ["resumed-generation", "discord-origin-generation", "telegram-card-missing"]) {
    if (reasons.has(reason)) return reason;
  }
  return null;
}

function assertStateRoot(stateRoot) {
  let info;
  try {
    info = typeof stateRoot === "string" && path.isAbsolute(stateRoot) ? fs.lstatSync(stateRoot) : null;
  } catch {
    info = null;
  }
  if (!info || !info.isDirectory()) throw new RollbackCheckError("state-root-invalid");
}

// Every interaction file on disk must parse; a skipped file could hide a Discord-origin decision.
function countInteractionFiles(stateRoot) {
  const root = path.join(stateRoot, "notifications", "actions");
  if (!fs.existsSync(root)) return 0;
  let count = 0;
  for (const shard of fs.readdirSync(root, { withFileTypes: true })) {
    if (!shard.isDirectory() || !/^[a-f0-9]{2}$/.test(shard.name)) continue;
    for (const entry of fs.readdirSync(path.join(root, shard.name), { withFileTypes: true })) {
      if (entry.isDirectory() && /^[a-f0-9]{64}$/.test(entry.name) && fs.existsSync(path.join(root, shard.name, entry.name, "interaction.json"))) count += 1;
    }
  }
  return count;
}

export function rollbackCheck(stateRoot) {
  assertStateRoot(stateRoot);
  if (readActionInteractions(stateRoot).length !== countInteractionFiles(stateRoot)) throw new RollbackCheckError("action-state-unreadable");
  const decisions = [];
  for (const decision of actionableCanonicalDecisions(stateRoot)) {
    const blocker = generationBlocker(decision.members);
    if (!blocker) continue;
    const first = decision.members[0];
    decisions.push({
      decisionId: decision.decisionId,
      repository: `${first.repositoryOwner}/${first.repositoryName}`,
      issueNumber: first.issueNumber,
      pullRequestNumber: Number.isInteger(first.pullRequestNumber) ? first.pullRequestNumber : null,
      eventType: first.notificationEventType ?? null,
      actions: decision.members.map((member) => member.allowedActions[0]),
      blocker,
      generation: first.decisionGeneration ?? 1,
    });
  }
  return {
    schemaVersion: 1,
    check: CHECK,
    result: decisions.length === 0 ? "PASS" : "BLOCK",
    reasonCode: decisions.length === 0 ? null : "unresolved-discord-origin-decisions",
    unresolvedDiscordOrigin: decisions.length,
    decisions,
  };
}

function parseArgs(argv) {
  const out = { runtimeConfigPath: null };
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === "--runtime-config") out.runtimeConfigPath = argv[++index] ?? null;
    else throw new RollbackCheckError("usage");
  }
  if (!out.runtimeConfigPath) throw new RollbackCheckError("usage");
  return out;
}

/** Returns the process exit code. Errors print only a fixed reason code (never file contents). */
export function main(argv = process.argv.slice(2), options = {}) {
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;
  try {
    const args = parseArgs(argv);
    let runtimeConfig;
    try {
      runtimeConfig = (options.readConfig ?? readRuntimeConfig)(args.runtimeConfigPath);
    } catch {
      throw new RollbackCheckError("runtime-config-invalid");
    }
    const result = rollbackCheck(runtimeConfig?.stateRoot);
    stdout.write(`${JSON.stringify(result)}\n`);
    return result.result === "PASS" ? 0 : 2;
  } catch (error) {
    const reasonCode = error instanceof RollbackCheckError ? error.reasonCode : "internal-error";
    if (reasonCode === "usage") stderr.write(`${USAGE}\n`);
    stdout.write(`${JSON.stringify({ schemaVersion: 1, check: CHECK, result: "ERROR", reasonCode })}\n`);
    return 1;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  process.exitCode = main();
}
