import fs from "node:fs";
import path from "node:path";
import { acquireGlobalLock } from "../codex-runner/lock.mjs";
import { parseGitHubRepo } from "../codex-runner/preflight.mjs";
import { isInside } from "../codex-runner/worktree.mjs";
import { getRepository, loadRegistry } from "../fleet-registry/registry.mjs";
import { claimPath, readClaimMetadata, splitGitHubRepo as splitClaimRepo } from "../issue-scanner/claim.mjs";
import { defaultExecText, githubIdentityPreflight, readOriginUrl, resolveGhBinary } from "../issue-scanner/github.mjs";
import { fetchIssue, patchIssueLabels } from "../issue-scanner/labels.mjs";
import { kitRepositoryRoot, validateStateRoot } from "../issue-scanner/state-root.mjs";
import { resolveRepoFromMap } from "../openclaw/repo-map.mjs";
import { deliverTelegramNotification } from "../telegram-notify/delivery.mjs";
import { deriveTelegramNotificationEvent } from "../telegram-notify/derive.mjs";
import { sendTelegramViaOpenClaw } from "../telegram-notify/transport.mjs";
import { supersedePendingActionInteractionsForIssue } from "../telegram-actions/bridge.mjs";
import { readWriteClaim, splitGitHubRepo, writeClaimPath } from "../write-runner/claim.mjs";
import { acquireDurableArtifactLock, acquireIssueWriteClaimLock } from "../dispatch-consumer/state-lock.mjs";
import { scanWorktreeSymlinks } from "../write-runner/symlink.mjs";
import { plannedWriteWorktreePath, validateWorktreeRoot } from "../write-runner/worktree.mjs";

const ALLOWED_RECOVERY_REASONS = new Set([
  "verification-environment-missing",
  "toolchain-dependency-missing",
  "verification-environment-failed",
  "trusted-generated-environment-inspection-failed",
  "safe-runtime-interruption",
]);

const SUCCESS_STATES = new Set(["committed", "pushed", "pr-open", "merged"]);

function nowIso(now) {
  return (now ?? (() => new Date()))().toISOString();
}

function result(fields) {
  const now = fields.now ?? (() => new Date());
  return {
    schemaVersion: 1,
    timestamp: now().toISOString(),
    repoKey: fields.repoKey,
    issueNumber: fields.issueNumber,
    result: fields.result,
    reasonCode: fields.reasonCode ?? null,
    oldAttemptState: fields.oldAttemptState ?? null,
    oldWorktreePreservation: fields.oldWorktreePreservation ?? null,
    issueState: fields.issueState ?? null,
    approvalGenerated: Boolean(fields.approvalGenerated),
    approvalDelivered: Boolean(fields.approvalDelivered),
    actionInteractionsSuperseded: fields.actionInteractionsSuperseded ?? 0,
    claimArchived: Boolean(fields.claimArchived),
  };
}

function archiveRoot(stateRoot) {
  const dir = path.join(stateRoot, "write-claims-superseded");
  if (!isInside(dir, stateRoot)) throw new Error("Superseded claim path escaped state root");
  return dir;
}

function supersededClaimDir(stateRoot, owner, name, issueNumber, runId) {
  const target = path.join(archiveRoot(stateRoot), `${owner}--${name}`, `issue-${issueNumber}`, runId);
  if (!isInside(target, stateRoot)) throw new Error("Superseded claim path escaped state root");
  return target;
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = path.join(path.dirname(file), `${path.basename(file)}.${process.pid}.${Date.now()}.tmp`);
  fs.writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temp, file);
}

function archivedClaimExists(stateRoot, owner, name, issueNumber) {
  const dir = path.join(archiveRoot(stateRoot), `${owner}--${name}`, `issue-${issueNumber}`);
  if (!fs.existsSync(dir)) return false;
  return fs.readdirSync(dir, { withFileTypes: true }).some((entry) => entry.isDirectory());
}

