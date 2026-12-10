export const OWNERSHIP_STATUS = Object.freeze({
  ACTIVE: "ACTIVE_OWNERSHIP",
  NONE: "NO_ACTIVE_OWNERSHIP",
  UNKNOWN: "OWNERSHIP_UNKNOWN",
});

const UNREADABLE_EVIDENCE = new Set(["permission-denied", "unreadable", "unsupported", "failed"]);

function identityValues(repository) {
  const value = String(repository ?? "").trim().toLowerCase();
  return new Set([value, value.split("/").at(-1)]);
}

function processMatchesRepository(command, repository) {
  const values = identityValues(repository);
  return [...values].some((value) => value && (
    command.includes(`--repo ${value}`) ||
    command.includes(`--repo-key ${value}`) ||
    command.includes(`--repository ${value}`) ||
    command.includes(`/${value}/`) ||
    command.includes(`/${value} `)
  ));
}

function processMatchesIssue(command, issueNumber) {
  const issue = String(issueNumber);
  return new RegExp(`(?:--issue(?:=|\\s+)|issue-)(?:${issue})(?:\\s|$)`).test(command);
}

function parseProcessLine(line) {
  const match = /^\s*(\d+)\s+(.*)$/.exec(line);
  return match ? { pid: Number(match[1]), command: match[2] } : null;
}

export function selectIssueBoundProcesses({ processLines = [], currentPid, repository, issueNumber }) {
  return processLines
    .map(parseProcessLine)
    .filter(Boolean)
    .filter(({ pid, command }) => pid !== currentPid)
    .filter(({ command }) => !command.includes("terminal-state-reconciler"))
    .filter(({ command }) => /agent-kit|dispatch-consumer|write-runner|codex exec/i.test(command))
    .filter(({ command }) => processMatchesRepository(command, repository))
    .filter(({ command }) => processMatchesIssue(command, issueNumber));
}

const ACTIVE_RECOVERY_STATES = new Set(["running", "repairing", "verification-pending"]);

export function hasActiveRecoveryState(claim) {
  return ACTIVE_RECOVERY_STATES.has(String(claim?.repairState ?? "").toLowerCase()) || ACTIVE_RECOVERY_STATES.has(String(claim?.recoveryState ?? "").toLowerCase());
}

function hasUnreadableEvidence(evidenceSources = {}) {
  return ["claim", "writeClaim", "recovery", "lock"].some((source) => UNREADABLE_EVIDENCE.has(evidenceSources[source]));
}

function missingRequiredEvidence(evidenceSources = {}) {
  return ["claim", "writeClaim", "recovery", "lock"].some((source) => !(source in evidenceSources));
}

function activeReasons(input) {
  // Workflow states (including pr-open) are deliberately excluded here. They
  // describe lifecycle progress, not a live owner on this machine.
  const reasons = [];
  if (input.activeRecovery) reasons.push("LIVE_RECOVERY");
  if (input.activeLock) reasons.push("LIVE_LOCK");
  if (input.activeProcess) reasons.push("LIVE_PROCESS_BOUND");
  if (input.activeHeartbeat) reasons.push("FRESH_HEARTBEAT");
  if (input.activeDispatch) reasons.push("LIVE_DISPATCH_OWNERSHIP");
  if (input.activeLease) reasons.push("LIVE_LEASE");
  if (input.activeOwnerToken) reasons.push("LIVE_OWNER_TOKEN");
  return reasons;
}

export function resolveRuntimeOwnership(input = {}) {
  const reasons = activeReasons(input);
  if (reasons.length > 0) return { status: OWNERSHIP_STATUS.ACTIVE, reasonCodes: reasons };
  if (!input.claim || !input.writeClaim) {
    return { status: OWNERSHIP_STATUS.UNKNOWN, reasonCodes: ["OWNERSHIP_METADATA_MISSING"] };
  }
  if (hasUnreadableEvidence(input.evidenceSources)) {
    return { status: OWNERSHIP_STATUS.UNKNOWN, reasonCodes: ["EVIDENCE_SOURCE_UNREADABLE"] };
  }
  if (missingRequiredEvidence(input.evidenceSources)) {
    return { status: OWNERSHIP_STATUS.UNKNOWN, reasonCodes: ["EVIDENCE_SOURCE_MISSING"] };
  }
  return {
    status: OWNERSHIP_STATUS.NONE,
    reasonCodes: [
      "NO_ACTIVE_CLAIM",
      "NO_ACTIVE_RECOVERY",
      "NO_LIVE_LOCK",
      "NO_BOUND_PROCESS",
      ...(input.evidenceSources?.process && UNREADABLE_EVIDENCE.has(input.evidenceSources.process) ? ["PROCESS_OBSERVATION_UNAVAILABLE"] : []),
    ],
  };
}

export function isActiveOwnership(ownership = {}) {
  return ownership.status === OWNERSHIP_STATUS.ACTIVE || Object.entries(ownership).some(([key, value]) => key !== "status" && key !== "reasonCodes" && value === true && ["activeProcess", "activeLock", "activeRecovery", "activeDispatch", "liveHeartbeat", "activeLease", "activeOwnerToken"].includes(key));
}

export function isUnknownOwnership(ownership = {}) {
  return ownership.status === OWNERSHIP_STATUS.UNKNOWN || ownership.unknown === true;
}
