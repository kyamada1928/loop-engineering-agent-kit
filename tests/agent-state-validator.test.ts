import { describe, expect, it } from "vitest";

type Validation = {
  ok: boolean;
  status: "none" | "exact" | "multiple" | "unknown";
  agentLabels: string[];
  unknownAgentLabels: string[];
  reasonCode?: string;
};

type ValidatorModule = {
  AGENT_STATE_LABELS: readonly string[];
  M10_REQUIRED_REPO_LABELS: readonly string[];
  M11_WRITE_REQUIRED_REPO_LABELS: readonly string[];
  READY_LABEL: string;
  RUNNING_LABEL: string;
  ANALYZED_LABEL: string;
  WRITE_APPROVED_LABEL: string;
  IMPLEMENTING_LABEL: string;
  PR_OPEN_LABEL: string;
  BLOCKED_LABEL: string;
  FAILED_LABEL: string;
  DONE_LABEL: string;
  validateAgentStateLabels: (labels: unknown) => Validation;
  hasExactlyAgentState: (labels: unknown, expected: string) => boolean;
  replaceAgentStatePreservingOtherLabels: (labels: unknown, next: string) => string[];
};

async function loadValidator(): Promise<ValidatorModule> {
  // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
  return (await import("../scripts/agent-state-validator.mjs")) as ValidatorModule;
}

describe("agent state label set", () => {
  it("exposes exactly the nine mutually exclusive states", async () => {
    const validator = await loadValidator();

    expect(validator.AGENT_STATE_LABELS).toEqual([
      "agent:ready",
      "agent:running",
      "agent:analyzed",
      "agent:write-approved",
      "agent:implementing",
      "agent:pr-open",
      "agent:blocked",
      "agent:failed",
      "agent:done",
    ]);
    expect(new Set(validator.AGENT_STATE_LABELS).size).toBe(9);
    expect([
      validator.READY_LABEL,
      validator.RUNNING_LABEL,
      validator.ANALYZED_LABEL,
      validator.WRITE_APPROVED_LABEL,
      validator.IMPLEMENTING_LABEL,
      validator.PR_OPEN_LABEL,
      validator.BLOCKED_LABEL,
      validator.FAILED_LABEL,
      validator.DONE_LABEL,
    ]).toEqual([...validator.AGENT_STATE_LABELS]);
  });

  it("keeps the M-10 repository requirement to the five read-only labels", async () => {
    const validator = await loadValidator();

    expect(validator.M10_REQUIRED_REPO_LABELS).toEqual([
      "agent:ready",
      "agent:running",
      "agent:analyzed",
      "agent:blocked",
      "agent:failed",
    ]);
    expect(validator.M10_REQUIRED_REPO_LABELS).not.toContain("agent:write-approved");
    expect(validator.M10_REQUIRED_REPO_LABELS).not.toContain("agent:implementing");
    expect(validator.M10_REQUIRED_REPO_LABELS).not.toContain("agent:pr-open");
  });

  it("requires only the write lifecycle labels for M-11b", async () => {
    const validator = await loadValidator();

    expect(validator.M11_WRITE_REQUIRED_REPO_LABELS).toEqual([
      "agent:write-approved",
      "agent:implementing",
      "agent:blocked",
      "agent:failed",
    ]);
  });
});

