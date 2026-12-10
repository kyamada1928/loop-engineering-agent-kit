export const FLEET_SCANNER_LABEL = "com.koki.agent-kit.fleet-scanner";
export const OLD_BOOKSHELF_SCANNER_LABEL = "com.koki.agent-kit.bookshelf-scanner";
export const FLEET_SCANNER_CONFIG_RELATIVE = ".config/koki-agent-kit/fleet-scanner.json";
export const FLEET_SCANNER_PLIST_RELATIVE = "Library/LaunchAgents/com.koki.agent-kit.fleet-scanner.plist";
export const START_INTERVAL_SECONDS = 300;
export const FLEET_SCANNER_SCHEMA_VERSION = 1;

export const FLEET_SCAN_RESULT_FIELDS = Object.freeze([
  "schemaVersion",
  "timestamp",
  "dryRun",
  "activeRepositoryCount",
  "scannedRepositoryCount",
  "candidateFound",
  "selectedRepoKey",
  "selectedRepository",
  "selectedIssueNumber",
  "dispatchInvoked",
  "dispatchResult",
  "reasonCode",
  "repositoryResults",
]);

