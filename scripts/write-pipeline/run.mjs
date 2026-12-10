import { evaluateReadiness } from "../pipeline-readiness/readiness.mjs";
import { runWriteRunner } from "../write-runner/run.mjs";
import { runCommitRunner } from "../commit-runner/run.mjs";
import { runPublishRunner } from "../publish-runner/run.mjs";
import { runQualityGate } from "../quality-gate/run.mjs";
import { runTelegramNotify } from "../telegram-notify/run.mjs";
import { loadVerificationCommands, prepareVerificationEnvironment, runVerificationCommands } from "../commit-runner/verification.mjs";
import { validateHandoff, validateHandoffIdentity, loadImplementedWriteClaim } from "../commit-runner/handoff.mjs";
import { resolvePostCommitQualityGateTarget, qualityGateTargetFailure } from "./post-commit-context.mjs";
import { readOriginUrl } from "../issue-scanner/github.mjs";
import { parseGitHubRepo } from "../codex-runner/preflight.mjs";
import { resolveRepoFromMap } from "../openclaw/repo-map.mjs";
import { readWriteClaim, updateWriteClaim } from "../write-runner/claim.mjs";
import { runWorkspaceWriteCodex } from "../write-runner/codex.mjs";
import { inspectWorkspaceChanges } from "../write-runner/diff.mjs";
import { computeChangeSetDigest } from "../write-runner/digest.mjs";
import { loadProjectProtectedPaths } from "../write-runner/protected-paths.mjs";
import { DIFF_BUDGET } from "../write-runner/constants.mjs";
import { runBoundedRepairLoop, MAX_REPAIR_ATTEMPTS } from "./repair.mjs";
import fs from "node:fs";
import path from "node:path";

function cancellationPath(stateRoot, repoKey, issueNumber) {
  if (!stateRoot) return null;
  const repoDir = repoKey === "bookshelf" ? "kyamada1928--BookShelf" : repoKey;
  return path.join(stateRoot, "cancellation-requests", repoDir, `issue-${issueNumber}`, "cancel.json");
}

function stopIfCancelled(options, checkpoint) {
  const file = cancellationPath(options.env?.AGENT_KIT_STATE_ROOT, options.repoKey, options.issueNumber);
  if (file && fs.existsSync(file)) return { result: "blocked", reasonCode: "human-stop-requested", checkpoint };
  return null;
}

function reasonCodeOf(error) {
  if (error && typeof error === "object" && typeof error.reasonCode === "string") return error.reasonCode;
  return null;
}

function verificationFailureResult(error) {
  const results = Array.isArray(error?.verificationResults) ? error.verificationResults : [];
  const last = results.find((item) => item && item.passed === false) ?? results.at(-1) ?? {};
  return {
    passed: false,
    reasonCode: reasonCodeOf(error) ?? "verification-failed",
    commandId: last.id ?? null,
    exitCode: last.exitCode ?? null,
    terminationKind: last.terminationKind ?? null,
    stdout: "",
    stderr: "",
    outputTruncated: last.outputTruncated === true,
  };
}

function baselinePassed(readiness) {
  return readiness?.verificationBaseline?.result === "pass" || readiness?.verificationBaseline?.passed === true;
}

const WRITE_PIPELINE_ACTION_ROUTES = Object.freeze({
  NEW_WRITE: "implementation",
  RESUME_EXISTING_ATTEMPT: "implementation",
  CONTINUE_POST_IMPLEMENTATION: "post-implementation",
  CONTINUE_POST_COMMIT: "publish",
});

function actionRoute(readiness) {
  const action = readiness?.attemptState ? readiness.attemptState.allowedNextAction : "NEW_WRITE";
  const route = WRITE_PIPELINE_ACTION_ROUTES[action];
  if (!route) return { ok: false, action, reasonCode: "unsupported-write-attempt-action" };
  return { ok: true, action, route };
}

async function defaultImplementationVerification(options, ready) {
  const env = options.env ?? process.env;
  const repoPath = resolveRepoFromMap(options.repoKey, env);
  const githubRepo = parseGitHubRepo(readOriginUrl({ repoPath, execText: options.execText, env }));
  const claim = loadImplementedWriteClaim({ stateRoot: env.AGENT_KIT_STATE_ROOT, githubRepo, issueNumber: options.issueNumber });
  const handoff = validateHandoff({ repoPath, githubRepo, issueNumber: options.issueNumber, claim, env });
  const commands = loadVerificationCommands(handoff.worktreePath);
  try {
    await prepareVerificationEnvironment({ worktreePath: handoff.worktreePath, env });
    await runVerificationCommands({ worktreePath: handoff.worktreePath, commands, env });
    return { passed: true, commandId: commands[0]?.id ?? ready?.verificationBaseline?.verificationCommandId ?? null, exitCode: 0, terminationKind: "exit-zero" };
  } catch (error) {
    return verificationFailureResult(error);
  }
}

