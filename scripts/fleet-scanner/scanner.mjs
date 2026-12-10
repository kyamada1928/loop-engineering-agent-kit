import fs from "node:fs";
import path from "node:path";
import { listRepositories, loadRegistry } from "../fleet-registry/registry.mjs";
import { listOpenIssues } from "../issue-scanner/github.mjs";
import { selectEligibleIssue } from "../issue-scanner/select.mjs";
import { findStaleRunningIssue } from "../issue-scanner/stale-running.mjs";
import { fetchIssue } from "../issue-scanner/labels.mjs";
import { writeClaimExists } from "../write-runner/claim.mjs";
import { resolveRepoFromMap } from "../openclaw/repo-map.mjs";
import { runIssueScan } from "../issue-scanner/run.mjs";
import { FLEET_SCANNER_SCHEMA_VERSION } from "./constants.mjs";
import { runFleetAutoOnboardingCycle } from "../fleet-auto-onboarding/auto.mjs";
import { shouldRunPeriodicJanitor } from "../workspace-janitor/janitor.mjs";
import { consumeOneDispatchRequest } from "../dispatch-consumer/consumer.mjs";
import { recoverIncompleteMergeApprovals } from "../telegram-actions/bridge.mjs";
import { deliverTelegramNotification } from "../telegram-notify/delivery.mjs";
import { readHumanDecisionAuthorityFromStateRoot } from "../human-decision-transport/authority-config.mjs";
import { reconcileDiscordForStateRoot } from "../human-decision-transport/discord-delivery-runtime.mjs";
import { sendTelegramViaOpenClaw } from "../telegram-notify/transport.mjs";

export class FleetScannerError extends Error {
  constructor(message, reasonCode = "fleet-scanner-error") {
    super(message);
    this.name = "FleetScannerError";
    this.reasonCode = reasonCode;
  }
}

function realpath(value) {
  return fs.realpathSync.native ? fs.realpathSync.native(value) : fs.realpathSync(value);
}

function safeTimestamp(issue) {
  const value = issue && typeof issue === "object" ? issue.created_at : null;
  if (typeof value !== "string") return null;
  const time = Date.parse(value);
  return Number.isNaN(time) ? null : new Date(time).toISOString();
}

function findRawIssue(items, issueNumber) {
  return items.find((item) => item && typeof item === "object" && item.number === issueNumber) ?? null;
}

export function activeFleetRepositories(registry) {
  return listRepositories(registry).filter((repository) => repository.state === "ACTIVE");
}

export function selectFleetCandidate(candidates) {
  const rank = (candidate) => (candidate.kind === "stale-running" ? 0 : 1);
  const sorted = [...candidates].sort((left, right) => {
    const rankOrder = rank(left) - rank(right);
    if (rankOrder !== 0) return rankOrder;
    const leftTime = left.createdAt ?? "9999-12-31T23:59:59.999Z";
    const rightTime = right.createdAt ?? "9999-12-31T23:59:59.999Z";
    const timeOrder = leftTime.localeCompare(rightTime);
    if (timeOrder !== 0) return timeOrder;
    const repoOrder = left.repository.identity.toLowerCase().localeCompare(right.repository.identity.toLowerCase());
    if (repoOrder !== 0) return repoOrder;
    return left.issueNumber - right.issueNumber;
  });
  return sorted[0] ?? null;
}

export function buildFleetScanResult({
  now,
  dryRun,
  activeRepositories,
  repositoryResults,
  selected,
  dispatchResult,
  reasonCode,
  autoOnboarding,
  workspaceJanitor,
  dispatchConsumer,
  staleRunningEvents,
}) {
  return {
    schemaVersion: FLEET_SCANNER_SCHEMA_VERSION,
    timestamp: now().toISOString(),
    dryRun,
    activeRepositoryCount: activeRepositories.length,
    scannedRepositoryCount: repositoryResults.filter((result) => result.scanned).length,
    candidateFound: Boolean(selected),
    selectedRepoKey: selected?.repository.repoKey ?? null,
    selectedRepository: selected?.repository.identity ?? null,
    selectedIssueNumber: selected?.issueNumber ?? null,
    dispatchInvoked: Boolean(dispatchResult),
    dispatchResult: dispatchResult ?? null,
    reasonCode,
    autoOnboarding: autoOnboarding ?? null,
    workspaceJanitor: workspaceJanitor ?? null,
    dispatchConsumer: dispatchConsumer ?? null,
    repositoryResults,
    staleRunningEvents: staleRunningEvents ?? [],
  };
}

