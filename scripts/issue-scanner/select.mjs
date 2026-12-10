import { hasExactlyAgentState } from "../agent-state-validator.mjs";
import { READY_LABEL } from "./constants.mjs";

/**
 * @param {unknown} labels
 * @returns {string[]}
 */
export function labelNames(labels) {
  if (!Array.isArray(labels)) throw new Error("Issue labels must be an array");
  return labels.map((label) => {
    if (!label || typeof label !== "object" || Array.isArray(label)) {
      throw new Error("Issue label entries must be objects");
    }
    const name = /** @type {{ name?: unknown }} */ (label).name;
    if (typeof name !== "string" || name.length === 0) throw new Error("Issue label name is required");
    return name;
  });
}

/**
 * @param {unknown} number
 * @returns {number}
 */
export function assertPositiveIssueNumber(number) {
  if (typeof number !== "number" || !Number.isInteger(number) || number < 1) {
    throw new Error("Issue number must be a positive integer");
  }
  return number;
}

/**
 * Normalize a GitHub issues REST item into a selection candidate.
 * Ignores title/body/comments; never returns them.
 * @param {unknown} item
 */
export function normalizeIssueItem(item) {
  if (!item || typeof item !== "object" || Array.isArray(item)) {
    throw new Error("Issue item must be an object");
  }
  const record = /** @type {Record<string, unknown>} */ (item);
  const number = assertPositiveIssueNumber(record.number);
  const state = record.state;
  if (typeof state !== "string") throw new Error("Issue state is required");
  const isPullRequest = Object.hasOwn(record, "pull_request") && record.pull_request != null;
  return {
    number,
    state: state.toUpperCase(),
    labels: labelNames(record.labels ?? []),
    isPullRequest,
  };
}

/**
 * Read-only eligibility. Write states (`agent:write-approved`, `agent:implementing`,
 * `agent:pr-open`) and unknown `agent:*` labels are never eligible here.
 * @param {{ number: number, state: string, labels: string[], isPullRequest: boolean }} issue
 * @returns {boolean}
 */
export function isEligibleIssue(issue) {
  if (issue.isPullRequest) return false;
  if (issue.state !== "OPEN") return false;
  return hasExactlyAgentState(issue.labels, READY_LABEL);
}

/**
 * Deterministically select the lowest eligible issue number.
 * @param {unknown[]} items
 */
export function selectEligibleIssue(items) {
  if (!Array.isArray(items)) throw new Error("Issue list must be an array");
  const eligible = items
    .map((item) => normalizeIssueItem(item))
    .filter((issue) => isEligibleIssue(issue))
    .sort((left, right) => left.number - right.number);
  if (eligible.length === 0) {
    return {
      candidateFound: false,
      candidateIssueNumber: null,
      eligibilityResult: "not-found",
      reasonCode: "no-eligible-issue",
    };
  }
  return {
    candidateFound: true,
    candidateIssueNumber: eligible[0].number,
    eligibilityResult: "eligible",
    reasonCode: "eligible-issue-found",
  };
}
