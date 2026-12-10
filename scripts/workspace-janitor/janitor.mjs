import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { assertWriteClaimMetadata, writeClaimRepoDirName, writeClaimsDir } from "../write-runner/claim.mjs";
import { plannedWriteWorktreePath } from "../write-runner/worktree.mjs";

const ONE_DAY_MS = 24 * 60 * 60 * 1000;

function realpath(value) {
  return fs.realpathSync.native ? fs.realpathSync.native(value) : fs.realpathSync(value);
}

function isInside(child, parent) {
  const relative = path.relative(parent, child);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function repoDirNameFromGithub(githubRepo) {
  return String(githubRepo || "")
    .split("/")
    .pop()
    ?.toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "") || "unknown";
}

export function defaultWorkspaceWorktreeRoot(workplacesRoot = "/Users/example/workplaces") {
  return path.join(workplacesRoot, ".worktrees");
}

export function isManagedWorktreePath(worktreePath, trustedWorktreeRoot) {
  if (!path.isAbsolute(worktreePath)) return false;
  let normalized = path.normalize(worktreePath);
  let root = path.normalize(trustedWorktreeRoot);
  try {
    if (fs.existsSync(worktreePath)) normalized = realpath(worktreePath);
    if (fs.existsSync(trustedWorktreeRoot)) root = realpath(trustedWorktreeRoot);
  } catch {
    // Fall back to lexical checks below.
  }
  if (isInside(normalized, root)) return true;
  const base = path.basename(normalized);
  return /^koki-agent-kit(?:[-_][A-Za-z0-9._-]+)?$/.test(base);
}

export function evaluateCleanupCandidate(candidate) {
  const worktreePath = candidate.path;
  if (!candidate.managed) return { safe: false, action: "PRESERVE_UNKNOWN", reasonCode: "not-managed" };
  if (worktreePath === candidate.canonicalPath) return { safe: false, action: "CANONICAL", reasonCode: "canonical-checkout" };
  if (candidate.symlinkEscape || candidate.pathDrift) return { safe: false, action: "PRESERVE_UNKNOWN", reasonCode: "path-drift" };
  if (!candidate.gitWorktree) return { safe: false, action: "PRESERVE_UNKNOWN", reasonCode: "not-git-worktree" };
  if (candidate.missing) return { safe: false, action: "PRESERVE_UNKNOWN", reasonCode: "already-missing" };
  if (!candidate.trustedRepository) return { safe: false, action: "PRESERVE_UNKNOWN", reasonCode: "untrusted-repository" };
  if (candidate.operationInProgress) return { safe: false, action: "PRESERVE_ACTIVE", reasonCode: "operation-in-progress" };
  if (candidate.activeClaim) return { safe: false, action: "PRESERVE_ACTIVE_CLAIM", reasonCode: "active-claim" };
  if (candidate.activeLock) return { safe: false, action: "PRESERVE_ACTIVE_LOCK", reasonCode: "active-lock" };
  if (candidate.processInUse) return { safe: false, action: "PRESERVE_ACTIVE", reasonCode: "process-in-use" };
  if (!candidate.taskTerminal) return { safe: false, action: "PRESERVE_ACTIVE", reasonCode: "task-not-terminal" };
  if (candidate.prState === "OPEN") return { safe: false, action: "PRESERVE_OPEN_PR", reasonCode: "open-pr" };
  if (!["MERGED", "CLOSED", "TERMINAL"].includes(candidate.prState)) {
    return { safe: false, action: "PRESERVE_UNKNOWN", reasonCode: "unknown-pr-state" };
  }
  if (!candidate.clean || candidate.untracked) return { safe: false, action: "PRESERVE_DIRTY", reasonCode: "dirty-worktree" };
  return { safe: true, action: "SAFE_REMOVE", reasonCode: null };
}

