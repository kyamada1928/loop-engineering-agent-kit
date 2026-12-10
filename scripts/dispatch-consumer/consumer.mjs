import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { listRepositories } from "../fleet-registry/registry.mjs";
import { resolveRepoFromMap } from "../openclaw/repo-map.mjs";
import { runWritePipeline } from "../write-pipeline/run.mjs";
import { readWriteClaim, writeClaimExists as defaultWriteClaimExists } from "../write-runner/claim.mjs";
import { fetchIssue, transitionIssueAgentLabel } from "../issue-scanner/labels.mjs";
import { evaluateWriteAttemptState } from "../write-attempt/state.mjs";
import { normalizeDispatchState } from "./state.mjs";
import { acquireDispatchStateLock } from "./state-lock.mjs";

const DISPATCH_CONTENT_HASH = Symbol("dispatch-content-hash");

function isInside(child, parent) {
  const relative = path.relative(parent, child);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function safeRepoDir(owner, name) {
  if (!/^[A-Za-z0-9_.-]+$/.test(owner) || !/^[A-Za-z0-9_.-]+$/.test(name)) throw new Error("Invalid repository identity");
  return `${owner}--${name}`;
}

function readJson(file) {
  if (fs.lstatSync(file).isSymbolicLink()) throw new Error("Trusted state file must not be a symlink");
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function atomicJson(file, value) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const temp = path.join(dir, `.${path.basename(file)}.${process.pid}.${Date.now()}.tmp`);
  fs.writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temp, file);
}

function dispatchRoot(stateRoot) {
  const root = path.join(stateRoot, "dispatch-requests");
  if (!isInside(root, stateRoot)) throw new Error("Dispatch root escaped state root");
  return root;
}

function listDispatchFiles(stateRoot) {
  const root = dispatchRoot(stateRoot);
  if (!fs.existsSync(root)) return [];
  const files = [];
  for (const repoDir of fs.readdirSync(root, { withFileTypes: true })) {
    if (!repoDir.isDirectory()) continue;
    const repoPath = path.join(root, repoDir.name);
    for (const issueDir of fs.readdirSync(repoPath, { withFileTypes: true })) {
      if (!issueDir.isDirectory() || !/^issue-\d+$/.test(issueDir.name)) continue;
      const issuePath = path.join(repoPath, issueDir.name);
      for (const entry of fs.readdirSync(issuePath, { withFileTypes: true })) {
        if (entry.isFile() && entry.name.endsWith(".json")) files.push(path.join(issuePath, entry.name));
      }
    }
  }
  return files;
}

function normalizeRequest(file) {
  if (fs.lstatSync(file).isSymbolicLink()) throw new Error("Trusted state file must not be a symlink");
  const serialized = fs.readFileSync(file, "utf8");
  const request = JSON.parse(serialized);
  if (request.schemaVersion !== 1) throw new Error("Dispatch request schemaVersion must be 1");
  const lifecycle = normalizeDispatchState(request);
  if (lifecycle.terminal) return null;
  if (lifecycle.effectiveState && lifecycle.effectiveState !== "pending" && lifecycle.effectiveState !== "processing") return null;
  if (!/^[A-Za-z0-9_.-]+$/.test(request.repositoryOwner) || !/^[A-Za-z0-9_.-]+$/.test(request.repositoryName)) {
    throw new Error("Dispatch request repository identity is invalid");
  }
  if (!Number.isInteger(request.issueNumber) || request.issueNumber < 1) throw new Error("Dispatch request issue number is invalid");
  const normalized = { ...request, state: lifecycle.effectiveState, file };
  Object.defineProperty(normalized, DISPATCH_CONTENT_HASH, {
    value: crypto.createHash("sha256").update(serialized).digest("hex"),
  });
  return normalized;
}

