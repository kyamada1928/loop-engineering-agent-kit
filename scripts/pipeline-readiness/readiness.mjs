import fs from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { parseGitHubRepo, gitPreflight as defaultGitPreflight } from "../codex-runner/preflight.mjs";
import { defaultExecText, githubIdentityPreflight, readOriginUrl, resolveGhBinary, resolveGitBinary } from "../issue-scanner/github.mjs";
import { kitRepositoryRoot, validateStateRoot } from "../issue-scanner/state-root.mjs";
import { resolveRepoFromMap } from "../openclaw/repo-map.mjs";
import { assertWriteLabelsConfigured } from "../write-runner/labels.mjs";
import { implementationBranchName } from "../write-runner/constants.mjs";
import { refExists, remoteBranchExists, openPullRequestExists, classifyGitPreflightError } from "../write-runner/eligibility.mjs";
import { validateWorktreeRoot } from "../write-runner/worktree.mjs";
import { acquireGlobalLock } from "../codex-runner/lock.mjs";
import { evaluateWriteAttemptState, readGlobalLockState } from "../write-attempt/state.mjs";
import { readWriteClaim } from "../write-runner/claim.mjs";
import { loadVerificationCommands, runVerificationCommands } from "../commit-runner/verification.mjs";
import { runIsolatedVerificationParity } from "./parity.mjs";

const GIT_REASON_MAP = Object.freeze({
  "repository-dirty": "repo-dirty",
  "repository-ahead": "origin-not-synced",
  "repository-behind": "origin-not-synced",
  "repository-diverged": "origin-not-synced",
});

function reasonCodeOf(error) {
  if (error && typeof error === "object" && typeof error.reasonCode === "string") return error.reasonCode;
  return null;
}

function notReady(reasonCode, extra = {}) {
  return { result: "not-ready", ready: false, reasonCode, mutated: false, ...extra };
}

function gitIdentity() {
  const name = spawnSync("git", ["config", "--get", "user.name"], { encoding: "utf8", shell: false });
  const email = spawnSync("git", ["config", "--get", "user.email"], { encoding: "utf8", shell: false });
  return name.status === 0 && name.stdout.trim() && email.status === 0 && email.stdout.trim()
    ? { ok: true }
    : { ok: false, reasonCode: "git-identity-missing" };
}

function isExecutableFile(file, platform) {
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    return false;
  }
  if (!stat.isFile()) return false;
  if (platform === "win32") return true;
  return (stat.mode & 0o111) !== 0;
}

function pathExtCandidates(command, env, platform) {
  if (platform !== "win32") return [command];
  const ext = path.extname(command);
  if (ext) return [command];
  const pathext = typeof env.PATHEXT === "string" && env.PATHEXT.trim() ? env.PATHEXT : ".COM;.EXE;.BAT;.CMD";
  return pathext
    .split(";")
    .map((value) => value.trim())
    .filter(Boolean)
    .map((extension) => `${command}${extension.startsWith(".") ? extension : `.${extension}`}`);
}

export function resolveExecutableFromPath(command, env = process.env, options = {}) {
  if (typeof command !== "string" || command.length === 0) return { ok: false };
  const platform = options.platform ?? process.platform;
  const repoPath = typeof options.repoPath === "string" ? options.repoPath : null;
  if (command.startsWith("./") && repoPath) {
    try {
      const repoReal = fs.realpathSync(repoPath);
      const executableReal = fs.realpathSync(path.resolve(repoReal, command));
      if (!executableReal.startsWith(`${repoReal}${path.sep}`)) return { ok: false };
      return { ok: isExecutableFile(executableReal, platform) };
    } catch {
      return { ok: false };
    }
  }
  if (path.isAbsolute(command)) return { ok: isExecutableFile(command, platform) };
  if (command.includes("/") || command.includes("\\") || command.includes(path.sep)) return { ok: false };

  const pathText = typeof env.PATH === "string" ? env.PATH : "";
  for (const entry of pathText.split(path.delimiter)) {
    if (!entry) continue;
    for (const candidate of pathExtCandidates(command, env, platform)) {
      const resolved = path.join(entry, candidate);
      if (isExecutableFile(resolved, platform)) return { ok: true };
    }
  }
  return { ok: false };
}

function executableExists(command, { repoPath, env = process.env } = {}) {
  return resolveExecutableFromPath(command, env, { repoPath }).ok;
}

function baselineFailureMetadata(error) {
  const first = Array.isArray(error?.verificationResults) ? error.verificationResults.at(-1) : null;
  return {
    verificationBaseline: {
      verificationCommandId: typeof first?.id === "string" ? first.id : null,
      exitCode: typeof first?.exitCode === "number" ? first.exitCode : null,
      terminationKind: typeof first?.terminationKind === "string" ? first.terminationKind : null,
      signal: typeof first?.signal === "string" ? first.signal : null,
      errorCode: typeof first?.errorCode === "string" ? first.errorCode : null,
      timedOut: Boolean(first?.timedOut),
      outputTruncated: Boolean(first?.outputTruncated),
      retainedOutputBytes: typeof first?.retainedOutputBytes === "number" ? first.retainedOutputBytes : null,
      elapsedMs: 0,
      result: "fail",
    },
  };
}

