import fs from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { parseGitHubRepo } from "../codex-runner/preflight.mjs";
import { defaultExecText, readOriginUrl } from "../issue-scanner/github.mjs";
import { resolveRepoFromMap } from "../openclaw/repo-map.mjs";
import { loadVerificationCommands, runVerificationCommands } from "../commit-runner/verification.mjs";
import { runIsolatedVerificationParity } from "../pipeline-readiness/parity.mjs";
import { runDoctorForQualityGate, safeDoctorSummary } from "./doctor.mjs";
import { buildQualityGateResult, printQualityGateResult } from "./result.mjs";
import { parseQualityGateArgs } from "./cli.mjs";

const FAIL = "FAIL";
const WARN = "WARN";
const PASS = "PASS";

function reasonCodeOf(error) {
  if (error && typeof error === "object" && typeof error.reasonCode === "string") return error.reasonCode;
  return null;
}

function git(execText, args, cwd) {
  return execText("git", args, { cwd });
}

export function loadQualityGateConfig(repoPath) {
  const file = path.join(fs.realpathSync(repoPath), ".agent-kit.yml");
  let parsed;
  try {
    parsed = parseYaml(fs.readFileSync(file, "utf8"));
  } catch {
    return { isolatedParity: "off" };
  }
  const value = parsed?.qualityGate?.isolatedParity;
  if (value === "required" || value === "optional" || value === "off") return { isolatedParity: value };
  return { isolatedParity: "off" };
}

export { runDoctorForQualityGate, safeDoctorSummary } from "./doctor.mjs";

function summarizeVerificationSuccess(results) {
  return {
    result: PASS,
    commandCount: results.length,
    warningCount: results.some((item) => item.outputTruncated) ? 1 : 0,
  };
}

function summarizeVerificationFailure(error) {
  const results = Array.isArray(error?.verificationResults) ? error.verificationResults : [];
  return {
    result: FAIL,
    commandCount: results.length,
    reasonCode: reasonCodeOf(error) ?? "verification-failed",
  };
}

function paritySummary(parity, policy) {
  if (policy === "off") return { result: null, warningCount: 0, failureCount: 0, reasonCode: null };
  if (parity?.result === "pass") return { result: PASS, warningCount: 0, failureCount: 0, reasonCode: null };
  if (policy === "optional") return { result: WARN, warningCount: 1, failureCount: 0, reasonCode: null };
  return { result: FAIL, warningCount: 0, failureCount: 1, reasonCode: parity?.reasonCode ?? "isolated-verification-parity-failed" };
}