describe("validateAgentStateLabels", () => {
  it("reports none when no agent state label is present", async () => {
    const { validateAgentStateLabels } = await loadValidator();

    expect(validateAgentStateLabels([])).toEqual({
      ok: true,
      status: "none",
      agentLabels: [],
      unknownAgentLabels: [],
    });
    expect(validateAgentStateLabels(["bug", "priority"])).toEqual({
      ok: true,
      status: "none",
      agentLabels: [],
      unknownAgentLabels: [],
    });
  });

  it("reports exact for one known state alongside unrelated labels", async () => {
    const { validateAgentStateLabels } = await loadValidator();

    for (const label of [
      "agent:ready",
      "agent:running",
      "agent:analyzed",
      "agent:write-approved",
      "agent:implementing",
      "agent:pr-open",
      "agent:blocked",
      "agent:failed",
      "agent:done",
    ]) {
      expect(validateAgentStateLabels(["bug", label, "priority"])).toEqual({
        ok: true,
        status: "exact",
        agentLabels: [label],
        unknownAgentLabels: [],
      });
    }
  });

  it("rejects multiple known states, including read-only plus write combinations", async () => {
    const { validateAgentStateLabels } = await loadValidator();

    for (const pair of [
      ["agent:ready", "agent:running"],
      ["agent:analyzed", "agent:write-approved"],
      ["agent:write-approved", "agent:implementing"],
      ["agent:implementing", "agent:pr-open"],
      ["agent:ready", "agent:failed"],
      ["agent:pr-open", "agent:done"],
    ]) {
      const result = validateAgentStateLabels(pair);
      expect(result.ok).toBe(false);
      expect(result.status).toBe("multiple");
      expect(result.reasonCode).toBe("invalid-agent-label-state");
      expect(result.agentLabels).toEqual(pair);
    }
  });

  it("rejects unknown agent:* labels instead of silently ignoring them", async () => {
    const { validateAgentStateLabels } = await loadValidator();

    const unknownOnly = validateAgentStateLabels(["agent:bogus"]);
    expect(unknownOnly.ok).toBe(false);
    expect(unknownOnly.status).toBe("unknown");
    expect(unknownOnly.reasonCode).toBe("invalid-agent-label-state");
    expect(unknownOnly.unknownAgentLabels).toEqual(["agent:bogus"]);

    const mixed = validateAgentStateLabels(["agent:ready", "agent:writeapproved"]);
    expect(mixed.ok).toBe(false);
    expect(mixed.status).toBe("unknown");
    expect(mixed.agentLabels).toEqual(["agent:ready"]);
    expect(mixed.unknownAgentLabels).toEqual(["agent:writeapproved"]);

    // Case differences are not the same label.
    expect(validateAgentStateLabels(["Agent:Ready"]).status).toBe("none");
    expect(validateAgentStateLabels(["agent:READY"]).status).toBe("unknown");
  });

  it("fails closed on unexpected label shapes", async () => {
    const { validateAgentStateLabels } = await loadValidator();

    expect(() => validateAgentStateLabels("agent:ready")).toThrow("Issue labels must be an array");
    expect(() => validateAgentStateLabels([{ name: "agent:ready" }])).toThrow("Issue label name is required");
    expect(() => validateAgentStateLabels([""])).toThrow("Issue label name is required");
  });

  it("treats a duplicated agent state as an invalid multiple state", async () => {
    const { validateAgentStateLabels } = await loadValidator();

    const result = validateAgentStateLabels(["agent:ready", "agent:ready"]);
    expect(result.ok).toBe(false);
    expect(result.status).toBe("multiple");
  });
});

describe("hasExactlyAgentState", () => {
  it("matches only a single expected state with no unknown agent label", async () => {
    const { hasExactlyAgentState } = await loadValidator();

    expect(hasExactlyAgentState(["bug", "agent:ready"], "agent:ready")).toBe(true);
    expect(hasExactlyAgentState(["agent:ready"], "agent:running")).toBe(false);
    expect(hasExactlyAgentState(["agent:ready", "agent:running"], "agent:ready")).toBe(false);
    expect(hasExactlyAgentState(["agent:ready", "agent:unknown"], "agent:ready")).toBe(false);
    expect(hasExactlyAgentState([], "agent:ready")).toBe(false);
    expect(hasExactlyAgentState(["agent:write-approved"], "agent:write-approved")).toBe(true);
    expect(hasExactlyAgentState(["agent:done"], "agent:done")).toBe(true);
  });

  it("rejects an unknown expected state", async () => {
    const { hasExactlyAgentState } = await loadValidator();

    expect(() => hasExactlyAgentState(["agent:ready"], "agent:nope")).toThrow(
      "Expected agent state label is invalid",
    );
  });
});

describe("replaceAgentStatePreservingOtherLabels", () => {
  it("strips every known agent state and preserves other labels in order", async () => {
    const { replaceAgentStatePreservingOtherLabels } = await loadValidator();

    expect(replaceAgentStatePreservingOtherLabels(["bug", "agent:ready", "priority"], "agent:running")).toEqual([
      "bug",
      "priority",
      "agent:running",
    ]);
    expect(
      replaceAgentStatePreservingOtherLabels(["agent:write-approved", "docs"], "agent:implementing"),
    ).toEqual(["docs", "agent:implementing"]);
    expect(replaceAgentStatePreservingOtherLabels([], "agent:blocked")).toEqual(["agent:blocked"]);
    expect(
      replaceAgentStatePreservingOtherLabels(["agent:ready", "agent:analyzed"], "agent:failed"),
    ).toEqual(["agent:failed"]);
  });

  it("refuses to repair an unknown agent:* label", async () => {
    const { replaceAgentStatePreservingOtherLabels } = await loadValidator();

    expect(() => replaceAgentStatePreservingOtherLabels(["agent:bogus"], "agent:blocked")).toThrow(
      "Unknown agent state label is present",
    );
    expect(() => replaceAgentStatePreservingOtherLabels(["bug"], "agent:nope")).toThrow(
      "Target agent label is invalid",
    );
  });
});

