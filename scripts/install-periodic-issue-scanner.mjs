#!/usr/bin/env node
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  assertExistingDirectory,
  assertExistingRegularFile,
  buildConfigFromEnv,
  commitAtomicFileWrite,
  ensureDirectoryRoot,
  planAtomicFileWrite,
} from "./periodic-scanner/config.mjs";
import {
  CONFIG_FILE_MODE,
  CONFIG_RELATIVE,
  EX_CONFIG,
  EX_OK,
  EX_PARTIAL_APPLY,
  EX_USAGE,
  FIXED_REPO_KEY,
  LAUNCH_AGENT_LABEL,
  PLIST_RELATIVE,
  START_INTERVAL_SECONDS,
} from "./periodic-scanner/constants.mjs";
import { buildFixedSafePath, requireCommands } from "./periodic-scanner/path-env.mjs";
import { buildPlistXml } from "./periodic-scanner/plist.mjs";

const kitRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/**
 * @param {string[]} argv
 */
export function parseInstallerArgs(argv) {
  /** @type {{ repoKey?: string, apply: boolean }} */
  const options = { apply: false };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith("--")) {
      throw new Error(`Unexpected positional argument: ${token}`);
    }
    if (token === "--apply") {
      if (options.apply) throw new Error("Duplicate option: --apply");
      options.apply = true;
      continue;
    }
    if (token !== "--repo-key") {
      throw new Error(`Unsupported option: ${token}`);
    }
    if (Object.hasOwn(options, "repoKey")) {
      throw new Error("Duplicate option: --repo-key");
    }
    const value = argv[index + 1];
    if (!value || value.startsWith("--")) {
      throw new Error("Missing value for --repo-key");
    }
    options.repoKey = value;
    index += 1;
  }
  if (!options.repoKey) {
    throw new Error("Missing required option: --repo-key");
  }
  if (options.repoKey !== FIXED_REPO_KEY) {
    throw new Error("Invalid repository key");
  }
  return options;
}

/**
 * @param {Record<string, unknown>} payload
 */