function findConsumedApproval(stateRoot, request) {
  const root = path.join(stateRoot, "notifications", "actions");
  if (!fs.existsSync(root)) return null;
  const stack = [root];
  while (stack.length > 0) {
    const current = stack.pop();
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const target = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(target);
        continue;
      }
      if (entry.name !== "interaction.json") continue;
      const interaction = readJson(target);
      if (
        interaction.repositoryOwner === request.repositoryOwner &&
        interaction.repositoryName === request.repositoryName &&
        interaction.issueNumber === request.issueNumber &&
        interaction.state === "consumed" &&
        interaction.resultAction === "approve"
      ) {
        return interaction;
      }
    }
  }
  return null;
}

function activeLabels(issue) {
  return (issue?.labels ?? []).map((label) => (typeof label === "string" ? label : label.name)).filter((name) => /^agent:/.test(name));
}

function evaluateInterruptedAttempt(request, options, stateRoot, repository) {
  const githubRepo = `${request.repositoryOwner}/${request.repositoryName}`;
  let claim;
  try {
    claim = (options.readWriteClaim ?? readWriteClaim)({ stateRoot, githubRepo, issueNumber: request.issueNumber });
  } catch {
    return { resumable: false, reasonCode: "write-claim-unreadable" };
  }
  if (claim.repositoryOwner !== request.repositoryOwner || claim.repositoryName !== request.repositoryName || claim.issueNumber !== request.issueNumber) {
    return { resumable: false, reasonCode: "write-claim-identity-mismatch" };
  }
  if (claim.state !== "implementing") return { resumable: false, reasonCode: "write-claim-not-resumable" };
  if (claim.commitSha !== undefined || claim.pullRequestNumber !== undefined) return { resumable: false, reasonCode: "write-claim-not-preimplementation" };
  if (options.hasActiveExecution?.({ repository, request, claim })) return { resumable: false, reasonCode: "active-execution" };
  if (typeof claim.runId !== "string" || claim.runId.length === 0) return { resumable: false, reasonCode: "write-claim-run-id-missing" };
  return { resumable: true, runId: claim.runId, claim };
}

function issueFetchTimestamp(now) {
  return (now ?? (() => new Date()))().toISOString();
}

function fetchFailureReason(error) {
  if (error?.reasonCode === "issue-not-found-before-run") return "issue-not-found";
  const message = error instanceof Error ? error.message : String(error);
  if (/\b404\b/.test(message) || /Not Found/i.test(message)) return "issue-not-found";
  if (/invalid JSON|state is required|Issue item must be an object|response is invalid/i.test(message)) return "issue-fetch-invalid-response";
  return "issue-fetch-failed";
}

function fetchFailureStatus(error) {
  if (Number.isInteger(error?.status)) return error.status;
  if (Number.isInteger(error?.exitCode)) return error.exitCode;
  const message = error instanceof Error ? error.message : String(error);
  const match = message.match(/\bHTTP\s+(\d{3})\b|\b(\d{3})\b/);
  return match ? Number(match[1] ?? match[2]) : null;
}

function retryableFetchFailure(reasonCode, status) {
  if (reasonCode !== "issue-fetch-failed") return false;
  if (status === 404) return false;
  return true;
}

function sanitizeFetchDiagnostic({ reasonCode, attempts, status, fetchedAt, error }) {
  return {
    reasonCode,
    attempts,
    status: status ?? null,
    fetchedAt,
    ghExitStatus: Number.isInteger(error?.exitCode) ? error.exitCode : null,
  };
}

async function pause(ms) {
  if (ms <= 0) return;
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function defaultGetIssueResult({ repository, issueNumber, execText, env, maxIssueFetchAttempts, retryBackoffMs, now }) {
  const maxAttempts = Math.max(1, Math.min(5, Number(maxIssueFetchAttempts ?? 3)));
  let lastFailure = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const fetchedAt = issueFetchTimestamp(now);
    try {
      const issue = fetchIssue({ githubRepo: repository.identity, issueNumber, execText, env });
      return {
        ok: true,
        issue,
        diagnostic: { reasonCode: null, attempts: attempt, status: null, fetchedAt, normalizedState: issue.state },
      };
    } catch (error) {
      const reasonCode = fetchFailureReason(error);
      const status = fetchFailureStatus(error);
      lastFailure = sanitizeFetchDiagnostic({ reasonCode, attempts: attempt, status, fetchedAt, error });
      if (!retryableFetchFailure(reasonCode, status) || attempt === maxAttempts) break;
      const backoff = typeof retryBackoffMs === "function" ? retryBackoffMs(attempt) : retryBackoffMs;
      await pause(Number(backoff ?? 100));
    }
  }
  return { ok: false, reasonCode: lastFailure?.reasonCode ?? "issue-fetch-failed", diagnostic: lastFailure };
}