async function defaultInspectRepairSafety(options) {
  const env = options.env ?? process.env;
  const repoPath = resolveRepoFromMap(options.repoKey, env);
  const githubRepo = parseGitHubRepo(readOriginUrl({ repoPath, execText: options.execText, env }));
  const claim = readWriteClaim({ stateRoot: env.AGENT_KIT_STATE_ROOT, githubRepo, issueNumber: options.issueNumber });
  const handoff = validateHandoffIdentity({ repoPath, githubRepo, issueNumber: options.issueNumber, claim, env });
  const inspection = inspectWorkspaceChanges({
    worktreePath: handoff.worktreePath,
    projectProtectedPaths: loadProjectProtectedPaths(handoff.worktreePath),
    budget: DIFF_BUDGET,
    env,
  });
  const changeSetDigest = computeChangeSetDigest(inspection.entries);
  return {
    ok: true,
    changeSetDigest,
    changedFileCount: inspection.changedFileCount,
    addedLines: inspection.addedLines,
    deletedLines: inspection.deletedLines,
  };
}

async function defaultRepair(options, context) {
  const env = options.env ?? process.env;
  const repoPath = resolveRepoFromMap(options.repoKey, env);
  const githubRepo = parseGitHubRepo(readOriginUrl({ repoPath, execText: options.execText, env }));
  const claim = readWriteClaim({ stateRoot: env.AGENT_KIT_STATE_ROOT, githubRepo, issueNumber: options.issueNumber });
  const handoff = validateHandoff({ repoPath, githubRepo, issueNumber: options.issueNumber, claim, env });
  const prompt = [
    "Repair the existing implementation changes in this same worktree.",
    "Keep the current diff and fix only the verification failure with the smallest necessary change.",
    "Do not run destructive operations, do not reset, do not clean, do not rebase, do not force push.",
    `Issue objective: ${context.originalIssueTask}`,
    `Approved scope: ${context.approvedScope}`,
    `Current diff summary: ${context.currentDiffSummary}`,
    `Failed trusted command ID: ${context.verificationCommandId}`,
    `Failure classification: ${context.failureClassification}`,
    `Repair attempt: ${context.repairAttemptNumber} / ${MAX_REPAIR_ATTEMPTS}`,
    `Attempts left after this: ${context.attemptsLeft}`,
    "Bounded sanitized failure context:",
    context.failureContext,
  ].join("\n");
  const result = await runWorkspaceWriteCodex({ cwd: handoff.worktreePath, prompt, env });
  if (result.exitCode !== 0 || result.terminationKind !== "exit-zero") {
    const error = new Error("Codex repair failed");
    error.reasonCode = result.terminationKind === "timeout" ? "codex-timeout" : result.terminationKind === "spawn-failed" ? "codex-spawn-failed" : "codex-exited-nonzero";
    throw error;
  }
  return result;
}

async function defaultUpdateRepairClaim(options, patch) {
  const env = options.env ?? process.env;
  const repoPath = resolveRepoFromMap(options.repoKey, env);
  const githubRepo = parseGitHubRepo(readOriginUrl({ repoPath, execText: options.execText, env }));
  const claim = readWriteClaim({ stateRoot: env.AGENT_KIT_STATE_ROOT, githubRepo, issueNumber: options.issueNumber });
  const nextPatch = { ...patch };
  if (patch.postRepairDiffDigest) nextPatch.changeSetDigest = patch.postRepairDiffDigest;
  updateWriteClaim({
    stateRoot: env.AGENT_KIT_STATE_ROOT,
    githubRepo,
    issueNumber: options.issueNumber,
    expectedRunId: claim.runId,
    expectedState: "implemented",
    toState: "implemented",
    patch: nextPatch,
  });
}

function isInterruptedRepairClaim(claim) {
  return (
    claim?.state === "implemented" &&
    claim?.repairState === "repairing" &&
    claim?.verificationCheckpoint === "failed" &&
    Number(claim?.repairAttemptCount ?? 0) > 0 &&
    claim?.commitSha === undefined &&
    claim?.pullRequestNumber === undefined
  );
}

