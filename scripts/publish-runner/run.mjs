import { randomUUID } from "node:crypto";
import { acquireGlobalLock } from "../codex-runner/lock.mjs";
import { parseGitHubRepo } from "../codex-runner/preflight.mjs";
import { githubIdentityPreflight, readOriginUrl, defaultExecText, resolveGhBinary } from "../issue-scanner/github.mjs";
import { fetchIssue } from "../issue-scanner/labels.mjs";
import { kitRepositoryRoot, validateStateRoot } from "../issue-scanner/state-root.mjs";
import { resolveRepoFromMap } from "../openclaw/repo-map.mjs";
import { updateWriteClaim } from "../write-runner/claim.mjs";
import { assertWriteLabelsConfigured, transitionWriteAgentLabel, transitionToFailed } from "../write-runner/labels.mjs";
import { parsePublishRunnerArgs } from "./cli.mjs";
import {
  BLOCKED_REASON_CODES,
  DRY_RUN_ELIGIBLE_REASON_CODE,
  EX_BLOCKED,
  EX_CLAIM_TERMINAL,
  EX_CONFIG,
  EX_FAILED,
  EX_GITHUB,
  EX_INTERNAL,
  EX_LABEL_LIFECYCLE,
  EX_LOCK_CONFLICT,
  EX_OK,
  EX_PREFLIGHT,
  EX_USAGE,
  FAILED_REASON_CODES,
  IMPLEMENTING_LABEL,
  KILL_SWITCH_ENABLED_VALUE,
  KILL_SWITCH_ENV,
  LOCK_ACTION,
  PR_OPEN_LABEL,
  PR_OPEN_REASON_CODE,
  PUSHED_REASON_CODE,
  implementationBranchName,
} from "./constants.mjs";
import { evaluatePublishEligibility, revalidatePublishIssue } from "./preflight.mjs";
import { createDraftPr, pushFixedBranch, readRemoteSha, verifyDraftPr } from "./publish.mjs";
import { buildPublishRunnerResult, printPublishRunnerResult } from "./result.mjs";

export class PublishRunnerError extends Error {
  constructor(message, exitCode, reasonCode) {
    super(message);
    this.name = "PublishRunnerError";
    this.exitCode = exitCode;
    this.reasonCode = reasonCode;
  }
}

const REASON_EXIT_CODES = Object.freeze({
  "remote-publish-disabled": EX_CONFIG,
  "global-execution-lock-conflict": EX_LOCK_CONFLICT,
  "claim-update-failed": EX_CLAIM_TERMINAL,
  "github-label-update-failed": EX_LABEL_LIFECYCLE,
  "repository-preflight-failed": EX_PREFLIGHT,
});

function defaultRunId() {
  return `${new Date().toISOString().replace(/[:.]/g, "-")}-${process.pid}-${randomUUID().slice(0, 8)}`;
}

function reasonCodeOf(error) {
  if (error && typeof error === "object" && "reasonCode" in error) {
    const value = error.reasonCode;
    if (typeof value === "string" && value.length > 0) return value;
  }
  return null;
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}

export function exitCodeForReason(reasonCode) {
  if (!reasonCode) return EX_OK;
  if (Object.hasOwn(REASON_EXIT_CODES, reasonCode)) return REASON_EXIT_CODES[reasonCode];
  if (FAILED_REASON_CODES.includes(reasonCode)) return EX_FAILED;
  if (BLOCKED_REASON_CODES.includes(reasonCode)) return EX_BLOCKED;
  return EX_INTERNAL;
}

export function exitCodeForResult(result) {
  if (result.dryRun) return result.result === "dry-run" && result.reasonCode === DRY_RUN_ELIGIBLE_REASON_CODE ? EX_OK : exitCodeForReason(result.reasonCode);
  if (result.result === "pr-open") return EX_OK;
  return exitCodeForReason(result.reasonCode);
}