describe("M-10 scanner integration with the shared validator", () => {
  it("keeps agent:ready eligible and makes write states ineligible", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { isEligibleIssue, selectEligibleIssue } = await import("../scripts/issue-scanner/select.mjs");

    const eligible = { number: 5, state: "OPEN", labels: ["bug", "agent:ready"], isPullRequest: false };
    expect(isEligibleIssue(eligible)).toBe(true);

    for (const labels of [
      ["agent:write-approved"],
      ["agent:implementing"],
      ["agent:pr-open"],
      ["agent:ready", "agent:write-approved"],
      ["agent:ready", "agent:pr-open"],
      ["agent:ready", "agent:mystery"],
      ["agent:analyzed"],
      [],
    ]) {
      expect(isEligibleIssue({ number: 6, state: "OPEN", labels, isPullRequest: false })).toBe(false);
    }

    expect(
      selectEligibleIssue([
        { number: 11, state: "open", labels: [{ name: "agent:write-approved" }] },
        { number: 12, state: "open", labels: [{ name: "agent:implementing" }] },
        { number: 13, state: "open", labels: [{ name: "agent:pr-open" }] },
        { number: 14, state: "open", labels: [{ name: "agent:unknown-state" }] },
        { number: 15, state: "open", labels: [{ name: "agent:ready" }] },
      ]),
    ).toEqual({
      candidateFound: true,
      candidateIssueNumber: 15,
      eligibilityResult: "eligible",
      reasonCode: "eligible-issue-found",
    });

    expect(
      selectEligibleIssue([
        { number: 11, state: "open", labels: [{ name: "agent:write-approved" }] },
        { number: 12, state: "open", labels: [{ name: "agent:ready" }, { name: "agent:nope" }] },
      ]),
    ).toEqual({
      candidateFound: false,
      candidateIssueNumber: null,
      eligibilityResult: "not-found",
      reasonCode: "no-eligible-issue",
    });
  });

  it("requires only the five read-only labels on the repository", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const { assertAgentLabelsConfigured } = await import("../scripts/issue-scanner/labels.mjs");

    const readOnlyLabels = ["agent:ready", "agent:running", "agent:analyzed", "agent:blocked", "agent:failed"];
    const execText = (_command: string, _args: string[]) =>
      JSON.stringify(readOnlyLabels.map((name) => ({ name })));

    expect(
      assertAgentLabelsConfigured({ githubRepo: "owner/repo", execText, env: { NODE_ENV: "test" } }),
    ).toBe(true);

    const missingRunning = (_command: string, _args: string[]) =>
      JSON.stringify(readOnlyLabels.filter((name) => name !== "agent:running").map((name) => ({ name })));
    expect(() =>
      assertAgentLabelsConfigured({
        githubRepo: "owner/repo",
        execText: missingRunning,
        env: { NODE_ENV: "test" },
      }),
    ).toThrow("Agent state labels are incomplete");
  });

  it("treats write labels as agent state labels when rebuilding a label set", async () => {
    // @ts-expect-error Runtime .mjs helper is intentionally outside the TypeScript build.
    const labels = await import("../scripts/issue-scanner/labels.mjs");
    const { buildLabelsWithAgentState, revalidateClaimedIssue } = labels;

    expect(buildLabelsWithAgentState(["bug", "agent:implementing"], "agent:blocked")).toEqual([
      "bug",
      "agent:blocked",
    ]);
    expect(
      revalidateClaimedIssue({
        issue: { number: 4, state: "OPEN", labels: ["agent:write-approved"], isPullRequest: false },
        expectedIssueNumber: 4,
        githubRepo: "owner/repo",
      }),
    ).toEqual({ ok: false, reasonCode: "issue-no-longer-ready" });
    expect(
      revalidateClaimedIssue({
        issue: { number: 4, state: "OPEN", labels: ["agent:ready", "agent:oops"], isPullRequest: false },
        expectedIssueNumber: 4,
        githubRepo: "owner/repo",
      }),
    ).toEqual({ ok: false, reasonCode: "invalid-agent-label-state" });
  });
});