function defaultLoadExistingImplementation(options) {
  if (!options.resumeRunId) return null;
  const env = options.env ?? process.env;
  const repoPath = resolveRepoFromMap(options.repoKey, env);
  const githubRepo = parseGitHubRepo(readOriginUrl({ repoPath, execText: options.execText, env }));
  const claim = readWriteClaim({ stateRoot: env.AGENT_KIT_STATE_ROOT, githubRepo, issueNumber: options.issueNumber });
  if (claim.state !== "implemented") return null;
  if (claim.runId !== options.resumeRunId) {
    const error = new Error("Write claim runId does not match resume context");
    error.reasonCode = "write-claim-run-id-mismatch";
    throw error;
  }
  if (claim.commitSha !== undefined || claim.pullRequestNumber !== undefined) {
    const error = new Error("Write claim is past post-implementation continuation");
    error.reasonCode = "write-claim-not-post-implementation";
    throw error;
  }
  const handoff = isInterruptedRepairClaim(claim)
    ? validateHandoffIdentity({ repoPath, githubRepo, issueNumber: options.issueNumber, claim, env })
    : validateHandoff({ repoPath, githubRepo, issueNumber: options.issueNumber, claim, env });
  return { claim, handoff };
}

function existingImplementationFromLoaded(loaded) {
  if (!loaded) return null;
  const { claim, handoff } = loaded;
  return {
    result: "implemented",
    reasonCode: claim.reasonCode ?? "implemented-pending-commit",
    worktreePath: handoff.worktreePath,
    changeSetDigest: claim.changeSetDigest ?? handoff.changeSetDigest,
    changedFileCount: claim.changedFileCount ?? handoff.inspection?.changedFileCount ?? null,
    addedLines: claim.addedLines ?? handoff.inspection?.addedLines ?? null,
    deletedLines: claim.deletedLines ?? handoff.inspection?.deletedLines ?? null,
    repairState: claim.repairState ?? null,
    repairAttemptCount: claim.repairAttemptCount ?? 0,
    verificationCheckpoint: claim.verificationCheckpoint ?? null,
    postRepairDiffDigest: claim.postRepairDiffDigest ?? null,
  };
}

function defaultReadExistingImplementation(options) {
  return existingImplementationFromLoaded(defaultLoadExistingImplementation(options));
}

async function reconcileInterruptedRepair(options) {
  const written = options.written;
  if (
    written?.repairState !== "repairing" ||
    written?.verificationCheckpoint !== "failed" ||
    Number(written?.repairAttemptCount ?? 0) <= 0
  ) {
    return written;
  }
  const safety = await options.inspectRepairSafety();
  if (!safety.ok) {
    await options.updateRepairClaim?.({
      repairAttemptCount: written.repairAttemptCount,
      repairState: "blocked",
      lastRepairCompletedAt: options.now?.().toISOString?.() ?? new Date().toISOString(),
      lastRepairResult: safety.reasonCode,
    });
    return { ...written, result: "blocked", reasonCode: safety.reasonCode };
  }
  await options.updateRepairClaim?.({
    repairAttemptCount: written.repairAttemptCount,
    repairState: "verification-pending",
    lastRepairCompletedAt: options.now?.().toISOString?.() ?? new Date().toISOString(),
    lastRepairResult: "repair-output-reconciled",
    postRepairDiffDigest: safety.changeSetDigest,
    changeSetDigest: safety.changeSetDigest,
    changedFileCount: safety.changedFileCount,
    addedLines: safety.addedLines,
    deletedLines: safety.deletedLines,
    verificationCheckpoint: "targeted-retry-pending",
  });
  return {
    ...written,
    repairState: "verification-pending",
    verificationCheckpoint: "targeted-retry-pending",
    postRepairDiffDigest: safety.changeSetDigest,
    changeSetDigest: safety.changeSetDigest,
    changedFileCount: safety.changedFileCount,
    addedLines: safety.addedLines,
    deletedLines: safety.deletedLines,
  };
}