function optionalStateRoot(env, options) {
  if (!env.AGENT_KIT_STATE_ROOT) return null;
  try {
    return validateStateRoot(env, { sourceRepo: options.repoPath, allowedReposText: env.AGENT_KIT_ALLOWED_REPOS, kitRoot: options.kitRoot });
  } catch {
    return null;
  }
}

export function runPublishRunner(options) {
  const env = options.env ?? process.env;
  const now = options.now ?? (() => new Date());
  const execText = options.execText ?? defaultExecText;
  const dryRun = Boolean(options.dryRun);
  const runId = options.runId ?? defaultRunId();
  const kitRoot = options.kitRoot ?? kitRepositoryRoot();
  const issueNumber = options.issueNumber;
  const branchName = implementationBranchName(issueNumber);

  let repoPath;
  try {
    repoPath = resolveRepoFromMap(options.repoKey, env);
  } catch (error) {
    throw new PublishRunnerError(messageOf(error), EX_CONFIG);
  }
  let githubRepo;
  try {
    githubRepo = parseGitHubRepo(readOriginUrl({ repoPath, execText, env }));
    githubIdentityPreflight({ githubRepo, execText, env });
  } catch (error) {
    throw new PublishRunnerError(messageOf(error), EX_PREFLIGHT);
  }
  let issue;
  try {
    issue = fetchIssue({ githubRepo, issueNumber, execText, env });
  } catch (error) {
    throw new PublishRunnerError(messageOf(error), EX_GITHUB, reasonCodeOf(error) ?? "issue-not-found-before-run");
  }

  if (dryRun) {
    return dryRunResult({ env, now, execText, repoKey: options.repoKey, repoPath, githubRepo, issueNumber, issue, stateRoot: optionalStateRoot(env, { repoPath, kitRoot }), gitPreflight: options.gitPreflight, runId });
  }
  if (env[KILL_SWITCH_ENV] !== KILL_SWITCH_ENABLED_VALUE) {
    throw new PublishRunnerError(`Remote publish is disabled. Set ${KILL_SWITCH_ENV} to enable it.`, EX_CONFIG, "remote-publish-disabled");
  }
  let stateRoot;
  try {
    stateRoot = validateStateRoot(env, { sourceRepo: repoPath, allowedReposText: env.AGENT_KIT_ALLOWED_REPOS, kitRoot });
  } catch (error) {
    throw new PublishRunnerError(messageOf(error), EX_CONFIG);
  }
  const evaluateEligibility = options.evaluateEligibility ?? evaluatePublishEligibility;
  const eligibility = evaluateEligibility({ repoPath, githubRepo, issueNumber, issue, stateRoot, execText, env, gitPreflight: options.gitPreflight });
  if (!eligibility.ok) return result({ now, runId, repoKey: options.repoKey, issueNumber, reasonCode: eligibility.reasonCode, claimState: eligibility.claim?.state ?? null, issueState: "agent:implementing", result: "blocked" });

  let lock;
  try {
    lock = acquireGlobalLock({ action: LOCK_ACTION, githubRepo, issueNumber }, { env, recoverStale: false, now: now() });
  } catch (error) {
    throw new PublishRunnerError(messageOf(error), EX_LOCK_CONFLICT, "global-execution-lock-conflict");
  }
  if (options.installSignalHandlers) installSignalHandlers(lock);
  try {
    return runUnderLock({ env, now, execText, repoKey: options.repoKey, repoPath, githubRepo, issueNumber, branchName, stateRoot, runId, gitPreflight: options.gitPreflight, evaluateEligibility, pushBranch: options.pushBranch ?? pushFixedBranch, readRemote: options.readRemoteSha ?? readRemoteSha, createPr: options.createDraftPr ?? createDraftPr, verifyPr: options.verifyDraftPr ?? verifyDraftPr });
  } finally {
    lock.release();
  }
}

function result(fields) {
  const { now, ...safeFields } = fields;
  return buildPublishRunnerResult({ timestamp: now().toISOString(), ...safeFields });
}