async function getIssueResult(input, options) {
  if (!options.getIssue) return defaultGetIssueResult({ ...input, execText: options.execText, env: options.env ?? process.env, maxIssueFetchAttempts: options.maxIssueFetchAttempts, retryBackoffMs: options.retryBackoffMs, now: options.now });
  try {
    const issue = await options.getIssue(input);
    return { ok: true, issue, diagnostic: { reasonCode: null, attempts: 1, status: null, fetchedAt: issueFetchTimestamp(options.now), normalizedState: issue?.state ?? null } };
  } catch (error) {
    const reasonCode = fetchFailureReason(error);
    return {
      ok: false,
      reasonCode,
      diagnostic: sanitizeFetchDiagnostic({ reasonCode, attempts: 1, status: fetchFailureStatus(error), fetchedAt: issueFetchTimestamp(options.now), error }),
    };
  }
}

function repositoryForRequest(registry, request) {
  const identity = `${request.repositoryOwner}/${request.repositoryName}`;
  return listRepositories(registry).find((repo) => repo.identity.toLowerCase() === identity.toLowerCase()) ?? null;
}

function requestsForIssue(stateRoot, repository, issueNumber) {
  return listDispatchFiles(stateRoot)
    .map(normalizeRequest)
    .filter(Boolean)
    .filter(
      (request) =>
        request.state === "pending" &&
        request.repositoryOwner.toLowerCase() === repository.owner.toLowerCase() &&
        request.repositoryName.toLowerCase() === repository.repo.toLowerCase() &&
        request.issueNumber === issueNumber,
    );
}

function candidateOrder(left, right) {
  const time = String(left.createdAt ?? "").localeCompare(String(right.createdAt ?? ""));
  if (time !== 0) return time;
  const repo = `${left.repositoryOwner}/${left.repositoryName}`.toLowerCase().localeCompare(`${right.repositoryOwner}/${right.repositoryName}`.toLowerCase());
  if (repo !== 0) return repo;
  return left.issueNumber - right.issueNumber;
}

