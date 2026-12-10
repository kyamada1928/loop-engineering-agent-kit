import { loadVerificationCommands, runVerificationCommands } from "../commit-runner/verification.mjs";
import { defaultExecText } from "../issue-scanner/github.mjs";
import { resolveExecutableFromPath } from "../pipeline-readiness/readiness.mjs";
import { runIsolatedVerificationParity } from "../pipeline-readiness/parity.mjs";
import { runDoctorForQualityGate } from "../quality-gate/doctor.mjs";
import { createGithubLabel as createGithubLabelLive, listGithubLabels as listGithubLabelsLive } from "./github-labels.mjs";

function canonicalRepoPath(repository) {
  const repoPath = repository?.local?.path;
  return typeof repoPath === "string" && repoPath.length > 0 ? repoPath : null;
}

function executableExists(command, { repoPath, env = process.env } = {}) {
  return resolveExecutableFromPath(command, env, { repoPath }).ok;
}

export async function runDoctorForFleetOnboarding(repository, _config, deps = {}) {
  try {
    const repoPath = canonicalRepoPath(repository);
    if (!repoPath) return { ok: false };
    const runDoctor = deps.runDoctor ?? runDoctorForQualityGate;
    const summary = await runDoctor({ repoPath, env: deps.env ?? process.env });
    return { ok: summary?.result === "PASS" || summary?.result === "WARN" };
  } catch {
    return { ok: false };
  }
}

export async function runVerificationForFleetOnboarding(repository, _config, deps = {}) {
  try {
    const repoPath = canonicalRepoPath(repository);
    if (!repoPath) return { ok: false };
    const env = deps.env ?? process.env;
    const loadVerification = deps.loadVerification ?? loadVerificationCommands;
    const runVerification = deps.runVerification ?? runVerificationCommands;
    const checkExecutable = deps.executableExists ?? executableExists;
    const commands = loadVerification(repoPath);
    for (const command of commands) {
      if (!Array.isArray(command?.argv) || command.argv.length === 0) return { ok: false };
      if (!checkExecutable(command.argv[0], { repoPath, env })) return { ok: false };
    }
    await runVerification({ worktreePath: repoPath, commands, env });
    return { ok: true };
  } catch {
    return { ok: false };
  }
}

export async function runIsolatedParityForFleetOnboarding(repository, config, deps = {}) {
  try {
    if (config?.qualityGate?.isolatedParity !== "required") return { ok: true };
    const repoPath = canonicalRepoPath(repository);
    if (!repoPath) return { ok: false };
    const env = deps.env ?? process.env;
    const worktreeRoot = env.AGENT_KIT_WORKTREE_ROOT;
    if (typeof worktreeRoot !== "string" || worktreeRoot.length === 0) return { ok: false };
    const execText = deps.execText ?? defaultExecText;
    const sourceCommit = String(execText("git", ["rev-parse", "HEAD"], { cwd: repoPath })).trim();
    if (!sourceCommit) return { ok: false };
    const runIsolatedParity = deps.runIsolatedParity ?? runIsolatedVerificationParity;
    const parity = await runIsolatedParity({
      repoPath,
      githubRepo: repository.identity,
      defaultBranch: repository.defaultBranch ?? null,
      sourceCommit,
      worktreeRoot,
      env,
    });
    return { ok: parity?.result === "pass" };
  } catch {
    return { ok: false };
  }
}

export function createTrustedOnboardingChecks(options = {}) {
  const env = options.env ?? process.env;
  const dryRun = Boolean(options.dryRun);
  const listGithubLabels = options.listGithubLabels ?? ((repository) => listGithubLabelsLive(repository.identity));
  const createGithubLabel = dryRun ? undefined : (options.createGithubLabel ?? createGithubLabelLive);
  return {
    listGithubLabels,
    createGithubLabel,
    runDoctor: (repository, config) => runDoctorForFleetOnboarding(repository, config, { env, runDoctor: options.runDoctor }),
    runVerification: (repository, config) =>
      runVerificationForFleetOnboarding(repository, config, {
        env,
        loadVerification: options.loadVerification,
        runVerification: options.runVerification,
        executableExists: options.executableExists,
      }),
    runIsolatedParity: (repository, config) =>
      runIsolatedParityForFleetOnboarding(repository, config, {
        env,
        execText: options.execText,
        runIsolatedParity: options.runIsolatedParity,
      }),
  };
}