function dryRunResult(context) {
  const evaluateEligibility = context.evaluateEligibility ?? evaluatePublishEligibility;
  const eligibility = evaluateEligibility({ repoPath: context.repoPath, githubRepo: context.githubRepo, issueNumber: context.issueNumber, issue: context.issue, stateRoot: context.stateRoot, execText: context.execText, env: context.env, gitPreflight: context.gitPreflight });
  return result({ now: context.now, runId: context.runId, repoKey: context.repoKey, issueNumber: context.issueNumber, dryRun: true, result: "dry-run", reasonCode: eligibility.ok ? DRY_RUN_ELIGIBLE_REASON_CODE : eligibility.reasonCode, claimState: eligibility.claim?.state ?? null, issueState: "agent:implementing" });
}

function installSignalHandlers(lock) {
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.once(signal, () => {
      lock.release();
      process.kill(process.pid, signal);
    });
  }
}

function runUnderLock(context) {
  const { env, now, execText, githubRepo, issueNumber, stateRoot, branchName } = context;
  const claimKey = { stateRoot, githubRepo, issueNumber };
  const issue = fetchIssue({ githubRepo, issueNumber, execText, env });
  const recheck = revalidatePublishIssue(issue, issueNumber);
  if (!recheck.ok) return result({ now, runId: context.runId, repoKey: context.repoKey, issueNumber, result: "blocked", reasonCode: recheck.reasonCode, claimState: null, issueState: "agent:implementing" });
  assertWriteLabelsConfigured({ githubRepo, execText, env });
  assertPrOpenLabelConfigured({ githubRepo, execText, env });
  const eligibility = context.evaluateEligibility({ repoPath: context.repoPath, githubRepo, issueNumber, issue, stateRoot, execText, env, gitPreflight: context.gitPreflight });
  if (!eligibility.ok) return result({ now, runId: context.runId, repoKey: context.repoKey, issueNumber, result: "blocked", reasonCode: eligibility.reasonCode, claimState: eligibility.claim?.state ?? null, issueState: "agent:implementing" });
  const claim = eligibility.claim;
  const claimRunId = String(claim.runId);
  let pushed = false;
  try {
    context.pushBranch({ worktreePath: eligibility.worktreePath, branchName, env });
    pushed = true;
  } catch {
    failClaimAndIssue({ claimKey, claimRunId, expectedState: "committed", reasonCode: "push-failed", issue, githubRepo, issueNumber, execText, env, now });
    return result({ now, runId: context.runId, repoKey: context.repoKey, issueNumber, result: "failed", reasonCode: "push-failed", claimState: "failed", issueState: "agent:failed", pushAttempted: true });
  }
  const remoteSha = context.readRemote({ worktreePath: eligibility.worktreePath, branchName, env });
  if (remoteSha !== claim.commitSha) {
    failClaimAndIssue({ claimKey, claimRunId, expectedState: "committed", reasonCode: "remote-sha-mismatch", issue, githubRepo, issueNumber, execText, env, now });
    return result({ now, runId: context.runId, repoKey: context.repoKey, issueNumber, result: "failed", reasonCode: "remote-sha-mismatch", claimState: "failed", issueState: "agent:failed", pushAttempted: true, pushSucceeded: true });
  }
  updateWriteClaim({ ...claimKey, expectedRunId: claimRunId, expectedState: "committed", toState: "pushed", now: now(), patch: { reasonCode: PUSHED_REASON_CODE } });
  try {
    context.createPr({ githubRepo, issueNumber, base: eligibility.git.defaultBranch, head: branchName, claim, execText, env });
    const pr = context.verifyPr({ githubRepo, branchName, defaultBranch: eligibility.git.defaultBranch, commitSha: claim.commitSha, execText, env });
    transitionWriteAgentLabel({ githubRepo, issueNumber, currentLabels: issue.labels, expectedCurrentState: IMPLEMENTING_LABEL, targetAgentLabel: PR_OPEN_LABEL, execText, env });
    updateWriteClaim({ ...claimKey, expectedRunId: claimRunId, expectedState: "pushed", toState: "pr-open", now: now(), patch: { reasonCode: PR_OPEN_REASON_CODE, pullRequestNumber: pr.number } });
    return result({ now, runId: context.runId, repoKey: context.repoKey, issueNumber, result: "pr-open", reasonCode: PR_OPEN_REASON_CODE, claimState: "pr-open", issueState: "agent:pr-open", pushAttempted: true, pushSucceeded: true, draftPrCreated: true, pullRequestNumber: pr.number });
  } catch (error) {
    try {
      updateWriteClaim({ ...claimKey, expectedRunId: claimRunId, expectedState: "pushed", toState: "failed", now: now(), patch: { reasonCode: reasonCodeOf(error) ?? "draft-pr-create-failed" } });
    } catch {}
    try {
      transitionToFailed({ githubRepo, issueNumber, currentLabels: issue.labels, expectedCurrentState: IMPLEMENTING_LABEL, execText, env });
    } catch {}
    return result({ now, runId: context.runId, repoKey: context.repoKey, issueNumber, result: "failed", reasonCode: reasonCodeOf(error) ?? "draft-pr-create-failed", claimState: "failed", issueState: "agent:failed", pushAttempted: true, pushSucceeded: true, draftPrCreated: false });
  }
}