export async function runWritePipeline(options) {
  const readiness = options.readiness ?? ((input) => evaluateReadiness(input));
  const write = options.write ?? ((input) => runWriteRunner(input));
  const commit = options.commit ?? ((input) => runCommitRunner(input));
  const qualityGate = options.qualityGate ?? ((input) => runQualityGate(input));
  const resolveQualityGateTarget = options.resolveQualityGateTarget ?? ((input) => resolvePostCommitQualityGateTarget(input));
  const publish = options.publish ?? ((input) => runPublishRunner(input));
  const notify = options.notify ?? ((input) => runTelegramNotify(input));
  const implementationVerification = options.implementationVerification ?? ((input) => defaultImplementationVerification(input, ready));
  const loadExistingImplementation = options.loadExistingImplementation ?? (() => defaultLoadExistingImplementation(options));
  const readExistingImplementation = options.readExistingImplementation ?? (() => existingImplementationFromLoaded(loadExistingImplementation()));
  const repair = options.repair ?? ((context) => defaultRepair(options, context));
  const inspectRepairSafety = options.inspectRepairSafety ?? (() => defaultInspectRepairSafety(options));
  const updateRepairClaim = options.updateRepairClaim ?? ((patch) => defaultUpdateRepairClaim(options, patch));
  const base = {
    repoKey: options.repoKey,
    issueNumber: options.issueNumber,
    env: options.env,
    execText: options.execText,
    installSignalHandlers: false,
    resumeRunId: options.resumeRunId,
  };

  async function attachNotification(result) {
    if (!result || !["blocked", "failed", "pr-open"].includes(result.result)) return result;
    try {
      const notification = await notify(base);
      if (notification) result.notification = notification;
    } catch {
      // Telegram is best-effort; delivery setup/failure must not change pipeline result.
    }
    return result;
  }


  const beforeCodex = stopIfCancelled(options, "before-codex");
  if (beforeCodex) return beforeCodex;
  const ready = await readiness(base);
  if (ready.result !== "ready") return { result: "not-ready", reasonCode: ready.reasonCode };
  const beforeWrite = stopIfCancelled(options, "before-write");
  if (beforeWrite) return beforeWrite;
  const route = actionRoute(ready);
  if (!route.ok) return attachNotification({ result: "blocked", reasonCode: route.reasonCode, allowedNextAction: route.action });
  if (route.route === "publish") {
    const beforePr = stopIfCancelled(options, "before-pr");
    if (beforePr) return beforePr;
    const published = await Promise.resolve(publish(base));
    return attachNotification(published);
  }
  const existingImplementation = readExistingImplementation(base);
  if (route.route === "post-implementation" && !existingImplementation) {
    return attachNotification({ result: "blocked", reasonCode: "post-implementation-state-missing" });
  }
  let written = existingImplementation ?? (await write(base));
  const afterWrite = stopIfCancelled(options, "after-codex");
  if (afterWrite) return afterWrite;
  if (written.result !== "implemented") return attachNotification(written);
  written = await reconcileInterruptedRepair({
    written,
    inspectRepairSafety,
    updateRepairClaim,
  });
  if (written.result !== "implemented") return attachNotification(written);
  if (baselinePassed(ready) || options.implementationVerification) {
    const repairResult =
      written.verificationCheckpoint === "passed" && ["succeeded", "not-needed"].includes(written.repairState)
        ? { result: "verified", repairAttempts: Number(written.repairAttemptCount ?? 0), verificationCommandId: written.lastFailedCommandId ?? null, exitCode: 0 }
        : await runBoundedRepairLoop({
      maxAttempts: MAX_REPAIR_ATTEMPTS,
      baselinePassed: baselinePassed(ready),
      initialAttemptCount: Number(written.repairAttemptCount ?? 0),
      stopAfterRepairVerificationFailure: true,
      verify: async () => {
        const cancelled = stopIfCancelled(options, "before-verification");
        if (cancelled) return { passed: false, reasonCode: "human-stop-requested", commandId: null, exitCode: null, terminationKind: "cancelled" };
        return implementationVerification(base);
      },
      repair: async (context) => {
        const cancelled = stopIfCancelled(options, "before-repair");
        if (cancelled) throw Object.assign(new Error("Human stop requested"), { reasonCode: "human-stop-requested" });
        return repair(context);
      },
      inspectSafety: async () => {
        const cancelled = stopIfCancelled(options, "after-repair");
        if (cancelled) return { ok: false, reasonCode: "human-stop-requested" };
        return inspectRepairSafety();
      },
      updateClaim: updateRepairClaim,
      currentDiffDigest: written.changeSetDigest,
      originalIssueTask: options.issueObjective ?? "",
      approvedScope: options.approvedScope ?? "",
      currentDiffSummary: `changed=${written.changedFileCount ?? "unknown"} added=${written.addedLines ?? "unknown"} deleted=${written.deletedLines ?? "unknown"}`,
    });
    if (repairResult.result !== "verified") return attachNotification(repairResult);
  }
  const beforeCommit = stopIfCancelled(options, "before-commit");
  if (beforeCommit) return beforeCommit;
  const committed = await commit(base);
  if (committed.result !== "committed") return attachNotification(committed);
  const beforeVerification = stopIfCancelled(options, "before-verification");
  if (beforeVerification) return beforeVerification;
  let trustedTarget;
  try {
    trustedTarget = await resolveQualityGateTarget({ ...base, expectedCommitSha: committed.commitSha, kitRoot: options.kitRoot, gitPreflight: options.gitPreflight });
  } catch (error) {
    return attachNotification({ result: "quality-gate-failed", reasonCode: qualityGateTargetFailure(error), qualityGateResult: "FAIL" });
  }
  const gated = await qualityGate({ ...base, expectedCommitSha: committed.commitSha, trustedTarget });
  if (gated.result === "FAIL") return attachNotification({ result: "quality-gate-failed", reasonCode: gated.reasonCode, qualityGateResult: gated.result });
  const beforePr = stopIfCancelled(options, "before-pr");
  if (beforePr) return beforePr;
  const published = await Promise.resolve(publish(base));
  return attachNotification(published);
}