async function classifyRequest(request, options, stateRoot) {
  const repository = repositoryForRequest(options.registry, request);
  if (!repository || repository.state !== "ACTIVE") return { eligible: false, reasonCode: "repository-not-active" };

  const resolved = (options.resolveRepoFromMap ?? resolveRepoFromMap)(repository.repoKey, options.env ?? process.env);
  const resolvedReal = fs.realpathSync(resolved);
  if (resolvedReal !== repository.local.realPath) return { eligible: false, reasonCode: "authorization-drift" };

  const issueResult = await getIssueResult({
    repository,
    issueNumber: request.issueNumber,
  }, options);
  if (!issueResult.ok) return { eligible: false, reasonCode: issueResult.reasonCode, issueFetch: issueResult.diagnostic, request };
  const issue = issueResult.issue;
  if (!issue || issue.state !== "OPEN") {
    return {
      eligible: false,
      reasonCode: "issue-not-open",
      issueFetch: issueResult.diagnostic ? { ...issueResult.diagnostic, normalizedState: issue?.state ?? null } : null,
      request,
    };
  }
  const labels = activeLabels(issue);
  if (labels.length === 1 && labels[0] === "agent:done") return { eligible: false, terminal: true, reasonCode: "issue-terminal" };
  if (!findConsumedApproval(stateRoot, request)) return { eligible: false, reasonCode: "approval-correlation-missing" };
  const githubRepo = `${request.repositoryOwner}/${request.repositoryName}`;
  if ((options.writeClaimExists ?? defaultWriteClaimExists)({ stateRoot, githubRepo, issueNumber: request.issueNumber })) {
    let claim;
    try {
      claim = (options.readWriteClaim ?? readWriteClaim)({ stateRoot, githubRepo, issueNumber: request.issueNumber });
    } catch {
      claim = null;
    }
    if (claim) {
      const claimAttempt = evaluateWriteAttemptState({
        githubRepo,
        issueNumber: request.issueNumber,
        issue,
        dispatch: request,
        claim,
        worktree: { clean: claim.state === "implemented" ? false : true },
      });
      if (claimAttempt.allowedNextAction === "CONTINUE_POST_IMPLEMENTATION" || claimAttempt.allowedNextAction === "CONTINUE_POST_COMMIT") {
        return { eligible: true, repository, resumeRunId: claimAttempt.resumeRunId ?? claim.runId, claimOwned: true };
      }
    }
    const resume = (options.evaluateInterruptedAttempt ?? evaluateInterruptedAttempt)(request, options, stateRoot, repository);
    if (!resume.resumable) return { eligible: false, reasonCode: resume.reasonCode ?? "write-claim-not-resumable" };
    const attempt = evaluateWriteAttemptState({
      githubRepo,
      issueNumber: request.issueNumber,
      expectedRunId: resume.runId,
      issue,
      dispatch: request,
      claim: resume.claim ?? {
        state: "implementing",
        runId: resume.runId,
        repositoryOwner: request.repositoryOwner,
        repositoryName: request.repositoryName,
        issueNumber: request.issueNumber,
      },
      worktree: { clean: true },
    });
    if (attempt.allowedNextAction !== "RESUME_EXISTING_ATTEMPT") return { eligible: false, reasonCode: attempt.reasonCode ?? "write-claim-not-resumable" };
    return { eligible: true, repository, resumeRunId: resume.runId, claimOwned: true };
  }
  if (labels.length !== 1 || labels[0] !== "agent:write-approved") return { eligible: false, reasonCode: "issue-not-write-approved" };
  if (options.hasActiveExecution?.({ repository, request })) return { eligible: false, reasonCode: "active-execution" };
  return { eligible: true, repository };
}

const APPROVED_DISPATCH_RECONCILIATION_REASONS = new Set(["abandoned-poc", "obsolete-approved-dispatch"]);

function reconciliationResult(fields) {
  return {
    schemaVersion: 1,
    timestamp: (fields.now ?? (() => new Date()))().toISOString(),
    result: fields.result,
    reasonCode: fields.reasonCode ?? null,
    repoKey: fields.repoKey,
    issueNumber: fields.issueNumber,
    dispatchState: fields.dispatchState ?? null,
    disposition: fields.disposition ?? null,
    issueState: fields.issueState ?? null,
    evidencePreserved: Boolean(fields.evidencePreserved),
    writeExecuted: Boolean(fields.writeExecuted),
    claimCreated: false,
    runIdCreated: false,
    worktreeCreated: false,
  };
}

function defaultTransitionLabels({ githubRepo, issueNumber, currentLabels, execText, env }) {
  transitionIssueAgentLabel({
    githubRepo,
    issueNumber,
    currentLabels,
    targetAgentLabel: "agent:blocked",
    execText,
    env,
  });
}

