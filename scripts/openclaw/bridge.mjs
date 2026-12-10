import os from "node:os";
import path from "node:path";
import { resolveRepoFromMap, validateRepoKey } from "./repo-map.mjs";

export const EX_USAGE = 64;
export const EX_UNAVAILABLE = 69;

export function toBridgeExitCode(result) {
  if (typeof result.status === "number") return result.status;
  if (result.signal) return 128 + (os.constants.signals[result.signal] ?? 1);
  return 1;
}

export function parseBridgeArgs(argv) {
  const options = { dryRun: false };
  for (let index = 0; index < argv.length; index += 1) {
    const key = argv[index];
    if (key === "--dry-run") {
      if (options.dryRun) throw new Error("Duplicate option: --dry-run");
      options.dryRun = true;
      continue;
    }
    if (key !== "--repo-key" && key !== "--issue") throw new Error(`Unsupported option: ${key}`);
    const name = key === "--repo-key" ? "repoKey" : "issue";
    if (Object.hasOwn(options, name)) throw new Error(`Duplicate option: ${key}`);
    const value = argv[index + 1];
    if (!value || value.startsWith("--")) throw new Error(`Missing value for ${key}`);
    options[name] = value;
    index += 1;
  }
  if (!options.repoKey) throw new Error("Missing required option: --repo-key");
  if (!options.issue || !/^[1-9]\d*$/.test(options.issue)) throw new Error("Invalid issue number");
  validateRepoKey(options.repoKey);
  return { repoKey: options.repoKey, issue: options.issue, dryRun: options.dryRun };
}

export function buildRunnerInvocation(options, env = process.env, repoRoot = process.cwd()) {
  const repo = resolveRepoFromMap(options.repoKey, env);
  const script = path.join(repoRoot, "scripts", "codex-run.mjs");
  const args = [script, "issue-readonly-isolated", "--repo", repo, "--issue", options.issue];
  if (options.dryRun) args.push("--dry-run");
  return { command: process.execPath, args, shell: false };
}

/**
 * Safe structured bridge log. Optional cleanup/reason fields are additive for M-10d.
 * Never includes paths, prompts, or Issue body.
 */
export function bridgeLog({
  repoKey,
  issue,
  dryRun,
  runnerExitCode,
  result,
  cleanupResult = null,
  worktreePreserved = false,
  reasonCode = null,
}) {
  return {
    schemaVersion: 1,
    timestamp: new Date().toISOString(),
    repoKey,
    issueNumber: Number(issue),
    dryRun,
    runnerExitCode,
    result,
    cleanupResult,
    worktreePreserved,
    reasonCode,
  };
}

/**
 * Extract the last safe runner summary JSON from captured runner output.
 * @param {string} text
 */
export function extractRunnerSummary(text) {
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  let found = null;
  for (const line of lines) {
    if (!line.startsWith("{") || !line.endsWith("}")) continue;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
    if (parsed.kind !== "agent-kit-runner-summary") continue;
    if (parsed.schemaVersion !== 1) continue;
    found = {
      cleanupResult: typeof parsed.cleanupResult === "string" ? parsed.cleanupResult : null,
      worktreePreserved: parsed.worktreePreserved === true,
      reasonCode: typeof parsed.reasonCode === "string" ? parsed.reasonCode : null,
      runnerExitCode:
        typeof parsed.runnerExitCode === "number" && Number.isInteger(parsed.runnerExitCode)
          ? parsed.runnerExitCode
          : null,
      result: typeof parsed.result === "string" ? parsed.result : null,
    };
  }
  return found;
}
