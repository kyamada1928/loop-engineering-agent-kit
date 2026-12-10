import {
  hasExactlyAgentState,
  replaceAgentStatePreservingOtherLabels,
  validateAgentStateLabels,
} from "../agent-state-validator.mjs";
import { defaultExecText, resolveGhBinary } from "../issue-scanner/github.mjs";
import { patchIssueLabels } from "../issue-scanner/labels.mjs";
import {
  BLOCKED_LABEL,
  FAILED_LABEL,
  GITHUB_REPO_PATTERN,
  IMPLEMENTING_LABEL,
  M11_WRITE_REQUIRED_REPO_LABELS,
  WRITE_APPROVED_LABEL,
} from "./constants.mjs";

/**
 * Require the write lifecycle labels to exist on the repository.
 * Only the write runner performs this check; the read-only scanner must keep
 * working on repositories that have no write labels yet.
 * @param {{
 *   githubRepo: string,
 *   execText?: typeof defaultExecText,
 *   env?: NodeJS.ProcessEnv,
 * }} options
 */
export function assertWriteLabelsConfigured(options) {
  if (!GITHUB_REPO_PATTERN.test(options.githubRepo)) throw new Error("GitHub repository slug is invalid");
  const execText = options.execText ?? defaultExecText;
  const gh = resolveGhBinary(options.env ?? process.env);
  const raw = execText(gh, ["api", `repos/${options.githubRepo}/labels?per_page=100`, "--paginate"]);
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
  const missing = M11_WRITE_REQUIRED_REPO_LABELS.filter((label) => !names.has(label));
  if (missing.length > 0) {
    const error = new Error("Write lifecycle labels are incomplete");
    error.reasonCode = "write-label-configuration-incomplete";
    throw error;
  }
  return true;
}

/**
 * Move the Issue between agent states. Invalid label states are never repaired:
 * the transition throws instead.
 * @param {{
 *   githubRepo: string,
 *   issueNumber: number,
 *   currentLabels: string[],
 *   expectedCurrentState: string,
 *   targetAgentLabel: string,
 *   execText?: typeof defaultExecText,
 *   env?: NodeJS.ProcessEnv,
 * }} options
 */
export function transitionWriteAgentLabel(options) {
  const validation = validateAgentStateLabels(options.currentLabels);
  if (!validation.ok) throw new Error("Issue agent label state is invalid");
  if (!hasExactlyAgentState(options.currentLabels, options.expectedCurrentState)) {
    throw new Error(`Issue is not exactly in ${options.expectedCurrentState}`);
  }
  const next = replaceAgentStatePreservingOtherLabels(options.currentLabels, options.targetAgentLabel);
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
 * `agent:write-approved → agent:implementing` (system transition).
 * @param {Omit<Parameters<typeof transitionWriteAgentLabel>[0], "expectedCurrentState" | "targetAgentLabel">} options
 */
export function transitionToImplementing(options) {
  return transitionWriteAgentLabel({
    ...options,
    expectedCurrentState: WRITE_APPROVED_LABEL,
    targetAgentLabel: IMPLEMENTING_LABEL,
  });
}

/**
 * Safe stop from either write state to `agent:blocked`.
 * @param {Omit<Parameters<typeof transitionWriteAgentLabel>[0], "targetAgentLabel">} options
 */
export function transitionToBlocked(options) {
  return transitionWriteAgentLabel({ ...options, targetAgentLabel: BLOCKED_LABEL });
}

/**
 * Safe stop from either write state to `agent:failed`.
 * @param {Omit<Parameters<typeof transitionWriteAgentLabel>[0], "targetAgentLabel">} options
 */
export function transitionToFailed(options) {
  return transitionWriteAgentLabel({ ...options, targetAgentLabel: FAILED_LABEL });
}

export const WRITE_TERMINAL_LABELS = Object.freeze({
  implementing: IMPLEMENTING_LABEL,
  blocked: BLOCKED_LABEL,
  failed: FAILED_LABEL,
});
