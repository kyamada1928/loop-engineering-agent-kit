/**
 * Shared agent state label validator (M-11b prerequisite).
 *
 * Contract source: docs/adr/ADR-0003-workspace-write-branch-pr-lifecycle.md
 *
 * The eight agent state labels are mutually exclusive. Any `agent:*` label that
 * is not one of the eight is treated as an invalid state, never silently ignored,
 * and never auto-repaired.
 */

export const READY_LABEL = "agent:ready";
export const RUNNING_LABEL = "agent:running";
export const ANALYZED_LABEL = "agent:analyzed";
export const WRITE_APPROVED_LABEL = "agent:write-approved";
export const IMPLEMENTING_LABEL = "agent:implementing";
export const PR_OPEN_LABEL = "agent:pr-open";
export const BLOCKED_LABEL = "agent:blocked";
export const FAILED_LABEL = "agent:failed";
export const DONE_LABEL = "agent:done";

/** Namespace owned by the agent state machine. */
export const AGENT_LABEL_PREFIX = "agent:";

/** All mutually exclusive agent state labels. */
/** @type {readonly string[]} */
export const AGENT_STATE_LABELS = Object.freeze([
  READY_LABEL,
  RUNNING_LABEL,
  ANALYZED_LABEL,
  WRITE_APPROVED_LABEL,
  IMPLEMENTING_LABEL,
  PR_OPEN_LABEL,
  BLOCKED_LABEL,
  FAILED_LABEL,
  DONE_LABEL,
]);

/**
 * Labels the M-10 read-only scanner requires to exist on a GitHub repository.
 * Write labels are intentionally excluded so read-only repositories stay usable
 * before any write label is created.
 * @type {readonly string[]}
 */
export const M10_REQUIRED_REPO_LABELS = Object.freeze([
  READY_LABEL,
  RUNNING_LABEL,
  ANALYZED_LABEL,
  BLOCKED_LABEL,
  FAILED_LABEL,
]);

/**
 * Labels the M-11b workspace-write runner requires to exist. Checked only by the
 * write runner preflight, never by the read-only scanner.
 * @type {readonly string[]}
 */
export const M11_WRITE_REQUIRED_REPO_LABELS = Object.freeze([
  WRITE_APPROVED_LABEL,
  IMPLEMENTING_LABEL,
  BLOCKED_LABEL,
  FAILED_LABEL,
]);

export const INVALID_AGENT_LABEL_STATE = "invalid-agent-label-state";

/**
 * @param {unknown} labels
 * @returns {string[]}
 */
function assertLabelNames(labels) {
  if (!Array.isArray(labels)) throw new Error("Issue labels must be an array");
  return labels.map((name) => {
    if (typeof name !== "string" || name.length === 0) throw new Error("Issue label name is required");
    return name;
  });
}

/**
 * @param {string} name
 */
export function isAgentNamespaceLabel(name) {
  return name.startsWith(AGENT_LABEL_PREFIX);
}

/**
 * @param {string} name
 */
export function isKnownAgentStateLabel(name) {
  return AGENT_STATE_LABELS.includes(name);
}

/**
 * Validate the agent state portion of a label set.
 *
 * status:
 * - `none`     no known agent state label present (valid, simply not in the machine)
 * - `exact`    exactly one known agent state label and no unknown `agent:*` label
 * - `multiple` more than one known agent state label (invalid)
 * - `unknown`  at least one `agent:*` label outside the known eight (invalid)
 *
 * @param {unknown} labels
 * @returns {{
 *   ok: boolean,
 *   status: "none" | "exact" | "multiple" | "unknown",
 *   agentLabels: string[],
 *   unknownAgentLabels: string[],
 *   reasonCode?: string,
 * }}
 */
export function validateAgentStateLabels(labels) {
  const names = assertLabelNames(labels);
  const namespaced = names.filter((name) => isAgentNamespaceLabel(name));
  const agentLabels = namespaced.filter((name) => isKnownAgentStateLabel(name));
  const unknownAgentLabels = namespaced.filter((name) => !isKnownAgentStateLabel(name));

  if (unknownAgentLabels.length > 0) {
    return {
      ok: false,
      status: "unknown",
      agentLabels,
      unknownAgentLabels,
      reasonCode: INVALID_AGENT_LABEL_STATE,
    };
  }
  if (agentLabels.length > 1) {
    return {
      ok: false,
      status: "multiple",
      agentLabels,
      unknownAgentLabels,
      reasonCode: INVALID_AGENT_LABEL_STATE,
    };
  }
  if (agentLabels.length === 0) {
    return { ok: true, status: "none", agentLabels, unknownAgentLabels };
  }
  return { ok: true, status: "exact", agentLabels, unknownAgentLabels };
}

/**
 * True only when the label set carries exactly the expected agent state and no
 * unknown `agent:*` label.
 * @param {unknown} labels
 * @param {string} expectedState
 */
export function hasExactlyAgentState(labels, expectedState) {
  if (!isKnownAgentStateLabel(expectedState)) throw new Error("Expected agent state label is invalid");
  const validation = validateAgentStateLabels(labels);
  if (validation.status !== "exact") return false;
  return validation.agentLabels[0] === expectedState;
}

/**
 * Build the next label set: drop every known agent state label, keep all other
 * labels in their original order, then append the target state.
 *
 * Throws when an unknown `agent:*` label is present: invalid states are never
 * auto-repaired.
 * @param {unknown} labels
 * @param {string} nextState
 * @returns {string[]}
 */
export function replaceAgentStatePreservingOtherLabels(labels, nextState) {
  if (!isKnownAgentStateLabel(nextState)) throw new Error("Target agent label is invalid");
  const names = assertLabelNames(labels);
  const validation = validateAgentStateLabels(names);
  if (validation.unknownAgentLabels.length > 0) {
    throw new Error("Unknown agent state label is present");
  }
  const preserved = names.filter((name) => !isKnownAgentStateLabel(name));
  return [...preserved, nextState];
}
