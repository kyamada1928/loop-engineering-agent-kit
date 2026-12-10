#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { readRuntimeConfig } from "./telegram-response/openclaw-inbound.mjs";

const PLIST = path.join(os.homedir(), "Library/LaunchAgents/com.koki.agent-kit.bookshelf-scanner.plist");
const PLUGIN_ID = "agent-kit-telegram-response";
const LOCAL_SHIM_MARKERS = [
  `${path.sep}.openclaw${path.sep}extensions${path.sep}agent-kit-telegram-response`,
  `${path.sep}.openclaw/extensions/agent-kit-telegram-response`,
];

function kitRoot() {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
}

function parseArgs(argv) {
  const options = { apply: false };
  for (const token of argv) {
    if (token === "--apply") {
      if (options.apply) throw new Error("Duplicate option: --apply");
      options.apply = true;
      continue;
    }
    throw new Error(`Unsupported option: ${token}`);
  }
  return options;
}

function resolvePeriodicRuntimeConfigPath() {
  const xml = fs.readFileSync(PLIST, "utf8");
  const strings = [...xml.matchAll(/<string>([^<]*)<\/string>/g)].map((match) => match[1]);
  const index = strings.findIndex((value) => value === "--config");
  const configPath = strings[index + 1];
  if (!configPath || !path.isAbsolute(configPath)) throw new Error("Periodic runtime config path was not found");
  return configPath;
}

function runOpenClaw(args) {
  return execFileSync("openclaw", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    shell: false,
  });
}

function readOpenClawJson(args, fallback) {
  try {
    const raw = runOpenClaw(args);
    const start = raw.indexOf("{") >= 0 && (raw.indexOf("[") < 0 || raw.indexOf("{") < raw.indexOf("["))
      ? raw.indexOf("{")
      : raw.indexOf("[");
    if (start < 0) return fallback;
    return JSON.parse(raw.slice(start));
  } catch {
    return fallback;
  }
}

function isLocalShimLoadPath(value) {
  if (typeof value !== "string" || value.length === 0) return false;
  const normalized = value.replace(/\\/g, path.sep);
  return LOCAL_SHIM_MARKERS.some((marker) => normalized.includes(marker.replace(/\//g, path.sep)));
}

function safeResult(fields) {
  return {
    schemaVersion: 1,
    pluginId: PLUGIN_ID,
    result: fields.result,
    apply: Boolean(fields.apply),
    runtimeConfigResolved: Boolean(fields.runtimeConfigResolved),
    stateRootResolved: Boolean(fields.stateRootResolved),
    pluginPathResolved: Boolean(fields.pluginPathResolved),
    openClawConfigured: Boolean(fields.openClawConfigured),
    allowConversationAccessConfigured: Boolean(fields.allowConversationAccessConfigured),
    shimLoadPathRemoved: Boolean(fields.shimLoadPathRemoved),
    gatewayRestartRequired: Boolean(fields.gatewayRestartRequired),
  };
}

export function buildInstallPlan() {
  const root = kitRoot();
  const runtimeConfigPath = resolvePeriodicRuntimeConfigPath();
  const runtimeConfig = readRuntimeConfig(runtimeConfigPath);
  const pluginPath = path.join(root, "integrations", "openclaw", "plugins", "agent-kit-telegram-response");
  const manifestPath = path.join(pluginPath, "openclaw.plugin.json");
  if (!fs.existsSync(manifestPath)) throw new Error("OpenClaw plugin manifest is missing");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  if (!manifest?.activation?.onCapabilities?.includes("hook")) {
    throw new Error("OpenClaw plugin manifest must declare hook activation for 2026.7+");
  }
  return { runtimeConfigPath, stateRoot: runtimeConfig.stateRoot, pluginPath };
}

export function installOpenClawTelegramResponse(options = {}) {
  const plan = buildInstallPlan();
  if (!options.apply) {
    return safeResult({
      result: "dry-run",
      apply: false,
      runtimeConfigResolved: true,
      stateRootResolved: true,
      pluginPathResolved: true,
      openClawConfigured: false,
      allowConversationAccessConfigured: false,
      shimLoadPathRemoved: false,
      gatewayRestartRequired: false,
    });
  }

  runOpenClaw([
    "config",
    "set",
    `plugins.entries.${PLUGIN_ID}.config.runtimeConfigPath`,
    JSON.stringify(plan.runtimeConfigPath),
    "--strict-json",
  ]);
  runOpenClaw([
    "config",
    "set",
    `plugins.entries.${PLUGIN_ID}.hooks.allowConversationAccess`,
    "true",
    "--strict-json",
  ]);
  runOpenClaw(["config", "set", "hooks.internal.enabled", "true", "--strict-json"]);

  const currentAllow = readOpenClawJson(["config", "get", "plugins.allow", "--json"], []);
  const nextAllow = Array.from(new Set([...(Array.isArray(currentAllow) ? currentAllow : []), PLUGIN_ID]));
  runOpenClaw(["config", "set", "plugins.allow", JSON.stringify(nextAllow), "--strict-json"]);

  const currentLoadPaths = readOpenClawJson(["config", "get", "plugins.load.paths", "--json"], []);
  const loadPaths = Array.isArray(currentLoadPaths) ? currentLoadPaths : [];
  const withoutShim = loadPaths.filter((entry) => !isLocalShimLoadPath(entry));
  const shimLoadPathRemoved = withoutShim.length !== loadPaths.length;
  const nextLoadPaths = Array.from(new Set([...withoutShim, plan.pluginPath]));
  runOpenClaw(["config", "set", "plugins.load.paths", JSON.stringify(nextLoadPaths), "--strict-json"]);

  // Never delete the local shim with rm -rf. Relocate it outside extensions/ so discovery
  // does not treat the backup as another plugin candidate.
  const localShimDir = path.join(os.homedir(), ".openclaw", "extensions", PLUGIN_ID);
  let localShimRelocated = false;
  if (fs.existsSync(localShimDir)) {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const backupRoot = path.join(
      os.homedir(),
      "Library",
      "Application Support",
      "openclaw-backups",
      `m14-shim-relocated-${stamp}`,
    );
    fs.mkdirSync(backupRoot, { recursive: true, mode: 0o700 });
    const relocated = path.join(backupRoot, PLUGIN_ID);
    fs.renameSync(localShimDir, relocated);
    localShimRelocated = true;
  }

  try {
    runOpenClaw(["plugins", "install", "--link", "--force", plan.pluginPath]);
  } catch {
    // Config load.paths already selects the repository plugin; link install may still fail
    // when a prior record exists. Prefer enable + config origin over aborting apply.
  }
  runOpenClaw(["plugins", "enable", PLUGIN_ID]);

  return safeResult({
    result: "applied",
    apply: true,
    runtimeConfigResolved: true,
    stateRootResolved: true,
    pluginPathResolved: true,
    openClawConfigured: true,
    allowConversationAccessConfigured: true,
    shimLoadPathRemoved: shimLoadPathRemoved || localShimRelocated,
    gatewayRestartRequired: true,
  });
}

async function main() {
  try {
    const options = parseArgs(process.argv.slice(2));
    process.stdout.write(`${JSON.stringify(installOpenClawTelegramResponse(options))}\n`);
  } catch {
    process.stdout.write(`${JSON.stringify(safeResult({ result: "failed", apply: false }))}\n`);
    process.exitCode = 1;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await main();
}