function appendFleetScannerLogs(stateRoot, events) {
  if (typeof stateRoot !== "string" || stateRoot.length === 0 || events.length === 0) return;
  try {
    const logsDir = path.join(stateRoot, "logs");
    fs.mkdirSync(logsDir, { recursive: true, mode: 0o700 });
    if (fs.lstatSync(logsDir).isSymbolicLink()) return;
    const logPath = path.join(logsDir, "fleet-scanner.jsonl");
    for (const event of events) {
      fs.appendFileSync(
        logPath,
        `${JSON.stringify({
          event: event.event,
          repository: event.repository ?? null,
          issueNumber: event.issueNumber ?? null,
          runId: event.runId ?? null,
          reason: event.reason ?? null,
        })}\n`,
        { encoding: "utf8", mode: 0o600 },
      );
    }
  } catch {
    // Scanner observability must not fail the scan.
  }
}

function resolveRepoFromAuthorizationSync(repository, authorizationSync) {
  const repositories = authorizationSync?.repoMap?.repositories;
  const allowedRepos = authorizationSync?.config?.allowedRepos;
  if (!repositories || !allowedRepos) return null;
  const repoPath = repositories[repository.repoKey];
  if (!repoPath) throw new FleetScannerError("Fleet ACTIVE repository is missing from derived authorization map", "authorization-drift");
  const repoReal = realpath(repoPath);
  const allowed = new Set(allowedRepos.map((entry) => realpath(entry)));
  if (!allowed.has(repoReal)) {
    throw new FleetScannerError("Fleet ACTIVE repository is missing from derived authorization allowlist", "authorization-drift");
  }
  return repoPath;
}

function assertAuthorizedActiveRepository(repository, env, resolveRepo = resolveRepoFromMap, authorizationSync = null) {
  const synced = resolveRepoFromAuthorizationSync(repository, authorizationSync);
  const resolved = synced ?? resolveRepo(repository.repoKey, env);
  const resolvedReal = realpath(resolved);
  if (resolvedReal !== repository.local.realPath) {
    throw new FleetScannerError("Fleet repository path is not authorized by current repo map/allowlist", "authorization-drift");
  }
  return resolved;
}

function applyAuthorizationSyncEnv(env, authorizationSync) {
  const config = authorizationSync?.config;
  if (!config) return env;
  return {
    ...env,
    AGENT_KIT_OPENCLAW_REPO_MAP_FILE: config.repoMapFile,
    AGENT_KIT_ALLOWED_REPOS: config.allowedRepos.join(path.delimiter),
    AGENT_KIT_WORKTREE_ROOT: config.worktreeRoot,
    AGENT_KIT_STATE_ROOT: config.stateRoot,
  };
}

