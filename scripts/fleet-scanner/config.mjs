import fs from "node:fs";
import path from "node:path";
import {
  assertAbsolutePath,
  assertConfigFilePermissions,
  assertImmediateParentNotSymlink,
  assertRegularFileNotSymlink,
  buildConfigFromEnv as buildPeriodicConfigFromEnv,
} from "../periodic-scanner/config.mjs";
import { FLEET_SCANNER_SCHEMA_VERSION } from "./constants.mjs";

const configFields = Object.freeze(["schemaVersion", "repoMapFile", "allowedRepos", "worktreeRoot", "stateRoot", "workspaceWriteEnabled", "localCommitEnabled", "remotePublishEnabled"]);
const requiredConfigFields = Object.freeze(["schemaVersion", "repoMapFile", "allowedRepos", "worktreeRoot", "stateRoot"]);

function parseConfigObject(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Fleet scanner config must be a JSON object");
  for (const key of Object.keys(raw)) {
    if (!configFields.includes(key)) throw new Error(`Unknown Fleet scanner config field: ${key}`);
  }
  for (const field of requiredConfigFields) {
    if (!Object.hasOwn(raw, field)) throw new Error(`Missing Fleet scanner config field: ${field}`);
  }
  return raw;
}

export function loadAndValidateFleetScannerConfig(configPath) {
  assertAbsolutePath(configPath, "Fleet scanner config path");
  assertImmediateParentNotSymlink(configPath, "Fleet scanner config file");
  assertConfigFilePermissions(configPath, "Fleet scanner config file");
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(configPath, "utf8"));
  } catch {
    throw new Error("Fleet scanner config file is invalid JSON");
  }
  const config = parseConfigObject(parsed);
  if (config.schemaVersion !== FLEET_SCANNER_SCHEMA_VERSION) throw new Error("Fleet scanner config schemaVersion must be 1");
  const repoMapFile = assertAbsolutePath(config.repoMapFile, "repoMapFile");
  assertImmediateParentNotSymlink(repoMapFile, "repoMapFile");
  assertRegularFileNotSymlink(repoMapFile, "repoMapFile");
  if (!Array.isArray(config.allowedRepos) || config.allowedRepos.length === 0) {
    throw new Error("allowedRepos must be a non-empty array");
  }
  return {
    schemaVersion: FLEET_SCANNER_SCHEMA_VERSION,
    repoMapFile,
    allowedRepos: config.allowedRepos.map((entry, index) => assertAbsolutePath(entry, `allowedRepos[${index}]`)),
    worktreeRoot: assertAbsolutePath(config.worktreeRoot, "worktreeRoot"),
    stateRoot: assertAbsolutePath(config.stateRoot, "stateRoot"),
    workspaceWriteEnabled: config.workspaceWriteEnabled === true,
    localCommitEnabled: config.localCommitEnabled === true,
    remotePublishEnabled: config.remotePublishEnabled === true,
  };
}

export function buildFleetScannerConfigFromEnv(env) {
  const periodic = buildPeriodicConfigFromEnv(env);
  const config = {
    schemaVersion: FLEET_SCANNER_SCHEMA_VERSION,
    repoMapFile: periodic.repoMapFile,
    allowedRepos: periodic.allowedRepos,
    worktreeRoot: periodic.worktreeRoot,
    stateRoot: periodic.stateRoot,
  };
  if (Object.hasOwn(env, "AGENT_KIT_ENABLE_WORKSPACE_WRITE")) {
    config.workspaceWriteEnabled = env.AGENT_KIT_ENABLE_WORKSPACE_WRITE === "1";
  }
  if (Object.hasOwn(env, "AGENT_KIT_ENABLE_LOCAL_COMMIT")) {
    config.localCommitEnabled = env.AGENT_KIT_ENABLE_LOCAL_COMMIT === "1";
  }
  if (Object.hasOwn(env, "AGENT_KIT_ENABLE_REMOTE_PUBLISH")) {
    config.remotePublishEnabled = env.AGENT_KIT_ENABLE_REMOTE_PUBLISH === "1";
  }
  return config;
}

export function applyFleetScannerConfigEnv(env, config) {
  const next = {
    ...env,
    AGENT_KIT_OPENCLAW_REPO_MAP_FILE: config.repoMapFile,
    AGENT_KIT_ALLOWED_REPOS: config.allowedRepos.join(path.delimiter),
    AGENT_KIT_WORKTREE_ROOT: config.worktreeRoot,
    AGENT_KIT_STATE_ROOT: config.stateRoot,
  };
  delete next.AGENT_KIT_ENABLE_WORKSPACE_WRITE;
  if (config.workspaceWriteEnabled === true) next.AGENT_KIT_ENABLE_WORKSPACE_WRITE = "1";
  delete next.AGENT_KIT_ENABLE_LOCAL_COMMIT;
  if (config.localCommitEnabled === true) next.AGENT_KIT_ENABLE_LOCAL_COMMIT = "1";
  delete next.AGENT_KIT_ENABLE_REMOTE_PUBLISH;
  if (config.remotePublishEnabled === true) next.AGENT_KIT_ENABLE_REMOTE_PUBLISH = "1";
  return next;
}
