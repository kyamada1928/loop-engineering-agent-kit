import fs from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { readGitMetadata } from "../fleet-discovery/git.mjs";
import { transitionRepositoryState } from "../fleet-registry/registry.mjs";
import { assertTrustedGeneratedDirectoryRootSafe, isTrustedGeneratedDirectoryEntry, trustedGeneratedPathPolicy } from "../path-security/generated-paths.mjs";

export const BLOCKED_REASON_CODES = [
  "IDENTITY_DRIFT",
  "PATH_DRIFT",
  "NOT_CANONICAL_CHECKOUT",
  "UNSUPPORTED_PROJECT",
  "MISSING_AGENTS",
  "INVALID_AGENTS",
  "MISSING_AGENT_CONFIG",
  "INVALID_AGENT_CONFIG",
  "MISSING_GITHUB_LABELS",
  "DOCTOR_FAILED",
  "VERIFICATION_FAILED",
  "ISOLATED_PARITY_FAILED",
  "SECURITY_POLICY_FAILED",
  "DIRTY_CANONICAL_CHECKOUT",
  "DISABLED",
  "UNKNOWN",
];

const supportedProjectTypes = new Set(["ios", "swift", "nodejs", "nextjs", "python"]);
const unmanagedGeneratedDirectoryNames = new Set(["node_modules", ".build"]);
const requiredLabels = [
  "agent:ready",
  "agent:running",
  "agent:analyzed",
  "agent:blocked",
  "agent:failed",
  "agent:write-approved",
  "agent:implementing",
  "agent:pr-open",
  "agent:done",
];

function safeNow(options) {
  return options?.now || new Date().toISOString();
}

function addBlocker(plan, reasonCode, detail, action) {
  if (!plan.reasonCode) plan.reasonCode = reasonCode;
  plan.blockers.push({ reasonCode, detail });
  if (action) plan.actionsRequired.push(action);
}

function readTextIfExists(file) {
  try {
    return fs.readFileSync(file, "utf8");
  } catch (error) {
    if (error && error.code === "ENOENT") return null;
    throw error;
  }
}

function hasEscapingSymlink(repoPath) {
  const root = fs.realpathSync(repoPath);
  const generatedPolicy = trustedGeneratedPathPolicy(root, { extraDirectoryNames: unmanagedGeneratedDirectoryNames });
  const stack = [repoPath];
  while (stack.length > 0) {
    const current = stack.pop();
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const fullPath = path.join(current, entry.name);
      const stat = fs.lstatSync(fullPath);
      if (stat.isSymbolicLink()) {
        let target;
        try {
          target = fs.realpathSync(fullPath);
        } catch {
          return true;
        }
        const relative = path.relative(root, target);
        if (relative.startsWith("..") || path.isAbsolute(relative)) return true;
        continue;
      }
      if (entry.name === ".git") continue;
      if (stat.isDirectory() && isTrustedGeneratedDirectoryEntry(entry.name, generatedPolicy)) {
        try {
          assertTrustedGeneratedDirectoryRootSafe(root, fullPath, "SECURITY_POLICY_FAILED");
        } catch {
          return true;
        }
        continue;
      }
      if (stat.isDirectory()) stack.push(fullPath);
    }
  }
  return false;
}

function hasNestedGitRepository(repoPath) {
  const stack = [repoPath];
  while (stack.length > 0) {
    const current = stack.pop();
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const fullPath = path.join(current, entry.name);
      if (entry.name === ".git" || entry.name === "node_modules" || entry.name === ".build") continue;
      if (!entry.isDirectory()) continue;
      if (fs.existsSync(path.join(fullPath, ".git"))) return true;
      stack.push(fullPath);
    }
  }
  return false;
}