function printSafeJson(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

/**
 * @param {NodeJS.ProcessEnv} env
 */
function assertRequiredEnv(env) {
  for (const name of [
    "AGENT_KIT_OPENCLAW_REPO_MAP_FILE",
    "AGENT_KIT_ALLOWED_REPOS",
    "AGENT_KIT_WORKTREE_ROOT",
    "AGENT_KIT_STATE_ROOT",
  ]) {
    if (!env[name]) {
      throw new Error(`${name} is required`);
    }
  }
}

/**
 * @param {ReturnType<typeof buildConfigFromEnv>} config
 */
function validateInstallerPaths(config) {
  assertExistingRegularFile(config.repoMapFile, "repoMapFile");
  for (const [index, repoPath] of config.allowedRepos.entries()) {
    assertExistingDirectory(repoPath, `allowedRepos[${index}]`);
  }
  ensureDirectoryRoot(config.worktreeRoot, "worktreeRoot");
  ensureDirectoryRoot(config.stateRoot, "stateRoot");
}

/**
 * Apply config + plist with staged temps then rename. Reports partialApply without rollback.
 * @param {{
 *   configPath: string,
 *   plistPath: string,
 *   config: ReturnType<typeof buildConfigFromEnv>,
 *   plistContents: string,
 *   dryRun: boolean,
 * }} options
 * @param {{
 *   commitAtomicFileWrite?: typeof commitAtomicFileWrite,
 * }} [deps]
 */
export function applyPeriodicScannerInstall(options, deps = {}) {
  const commit = deps.commitAtomicFileWrite ?? commitAtomicFileWrite;
  const configContents = `${JSON.stringify(options.config, null, 2)}\n`;
  const configPlan = planAtomicFileWrite(options.configPath, configContents, {
    label: "config file",
    finalMode: CONFIG_FILE_MODE,
  });
  const plistPlan = planAtomicFileWrite(options.plistPath, options.plistContents, {
    label: "plist file",
    finalMode: 0o644,
    allowGroupWorldRead: true,
  });

  if (options.dryRun) {
    return {
      exitCode: EX_OK,
      dryRun: true,
      launchctlInvoked: false,
      partialApply: false,
      configWouldChange: configPlan.action === "write",
      plistWouldChange: plistPlan.action === "write",
      configChanged: false,
      plistChanged: false,
      configApplied: false,
      plistApplied: false,
    };
  }

  let configApplied = false;
  let plistApplied = false;

  try {
    const staged = [];
    if (configPlan.action === "write") {
      staged.push({
        kind: "config",
        targetPath: options.configPath,
        contents: configContents,
        finalMode: CONFIG_FILE_MODE,
        tempPrefix: "bookshelf-scanner",
      });
    }
    if (plistPlan.action === "write") {
      staged.push({
        kind: "plist",
        targetPath: options.plistPath,
        contents: options.plistContents,
        finalMode: 0o644,
        tempPrefix: LAUNCH_AGENT_LABEL,
      });
    }

    for (const item of staged) {
      commit(item.targetPath, item.contents, item.finalMode, item.tempPrefix);
      if (item.kind === "config") configApplied = true;
      if (item.kind === "plist") plistApplied = true;
    }

    return {
      exitCode: EX_OK,
      dryRun: false,
      launchctlInvoked: false,
      partialApply: false,
      configChanged: configPlan.action === "write",
      plistChanged: plistPlan.action === "write",
      configApplied: configPlan.action === "write",
      plistApplied: plistPlan.action === "write",
    };
  } catch (error) {
    const partialApply = Boolean(configApplied || plistApplied);
    const message = error instanceof Error ? error.message : String(error);
    return {
      exitCode: partialApply ? EX_PARTIAL_APPLY : EX_CONFIG,
      dryRun: false,
      launchctlInvoked: false,
      partialApply,
      configChanged: configApplied,
      plistChanged: plistApplied,
      configApplied,
      plistApplied,
      error: message,
    };
  }
}

/**
 * @param {{
 *   argv?: string[],
 *   env?: NodeJS.ProcessEnv,
 *   home?: string,
 *   kitRoot?: string,
 *   stdout?: (payload: Record<string, unknown>) => void,
 *   stderr?: (line: string) => void,
 * }} [deps]
 */
export function main(deps = {}) {
  const writeErr = deps.stderr ?? ((line) => console.error(line));
  const writeOut = deps.stdout ?? ((payload) => printSafeJson(payload));
  const env = deps.env ?? process.env;

  let parsed;
  try {
    parsed = parseInstallerArgs(deps.argv ?? process.argv.slice(2));
  } catch (error) {
    writeErr(error instanceof Error ? error.message : String(error));
    return EX_USAGE;
  }

  const dryRun = !parsed.apply;
  const home = deps.home ?? env.AGENT_KIT_PERIODIC_SCANNER_HOME_FOR_TEST ?? os.homedir();
  const configPath = path.join(home, CONFIG_RELATIVE);
  const plistPath = path.join(home, PLIST_RELATIVE);
  const root = deps.kitRoot ?? kitRoot;
  const launcherPath = path.join(root, "scripts", "periodic-issue-scan.mjs");

  try {
    assertRequiredEnv(env);
    const commands = requireCommands(env);
    const config = buildConfigFromEnv(env);
    validateInstallerPaths(config);

    const pathEnv = buildFixedSafePath({ home, commandPaths: commands });
    const plistContents = buildPlistXml({
      nodePath: commands.node,
      launcherPath,
      configPath,
      home,
      pathEnv,
    });

    const result = applyPeriodicScannerInstall({
      configPath,
      plistPath,
      config,
      plistContents,
      dryRun,
    });

    writeOut({
      schemaVersion: 1,
      dryRun: result.dryRun,
      repoKey: FIXED_REPO_KEY,
      startInterval: START_INTERVAL_SECONDS,
      launchctlInvoked: false,
      partialApply: result.partialApply,
      configWouldChange: result.configWouldChange,
      plistWouldChange: result.plistWouldChange,
      configChanged: result.dryRun ? undefined : result.configChanged,
      plistChanged: result.dryRun ? undefined : result.plistChanged,
      configApplied: result.dryRun ? undefined : result.configApplied,
      plistApplied: result.dryRun ? undefined : result.plistApplied,
      commandsResolved: {
        node: true,
        git: true,
        gh: true,
        codex: true,
      },
    });
    if (result.error) {
      writeErr(result.error);
    }
    return result.exitCode;
  } catch (error) {
    writeErr(error instanceof Error ? error.message : String(error));
    return EX_CONFIG;
  }
}

const invokedAsCli = path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1] ?? "");
if (invokedAsCli) {
  process.exitCode = main();
}