function archiveClaimDirectory({ stateRoot, githubRepo, issueNumber, claim, reasonCode, oldWorktreePath, now }) {
  const { owner, name } = splitGitHubRepo(githubRepo);
  const source = writeClaimPath(stateRoot, owner, name, issueNumber);
  const target = supersededClaimDir(stateRoot, owner, name, issueNumber, String(claim.runId));
  if (fs.existsSync(target)) return { archived: false, target };
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  const supersededAt = nowIso(now);
  const claimFile = path.join(source, "claim.json");
  const releaseIssue = acquireIssueWriteClaimLock(stateRoot, owner, name, issueNumber);
  if (!releaseIssue) throw new Error("Write claim Issue lifecycle is locked by another operation");
  const releaseClaim = acquireDurableArtifactLock(claimFile);
  if (!releaseClaim) { releaseIssue(); throw new Error("Write claim is locked by another lifecycle operation"); }
  let moved = false;
  try {
  const current = readJson(claimFile);
  if (String(current.runId) !== String(claim.runId) || current.state !== claim.state || current.repositoryOwner !== owner || current.repositoryName !== name || current.issueNumber !== issueNumber) throw new Error("Write claim changed before recovery archive");
  const next = {
    ...current,
    state: "superseded",
    reasonCode,
    supersededReasonCode: reasonCode,
    supersededAt,
    attemptId: claim.attemptId ?? String(claim.runId),
    supersededByAttemptId: "next",
    oldWorktreePreservation: "PRESERVE_UNSAFE_REPAIR",
  };
  writeJson(claimFile, next);
  writeJson(path.join(source, "recovery.json"), {
    schemaVersion: 1,
    repositoryOwner: owner,
    repositoryName: name,
    issueNumber,
    runId: String(claim.runId),
    recoveryReasonCode: reasonCode,
    supersededAt,
    oldWorktreePathReference: oldWorktreePath ? "preserved-managed-worktree" : "unknown",
    oldWorktreePreservation: "PRESERVE_UNSAFE_REPAIR",
    committed: false,
    pullRequestNumber: null,
  });
  fs.renameSync(source, target);
  moved = true;
  return { archived: true, target };
  } finally {
    releaseClaim(moved ? path.join(target, "claim.json") : undefined);
    releaseIssue();
  }
}

function activeLabels(labels) {
  return (labels ?? []).map((label) => (typeof label === "string" ? label : label?.name)).filter(Boolean);
}

function readOnlyClaimOrNull(stateRoot, githubRepo, issueNumber) {
  try {
    const { owner, name } = splitClaimRepo(githubRepo);
    return readClaimMetadata(claimPath(stateRoot, owner, name, issueNumber));
  } catch {
    return null;
  }
}

function isTrustedGeneratedEnvironmentInspectionFailure({ options, context, claim }) {
  if (options.reasonCode !== "trusted-generated-environment-inspection-failed") return false;
  if (claim?.state !== "blocked" || claim?.reasonCode !== "symlink-escape-detected") return false;
  if (!context.oldWorktreePath || !fs.existsSync(context.oldWorktreePath)) return false;
  try {
    return scanWorktreeSymlinks(context.oldWorktreePath).ok === true;
  } catch {
    return false;
  }
}

