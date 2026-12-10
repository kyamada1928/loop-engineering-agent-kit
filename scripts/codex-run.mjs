#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { CODEX_ARGS_STDIN, EX_UNAVAILABLE, EX_USAGE } from "./codex-runner/constants.mjs";
import { buildIssuePrompt, getIssue } from "./codex-runner/issue.mjs";
import { acquireGlobalLock, checkLockAvailable, lockPath } from "./codex-runner/lock.mjs";
import { writeLog } from "./codex-runner/logging.mjs";
import { execText, toExitCode } from "./codex-runner/process.mjs";
import {
  gitPreflight,
  githubPreflight,
  parseGitHubRepo,
  rejectShellSyntax,
  resolveAllowedRepository,
  resolveWorkingDirectory,
} from "./codex-runner/preflight.mjs";
import {
  createWorktree,
  plannedWorktreePath,
  removeWorktree,
  validateWorktree,
  validateWorktreeRoot,
} from "./codex-runner/worktree.mjs";

const allowedActions = ["exec-readonly", "issue-readonly", "issue-readonly-isolated"];

function failUsage(message) {
  console.error(message);
  console.error(`Allowed actions: ${allowedActions.join(", ")}`);
  process.exitCode = EX_USAGE;
}

function parseArgs(argv) {
  const [action, ...rest] = argv;
  if (!action) throw new Error("Missing action");
  if (!allowedActions.includes(action)) throw new Error(`Denied action: ${action}`);
  return action === "exec-readonly" ? parseExecReadonly(action, rest) : parseIssueReadonly(action, rest);
}

function parseExecReadonly(action, rest) {
  const options = {};
  for (let index = 0; index < rest.length; index += 1) {
    const key = rest[index];
    const value = rest[index + 1];
    if (key !== "--cwd" && key !== "--prompt") throw new Error(`Unsupported option: ${key}`);
    if (!value) throw new Error(`Missing value for ${key}`);
    if (Object.hasOwn(options, key.slice(2))) throw new Error(`Duplicate option: ${key}`);
    options[key.slice(2)] = value;
    index += 1;
  }
  if (!options.cwd) throw new Error("Missing required option: --cwd");
  if (!options.prompt) throw new Error("Missing required option: --prompt");
  rejectShellSyntax("prompt", options.prompt);
  return { action, options };
}

function parseIssueReadonly(action, rest) {
  const options = { dryRun: false, recoverStaleLock: false };
  for (let index = 0; index < rest.length; index += 1) {
    const key = rest[index];
    if (key === "--dry-run" || key === "--recover-stale-lock") {
      const name = key === "--dry-run" ? "dryRun" : "recoverStaleLock";
      if (options[name]) throw new Error(`Duplicate option: ${key}`);
      options[name] = true;
      continue;
    }
    if (key !== "--repo" && key !== "--issue") throw new Error(`Unsupported option: ${key}`);
    const value = rest[index + 1];
    if (!value || value.startsWith("--")) throw new Error(`Missing value for ${key}`);
    if (Object.hasOwn(options, key.slice(2))) throw new Error(`Duplicate option: ${key}`);
    options[key.slice(2)] = value;
    index += 1;
  }
  if (!options.repo) throw new Error("Missing required option: --repo");
  if (!options.issue || !/^[1-9]\d*$/.test(options.issue)) throw new Error("Invalid issue number");
  if (!path.isAbsolute(options.repo)) throw new Error("Repository path must be absolute");
  if (options.recoverStaleLock && action !== "issue-readonly-isolated") {
    throw new Error("--recover-stale-lock is only supported for issue-readonly-isolated");
  }
  return { action, options: { ...options, issue: Number(options.issue) } };
}

function runExecReadonly(options) {
  const cwd = resolveWorkingDirectory(options.cwd);
  const codexArgs = ["exec", "-c", 'approval_policy="never"', "--sandbox", "read-only", "--", options.prompt];
  const result = spawnSync("codex", codexArgs, { cwd, stdio: "inherit", windowsHide: true, shell: false });
  if (result.error) {
    console.error(`Failed to launch codex: ${result.error.message}`);
    process.exitCode = EX_UNAVAILABLE;
    return;
  }
  process.exitCode = toExitCode(result);
}

function baseIssuePreflight(options) {
  const repo = resolveAllowedRepository(options.repo, process.env);
  const git = gitPreflight(repo);
  const githubRepo = parseGitHubRepo(git.originUrl);
  githubPreflight(githubRepo);
  const issue = getIssue(githubRepo, options.issue);
  const prompt = buildIssuePrompt(githubRepo, issue);
  const runId = `${new Date().toISOString().replace(/[:.]/g, "-")}-${process.pid}-${randomUUID().slice(0, 8)}`;
  return { repo, git, githubRepo, issue, prompt, runId };
}