function candidateForRepository(repository, deps) {
  const resolveRepo = deps.resolveRepoFromMap ?? resolveRepoFromMap;
  try {
    assertAuthorizedActiveRepository(repository, deps.env, resolveRepo, deps.authorizationSync);
  } catch (error) {
    return {
      result: {
        repoKey: repository.repoKey,
        repository: repository.identity,
        state: repository.state,
        scanned: false,
        candidateFound: false,
        candidateIssueNumber: null,
        reasonCode: error instanceof FleetScannerError ? error.reasonCode : "authorization-failed",
      },
      candidate: null,
    };
  }

  let items = [];
  let githubReadFailed = false;
  try {
    items = (deps.listOpenIssues ?? listOpenIssues)({
      githubRepo: repository.identity,
      execText: deps.execText,
      env: deps.env,
    });
  } catch {
    githubReadFailed = true;
  }

  let selected = {
    candidateFound: false,
    candidateIssueNumber: null,
    eligibilityResult: "not-found",
    reasonCode: githubReadFailed ? "github-read-failed" : "no-eligible-issue",
  };
  if (!githubReadFailed) {
    try {
      selected = selectEligibleIssue(items);
    } catch {
      selected = {
        candidateFound: false,
        candidateIssueNumber: null,
        eligibilityResult: "not-found",
        reasonCode: "github-issue-response-invalid",
      };
    }
  }

  const stateRoot = deps.env?.AGENT_KIT_STATE_ROOT;
  let staleFound = false;
  if (typeof stateRoot === "string" && stateRoot.length > 0) {
    try {
      const stale = findStaleRunningIssue({
        stateRoot,
        githubRepo: repository.identity,
        items,
        now: deps.now?.() ?? new Date(),
        isPidAlive: deps.isPidAlive,
        onEvent: deps.onStaleRunningEvent,
        fetchIssue: (issueNumber) =>
          fetchIssue({
            githubRepo: repository.identity,
            issueNumber,
            execText: deps.execText,
            env: deps.env,
          }),
        writeClaimExists: (claimOptions) => {
          try {
            return writeClaimExists(claimOptions);
          } catch {
            return true;
          }
        },
      });
      if (stale.candidateFound) {
        selected = stale;
        staleFound = true;
      }
    } catch {
      deps.onStaleRunningEvent?.({
        event: "stale-running-failed",
        repository: repository.identity,
        issueNumber: null,
        runId: null,
        reason: "claim-enumeration-failed",
      });
    }
  }

  if (!selected.candidateFound && githubReadFailed) {
    return {
      result: {
        repoKey: repository.repoKey,
        repository: repository.identity,
        state: repository.state,
        scanned: true,
        candidateFound: false,
        candidateIssueNumber: null,
        reasonCode: "github-read-failed",
      },
      candidate: null,
    };
  }

  const result = {
    repoKey: repository.repoKey,
    repository: repository.identity,
    state: repository.state,
    scanned: true,
    candidateFound: selected.candidateFound,
    candidateIssueNumber: selected.candidateIssueNumber,
    reasonCode: selected.reasonCode,
  };
  if (!selected.candidateFound) return { result, candidate: null };

  const raw = findRawIssue(items, selected.candidateIssueNumber);
  return {
    result,
    candidate: {
      repository,
      issueNumber: selected.candidateIssueNumber,
      createdAt: safeTimestamp(raw),
      kind: staleFound ? "stale-running" : "ready",
    },
  };
}

