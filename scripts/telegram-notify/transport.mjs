import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function normalizeTelegramTarget(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || /[\r\n]/.test(trimmed) || trimmed.length > 160) return null;
  const withoutPrefix = trimmed.replace(/^(?:telegram:|tg:)/, "");
  if (!withoutPrefix || /[\r\n]/.test(withoutPrefix) || withoutPrefix.length > 160) return null;
  return withoutPrefix;
}

function openClawConfigPath(env) {
  if (typeof env.OPENCLAW_CONFIG === "string" && env.OPENCLAW_CONFIG.trim()) return env.OPENCLAW_CONFIG;
  const home = typeof env.HOME === "string" && env.HOME.trim() ? env.HOME : os.homedir();
  return path.join(home, ".openclaw", "openclaw.json");
}

function resolveTelegramTargetFromOpenClawConfig(env) {
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(openClawConfigPath(env), "utf8"));
  } catch {
    return null;
  }
  const allowFrom = parsed?.channels?.telegram?.allowFrom;
  if (!Array.isArray(allowFrom) || allowFrom.length !== 1) return null;
  return normalizeTelegramTarget(allowFrom[0]);
}

export function resolveTelegramTarget(env = process.env) {
  const explicit = normalizeTelegramTarget(env.AGENT_KIT_TELEGRAM_TARGET);
  if (explicit) return explicit;
  if (typeof env.AGENT_KIT_TELEGRAM_TARGET === "string" && env.AGENT_KIT_TELEGRAM_TARGET.trim()) {
    throw new Error("AGENT_KIT_TELEGRAM_TARGET is invalid");
  }
  const fromOpenClaw = resolveTelegramTargetFromOpenClawConfig(env);
  if (fromOpenClaw) return fromOpenClaw;
  throw new Error("AGENT_KIT_TELEGRAM_TARGET is required for live Telegram notification");
}

export function extractTelegramMessageReference(raw) {
  if (typeof raw !== "string" || raw.trim().length === 0) return null;
  let parsed;
  try {
    const start = raw.indexOf("{");
    const end = raw.lastIndexOf("}");
    if (start < 0 || end <= start) return null;
    parsed = JSON.parse(raw.slice(start, end + 1));
  } catch {
    return null;
  }
  const stack = [parsed];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current || typeof current !== "object") continue;
    for (const key of ["messageId", "message_id", "id"]) {
      const value = current[key];
      if (typeof value === "string" && value.length > 0 && value.length <= 160 && !/[\r\n\u0000]/u.test(value)) {
        return { provider: "telegram", messageId: value };
      }
      if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) {
        return { provider: "telegram", messageId: String(value) };
      }
    }
    for (const value of Object.values(current)) {
      if (value && typeof value === "object") stack.push(value);
    }
  }
  return null;
}

export async function sendTelegramViaOpenClaw(message, options = {}) {
  const env = options.env ?? process.env;
  const target = resolveTelegramTarget(env);
  const openclaw = env.AGENT_KIT_OPENCLAW_BIN || "openclaw";
  const args = ["message", "send", "--channel", "telegram", "--target", target, "--message", message, "--json"];
  if (options.presentation) args.push("--presentation", JSON.stringify(options.presentation));
  const spawn = options.spawnSync ?? spawnSync;
  const result = spawn(openclaw, args, {
    env,
    encoding: "utf8",
    timeout: 30_000,
    shell: false,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.error || result.status !== 0) throw new Error("Telegram send failed");
  return extractTelegramMessageReference(result.stdout);
}

export async function editTelegramMessageViaOpenClaw(message, options = {}) {
  const env = options.env ?? process.env;
  const reference = options.telegramMessageReference;
  if (reference?.provider !== "telegram" || typeof reference.messageId !== "string" || !reference.messageId) {
    throw new Error("Telegram message reference is required");
  }
  const target = resolveTelegramTarget(env);
  const openclaw = env.AGENT_KIT_OPENCLAW_BIN || "openclaw";
  const args = [
    "message",
    "edit",
    "--channel",
    "telegram",
    "--target",
    target,
    "--message-id",
    reference.messageId,
    "--message",
    message,
    "--json",
  ];
  if (options.presentation) args.push("--presentation", JSON.stringify(options.presentation));
  const spawn = options.spawnSync ?? spawnSync;
  const result = spawn(openclaw, args, {
    env,
    encoding: "utf8",
    timeout: 30_000,
    shell: false,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.error || result.status !== 0) throw new Error("Telegram edit failed");
  return extractTelegramMessageReference(result.stdout) ?? reference;
}
