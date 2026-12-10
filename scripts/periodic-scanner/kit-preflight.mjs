import fs from "node:fs";
import path from "node:path";
import { execText as defaultExecText } from "../codex-runner/process.mjs";
import { parseGitHubRepo } from "../codex-runner/preflight.mjs";
import { isAgentKitGithubRepo } from "../repository-identity/agent-kit.mjs";

export class KitPreflightError extends Error {
  /**
   * @param {string} message
   * @param {string} reasonCode
   */
  constructor(message, reasonCode) {
    super(message);
    this.name = "KitPreflightError";
    this.reasonCode = reasonCode;
  }
}

/**
 * @param {string} kitRoot
 * @param {{ execText?: typeof defaultExecText }} [options]
 */
export function assertAgentKitRuntimeReady(kitRoot, options = {}) {
  const execText = options.execText ?? defaultExecText;
  if (typeof kitRoot !== "string" || kitRoot.length === 0) {
    throw new KitPreflightError("agent-kit root is invalid", "agent-kit-runtime-preflight-failed");
  }
  if (!path.isAbsolute(kitRoot)) {
    throw new KitPreflightError("agent-kit root must be absolute", "agent-kit-runtime-preflight-failed");
  }
  if (!fs.existsSync(kitRoot) || !fs.statSync(kitRoot).isDirectory()) {
    throw new KitPreflightError("agent-kit root is not a directory", "agent-kit-runtime-preflight-failed");
  }

  let inside;
  try {
    inside = execText("git", ["rev-parse", "--is-inside-work-tree"], { cwd: kitRoot });
  } catch {
    throw new KitPreflightError("agent-kit is not a Git repository", "agent-kit-runtime-preflight-failed");
  }
  if (inside !== "true") {
    throw new KitPreflightError("agent-kit is not a Git repository", "agent-kit-runtime-preflight-failed");
  }

  let originUrl;
  try {
    originUrl = execText("git", ["remote", "get-url", "origin"], { cwd: kitRoot });
  } catch {
    throw new KitPreflightError("agent-kit origin remote is required", "agent-kit-origin-mismatch");
  }

  let githubRepo;
  try {
    githubRepo = parseGitHubRepo(originUrl);
  } catch {
    throw new KitPreflightError("agent-kit origin must be the expected GitHub repository", "agent-kit-origin-mismatch");
  }
  if (!isAgentKitGithubRepo(githubRepo)) {
    throw new KitPreflightError("agent-kit origin must be the expected GitHub repository", "agent-kit-origin-mismatch");
  }

  let dirty;
  try {
    dirty = execText("git", ["status", "--porcelain"], { cwd: kitRoot });
  } catch {
    throw new KitPreflightError("agent-kit working tree status could not be determined", "agent-kit-runtime-preflight-failed");
  }
  if (dirty) {
    throw new KitPreflightError("agent-kit working tree is not clean", "agent-kit-repository-dirty");
  }

  let currentBranch;
  try {
    currentBranch = execText("git", ["branch", "--show-current"], { cwd: kitRoot });
  } catch {
    throw new KitPreflightError("agent-kit current branch could not be determined", "agent-kit-runtime-preflight-failed");
  }
  if (!currentBranch) {
    throw new KitPreflightError("agent-kit current branch could not be determined", "agent-kit-runtime-preflight-failed");
  }

  let remoteShow;
  try {
    remoteShow = execText("git", ["remote", "show", "origin"], { cwd: kitRoot });
  } catch {
    throw new KitPreflightError("agent-kit default branch could not be determined", "agent-kit-runtime-preflight-failed");
  }
  const defaultBranch = remoteShow
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.startsWith("HEAD branch:"))
    ?.replace("HEAD branch:", "")
    .trim();
  if (!defaultBranch || defaultBranch === "(unknown)") {
    throw new KitPreflightError("agent-kit default branch could not be determined", "agent-kit-runtime-preflight-failed");
  }
  if (currentBranch !== defaultBranch) {
    throw new KitPreflightError("agent-kit must run from the default branch", "agent-kit-default-branch-mismatch");
  }

  try {
    execText("git", ["rev-parse", "--verify", `origin/${defaultBranch}`], { cwd: kitRoot });
  } catch {
    throw new KitPreflightError("agent-kit origin/default branch is missing", "agent-kit-runtime-preflight-failed");
  }

  let counts;
  try {
    counts = execText("git", ["rev-list", "--left-right", "--count", `origin/${defaultBranch}...HEAD`], {
      cwd: kitRoot,
    });
  } catch {
    throw new KitPreflightError("agent-kit ahead/behind could not be determined", "agent-kit-runtime-preflight-failed");
  }
  const [behindText, aheadText] = counts.split(/\s+/);
  const ahead = Number(aheadText);
  const behind = Number(behindText);
  if (!Number.isInteger(ahead) || !Number.isInteger(behind)) {
    throw new KitPreflightError("agent-kit ahead/behind could not be determined", "agent-kit-runtime-preflight-failed");
  }
  if (ahead !== 0) {
    throw new KitPreflightError("agent-kit is ahead of origin/default", "agent-kit-ahead");
  }
  if (behind !== 0) {
    throw new KitPreflightError("agent-kit is behind origin/default", "agent-kit-behind");
  }

  return {
    githubRepo,
    currentBranch,
    defaultBranch,
    ahead: 0,
    behind: 0,
  };
}