export async function runFleetScan(options = {}) {
  const now = options.now ?? (() => new Date());
  let env = options.env ?? process.env;
  const dryRun = Boolean(options.dryRun);
  let registry;
  try {
    registry = options.registry ?? (await (options.loadRegistry ?? loadRegistry)({ registryPath: options.registryPath }));
  } catch (error) {
    throw new FleetScannerError(error instanceof Error ? error.message : String(error), "registry-untrusted");
  }

  let autoOnboarding = null;
  if (options.enableAutoOnboarding || options.autoOnboard) {
    const auto = options.autoOnboard ?? runFleetAutoOnboardingCycle;
    autoOnboarding = await auto({
      registry,
      env,
      dryRun,
      fleetRoot: options.fleetRoot,
      checks: options.onboardingChecks,
      syncAuthorization: options.syncAuthorization,
      baseConfig: options.baseConfig,
      persistAuthorization: options.persistAuthorization,
      registryPath: options.registryPath,
    });
    registry = autoOnboarding.registry ?? registry;
    env = applyAuthorizationSyncEnv(env, autoOnboarding.authorizationSync);
  }
  const authorizationSync = autoOnboarding?.authorizationSync ?? null;

  if (!dryRun && typeof env.AGENT_KIT_STATE_ROOT === "string") {
    const recover = options.recoverIncompleteMergeApprovals ?? recoverIncompleteMergeApprovals;
    try {
      await recover({
        stateRoot: env.AGENT_KIT_STATE_ROOT,
        deliver:
          options.deliverTelegramNotification ??
          (async (payload) =>
            deliverTelegramNotification({
              stateRoot: env.AGENT_KIT_STATE_ROOT,
              event: payload.event,
              resend: Boolean(payload.resend),
              send: (message, sendOptions = {}) => sendTelegramViaOpenClaw(message, { ...sendOptions }),
            })),
      });
    } catch {
      // Merge recovery is bounded and retried on the next scanner tick.
    }
    const authority = readHumanDecisionAuthorityFromStateRoot(env.AGENT_KIT_STATE_ROOT);
    if (authority.ok && authority.authorityTransport === "discord") {
      try {
        await (options.reconcileDiscordDeliveries ?? reconcileDiscordForStateRoot)({
          stateRoot: env.AGENT_KIT_STATE_ROOT,
          authority,
          env,
          loadFleetRegistry: async () => registry,
        });
      } catch {
        // Discord delivery reconcile is idempotent and retried on the next scanner tick.
      }
    }
  }

  let workspaceJanitor = null;
  if (
    options.workspaceJanitor &&
    shouldRunPeriodicJanitor({
      now: now().toISOString(),
      lastJanitorAt: options.lastJanitorAt ?? null,
      intervalMs: options.janitorIntervalMs,
    })
  ) {
    workspaceJanitor = options.workspaceJanitor({ registry, dryRun, env });
  }

  let dispatchConsumer = null;
  if (options.consumeDispatchRequests && !dryRun) {
    dispatchConsumer = await (options.dispatchConsumer ?? consumeOneDispatchRequest)({
      stateRoot: env.AGENT_KIT_STATE_ROOT,
      registry,
      env,
      execText: options.execText,
      kitRoot: options.kitRoot,
    });
    if (dispatchConsumer.result === "consumed") {
      return buildFleetScanResult({
        now,
        dryRun,
        activeRepositories: activeFleetRepositories(registry),
        repositoryResults: [],
        selected: null,
        dispatchResult: dispatchConsumer,
        reasonCode: `dispatch-${dispatchConsumer.result}`,
        autoOnboarding: autoOnboarding?.summary ?? null,
        workspaceJanitor,
        dispatchConsumer,
        staleRunningEvents: [],
      });
    }
  }

  const staleRunningEvents = [];
  const onStaleRunningEvent = (event) => {
    staleRunningEvents.push(event);
    appendFleetScannerLogs(env.AGENT_KIT_STATE_ROOT, [event]);
  };

  const activeRepositories = activeFleetRepositories(registry);
  if (activeRepositories.length === 0) {
    return buildFleetScanResult({
      now,
      dryRun,
      activeRepositories,
      repositoryResults: [],
      selected: null,
      dispatchResult: null,
      reasonCode: "no-active-repository",
      autoOnboarding: autoOnboarding?.summary ?? null,
      workspaceJanitor,
      dispatchConsumer,
      staleRunningEvents,
    });
  }

  const repositoryResults = [];
  const candidates = [];
  for (const repository of activeRepositories) {
    const { result, candidate } = candidateForRepository(repository, {
      ...options,
      env,
      authorizationSync,
      onStaleRunningEvent,
    });
    repositoryResults.push(result);
    if (candidate) candidates.push(candidate);
  }

  const selected = selectFleetCandidate(candidates);
  if (!selected) {
    return buildFleetScanResult({
      now,
      dryRun,
      activeRepositories,
      repositoryResults,
      selected: null,
      dispatchResult: null,
      reasonCode: "no-eligible-issue",
      autoOnboarding: autoOnboarding?.summary ?? null,
      workspaceJanitor,
      dispatchConsumer,
      staleRunningEvents,
    });
  }

  if (dryRun) {
    return buildFleetScanResult({
      now,
      dryRun,
      activeRepositories,
      repositoryResults,
      selected,
      dispatchResult: null,
      reasonCode: "dry-run-candidate-selected",
      autoOnboarding: autoOnboarding?.summary ?? null,
      workspaceJanitor,
      dispatchConsumer,
      staleRunningEvents,
    });
  }

  const dispatch = options.runIssueScan ?? runIssueScan;
  const dispatchResult = dispatch({
    repoKey: selected.repository.repoKey,
    env,
    execText: options.execText,
    now,
    kitRoot: options.kitRoot,
    isPidAlive: options.isPidAlive,
    onStaleRunningEvent,
    onRepositorySync: (event) => appendFleetScannerLogs(env.AGENT_KIT_STATE_ROOT, [event]),
  });
  return buildFleetScanResult({
    now,
    dryRun,
    activeRepositories,
    repositoryResults,
    selected,
    dispatchResult,
    reasonCode: "dispatched",
    autoOnboarding: autoOnboarding?.summary ?? null,
    workspaceJanitor,
    dispatchConsumer,
    staleRunningEvents,
  });
}

export function resolveFleetScannerScript(kitRoot) {
  const scannerPath = path.join(kitRoot, "scripts", "fleet-scanner.mjs");
  if (!fs.existsSync(scannerPath)) throw new Error("Fleet scanner script does not exist");
  const stat = fs.lstatSync(scannerPath);
  if (stat.isSymbolicLink()) throw new Error("Fleet scanner script must not be a symlink");
  if (!stat.isFile()) throw new Error("Fleet scanner script must be a regular file");
  const rootReal = realpath(kitRoot);
  const scannerReal = realpath(scannerPath);
  if (!scannerReal.startsWith(`${rootReal}${path.sep}`)) throw new Error("Fleet scanner script must stay inside kit root");
  return scannerPath;
}
