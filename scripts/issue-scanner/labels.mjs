import {
  hasExactlyAgentState,
  replaceAgentStatePreservingOtherLabels,
  validateAgentStateLabels,
} from "../agent-state-validator.mjs";
import {
  ANALYZED_LABEL,
  BLOCKED_LABEL,
  FAILED_LABEL,
  GITHUB_REPO_PATTERN,
  M10_REQUIRED_REPO_LABELS,
  READY_LABEL,
  RUNNING_LABEL,
} from "./constants.mjs";
import { defaultExecText, resolveGhBinary } from "./github.mjs";
import { assertPositiveIssueNumber, labelNames, normalizeIssueItem } from "./select.mjs";

/**
 * @param {string} githubRepo
 */
function assertSlug(githubRepo) {
  if (!GITHUB_REPO_PATTERN.test(githubRepo)) throw new Error("GitHub repository slug is invalid");
  return githubRepo;
}

/**
 * Require only the five read-only agent labels. Write labels are a M-11b write
 * runner concern and must not be required on read-only repositories.
 * @param {{
 *   githubRepo: string,
 *   execText?: typeof defaultExecText,
 *   env?: NodeJS.ProcessEnv,
 * }} options
 */
export function assertAgentLabelsConfigured(options) {
  const slug = assertSlug(options.githubRepo);
  const gh = resolveGhBinary(options.env);
  const execText = options.execText ?? defaultExecText;
  const raw = execText(gh, ["api", `repos/${slug}/labels?per_page=100`, "--paginate"]);
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("GitHub label list response is invalid JSON");
  }
  if (!Array.isArray(parsed)) throw new Error("GitHub label list must be an array");
  const names = new Set(
    parsed.map((entry) => {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        throw new Error("GitHub label entries must be objects");
      }
      const name = /** @type {{ name?: unknown }} */ (entry).name;
      if (typeof name !== "string" || name.length === 0) throw new Error("GitHub label name is required");
      return name;
    }),
  );
  const missing = M10_REQUIRED_REPO_LABELS.filter((label) => !names.has(label));
  if (missing.length > 0) {
    const error = new Error("Agent state labels are incomplete");
    error.reasonCode = "agent-label-configuration-incomplete";
    throw error;
  }
  return true;
}

/**
 * @param {{
 *   githubRepo: string,
 *   issueNumber: number,
 *   execText?: typeof defaultExecText,
 *   env?: NodeJS.ProcessEnv,
 * }} options
 */
export function fetchIssue(options) {
  const slug = assertSlug(options.githubRepo);
  const issueNumber = assertPositiveIssueNumber(options.issueNumber);
  const gh = resolveGhBinary(options.env);
  const execText = options.execText ?? defaultExecText;
  let raw;
  try {
    raw = execText(gh, ["api", `repos/${slug}/issues/${issueNumber}`]);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/\b404\b/.test(message) || /Not Found/i.test(message)) {
      const notFound = new Error("Issue was not found");
      notFound.reasonCode = "issue-not-found-before-run";
      throw notFound;
    }
    throw error;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("GitHub issue response is invalid JSON");
  }
  return normalizeIssueItem(parsed);
}

/**
 * Re-validate a claimed issue before label transition.
 * @param {{
 *   issue: ReturnType<typeof normalizeIssueItem>,
 *   expectedIssueNumber: number,
 *   githubRepo: string,
 * }} options
 */
export function revalidateClaimedIssue(options) {
  const { issue, expectedIssueNumber, githubRepo } = options;
  if (issue.number !== expectedIssueNumber) {
    return { ok: false, reasonCode: "issue-identity-mismatch" };
  }
  if (issue.isPullRequest) {
    return { ok: false, reasonCode: "issue-became-pull-request" };
  }
  if (issue.state === "CLOSED") {
    return { ok: false, reasonCode: "issue-closed-before-run" };
  }
  if (issue.state !== "OPEN") {
    return { ok: false, reasonCode: "invalid-agent-label-state" };
  }
  const validation = validateAgentStateLabels(issue.labels);
  if (!validation.ok) {
    return { ok: false, reasonCode: "invalid-agent-label-state" };
  }
  if (!hasExactlyAgentState(issue.labels, READY_LABEL)) {
    return { ok: false, reasonCode: "issue-no-longer-ready" };
  }
  if (!GITHUB_REPO_PATTERN.test(githubRepo)) {
    return { ok: false, reasonCode: "issue-identity-mismatch" };
  }
  return { ok: true, reasonCode: null };
}

/**
 * Build label set replacing any agent state labels with the target state label.
 * @param {string[]} currentLabels
 * @param {string} targetAgentLabel
 */
export function buildLabelsWithAgentState(currentLabels, targetAgentLabel) {
  return replaceAgentStatePreservingOtherLabels(currentLabels, targetAgentLabel);
}

/**
 * @param {{
 *   githubRepo: string,
 *   issueNumber: number,
 *   labels: string[],
 *   execText?: typeof defaultExecText,
 *   env?: NodeJS.ProcessEnv,
 * }} options
 */
export function patchIssueLabels(options) {
  const slug = assertSlug(options.githubRepo);
  const issueNumber = assertPositiveIssueNumber(options.issueNumber);
  if (!Array.isArray(options.labels) || options.labels.some((name) => typeof name !== "string" || name.length === 0)) {
    throw new Error("Issue labels for PATCH must be non-empty strings");
  }
  const validation = validateAgentStateLabels(options.labels);
  if (validation.status !== "exact") throw new Error("Exactly one agent state label is required");
  const gh = resolveGhBinary(options.env);
  const execText = options.execText ?? defaultExecText;
  const body = JSON.stringify({ labels: options.labels });
  execText(gh, ["api", "--method", "PATCH", `repos/${slug}/issues/${issueNumber}`, "--input", "-"], {
    input: body,
  });
  return validation.agentLabels[0];
}

/**
 * @param {{
 *   githubRepo: string,
 *   issueNumber: number,
 *   currentLabels: string[],
 *   targetAgentLabel: string,
 *   execText?: typeof defaultExecText,
 *   env?: NodeJS.ProcessEnv,
 * }} options
 */
export function transitionIssueAgentLabel(options) {
  const next = buildLabelsWithAgentState(options.currentLabels, options.targetAgentLabel);
  patchIssueLabels({
    githubRepo: options.githubRepo,
    issueNumber: options.issueNumber,
    labels: next,
    execText: options.execText,
    env: options.env,
  });
  return next;
}

/**
 * Post-bridge issue check before terminal label update.
 * @param {ReturnType<typeof normalizeIssueItem>} issue
 * @param {number} expectedIssueNumber
 */
export function inspectIssueAfterBridge(issue, expectedIssueNumber) {
  if (issue.number !== expectedIssueNumber) {
    return { action: "fail-closed", reasonCode: "issue-identity-mismatch" };
  }
  if (issue.isPullRequest) {
    return { action: "fail-closed", reasonCode: "issue-became-pull-request" };
  }
  if (issue.state === "CLOSED") {
    return { action: "blocked", reasonCode: "issue-closed-during-run" };
  }
  if (issue.state !== "OPEN") {
    return { action: "blocked", reasonCode: "issue-state-changed-during-run" };
  }
  if (!hasExactlyAgentState(issue.labels, RUNNING_LABEL)) {
    return { action: "blocked", reasonCode: "issue-state-changed-during-run" };
  }
  return { action: "continue", reasonCode: null, labels: issue.labels };
}

export const TERMINAL_LABELS = Object.freeze({
  analyzed: ANALYZED_LABEL,
  blocked: BLOCKED_LABEL,
  failed: FAILED_LABEL,
});
