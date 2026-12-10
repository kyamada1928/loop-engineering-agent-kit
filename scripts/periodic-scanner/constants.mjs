export const SCHEMA_VERSION = 1;
export const FIXED_REPO_KEY = "bookshelf";
export const LAUNCH_AGENT_LABEL = "com.koki.agent-kit.bookshelf-scanner";
export const START_INTERVAL_SECONDS = 300;
export const CONFIG_RELATIVE = ".config/koki-agent-kit/bookshelf-scanner.json";
export const PLIST_RELATIVE = "Library/LaunchAgents/com.koki.agent-kit.bookshelf-scanner.plist";
export const LOG_MAX_BYTES = 1024 * 1024;
export const LOG_MAX_GENERATIONS = 5;
/** Max serialized JSONL record size (bytes), excluding the trailing newline. */
export const LOG_RECORD_MAX_BYTES = 8_192;
export const SCANNER_OUTPUT_MAX_BYTES = 256_000;
/** Fixed one-shot timeout for LaunchAgent child scanner (15 minutes). */
export const SCANNER_TIMEOUT_MS = 15 * 60 * 1000;
/** Runtime config must be exactly owner rw (0600); group/world bits are rejected. */
export const CONFIG_FILE_MODE = 0o600;
export { CANONICAL_AGENT_KIT_GITHUB_REPO as EXPECTED_AGENT_KIT_GITHUB_REPO } from "../repository-identity/agent-kit.mjs";

export const EX_OK = 0;
export const EX_INTERNAL = 1;
export const EX_USAGE = 2;
export const EX_CONFIG = 3;
export const EX_OUTPUT = 4;
export const EX_PREFLIGHT = 5;
export const EX_PARTIAL_APPLY = 6;

/** @type {readonly string[]} */
export const CONFIG_FIELDS = Object.freeze([
  "schemaVersion",
  "repoKey",
  "repoMapFile",
  "allowedRepos",
  "worktreeRoot",
  "stateRoot",
]);

/** @type {readonly string[]} */
export const LOG_FIELDS = Object.freeze([
  "schemaVersion",
  "timestamp",
  "repoKey",
  "launcherExitCode",
  "scannerExitCode",
  "candidateFound",
  "candidateIssueNumber",
  "reasonCode",
  "issueStateTransition",
  "bridgeInvoked",
  "bridgeExitCode",
  "claimState",
  "result",
  "stderrPresent",
]);

/** @type {readonly string[]} */
export const SCANNER_RESULT_FIELDS = Object.freeze([
  "schemaVersion",
  "timestamp",
  "repoKey",
  "candidateFound",
  "candidateIssueNumber",
  "eligibilityResult",
  "reasonCode",
  "dryRun",
  "dispatchLockAcquired",
  "claimCreated",
  "issueStateTransition",
  "bridgeInvoked",
  "bridgeExitCode",
  "claimState",
]);

/** @type {readonly string[]} */
export const STATIC_SAFE_PATH_BASES = Object.freeze([
  "/usr/bin",
  "/bin",
  "/usr/sbin",
  "/sbin",
  "/opt/homebrew/bin",
  "/usr/local/bin",
]);

/**
 * @param {string} home
 * @returns {readonly string[]}
 */
export function resolveSafePathBases(home) {
  return Object.freeze([...STATIC_SAFE_PATH_BASES, pathJoinLocalBin(home)]);
}

/**
 * @param {string} home
 */
function pathJoinLocalBin(home) {
  // Avoid importing path at module top for a one-liner helper used by path-env.
  return `${home.replace(/\/$/, "")}/.local/bin`;
}