export async function runQualityGate(options) {
  const startedAt = Date.now();
  const env = options.env ?? process.env;
  const execText = options.execText ?? defaultExecText;
  const now = options.now ?? (() => new Date());
  const runDoctor = options.runDoctor ?? runDoctorForQualityGate;
  const loadVerification = options.loadVerification ?? loadVerificationCommands;
  const runVerification = options.runVerification ?? runVerificationCommands;
  const loadConfig = options.loadQualityGateConfig ?? loadQualityGateConfig;
  const expectedCommitSha = options.expectedCommitSha ?? null;

  const base = { timestamp: now().toISOString(), repoKey: options.repoKey, expectedCommitSha };
  let repositoryWarningCount = 0;
  let canonicalRepoPath;
  try {
    canonicalRepoPath = resolveRepoFromMap(options.repoKey, env);
  } catch {
    return buildQualityGateResult({ ...base, result: FAIL, reasonCode: "repo-map-invalid", failureCount: 1, durationMs: Date.now() - startedAt });
  }

  let githubRepo = null;
  try {
    githubRepo = parseGitHubRepo(readOriginUrl({ repoPath: canonicalRepoPath, execText, env }));
  } catch {
    return buildQualityGateResult({ ...base, result: FAIL, reasonCode: "canonical-repository-invalid", failureCount: 1, durationMs: Date.now() - startedAt });
  }

  let repoPath = canonicalRepoPath;
  if (options.trustedTarget) {
    if (typeof options.trustedTarget.repoPath !== "string" || options.trustedTarget.repoPath.length === 0) {
      return buildQualityGateResult({ ...base, result: FAIL, reasonCode: "quality-gate-target-invalid", failureCount: 1, durationMs: Date.now() - startedAt });
    }
    if (options.trustedTarget.githubRepo && options.trustedTarget.githubRepo !== githubRepo) {
      return buildQualityGateResult({ ...base, result: FAIL, reasonCode: "quality-gate-target-repository-mismatch", failureCount: 1, durationMs: Date.now() - startedAt });
    }
    if (options.trustedTarget.commitSha && expectedCommitSha && options.trustedTarget.commitSha !== expectedCommitSha) {
      return buildQualityGateResult({ ...base, result: FAIL, reasonCode: "quality-gate-target-sha-mismatch", failureCount: 1, durationMs: Date.now() - startedAt });
    }
    repoPath = options.trustedTarget.repoPath;
  }

  let actualCommitSha;
  try {
    actualCommitSha = git(execText, ["rev-parse", "HEAD"], repoPath).trim();
    if (expectedCommitSha && actualCommitSha !== expectedCommitSha) {
      return buildQualityGateResult({ ...base, actualCommitSha, result: FAIL, reasonCode: "commit-sha-mismatch", failureCount: 1, durationMs: Date.now() - startedAt });
    }
    if (git(execText, ["status", "--porcelain"], repoPath).trim()) {
      return buildQualityGateResult({ ...base, actualCommitSha, result: FAIL, reasonCode: "repo-dirty", failureCount: 1, durationMs: Date.now() - startedAt });
    }
    try {
      const sync = git(execText, ["rev-list", "--left-right", "--count", "@{upstream}...HEAD"], repoPath).trim().split(/\s+/);
      if (sync.length >= 2 && (sync[0] !== "0" || sync[1] !== "0")) {
        return buildQualityGateResult({ ...base, actualCommitSha, result: FAIL, reasonCode: "origin-not-synced", failureCount: 1, durationMs: Date.now() - startedAt });
      }
    } catch {
      if (expectedCommitSha) {
        repositoryWarningCount += 1;
      } else {
        throw new Error("upstream sync unavailable");
      }
    }
  } catch {
    return buildQualityGateResult({ ...base, result: FAIL, reasonCode: "repository-drift", failureCount: 1, durationMs: Date.now() - startedAt });
  }

  const doctor = safeDoctorSummary(await runDoctor({ repoPath, env }));
  if (doctor.result === FAIL) {
    return buildQualityGateResult({
      ...base,
      actualCommitSha,
      result: FAIL,
      reasonCode: "doctor-failed",
      doctorResult: FAIL,
      doctorPassCount: doctor.passCount,
      doctorWarningCount: doctor.warningCount,
      doctorFailureCount: doctor.failureCount,
      failureCount: doctor.failureCount || 1,
      warningCount: doctor.warningCount,
      durationMs: Date.now() - startedAt,
    });
  }

  let commands;
  try {
    commands = loadVerification(repoPath);
  } catch (error) {
    return buildQualityGateResult({ ...base, actualCommitSha, doctorResult: doctor.result, doctorPassCount: doctor.passCount, doctorWarningCount: doctor.warningCount, doctorFailureCount: doctor.failureCount, result: FAIL, reasonCode: reasonCodeOf(error) ?? "verification-command-missing", failureCount: 1, warningCount: doctor.warningCount, durationMs: Date.now() - startedAt });
  }

  let verification;
  try {
    verification = summarizeVerificationSuccess(await runVerification({ worktreePath: repoPath, commands, env }));
  } catch (error) {
    verification = summarizeVerificationFailure(error);
    return buildQualityGateResult({ ...base, actualCommitSha, doctorResult: doctor.result, doctorPassCount: doctor.passCount, doctorWarningCount: doctor.warningCount, doctorFailureCount: doctor.failureCount, verificationResult: FAIL, verificationCommandCount: verification.commandCount, result: FAIL, reasonCode: verification.reasonCode, failureCount: 1, warningCount: doctor.warningCount, durationMs: Date.now() - startedAt });
  }

  const config = loadConfig(repoPath);
  let parity = { result: null, warningCount: 0, failureCount: 0, reasonCode: null };
  if (config.isolatedParity === "required" || config.isolatedParity === "optional") {
    const parityRaw = await (options.isolatedParity ?? runIsolatedVerificationParity)({
      repoPath,
      githubRepo,
      defaultBranch: null,
      sourceCommit: actualCommitSha,
      worktreeRoot: env.AGENT_KIT_WORKTREE_ROOT,
      commands,
      env,
    });
    parity = paritySummary(parityRaw, config.isolatedParity);
    if (parity.result === FAIL) {
      return buildQualityGateResult({ ...base, actualCommitSha, doctorResult: doctor.result, doctorPassCount: doctor.passCount, doctorWarningCount: doctor.warningCount, doctorFailureCount: doctor.failureCount, verificationResult: PASS, verificationCommandCount: verification.commandCount, isolatedParityResult: FAIL, result: FAIL, reasonCode: parity.reasonCode, failureCount: 1, warningCount: doctor.warningCount, durationMs: Date.now() - startedAt });
    }
  }

  const warningCount = repositoryWarningCount + doctor.warningCount + verification.warningCount + parity.warningCount;
  return buildQualityGateResult({
    ...base,
    actualCommitSha,
    doctorResult: doctor.result,
    doctorPassCount: doctor.passCount,
    doctorWarningCount: doctor.warningCount,
    doctorFailureCount: doctor.failureCount,
    verificationResult: PASS,
    verificationCommandCount: verification.commandCount,
    isolatedParityResult: parity.result,
    result: warningCount > 0 ? WARN : PASS,
    warningCount,
    failureCount: 0,
    durationMs: Date.now() - startedAt,
  });
}

export async function main(argv, deps = {}) {
  const writeOut = deps.stdout ?? ((line) => process.stdout.write(`${line}\n`));
  const writeErr = deps.stderr ?? ((line) => console.error(line));
  let parsed;
  try {
    parsed = parseQualityGateArgs(argv);
  } catch (error) {
    writeErr(error instanceof Error ? error.message : String(error));
    return 2;
  }
  const result = await runQualityGate({ repoKey: parsed.repoKey, expectedCommitSha: parsed.expectedCommitSha, env: deps.env ?? process.env, execText: deps.execText, now: deps.now, runDoctor: deps.runDoctor, loadVerification: deps.loadVerification, runVerification: deps.runVerification, isolatedParity: deps.isolatedParity, loadQualityGateConfig: deps.loadQualityGateConfig });
  printQualityGateResult(result, writeOut);
  return result.result === FAIL ? 1 : 0;
}