function isUnder(parent, child) {
  const relative = path.relative(parent, child);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function loadAgentConfig(repoPath, plan) {
  const configPath = path.join(repoPath, ".agent-kit.yml");
  try {
    if (fs.lstatSync(configPath).isSymbolicLink()) {
      addBlocker(plan, "SECURITY_POLICY_FAILED", ".agent-kit.yml must not be a symlink", "fix-symlink-policy");
      return null;
    }
  } catch (error) {
    if (!error || error.code !== "ENOENT") throw error;
  }
  const source = readTextIfExists(configPath);
  if (source === null) {
    addBlocker(plan, "MISSING_AGENT_CONFIG", ".agent-kit.yml is missing", "create-agent-kit-config");
    return null;
  }
  let config;
  try {
    config = parseYaml(source);
  } catch {
    addBlocker(plan, "INVALID_AGENT_CONFIG", ".agent-kit.yml is invalid YAML", "fix-agent-kit-config");
    return null;
  }
  if (!config || typeof config !== "object") {
    addBlocker(plan, "INVALID_AGENT_CONFIG", ".agent-kit.yml must be an object", "fix-agent-kit-config");
    return null;
  }
  const projectType = config.project?.type;
  if (!supportedProjectTypes.has(projectType)) {
    addBlocker(plan, "UNSUPPORTED_PROJECT", "project type is unsupported for automatic activation", "review-project-type");
  }
  if (!Array.isArray(config.verificationCommands) || config.verificationCommands.length === 0) {
    addBlocker(plan, "INVALID_AGENT_CONFIG", "verificationCommands are required", "define-verification-commands");
  } else {
    for (const command of config.verificationCommands) {
      if (!command || typeof command !== "object" || !Array.isArray(command.argv) || command.argv.length === 0) {
        addBlocker(plan, "INVALID_AGENT_CONFIG", "verificationCommands must use argv arrays", "fix-verification-commands");
      }
    }
  }
  const protectedPaths = config.permissions?.protectedPaths;
  const protectsEnv = Array.isArray(protectedPaths) && protectedPaths.some((item) => item === ".env" || item === ".env*");
  if (!protectsEnv) {
    addBlocker(plan, "INVALID_AGENT_CONFIG", "protected path policy must protect .env", "fix-protected-paths");
  }
  return config;
}

function checkAgents(repoPath, plan) {
  const agentsPath = path.join(repoPath, "AGENTS.md");
  try {
    if (fs.lstatSync(agentsPath).isSymbolicLink()) {
      addBlocker(plan, "SECURITY_POLICY_FAILED", "AGENTS.md must not be a symlink", "fix-symlink-policy");
      return;
    }
  } catch (error) {
    if (!error || error.code !== "ENOENT") throw error;
  }
  const source = readTextIfExists(agentsPath);
  if (source === null) {
    addBlocker(plan, "MISSING_AGENTS", "AGENTS.md is missing", "create-agents-md");
    return;
  }
  if (source.trim().length === 0) {
    addBlocker(plan, "INVALID_AGENTS", "AGENTS.md is empty", "fix-agents-md");
  }
}

function checkLabels(labels, plan) {
  const labelSet = new Set(labels || []);
  const missing = requiredLabels.filter((label) => !labelSet.has(label));
  if (missing.length > 0) {
    addBlocker(plan, "MISSING_GITHUB_LABELS", "required lifecycle labels are missing", "create-required-labels");
  }
}

async function normalizedCheckOk(fn, repository, config) {
  if (typeof fn !== "function") return false;
  try {
    const result = await fn(repository, config);
    return Boolean(result && result.ok === true);
  } catch {
    return false;
  }
}

export async function buildOnboardingPlan(repository, checks = {}) {
  const plan = {
    repoKey: repository.repoKey,
    owner: repository.owner,
    repo: repository.repo,
    identity: repository.identity,
    decision: "BLOCKED",
    reasonCode: null,
    detectedProjectType: null,
    blockers: [],
    actionsRequired: [],
    checks: [],
  };

  if (repository.state === "DISABLED") {
    addBlocker(plan, "DISABLED", "repository is disabled", "reenable-before-onboarding");
    return finalizePlan(plan);
  }

  const repoPath = repository.local?.path;
  let realPath;
  try {
    realPath = fs.realpathSync(repoPath);
  } catch {
    addBlocker(plan, "PATH_DRIFT", "registered local path is unavailable", "fix-registry-local-path");
    return finalizePlan(plan);
  }
  if (realPath !== repository.local.realPath) {
    addBlocker(plan, "PATH_DRIFT", "canonical local path does not match registry", "fix-registry-local-path");
  }
  const managedRoot = process.env.AGENT_KIT_WORKTREE_ROOT;
  if (managedRoot && path.isAbsolute(managedRoot) && fs.existsSync(managedRoot) && isUnder(fs.realpathSync(managedRoot), realPath)) {
    addBlocker(plan, "SECURITY_POLICY_FAILED", "repository is under managed worktree root", "use-canonical-checkout");
  }

  const git = readGitMetadata(repoPath);
  if (!git.ok) {
    addBlocker(plan, "IDENTITY_DRIFT", "current git metadata is unavailable", "fix-repository-identity");
    return finalizePlan(plan);
  }
  if (git.githubOwnerRepo.toLowerCase() !== repository.identity.toLowerCase()) {
    addBlocker(plan, "IDENTITY_DRIFT", "current GitHub owner/repo does not match registry", "fix-repository-identity");
  }
  if (!git.canonicalCheckout) {
    addBlocker(plan, "NOT_CANONICAL_CHECKOUT", "repository is not on the default branch", "restore-canonical-checkout");
  }
  if (hasEscapingSymlink(repoPath)) {
    addBlocker(plan, "SECURITY_POLICY_FAILED", "repository contains symlink escape or broken symlink", "fix-symlink-policy");
  }
  if (hasNestedGitRepository(repoPath)) {
    addBlocker(plan, "SECURITY_POLICY_FAILED", "repository contains an unexpected nested Git repository", "remove-or-review-nested-repo");
  }

  checkAgents(repoPath, plan);
  const config = loadAgentConfig(repoPath, plan);
  plan.detectedProjectType = config?.project?.type || null;

  checkLabels(checks.listGithubLabels?.(repository) || [], plan);
  if (!(await normalizedCheckOk(checks.runDoctor, repository, config))) {
    addBlocker(plan, "DOCTOR_FAILED", "doctor did not pass", "fix-doctor-findings");
  }
  if (!(await normalizedCheckOk(checks.runVerification, repository, config))) {
    addBlocker(plan, "VERIFICATION_FAILED", "baseline verification did not pass", "fix-verification");
  }
  if (config?.qualityGate?.isolatedParity === "required" && !(await normalizedCheckOk(checks.runIsolatedParity, repository, config))) {
    addBlocker(plan, "ISOLATED_PARITY_FAILED", "isolated parity did not pass", "fix-isolated-parity");
  }

  return finalizePlan(plan);
}

function finalizePlan(plan) {
  plan.blockers.sort((a, b) => a.reasonCode.localeCompare(b.reasonCode) || a.detail.localeCompare(b.detail));
  plan.actionsRequired = [...new Set(plan.actionsRequired)].sort();
  if (plan.blockers.length === 0) {
    plan.decision = "ACTIVE";
    plan.reasonCode = null;
  } else {
    plan.decision = "BLOCKED";
    plan.reasonCode = plan.reasonCode || plan.blockers[0].reasonCode || "UNKNOWN";
  }
  plan.checks = [
    "identity",
    "canonical-checkout",
    "security-policy",
    "agents-md",
    "agent-kit-config",
    "github-labels",
    "doctor",
    "baseline-verification",
    "isolated-parity",
  ];
  return plan;
}

export function evaluateActivationReadiness(plan) {
  return { eligible: plan.decision === "ACTIVE" && plan.blockers.length === 0, reasonCode: plan.reasonCode };
}

export function beginOnboarding(registry, repoKey, options = {}) {
  return transitionRepositoryState(registry, repoKey, "ONBOARDING", { now: safeNow(options), reasonCode: null });
}

export function activateRepository(registry, repoKey, options = {}) {
  return transitionRepositoryState(registry, repoKey, "ACTIVE", { now: safeNow(options), reasonCode: null });
}

export function markBlocked(registry, repoKey, reasonCode = "UNKNOWN", options = {}) {
  if (!BLOCKED_REASON_CODES.includes(reasonCode)) reasonCode = "UNKNOWN";
  return transitionRepositoryState(registry, repoKey, "BLOCKED", { now: safeNow(options), reasonCode });
}