async function defaultContext(options) {
  const env = options.env ?? process.env;
  const execText = options.execText ?? defaultExecText;
  const repoPath = resolveRepoFromMap(options.repoKey, env);
  const githubRepo = parseGitHubRepo(readOriginUrl({ repoPath, execText, env }));
  githubIdentityPreflight({ githubRepo, execText, env });
  const stateRoot = validateStateRoot(env, { sourceRepo: repoPath, allowedReposText: env.AGENT_KIT_ALLOWED_REPOS, kitRoot: options.kitRoot ?? kitRepositoryRoot() });
  validateWorktreeRoot(env, repoPath, env.AGENT_KIT_ALLOWED_REPOS ?? "");
  const registry = await (options.loadRegistry ?? loadRegistry)();
  const { owner, name } = splitGitHubRepo(githubRepo);
  const repository = getRepository(registry, `${owner}/${name}`);
  const repoReal = fs.realpathSync(repoPath);
  const fleetState = repository?.state ?? "UNKNOWN";
  const authorized = repository?.state === "ACTIVE" && repository?.local?.realPath === repoReal;
  const issue = fetchIssue({ githubRepo, issueNumber: options.issueNumber, execText, env });
  const oldClaim = readWriteClaim({ stateRoot, githubRepo, issueNumber: options.issueNumber });
  const oldWorktreePath = plannedWriteWorktreePath(env.AGENT_KIT_WORKTREE_ROOT, githubRepo, options.issueNumber, String(oldClaim.runId));
  return {
    stateRoot,
    repoPath,
    githubRepo,
    fleetState,
    authorized,
    issue,
    readOnlyClaim: readOnlyClaimOrNull(stateRoot, githubRepo, options.issueNumber),
    oldWorktreePath,
    activeExecution: false,
    execText,
    env,
  };
}

function validateEligibility({ options, context, claim }) {
  if (!ALLOWED_RECOVERY_REASONS.has(options.reasonCode)) return "recovery-reason-not-allowed";
  if (context.fleetState !== "ACTIVE") return "fleet-repository-not-active";
  if (!context.authorized) return "repository-not-authorized";
  if (!context.issue || context.issue.state !== "OPEN") return "issue-not-open";
  const labels = activeLabels(context.issue.labels);
  if (!claim) return "write-claim-missing";
  if (claim.repositoryOwner !== splitGitHubRepo(context.githubRepo).owner || claim.repositoryName !== splitGitHubRepo(context.githubRepo).name || claim.issueNumber !== options.issueNumber) return "claim-identity-mismatch";
  if (context.readOnlyClaim?.state !== "analyzed") return "read-only-analysis-missing";
  if (SUCCESS_STATES.has(claim.state) || claim.pullRequestNumber || claim.commitSha) return "successful-attempt-not-recoverable";
  const generatedEnvFalsePositive = isTrustedGeneratedEnvironmentInspectionFailure({ options, context, claim });
  const expectedLabel = generatedEnvFalsePositive ? "agent:blocked" : "agent:implementing";
  if (labels.length !== 1 || labels[0] !== expectedLabel) return "issue-state-not-recoverable";
  if ((claim.state === "blocked" && !generatedEnvFalsePositive) || claim.state === "failed" || claim.state === "superseded") return "attempt-already-terminal";
  if (context.activeExecution) return "active-execution-present";
  return null;
}