function baseLog(preflight, options, action) {
  return {
    schemaVersion: 1,
    timestamp: new Date().toISOString(),
    runId: preflight.runId,
    localRepo: preflight.repo,
    sourceRepo: preflight.repo,
    githubRepo: preflight.githubRepo,
    issueNumber: preflight.issue.number,
    issueUrl: preflight.issue.url,
    mode: "read-only",
    dryRun: options.dryRun,
    action,
    currentBranch: preflight.git.currentBranch,
    defaultBranch: preflight.git.defaultBranch,
    ahead: preflight.git.ahead,
    behind: preflight.git.behind,
    sourceCommit: preflight.git.sourceCommit ?? null,
    worktreeCommit: null,
    codexStartedAt: null,
    codexFinishedAt: null,
    exitCode: null,
    lockPath: action === "issue-readonly-isolated" ? lockPath(process.env) : null,
    lockAcquiredAt: null,
    lockReleasedAt: null,
    staleLockRecovered: false,
    worktreePath: null,
    worktreeCreatedAt: null,
    worktreeRemovedAt: null,
    cleanupResult: null,
    preservedForInspection: false,
    result: "preflight-passed",
  };
}

function runIssueReadonly(options) {
  const preflight = baseIssuePreflight(options);
  const log = baseLog(preflight, options, "issue-readonly");
  if (options.dryRun) {
    const logPath = writeLog({ ...log, result: "dry-run" });
    printDryRun(preflight, logPath);
    return;
  }
  const exitCode = runCodex(preflight.repo, preflight.prompt, log);
  const logPath = writeLog({ ...log, exitCode, result: exitCode === 0 ? "codex-exited-zero" : "codex-exited-nonzero" });
  console.error(`codex-run log: ${logPath}`);
  process.exitCode = exitCode;
}

/**
 * Map runner failures to safe reason codes without embedding paths or Issue body.
 * @param {unknown} error
 */
function classifyRunnerError(error) {
  const message = error instanceof Error ? error.message : String(error);
  if (message.includes("already running under the global agent-kit lock")) {
    return "global-execution-lock-conflict";
  }
  if (message.includes("working tree is not clean")) return "repository-dirty";
  if (message.includes("is not on default branch")) return "default-branch-mismatch";
  const aheadBehind = /Git branch is ahead (\d+) and behind (\d+)/.exec(message);
  if (aheadBehind) {
    const ahead = Number(aheadBehind[1]);
    const behind = Number(aheadBehind[2]);
    if (ahead > 0 && behind === 0) return "repository-ahead";
    if (behind > 0 && ahead === 0) return "repository-behind";
    return "repository-diverged";
  }
  return "unexpected-runner-error";
}

/**
 * Emit one safe structured summary line for bridge/scanner consumption.
 * Never includes absolute paths, prompts, or Issue body.
 * @param {{
 *   runnerExitCode: number | null,
 *   result: string,
 *   cleanupResult?: string | null,
 *   preservedForInspection?: boolean,
 *   reasonCode?: string | null,
 * }} summary
 */
function printRunnerSummary(summary) {
  console.error(
    JSON.stringify({
      schemaVersion: 1,
      kind: "agent-kit-runner-summary",
      runnerExitCode: summary.runnerExitCode,
      result: summary.result,
      cleanupResult: summary.cleanupResult ?? null,
      worktreePreserved: summary.preservedForInspection === true,
      reasonCode: summary.reasonCode ?? null,
    }),
  );
}