export async function reconcileApprovedDispatch(options = {}) {
  const now = options.now ?? (() => new Date());
  const stateRoot = options.stateRoot ?? options.env?.AGENT_KIT_STATE_ROOT;
  if (!stateRoot || !path.isAbsolute(stateRoot)) throw new Error("AGENT_KIT_STATE_ROOT is required");
  if (!APPROVED_DISPATCH_RECONCILIATION_REASONS.has(options.reasonCode)) {
    return reconciliationResult({ now, result: "blocked", reasonCode: "reason-not-allowed", repoKey: options.repoKey, issueNumber: options.issueNumber });
  }
  if (!options.repoKey || !/^[a-z0-9-]+$/.test(options.repoKey)) {
    return reconciliationResult({ now, result: "blocked", reasonCode: "repo-key-invalid", repoKey: options.repoKey, issueNumber: options.issueNumber });
  }
  if (!Number.isInteger(options.issueNumber) || options.issueNumber < 1) {
    return reconciliationResult({ now, result: "blocked", reasonCode: "issue-number-invalid", repoKey: options.repoKey, issueNumber: options.issueNumber });
  }

  const repository = listRepositories(options.registry).find((entry) => entry.repoKey === options.repoKey) ?? null;
  if (!repository || repository.state !== "ACTIVE") {
    return reconciliationResult({ now, result: "blocked", reasonCode: "repository-not-active", repoKey: options.repoKey, issueNumber: options.issueNumber });
  }
  const repoPath = (options.resolveRepoFromMap ?? resolveRepoFromMap)(repository.repoKey, options.env ?? process.env);
  if (fs.realpathSync(repoPath) !== repository.local.realPath) {
    return reconciliationResult({ now, result: "blocked", reasonCode: "authorization-drift", repoKey: options.repoKey, issueNumber: options.issueNumber });
  }

  const requests = requestsForIssue(stateRoot, repository, options.issueNumber);
  if (requests.length === 0) {
    return reconciliationResult({ now, result: "already-reconciled", repoKey: options.repoKey, issueNumber: options.issueNumber, dispatchState: "terminal" });
  }
  if (requests.length > 1) {
    return reconciliationResult({ now, result: "blocked", reasonCode: "ambiguous-dispatch-request", repoKey: options.repoKey, issueNumber: options.issueNumber });
  }
  const selectedRequest = requests[0];
  const releaseDispatchLock = acquireDispatchStateLock(selectedRequest.file);
  if (!releaseDispatchLock) return reconciliationResult({ now, result: "blocked", reasonCode: "dispatch-state-lock-held", repoKey: options.repoKey, issueNumber: options.issueNumber });
  try {
  const latest = readJson(selectedRequest.file);
  const lifecycle = normalizeDispatchState(latest);
  if (lifecycle.terminal || lifecycle.effectiveState !== selectedRequest.state || latest.issueNumber !== selectedRequest.issueNumber || latest.repositoryOwner !== selectedRequest.repositoryOwner || latest.repositoryName !== selectedRequest.repositoryName) {
    return reconciliationResult({ now, result: "blocked", reasonCode: "dispatch-state-changed", repoKey: options.repoKey, issueNumber: options.issueNumber });
  }
  const request = { ...latest, state: lifecycle.effectiveState, file: selectedRequest.file };
  const githubRepo = `${repository.owner}/${repository.repo}`;
  const issue = await (options.getIssue ?? ((input) => fetchIssue({ githubRepo: input.repository.identity, issueNumber: input.issueNumber, execText: options.execText, env: options.env ?? process.env })))({
    repository,
    issueNumber: options.issueNumber,
  });
  if (!issue || issue.state !== "OPEN") {
    return reconciliationResult({ now, result: "blocked", reasonCode: "issue-not-open", repoKey: options.repoKey, issueNumber: options.issueNumber });
  }
  const labels = activeLabels(issue);
  if (labels.length === 1 && labels[0] === "agent:blocked") {
    atomicJson(request.file, {
      ...request,
      state: "abandoned",
      previousState: request.state,
      disposition: "abandoned",
      dispositionReasonCode: options.reasonCode,
      dispositionAt: now().toISOString(),
      evidencePreserved: true,
      issueStateAfter: "agent:blocked",
    });
    return reconciliationResult({
      now,
      result: "already-reconciled",
      repoKey: options.repoKey,
      issueNumber: options.issueNumber,
      dispatchState: "abandoned",
      disposition: "abandoned",
      issueState: "agent:blocked",
      evidencePreserved: true,
    });
  }
  if (labels.length !== 1 || labels[0] !== "agent:write-approved") {
    return reconciliationResult({ now, result: "blocked", reasonCode: "issue-not-write-approved", repoKey: options.repoKey, issueNumber: options.issueNumber });
  }
  const approval = findConsumedApproval(stateRoot, request);
  if (!approval) {
    return reconciliationResult({ now, result: "blocked", reasonCode: "approval-correlation-missing", repoKey: options.repoKey, issueNumber: options.issueNumber });
  }
  if ((options.writeClaimExists ?? defaultWriteClaimExists)({ stateRoot, githubRepo, issueNumber: options.issueNumber })) {
    return reconciliationResult({ now, result: "blocked", reasonCode: "write-claim-exists", repoKey: options.repoKey, issueNumber: options.issueNumber });
  }
  if (options.hasActiveExecution?.({ repository, request })) {
    return reconciliationResult({ now, result: "blocked", reasonCode: "active-execution", repoKey: options.repoKey, issueNumber: options.issueNumber });
  }

  await (options.transitionLabels ?? defaultTransitionLabels)({
    githubRepo,
    issueNumber: options.issueNumber,
    currentLabels: (issue.labels ?? []).map((label) => (typeof label === "string" ? label : label.name)).filter(Boolean),
    remove: "agent:write-approved",
    add: "agent:blocked",
    reasonCode: options.reasonCode,
    execText: options.execText,
    env: options.env ?? process.env,
  });
  atomicJson(request.file, {
    ...request,
    state: "abandoned",
    previousState: request.state,
    disposition: "abandoned",
    dispositionReasonCode: options.reasonCode,
    dispositionAt: now().toISOString(),
    approvalCorrelation: {
      interactionId: approval.interactionId ?? null,
      consumedAt: approval.consumedAt ?? null,
      resultAction: approval.resultAction ?? null,
    },
    evidencePreserved: true,
    issueStateBefore: "agent:write-approved",
    issueStateAfter: "agent:blocked",
  });
  return reconciliationResult({
    now,
    result: "reconciled",
    repoKey: options.repoKey,
    issueNumber: options.issueNumber,
    dispatchState: "abandoned",
    disposition: "abandoned",
    issueState: "agent:blocked",
    evidencePreserved: true,
  });
  } finally {
    releaseDispatchLock();
  }
}