export async function runTrustedWriteAttemptRecovery(options) {
  const now = options.now ?? (() => new Date());
  const context = options.context ? { ...options.context, stateRoot: options.env?.AGENT_KIT_STATE_ROOT } : await defaultContext(options);
  const stateRoot = context.stateRoot ?? options.env?.AGENT_KIT_STATE_ROOT;
  if (!stateRoot) throw new Error("AGENT_KIT_STATE_ROOT is required");
  const { owner, name } = splitGitHubRepo(context.githubRepo);
  const activeClaimPath = writeClaimPath(stateRoot, owner, name, options.issueNumber);

  if (!fs.existsSync(activeClaimPath) && activeLabels(context.issue?.labels).includes("agent:analyzed") && archivedClaimExists(stateRoot, owner, name, options.issueNumber)) {
    const event = deriveTelegramNotificationEvent({ repoKey: options.repoKey, githubRepo: context.githubRepo, issue: context.issue, readOnlyClaim: context.readOnlyClaim, writeClaim: null });
    const notification = event
      ? await deliverTelegramNotification({
          stateRoot,
          event: { ...event, message: retryMessage(event.repositoryName, event.issueNumber, options.reasonCode) },
          send: options.sendTelegram ?? ((message, sendOptions = {}) => sendTelegramViaOpenClaw(message, { ...sendOptions, env: options.env ?? process.env })),
          now,
        })
      : null;
    return result({ now, repoKey: options.repoKey, issueNumber: options.issueNumber, result: "already-recovered", issueState: "agent:analyzed", approvalGenerated: Boolean(event), approvalDelivered: notification?.delivered === true });
  }

  let claim;
  try {
    claim = readWriteClaim({ stateRoot, githubRepo: context.githubRepo, issueNumber: options.issueNumber });
  } catch {
    return result({ now, repoKey: options.repoKey, issueNumber: options.issueNumber, result: "blocked", reasonCode: "write-claim-missing" });
  }
  const blocked = validateEligibility({ options, context, claim });
  if (blocked) return result({ now, repoKey: options.repoKey, issueNumber: options.issueNumber, result: "blocked", reasonCode: blocked });

  let lock = null;
  try {
    lock = options.lock ?? acquireGlobalLock({ action: "trusted-write-attempt-recovery", githubRepo: context.githubRepo, issueNumber: options.issueNumber }, { env: options.env ?? process.env, recoverStale: false, now: now() });
  } catch {
    return result({ now, repoKey: options.repoKey, issueNumber: options.issueNumber, result: "blocked", reasonCode: "active-execution-present" });
  }
  try {
    const archived = archiveClaimDirectory({ stateRoot, githubRepo: context.githubRepo, issueNumber: options.issueNumber, claim, reasonCode: options.reasonCode, oldWorktreePath: context.oldWorktreePath, now });
    const superseded = supersedePendingActionInteractionsForIssue({ stateRoot, githubRepo: context.githubRepo, repoKey: options.repoKey, issueNumber: options.issueNumber, reasonCode: "write-attempt-recovered", now: now() });
    const currentAgentLabel = activeLabels(context.issue.labels)[0] ?? "agent:implementing";
    await (options.transitionLabels ?? defaultTransitionLabels)({ githubRepo: context.githubRepo, issueNumber: options.issueNumber, remove: currentAgentLabel, add: "agent:analyzed", execText: context.execText, env: context.env });
    const analyzedIssue = { ...context.issue, labels: ["agent:analyzed"] };
    const event = deriveTelegramNotificationEvent({ repoKey: options.repoKey, githubRepo: context.githubRepo, issue: analyzedIssue, readOnlyClaim: context.readOnlyClaim, writeClaim: null });
    const notification = event
      ? await deliverTelegramNotification({
          stateRoot,
          resend: false,
          event: { ...event, message: retryMessage(event.repositoryName, event.issueNumber, options.reasonCode) },
          send: options.sendTelegram ?? ((message, sendOptions = {}) => sendTelegramViaOpenClaw(message, { ...sendOptions, env: options.env ?? process.env })),
          now,
        })
      : null;
    return result({
      now,
      repoKey: options.repoKey,
      issueNumber: options.issueNumber,
      result: "recovered",
      oldAttemptState: "superseded",
      oldWorktreePreservation: "PRESERVE_UNSAFE_REPAIR",
      issueState: "agent:analyzed",
      approvalGenerated: Boolean(event),
      approvalDelivered: notification?.delivered === true,
      actionInteractionsSuperseded: superseded,
      claimArchived: archived.archived || fs.existsSync(archived.target),
    });
  } finally {
    lock?.release?.();
  }
}

function retryMessage(repositoryName, issueNumber, reasonCode) {
  return (
    `Agent write retry approval needed\n` +
    `Repository: ${repositoryName}\n` +
    `Issue: #${issueNumber}\n` +
    `Previous attempt: safely superseded\n` +
    `Reason: ${reasonCode}\n` +
    `Evidence: old claim and dirty worktree preserved\n` +
    `Action: approve only if a fresh managed worktree retry is appropriate`
  );
}

async function defaultTransitionLabels({ githubRepo, issueNumber, remove, add, execText = defaultExecText, env = process.env }) {
  const issue = fetchIssue({ githubRepo, issueNumber, execText, env });
  const labels = activeLabels(issue.labels).filter((label) => label !== remove);
  if (!labels.includes(add)) labels.push(add);
  patchIssueLabels({ githubRepo, issueNumber, labels, execText, env });
}
