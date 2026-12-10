#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  CONFIG_FILE_MODE,
  EX_CONFIG,
  EX_OK,
  EX_PARTIAL_APPLY,
  EX_USAGE,
} from "./periodic-scanner/constants.mjs";
import {
  assertExistingDirectory,
  assertExistingRegularFile,
  commitAtomicFileWrite,
  ensureDirectoryRoot,
} from "./periodic-scanner/config.mjs";
import { buildFixedSafePath, requireCommands } from "./periodic-scanner/path-env.mjs";
import { buildFleetScannerConfigFromEnv, loadAndValidateFleetScannerConfig } from "./fleet-scanner/config.mjs";
import {
  FLEET_SCANNER_CONFIG_RELATIVE,
  FLEET_SCANNER_LABEL,
  FLEET_SCANNER_PLIST_RELATIVE,
  START_INTERVAL_SECONDS,
} from "./fleet-scanner/constants.mjs";
import { buildFleetScannerPlistXml } from "./fleet-scanner/plist.mjs";

const kitRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export function parseInstallerArgs(argv) {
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

function printSafeJson(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

function validateInstallerPaths(config) {
  assertExistingRegularFile(config.repoMapFile, "repoMapFile");
  for (const [index, repoPath] of config.allowedRepos.entries()) {
    assertExistingDirectory(repoPath, `allowedRepos[${index}]`);
  }
  ensureDirectoryRoot(config.worktreeRoot, "worktreeRoot");
  ensureDirectoryRoot(config.stateRoot, "stateRoot");
}

export function applyFleetScannerInstall(options, deps = {}) {
  const commit = deps.commitAtomicFileWrite ?? commitAtomicFileWrite;
  const config = mergeExistingTrustedConfig(options.configPath, options.config, deps);
  const configContents = `${JSON.stringify(config, null, 2)}\n`;
  const configPlan = planReplaceableFile(options.configPath, configContents, {
    label: "Fleet scanner config file",
    finalMode: CONFIG_FILE_MODE,
    allowGroupWorldRead: false,
  });
  const plistPlan = planReplaceableFile(options.plistPath, options.plistContents, {
    label: "Fleet scanner plist file",
    finalMode: 0o644,
    allowGroupWorldRead: true,
  });

  if (options.dryRun) {
    return {
      exitCode: EX_OK,
      dryRun: true,
      partialApply: false,
      configWouldChange: configPlan.action === "write",
      plistWouldChange: plistPlan.action === "write",
      configApplied: false,
      plistApplied: false,
    };
  }

  let configApplied = false;
  let plistApplied = false;
  try {
    if (configPlan.action === "write") {
      commit(options.configPath, configContents, CONFIG_FILE_MODE, "fleet-scanner");
      configApplied = true;
    }
    if (plistPlan.action === "write") {
      commit(options.plistPath, options.plistContents, 0o644, FLEET_SCANNER_LABEL);
      plistApplied = true;
    }
    return {
      exitCode: EX_OK,
      dryRun: false,
      partialApply: false,
      configWouldChange: configPlan.action === "write",
      plistWouldChange: plistPlan.action === "write",
      configApplied,
      plistApplied,
    };
  } catch (error) {
    return {
      exitCode: configApplied || plistApplied ? EX_PARTIAL_APPLY : EX_CONFIG,
      dryRun: false,
      partialApply: Boolean(configApplied || plistApplied),
      configWouldChange: configPlan.action === "write",
      plistWouldChange: plistPlan.action === "write",
      configApplied,
      plistApplied,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

function mergeExistingTrustedConfig(configPath, nextConfig, deps = {}) {
  if (Object.hasOwn(nextConfig, "workspaceWriteEnabled") && Object.hasOwn(nextConfig, "localCommitEnabled") && Object.hasOwn(nextConfig, "remotePublishEnabled")) return nextConfig;
  if (!fs.existsSync(configPath)) {
    return {
      ...nextConfig,
      workspaceWriteEnabled: nextConfig.workspaceWriteEnabled === true,
      localCommitEnabled: nextConfig.localCommitEnabled === true,
      remotePublishEnabled: nextConfig.remotePublishEnabled === true,
    };
  }
  try {
    const existing = (deps.loadAndValidateFleetScannerConfig ?? loadAndValidateFleetScannerConfig)(configPath);
    return {
      ...nextConfig,
      workspaceWriteEnabled: Object.hasOwn(nextConfig, "workspaceWriteEnabled") ? nextConfig.workspaceWriteEnabled === true : existing.workspaceWriteEnabled === true,
      localCommitEnabled: Object.hasOwn(nextConfig, "localCommitEnabled") ? nextConfig.localCommitEnabled === true : existing.localCommitEnabled === true,
      remotePublishEnabled: Object.hasOwn(nextConfig, "remotePublishEnabled") ? nextConfig.remotePublishEnabled === true : existing.remotePublishEnabled === true,
    };
  } catch {
    return {
      ...nextConfig,
      workspaceWriteEnabled: nextConfig.workspaceWriteEnabled === true,
      localCommitEnabled: nextConfig.localCommitEnabled === true,
      remotePublishEnabled: nextConfig.remotePublishEnabled === true,
    };
  }
}

function planReplaceableFile(targetPath, contents, options) {
  if (!path.isAbsolute(targetPath)) throw new Error(`${options.label} must be absolute`);
  if (!fs.existsSync(targetPath)) return { action: "write" };
  const stat = fs.lstatSync(targetPath);
  if (stat.isSymbolicLink()) throw new Error(`Refusing to overwrite symlink ${options.label}`);
  if (!stat.isFile()) throw new Error(`Refusing to overwrite non-file ${options.label}`);
  const mode = stat.mode & 0o777;
  if ((mode & 0o022) !== 0) throw new Error(`Existing ${options.label} must not be group or world writable`);
  if (!options.allowGroupWorldRead && mode !== options.finalMode) {
    throw new Error(`Existing ${options.label} mode must be ${options.finalMode.toString(8).padStart(3, "0")}`);
  }
  return fs.readFileSync(targetPath, "utf8") === contents ? { action: "unchanged" } : { action: "write" };
}

export function main(deps = {}) {
  const env = deps.env ?? process.env;
  let parsed;
  try {
    parsed = parseInstallerArgs(deps.argv ?? process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return EX_USAGE;
  }

  const dryRun = !parsed.apply;
  const home = deps.home ?? env.AGENT_KIT_PERIODIC_SCANNER_HOME_FOR_TEST ?? os.homedir();
  const configPath = path.join(home, FLEET_SCANNER_CONFIG_RELATIVE);
  const plistPath = path.join(home, FLEET_SCANNER_PLIST_RELATIVE);
  const root = deps.kitRoot ?? kitRoot;
  const scannerPath = path.join(root, "scripts", "fleet-scanner.mjs");

  try {
    const commands = requireCommands(env);
    const config = buildFleetScannerConfigFromEnv(env);
    validateInstallerPaths(config);
    const pathEnv = buildFixedSafePath({ home, commandPaths: commands });
    const plistContents = buildFleetScannerPlistXml({
      nodePath: commands.node,
      scannerPath,
      configPath,
      home,
      pathEnv,
    });
    const result = applyFleetScannerInstall({
      configPath,
      plistPath,
      config,
      plistContents,
      dryRun,
    });
    printSafeJson({
      schemaVersion: 1,
      dryRun,
      scanner: FLEET_SCANNER_LABEL,
      startInterval: START_INTERVAL_SECONDS,
      launchctlInvoked: false,
      partialApply: result.partialApply,
      configWouldChange: result.configWouldChange,
      plistWouldChange: result.plistWouldChange,
      configApplied: dryRun ? undefined : result.configApplied,
      plistApplied: dryRun ? undefined : result.plistApplied,
    });
    if (result.error) console.error(result.error);
    return result.exitCode;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return EX_CONFIG;
  }
}

const invokedAsCli = path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1] ?? "");
if (invokedAsCli) {
  process.exitCode = main();
}
