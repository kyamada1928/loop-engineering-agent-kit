function repositoriesFromRegistry(registry) {
  if (!registry || typeof registry !== "object" || !Array.isArray(registry.repositories)) return [];
  return registry.repositories.filter((repository) => repository && typeof repository === "object");
}

function repositoryIdentity(repository) {
  return typeof repository.identity === "string" ? repository.identity : `${repository.owner}/${repository.repo}`;
}

function sorted(values) {
  return [...values].sort((left, right) => String(left).localeCompare(String(right)));
}

function issueKey(value) {
  return `${value.repository}#${value.issueNumber}`;
}

function hasDuplicates(values) {
  return new Set(values).size !== values.length;
}

export function evaluateFleetLiveE2EReadiness({ registry, discovery = {} } = {}) {
  const repositories = repositoriesFromRegistry(registry);
  const active = repositories.filter((repository) => repository.state === "ACTIVE").map(repositoryIdentity);
  const blocked = repositories.filter((repository) => repository.state === "BLOCKED").map(repositoryIdentity);
  const disabled = repositories.filter((repository) => repository.state === "DISABLED").map(repositoryIdentity);
  const pass = active.length >= 2;
  return {
    pass,
    reasonCode: pass ? null : "NO_SECOND_SAFE_ACTIVE_REPOSITORY",
    fleetRoadmapComplete: pass,
    discovered: discovery.discovered ?? repositories.length,
    eligible: discovery.eligible ?? active.length + blocked.length,
    activeCount: active.length,
    blockedCount: blocked.length,
    disabledCount: disabled.length,
    active: sorted(active),
    blocked: sorted(blocked),
    disabled: sorted(disabled),
  };
}

export function assertMultiRepoIsolation({ claims = [], worktreePaths = [], notificationKeys = [] } = {}) {
  const claimKeys = claims.map((claim) => issueKey(claim));
  const claimPaths = claims.map((claim) => claim.path);
  const claimRunIds = claims.map((claim) => claim.runId);
  const claimIsolation =
    claimKeys.length >= 2 && !hasDuplicates(claimPaths) && !hasDuplicates(claimRunIds) && !hasDuplicates(claimKeys);
  const worktreeIsolation = worktreePaths.length >= 2 && !hasDuplicates(worktreePaths);
  const notificationIsolation = notificationKeys.length >= 2 && !hasDuplicates(notificationKeys);
  return {
    claimIsolation,
    worktreeIsolation,
    notificationIsolation,
    crossTalk: !(claimIsolation && worktreeIsolation && notificationIsolation),
  };
}

export function evaluateRecoveryStatus({
  scannerBefore,
  scannerAfter,
  gatewayBefore,
  gatewayAfter,
  registryBefore,
  registryAfter,
  claims = [],
  dispatchAttempts = [],
  terminalIssues = [],
} = {}) {
  const beforeActive = sorted(registryBefore?.active ?? []);
  const afterActive = sorted(registryAfter?.active ?? []);
  const beforeBlocked = sorted(registryBefore?.blocked ?? []);
  const afterBlocked = sorted(registryAfter?.blocked ?? []);
  const terminalKeys = new Set(terminalIssues.map(issueKey));
  const dispatchKeys = dispatchAttempts.map(issueKey);
  const nonTerminalDispatchKeys = dispatchKeys.filter((key) => !terminalKeys.has(key));
  return {
    scannerRestart:
      scannerBefore?.loaded === true &&
      scannerAfter?.loaded === true &&
      scannerBefore?.label === scannerAfter?.label &&
      scannerAfter?.intervalSeconds === 300 &&
      scannerAfter?.lastExitCode === 0,
    gatewayRestart: gatewayBefore?.healthy === true && gatewayAfter?.healthy === true,
    registryPersistence:
      JSON.stringify(beforeActive) === JSON.stringify(afterActive) &&
      JSON.stringify(beforeBlocked) === JSON.stringify(afterBlocked),
    claimPersistence: claims.every((claim) => claim.repository && claim.issueNumber && claim.state),
    duplicatePrevention: !hasDuplicates(nonTerminalDispatchKeys),
    terminalReprocessing: dispatchKeys.some((key) => terminalKeys.has(key)),
  };
}