function runIssueReadonlyIsolated(options) {
  let summaryPrinted = false;
  const emitSummary = (summary) => {
    printRunnerSummary(summary);
    summaryPrinted = true;
  };
  try {
    const preflight = baseIssuePreflight(options);
    const log = baseLog(preflight, options, "issue-readonly-isolated");
    const root = validateWorktreeRoot(process.env, preflight.repo, process.env.AGENT_KIT_ALLOWED_REPOS ?? "");
    const worktreePath = plannedWorktreePath(root, preflight.githubRepo, preflight.issue.number, preflight.runId);
    log.worktreePath = worktreePath;

    if (options.dryRun) {
      const availability = checkLockAvailable(process.env);
      const logPath = writeLog({ ...log, result: "dry-run", lockPath: availability.lockPath });
      printDryRun(preflight, logPath, { lockAvailable: availability.available, worktreePath });
      return;
    }

    let lock;
    let cleanup = { cleanupResult: null, preservedForInspection: false };
    try {
      lock = acquireGlobalLock(
        { action: "issue-readonly-isolated", githubRepo: preflight.githubRepo, issueNumber: preflight.issue.number },
        { env: process.env, recoverStale: options.recoverStaleLock },
      );
      log.lockPath = lock.path;
      log.lockAcquiredAt = lock.metadata.startedAt;
      log.staleLockRecovered = lock.staleLockRecovered;
      createSignalHandlers(lock);
      createWorktree(preflight.repo, worktreePath, preflight.git.defaultBranch);
      log.worktreeCreatedAt = new Date().toISOString();
      log.worktreeCommit = validateWorktree(
        preflight.repo,
        worktreePath,
        preflight.git.defaultBranch,
        preflight.git.sourceCommit,
      );
      const exitCode = runCodex(worktreePath, preflight.prompt, log);
      cleanup = removeWorktree(preflight.repo, worktreePath, { runId: preflight.runId, worktreePath }, root);
      if (!cleanup.preservedForInspection) log.worktreeRemovedAt = new Date().toISOString();
      log.lockReleasedAt = new Date().toISOString();
      lock.release();
      const result = exitCode === 0 ? "codex-exited-zero" : "codex-exited-nonzero";
      const logPath = writeLog({
        ...log,
        ...cleanup,
        exitCode,
        result,
      });
      console.error(`codex-run log: ${logPath}`);
      emitSummary({
        runnerExitCode: exitCode,
        result,
        cleanupResult: cleanup.cleanupResult,
        preservedForInspection: cleanup.preservedForInspection,
        reasonCode: cleanup.preservedForInspection ? "cleanup-preserved-for-safety" : null,
      });
      process.exitCode = exitCode;
    } catch (error) {
      if (log.worktreeCreatedAt && !log.worktreeRemovedAt) {
        cleanup = { cleanupResult: "preserved-after-failure", preservedForInspection: true };
      }
      if (lock) {
        log.lockReleasedAt = new Date().toISOString();
        lock.release();
      }
      const logPath = writeLog({ ...log, ...cleanup, result: "failed-before-codex" });
      console.error(`codex-run log: ${logPath}`);
      emitSummary({
        runnerExitCode: EX_UNAVAILABLE,
        result: "failed-before-codex",
        cleanupResult: cleanup.cleanupResult,
        preservedForInspection: cleanup.preservedForInspection,
        reasonCode: cleanup.preservedForInspection
          ? "cleanup-preserved-for-safety"
          : classifyRunnerError(error),
      });
      throw error;
    }
  } catch (error) {
    if (!summaryPrinted) {
      emitSummary({
        runnerExitCode: EX_UNAVAILABLE,
        result: "failed-before-codex",
        cleanupResult: null,
        preservedForInspection: false,
        reasonCode: classifyRunnerError(error),
      });
    }
    throw error;
  }
}

function createSignalHandlers(lock) {
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.once(signal, () => {
      lock.release();
      process.kill(process.pid, signal);
    });
  }
}

function runCodex(cwd, prompt, log) {
  log.codexStartedAt = new Date().toISOString();
  const result = spawnSync("codex", CODEX_ARGS_STDIN, {
    cwd,
    input: prompt,
    stdio: ["pipe", "inherit", "inherit"],
    encoding: "utf8",
    windowsHide: true,
    shell: false,
  });
  log.codexFinishedAt = new Date().toISOString();
  if (result.error) {
    console.error(`Failed to launch codex: ${result.error.message}`);
    return EX_UNAVAILABLE;
  }
  return toExitCode(result);
}

function printDryRun(preflight, logPath, isolated = {}) {
  console.log(`dryRun=true`);
  console.log(`mode=read-only`);
  console.log(`githubRepo=${preflight.githubRepo}`);
  console.log(`issueNumber=${preflight.issue.number}`);
  console.log(`issueTitle=${preflight.issue.title}`);
  console.log(`issueUrl=${preflight.issue.url}`);
  if (Object.hasOwn(isolated, "lockAvailable")) console.log(`lockAvailable=${isolated.lockAvailable}`);
  if (isolated.worktreePath) console.log(`worktreePath=${isolated.worktreePath}`);
  console.log(`codexArgs=${JSON.stringify(CODEX_ARGS_STDIN)}`);
  console.log(`promptSummary=${JSON.stringify({ mode: "read-only", issueBodyCharacters: preflight.issue.body.length })}`);
  console.log(`issueBodyCharacters=${preflight.issue.body.length}`);
  console.log(`logPath=${logPath}`);
  process.exitCode = 0;
}

function main() {
  let parsed;
  try {
    parsed = parseArgs(process.argv.slice(2));
  } catch (error) {
    failUsage(error instanceof Error ? error.message : String(error));
    return;
  }
  try {
    if (parsed.action === "exec-readonly") runExecReadonly(parsed.options);
    else if (parsed.action === "issue-readonly") runIssueReadonly(parsed.options);
    else runIssueReadonlyIsolated(parsed.options);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = EX_UNAVAILABLE;
  }
}

main();