export async function consumeOneDispatchRequest(options = {}) {
  const stateRoot = options.stateRoot ?? options.env?.AGENT_KIT_STATE_ROOT;
  if (!stateRoot || !path.isAbsolute(stateRoot)) throw new Error("AGENT_KIT_STATE_ROOT is required");
  const requests = listDispatchFiles(stateRoot).map(normalizeRequest).filter(Boolean).filter((request) => request.state === "pending" || request.state === "processing");
  if (requests.length === 0) return { result: "no-pending-dispatch" };
  const classified = [];
  const blockers = [];
  for (const request of [...requests].sort(candidateOrder)) {
    const classification = await classifyRequest(request, options, stateRoot);
    if (classification.eligible) classified.push({ request, repository: classification.repository, resumeRunId: classification.resumeRunId, claimOwned: classification.claimOwned === true });
    else if (!classification.terminal) blockers.push({ request, reasonCode: classification.reasonCode, issueFetch: classification.issueFetch ?? null });
  }
  if (classified.length === 0) {
    if (blockers.length > 0) {
      const blocker = blockers[0];
      if (blocker.issueFetch) {
        const releaseDispatchLock = acquireDispatchStateLock(blocker.request.file);
        if (releaseDispatchLock) {
          try {
            const latestSerialized = fs.readFileSync(blocker.request.file, "utf8");
            if (crypto.createHash("sha256").update(latestSerialized).digest("hex") !== blocker.request[DISPATCH_CONTENT_HASH]) return { result: "blocked", reasonCode: "dispatch-state-changed" };
            const latest = JSON.parse(latestSerialized);
            const lifecycle = normalizeDispatchState(latest);
            if (!lifecycle.terminal && lifecycle.effectiveState === blocker.request.state && latest.issueNumber === blocker.request.issueNumber && latest.repositoryOwner === blocker.request.repositoryOwner && latest.repositoryName === blocker.request.repositoryName) {
              atomicJson(blocker.request.file, {
                ...latest,
                state: lifecycle.effectiveState,
                lastResult: "dispatch-blocked",
                lastReasonCode: blocker.reasonCode,
                issueFetch: blocker.issueFetch,
              });
            }
          } finally {
            releaseDispatchLock();
          }
        }
      }
      return { result: "blocked", reasonCode: blocker.reasonCode ?? "dispatch-not-eligible", issueFetch: blocker.issueFetch ?? undefined };
    }
    return { result: "no-eligible-dispatch" };
  }
  const byIssue = new Map();
  for (const { request } of classified) {
    const key = `${request.repositoryOwner}/${request.repositoryName}#${request.issueNumber}`.toLowerCase();
    byIssue.set(key, (byIssue.get(key) ?? 0) + 1);
  }
  if ([...byIssue.values()].some((count) => count > 1)) return { result: "blocked", reasonCode: "ambiguous-dispatch-request" };
  const { request: selectedRequest, repository, resumeRunId, claimOwned } = classified[0];
  const releaseDispatchLock = acquireDispatchStateLock(selectedRequest.file);
  if (!releaseDispatchLock) return { result: "blocked", reasonCode: "dispatch-state-lock-held" };
  try {
  const latestSerialized = fs.readFileSync(selectedRequest.file, "utf8");
  if (crypto.createHash("sha256").update(latestSerialized).digest("hex") !== selectedRequest[DISPATCH_CONTENT_HASH]) {
    return { result: "blocked", reasonCode: "dispatch-state-changed" };
  }
  const latest = JSON.parse(latestSerialized);
  const latestLifecycle = normalizeDispatchState(latest);
  if (latestLifecycle.terminal || latestLifecycle.effectiveState !== selectedRequest.state || latest.issueNumber !== selectedRequest.issueNumber || latest.repositoryOwner !== selectedRequest.repositoryOwner || latest.repositoryName !== selectedRequest.repositoryName) {
    return { result: "blocked", reasonCode: "dispatch-state-changed" };
  }
  const request = { ...latest, state: latestLifecycle.effectiveState, file: selectedRequest.file };

  const claimExistsForRequest = () =>
    (options.writeClaimExists ?? defaultWriteClaimExists)({
      stateRoot,
      githubRepo: `${request.repositoryOwner}/${request.repositoryName}`,
      issueNumber: request.issueNumber,
    });
  const shouldKeepClaimOwnedProcessing = () => claimOwned || claimExistsForRequest();

  atomicJson(request.file, { ...request, state: "processing", processingStartedAt: new Date().toISOString() });
  let pipeline;
  try {
    pipeline = await (options.runWritePipeline ?? runWritePipeline)({
      repoKey: repository.repoKey,
      issueNumber: request.issueNumber,
      env: options.env ?? process.env,
      execText: options.execText,
      kitRoot: options.kitRoot,
      resumeRunId,
    });
  } catch (error) {
    const reasonCode = error?.reasonCode ?? "dispatch-pipeline-error";
    atomicJson(request.file, { ...request, state: shouldKeepClaimOwnedProcessing() ? "processing" : "pending", lastResult: "pipeline-error", lastReasonCode: reasonCode });
    return { result: "blocked", reasonCode, repoKey: repository.repoKey, issueNumber: request.issueNumber };
  }
  if (pipeline.result === "pr-open") {
    atomicJson(request.file, {
      ...request,
      state: "consumed",
      consumedAt: new Date().toISOString(),
      pipelineResult: pipeline.result,
      runId: pipeline.runId,
      pullRequestNumber: pipeline.pullRequestNumber,
    });
    return { result: "consumed", repoKey: repository.repoKey, issueNumber: request.issueNumber, pipeline };
  }
  atomicJson(request.file, { ...request, state: shouldKeepClaimOwnedProcessing() ? "processing" : "pending", lastResult: pipeline.result, lastReasonCode: pipeline.reasonCode ?? null });
  return { result: "blocked", reasonCode: pipeline.reasonCode ?? pipeline.result, repoKey: repository.repoKey, issueNumber: request.issueNumber, pipeline };
  } finally {
    releaseDispatchLock();
  }
}