function parseWorktreeList(output) {
  const records = [];
  let current = null;
  for (const line of output.split(/\r?\n/)) {
    if (line.length === 0) {
      if (current) records.push(current);
      current = null;
      continue;
    }
    const [key, ...rest] = line.split(" ");
    if (key === "worktree") {
      if (current) records.push(current);
      current = { path: rest.join(" ") };
      continue;
    }
    if (!current) continue;
    if (key === "HEAD") current.head = rest.join(" ");
    if (key === "branch") current.branch = rest.join(" ");
    if (key === "detached") current.detached = true;
    if (key === "bare") current.bare = true;
  }
  if (current) records.push(current);
  return records;
}

function gitOutput(execGit, cwd, args) {
  return execGit(cwd, args);
}

function defaultExecGit(cwd, args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function statusFor(execGit, worktreePath) {
  const output = gitOutput(execGit, worktreePath, ["status", "--porcelain"]);
  if (!output) return { clean: true, untracked: false, operationInProgress: false };
  const lines = output.split(/\r?\n/).filter(Boolean);
  return {
    clean: false,
    untracked: lines.some((line) => line.startsWith("??")),
    operationInProgress: lines.some((line) => /^[UDA]{1,2}\s/.test(line) || /^.{0,1}U/.test(line)),
  };
}

function candidateFromRecord({ record, repo, trustedWorktreeRoot, taskState, execGit }) {
  const missing = Boolean(record.missing) || !fs.existsSync(record.path);
  let worktreeReal = record.path;
  let rootReal = trustedWorktreeRoot;
  let canonicalReal = repo.path;
  let symlinkEscape = false;
  let pathDrift = false;
  try {
    rootReal = fs.existsSync(trustedWorktreeRoot) ? realpath(trustedWorktreeRoot) : path.resolve(trustedWorktreeRoot);
    canonicalReal = realpath(repo.path);
    if (!missing) {
      if (fs.lstatSync(record.path).isSymbolicLink()) symlinkEscape = true;
      worktreeReal = realpath(record.path);
    }
  } catch {
    pathDrift = true;
  }
  const managed = isManagedWorktreePath(record.path, trustedWorktreeRoot);
  const status = missing ? { clean: false, untracked: false, operationInProgress: false } : statusFor(execGit, record.path);
  return {
    path: record.path,
    canonicalPath: repo.path,
    trustedWorktreeRoot,
    managed,
    gitWorktree: true,
    missing,
    clean: status.clean,
    untracked: status.untracked,
    operationInProgress: status.operationInProgress,
    activeClaim: Boolean(taskState?.activeClaim),
    activeLock: Boolean(taskState?.activeLock),
    processInUse: Boolean(taskState?.processInUse),
    taskTerminal: taskState?.terminal === true,
    prState: taskState?.prState ?? null,
    trustedRepository: Boolean(repo.githubRepo),
    pathDrift: pathDrift || (!missing && !isInside(worktreeReal, rootReal) && !isManagedWorktreePath(record.path, trustedWorktreeRoot)),
    symlinkEscape,
  };
}

function recordsForRepository(repo, execGit) {
  const output = gitOutput(execGit, repo.path, ["worktree", "list", "--porcelain"]);
  const repoReal = realpath(repo.path);
  return parseWorktreeList(output).filter((record) => {
    try {
      return realpath(record.path) !== repoReal;
    } catch {
      return path.resolve(record.path) !== path.resolve(repo.path);
    }
  });
}

function countSummary(results) {
  const summary = {
    totalWorktrees: results.length,
    safeRemovable: results.filter((result) => result.action === "SAFE_REMOVE").length,
    removed: results.filter((result) => result.removed).length,
    preservedDirty: results.filter((result) => result.action === "PRESERVE_DIRTY").length,
    preservedOpenPr: results.filter((result) => result.action === "PRESERVE_OPEN_PR").length,
    preservedActive: results.filter((result) => result.action.startsWith("PRESERVE_ACTIVE")).length,
    preservedUnknown: results.filter((result) => result.action === "PRESERVE_UNKNOWN").length,
    canonical: results.filter((result) => result.action === "CANONICAL").length,
  };
  return summary;
}

function labelsContainDone(issue) {
  const labels = Array.isArray(issue?.labels) ? issue.labels : [];
  return labels.some((label) => {
    if (typeof label === "string") return label === "agent:done";
    return label && typeof label === "object" && label.name === "agent:done";
  });
}

export function isTerminalMergedTaskEvidence({ claim, issue, pullRequest, activeProcess = false, activeLock = false }) {
  if (!claim || claim.state !== "merged") return false;
  if (claim.oldWorktreePreservation === "PRESERVE_UNSAFE_REPAIR") return false;
  if (activeProcess || activeLock) return false;
  if (!issue || !labelsContainDone(issue)) return false;
  if (!pullRequest || pullRequest.state !== "MERGED") return false;
  if (claim.pullRequestNumber !== undefined && pullRequest.number !== undefined && claim.pullRequestNumber !== pullRequest.number) return false;
  const reviewed = claim.expectedReviewedHeadSha;
  if (!reviewed) return false;
  const head = pullRequest.headRefOid ?? pullRequest.headSha ?? null;
  if (head && head !== reviewed) return false;
  return true;
}

function readClaimFilesForRepository(stateRoot, githubRepo) {
  const [owner, name] = githubRepo.split("/");
  const repoClaimsDir = path.join(writeClaimsDir(stateRoot), writeClaimRepoDirName(owner, name));
  if (!fs.existsSync(repoClaimsDir)) return [];
  if (fs.lstatSync(repoClaimsDir).isSymbolicLink()) throw new Error("Write claim repository directory must not be a symlink");
  const files = [];
  for (const entry of fs.readdirSync(repoClaimsDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^issue-\d+$/.test(entry.name)) continue;
    const file = path.join(repoClaimsDir, entry.name, "claim.json");
    if (!fs.existsSync(file)) continue;
    if (fs.lstatSync(file).isSymbolicLink()) throw new Error("Write claim file must not be a symlink");
    files.push(file);
  }
  return files;
}

function readClaimFile(file) {
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
  return assertWriteClaimMetadata(parsed);
}

export function buildTerminalTaskStatesFromClaims(options) {
  const taskStates = new Map();
  const stateRoot = options.stateRoot;
  const worktreeRoot = options.worktreeRoot;
  const activeProcesses = options.activeProcesses ?? (() => false);
  for (const repo of options.repositories ?? []) {
    for (const file of readClaimFilesForRepository(stateRoot, repo.githubRepo)) {
      const claim = readClaimFile(file);
      if (!claim || claim.state !== "merged") continue;
      const githubRepo = `${claim.repositoryOwner}/${claim.repositoryName}`;
      if (githubRepo.toLowerCase() !== String(repo.githubRepo).toLowerCase()) continue;
      if (claim.cleanupStatus === "removed") continue;
      const activeProcess = Boolean(activeProcesses({ repo, claim }));
      const issue = options.getIssue?.({ repo, claim }) ?? null;
      const pullRequest = options.getPullRequest?.({ repo, claim }) ?? null;
      const terminal = isTerminalMergedTaskEvidence({
        claim,
        issue,
        pullRequest,
        activeProcess,
        activeLock: false,
      });
      if (!terminal) continue;
      const worktreePath = plannedWriteWorktreePath(worktreeRoot, githubRepo, claim.issueNumber, claim.runId);
      taskStates.set(worktreePath, {
        terminal: true,
        prState: "MERGED",
        activeClaim: false,
        activeLock: false,
        processInUse: false,
        claim,
        claimPath: file,
      });
    }
  }
  return taskStates;
}

function taskStateFor(taskStates, worktreePath) {
  const candidates = [worktreePath, path.resolve(worktreePath)];
  let worktreeReal = null;
  try {
    worktreeReal = realpath(worktreePath);
    candidates.push(worktreeReal);
  } catch {}
  for (const candidate of candidates) {
    const value = taskStates.get(candidate);
    if (value) return value;
  }
  if (worktreeReal) {
    for (const [key, value] of taskStates.entries()) {
      try {
        if (realpath(key) === worktreeReal) return value;
      } catch {}
    }
  }
  return undefined;
}

export function runWorkspaceJanitor(options = {}) {
  const execGit = options.execGit ?? defaultExecGit;
  const trustedWorktreeRoot = options.trustedWorktreeRoot ?? defaultWorkspaceWorktreeRoot(options.workplacesRoot);
  const taskStates = options.taskStates ?? new Map();
  const results = [];
  for (const repo of options.canonicalRepositories ?? []) {
    const records = [...recordsForRepository(repo, execGit), ...(options.extraWorktreeRecords ?? [])];
    const seen = new Set();
    for (const record of records) {
      if (seen.has(record.path)) continue;
      seen.add(record.path);
      const taskState = taskStateFor(taskStates, record.path);
      const candidate = candidateFromRecord({ record, repo, trustedWorktreeRoot, taskState, execGit });
      const evaluation = evaluateCleanupCandidate(candidate);
      const result = {
        path: record.path,
        repoKey: repo.repoKey ?? repoDirNameFromGithub(repo.githubRepo),
        repository: repo.githubRepo ?? null,
        action: evaluation.action,
        reasonCode: evaluation.reasonCode,
        removed: false,
      };
      if (evaluation.safe && !options.dryRun) {
        try {
          gitOutput(execGit, repo.path, ["worktree", "remove", record.path]);
          result.removed = true;
          result.cleanupStatus = "removed";
        } catch {
          result.action = "PRESERVE_UNKNOWN";
          result.reasonCode = "remove-failed";
          result.cleanupStatus = "preserved";
        }
      }
      options.onCleanupResult?.({ repo, record, candidate, taskState, result });
      results.push(result);
    }
    if (!options.dryRun) {
      try {
        gitOutput(execGit, repo.path, ["worktree", "prune"]);
      } catch {
        // Prune is best effort housekeeping; preserve successful task state.
      }
    }
  }
  return { dryRun: Boolean(options.dryRun), results, summary: countSummary(results) };
}

export function terminalCleanupHook({ claim, cleanup }) {
  if (!claim || claim.state !== "merged") return { cleanupStatus: "skipped", terminalCleanupAttempted: false };
  try {
    const result = cleanup();
    return {
      cleanupStatus: result.cleanupStatus ?? (result.action === "SAFE_REMOVE" ? "removed" : "preserved"),
      terminalCleanupAttempted: true,
      reasonCode: result.reasonCode ?? null,
    };
  } catch {
    return { cleanupStatus: "preserved", terminalCleanupAttempted: true, reasonCode: "cleanup-failed" };
  }
}

export function shouldRunPeriodicJanitor({ now, lastJanitorAt, intervalMs = ONE_DAY_MS }) {
  if (!lastJanitorAt) return true;
  const current = Date.parse(now);
  const previous = Date.parse(lastJanitorAt);
  if (Number.isNaN(current) || Number.isNaN(previous)) return true;
  return current - previous >= intervalMs;
}

export function formatJanitorSummary(result) {
  const lines = [
    `Workspace janitor dryRun=${result.dryRun}`,
    `total=${result.summary.totalWorktrees} safe=${result.summary.safeRemovable} removed=${result.summary.removed}`,
  ];
  for (const entry of result.results) {
    lines.push(`${entry.action} ${entry.repoKey} ${path.basename(entry.path)}${entry.reasonCode ? ` reason=${entry.reasonCode}` : ""}`);
  }
  return `${lines.join("\n")}\n`;
}