function safeParitySummary(result) {
  const last = result?.isolated?.verification?.lastResult ?? null;
  return {
    result: result?.result === "pass" ? "pass" : "fail",
    terminationKind: typeof last?.terminationKind === "string" ? last.terminationKind : null,
    exitCode: typeof last?.exitCode === "number" ? last.exitCode : null,
    signal: typeof last?.signal === "string" ? last.signal : null,
    errorCode: typeof last?.errorCode === "string" ? last.errorCode : null,
    timedOut: Boolean(last?.timedOut),
    outputTruncated: Boolean(last?.outputTruncated),
    retainedOutputBytes: typeof last?.retainedOutputBytes === "number" ? last.retainedOutputBytes : null,
    commandId: typeof last?.id === "string" ? last.id : null,
    cleanup: {
      cleanupResult: typeof result?.cleanup?.cleanupResult === "string" ? result.cleanup.cleanupResult : "unknown",
      forceUsed: Boolean(result?.cleanup?.forceUsed),
    },
  };
}

function readRefSha({ repoPath, ref, execText, env }) {
  return String(execText(resolveGitBinary(env), ["rev-parse", ref], { cwd: repoPath })).trim();
}

function trustedPostCommitBranch({ attemptState, claim, repoPath, branchName, localBranchExists, remoteTrackingBranchExists, remoteBranchExistsForBranch, openPrExists, execText, env }) {
  if (attemptState?.allowedNextAction !== "CONTINUE_POST_COMMIT") return { ok: false };
  if (!claim || claim.state !== "committed") return { ok: false, reasonCode: "post-commit-claim-not-committed" };
  if (claim.branchName !== branchName) return { ok: false, reasonCode: "post-commit-branch-mismatch" };
  if (typeof claim.commitSha !== "string" || !/^[0-9a-f]{40}$/i.test(claim.commitSha)) return { ok: false, reasonCode: "post-commit-commit-missing" };
  if (remoteTrackingBranchExists || remoteBranchExistsForBranch || openPrExists) return { ok: false, reasonCode: "post-commit-branch-or-pr-conflict" };
  if (!localBranchExists) return { ok: true };
  const localSha = readRefSha({ repoPath, ref: `refs/heads/${branchName}`, execText, env });
  if (localSha !== claim.commitSha) return { ok: false, reasonCode: "post-commit-branch-commit-mismatch" };
  return { ok: true };
}