function assertPrOpenLabelConfigured({ githubRepo, execText, env }) {
  const gh = resolveGhBinary(env);
  const raw = execText(gh, ["api", `repos/${githubRepo}/labels?per_page=100`, "--paginate"]);
  const parsed = JSON.parse(raw);
  if (!Array.isArray(parsed) || !parsed.some((entry) => entry?.name === PR_OPEN_LABEL)) {
    const error = new Error("PR-open lifecycle label is missing");
    error.reasonCode = "write-label-configuration-incomplete";
    throw error;
  }
  return true;
}

function failClaimAndIssue(options) {
  try {
    updateWriteClaim({ ...options.claimKey, expectedRunId: options.claimRunId, expectedState: options.expectedState, toState: "failed", now: options.now(), patch: { reasonCode: options.reasonCode } });
  } catch {}
  try {
    transitionToFailed({ githubRepo: options.githubRepo, issueNumber: options.issueNumber, currentLabels: options.issue.labels, expectedCurrentState: IMPLEMENTING_LABEL, execText: options.execText, env: options.env });
  } catch {}
}

export function main(argv, deps = {}) {
  const writeOut = deps.stdout ?? ((line) => process.stdout.write(`${line}\n`));
  const writeErr = deps.stderr ?? ((line) => console.error(line));
  let parsed;
  try {
    parsed = parsePublishRunnerArgs(argv);
  } catch (error) {
    writeErr(messageOf(error));
    return EX_USAGE;
  }
  try {
    const output = runPublishRunner({ repoKey: parsed.repoKey, issueNumber: parsed.issueNumber, dryRun: parsed.dryRun, env: deps.env ?? process.env, execText: deps.execText, now: deps.now, runId: deps.runId, kitRoot: deps.kitRoot, gitPreflight: deps.gitPreflight, evaluateEligibility: deps.evaluateEligibility, pushBranch: deps.pushBranch, readRemoteSha: deps.readRemoteSha, createDraftPr: deps.createDraftPr, verifyDraftPr: deps.verifyDraftPr, installSignalHandlers: deps.installSignalHandlers ?? true });
    printPublishRunnerResult(output, writeOut);
    return exitCodeForResult(output);
  } catch (error) {
    if (error instanceof PublishRunnerError) {
      writeErr(error.message);
      if (error.reasonCode === "remote-publish-disabled") {
        printPublishRunnerResult(buildPublishRunnerResult({ timestamp: (deps.now ?? (() => new Date()))().toISOString(), runId: deps.runId ?? null, repoKey: parsed.repoKey, issueNumber: parsed.issueNumber, result: "disabled", reasonCode: error.reasonCode }), writeOut);
      }
      return error.exitCode;
    }
    writeErr(messageOf(error));
    return EX_INTERNAL;
  }
}