export async function evaluateReadiness(options) {
  const env = options.env ?? process.env;
  const execText = options.execText ?? defaultExecText;
  const gitPreflight = options.gitPreflight ?? defaultGitPreflight;
  const loadVerification = options.loadVerification ?? loadVerificationCommands;
  const runVerification = options.runVerification ?? runVerificationCommands;
  const checkExecutable = options.executableExists ?? executableExists;
  const identityCheck = options.gitIdentity ?? gitIdentity;
  const lockAvailable = options.lockAvailable ?? (() => true);
  const kitRoot = options.kitRoot ?? kitRepositoryRoot();

  let repoPath;
  try {
    repoPath = resolveRepoFromMap(options.repoKey, env);
  } catch {
    return notReady("repo-map-invalid");
  }

  let githubRepo;
  try {
    githubRepo = parseGitHubRepo(readOriginUrl({ repoPath, execText, env }));
  } catch {
    return notReady("canonical-repository-invalid");
  }

  let git;
  try {
    git = gitPreflight(repoPath);
  } catch (error) {
    const classified = classifyGitPreflightError(error);
    return notReady(GIT_REASON_MAP[classified] ?? (classified === "repository-preflight-failed" ? "origin-not-synced" : classified));
  }
  if (git.ahead !== 0 || git.behind !== 0) return notReady("origin-not-synced");

  try {
    githubIdentityPreflight({ githubRepo, execText, env });
    execText(resolveGhBinary(env), ["api", `repos/${githubRepo}`, "--jq", ".permissions"]);
  } catch {
    return notReady("github-auth-failed");
  }

  const identity = identityCheck({ repoPath, env, execText });
  if (!identity.ok) return notReady(identity.reasonCode ?? "git-identity-missing");

  try {
    assertWriteLabelsConfigured({ githubRepo, execText, env });
  } catch (error) {
    return notReady(reasonCodeOf(error) ?? "write-label-configuration-incomplete");
  }

  try {
    validateStateRoot(env, { sourceRepo: repoPath, allowedReposText: env.AGENT_KIT_ALLOWED_REPOS, kitRoot });
    validateWorktreeRoot(env, repoPath, env.AGENT_KIT_ALLOWED_REPOS ?? "");
  } catch {
    return notReady("state-root-unavailable");
  }

  let attemptState = null;
  let resumeClaim = null;
  if (options.resumeRunId) {
    try {
      const claim = readWriteClaim({ stateRoot: env.AGENT_KIT_STATE_ROOT, githubRepo, issueNumber: options.issueNumber });
      resumeClaim = claim;
      attemptState = evaluateWriteAttemptState({
        githubRepo,
        issueNumber: options.issueNumber,
        expectedRunId: options.resumeRunId,
        issue: { state: "OPEN", labels: ["agent:implementing"] },
        dispatch: { state: "processing", repositoryOwner: githubRepo.split("/")[0], repositoryName: githubRepo.split("/")[1], issueNumber: options.issueNumber },
        claim,
        worktree: { clean: true },
        lock: readGlobalLockState(env),
      });
    } catch {
      attemptState = null;
    }
  }
  if (!lockAvailable({ env, githubRepo }) && attemptState?.staleLockRecoverable !== true) return notReady("global-execution-lock-conflict");
  try {
    const lock = acquireGlobalLock({ action: "pipeline-readiness-probe", githubRepo, issueNumber: 0 }, { env, recoverStale: false, now: new Date() });
    lock.release();
  } catch {
    if (attemptState?.staleLockRecoverable !== true) return notReady("global-execution-lock-conflict");
  }

  const branchName = implementationBranchName(options.issueNumber ?? 1);
  try {
    const localBranchExists = refExists({ repoPath, ref: `refs/heads/${branchName}`, execText, env });
    const remoteTrackingBranchExists = refExists({ repoPath, ref: `refs/remotes/origin/${branchName}`, execText, env });
    const remoteBranchExistsForBranch = remoteBranchExists({ githubRepo, branchName, execText, env });
    const openPrExists = openPullRequestExists({ githubRepo, branchName, execText, env });
    if (localBranchExists || remoteTrackingBranchExists || remoteBranchExistsForBranch || openPrExists) {
      const trustedExisting = trustedPostCommitBranch({
        attemptState,
        claim: resumeClaim,
        repoPath,
        branchName,
        localBranchExists,
        remoteTrackingBranchExists,
        remoteBranchExistsForBranch,
        openPrExists,
        execText,
        env,
      });
      if (trustedExisting.ok) {
        // The committed attempt owns this local branch; publish-runner will push it.
      } else {
        return notReady(trustedExisting.reasonCode ?? "implementation-branch-or-pr-exists");
      }
    }
  } catch {
    return notReady("github-auth-failed");
  }

  let commands;
  try {
    commands = loadVerification(repoPath);
  } catch (error) {
    return notReady(reasonCodeOf(error) ?? "verification-command-missing");
  }
  for (const command of commands) {
    if (!checkExecutable(command.argv[0], { repoPath, env })) return notReady("toolchain-executable-missing");
  }

  const started = Date.now();
  try {
    const results = await runVerification({ worktreePath: repoPath, commands, env });
    const last = results.at(-1);
    const ready = {
      result: "ready",
      ready: true,
      reasonCode: null,
      mutated: false,
      defaultBranch: git.defaultBranch,
      verificationBaseline: {
        verificationCommandId: last?.id ?? null,
        exitCode: last?.exitCode ?? null,
        terminationKind: last?.terminationKind ?? null,
        signal: last?.signal ?? null,
        errorCode: last?.errorCode ?? null,
        timedOut: Boolean(last?.timedOut),
        outputTruncated: Boolean(last?.outputTruncated),
        retainedOutputBytes: typeof last?.retainedOutputBytes === "number" ? last.retainedOutputBytes : null,
        elapsedMs: Date.now() - started,
        result: "pass",
      },
    };
    if (attemptState) ready.attemptState = attemptState;
    const parity = options.isolatedParity
      ? await options.isolatedParity({ repoPath, githubRepo, defaultBranch: git.defaultBranch, sourceCommit: git.sourceCommit, worktreeRoot: env.AGENT_KIT_WORKTREE_ROOT, commands, env })
      : options.requireIsolatedParity
        ? await runIsolatedVerificationParity({ repoPath, githubRepo, defaultBranch: git.defaultBranch, sourceCommit: git.sourceCommit, worktreeRoot: env.AGENT_KIT_WORKTREE_ROOT, commands, env })
        : null;
    if (parity) {
      const summary = safeParitySummary(parity);
      if (parity.result !== "pass") {
        return notReady(parity.reasonCode ?? "isolated-verification-parity-failed", { isolatedVerificationParity: summary });
      }
      ready.isolatedVerificationParity = summary;
    }
    return ready;
  } catch (error) {
    return notReady("verification-baseline-failed", baselineFailureMetadata(error));
  }
}

export function printReadinessResult(result, write = (line) => process.stdout.write(`${line}\n`)) {
  write(JSON.stringify(result));
}
