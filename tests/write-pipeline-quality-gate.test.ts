import { describe, expect, it } from "vitest";

describe("write pipeline quality gate integration", () => {
  it("publishes only after the local quality gate passes", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { runWritePipeline } = await import("../scripts/write-pipeline/run.mjs");
    const calls: string[] = [];
    const result = await runWritePipeline({
      repoKey: "bookshelf",
      issueNumber: 12,
      readiness: () => ({ result: "ready" }),
      write: () => ({ result: "implemented" }),
      commit: () => ({ result: "committed", commitSha: "a".repeat(40) }),
      resolveQualityGateTarget: () => ({ repoPath: "/trusted/worktree", runId: "run-1" }),
      qualityGate: (input: { expectedCommitSha: string }) => {
        calls.push(`gate:${input.expectedCommitSha}`);
        return { result: "PASS" };
      },
      publish: () => {
        calls.push("publish");
        return { result: "pr-open" };
      },
    });
    expect(result).toEqual({ result: "pr-open" });
    expect(calls).toEqual([`gate:${"a".repeat(40)}`, "publish"]);
  });

  it("binds post-commit quality gate to the committed write claim worktree", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { runWritePipeline } = await import("../scripts/write-pipeline/run.mjs");
    const committedSha = "b".repeat(40);
    const managedWorktreePath = "/trusted/worktrees/kyamada1928--idea-foundry/write/issue-4/run-1";
    const result = await runWritePipeline({
      repoKey: "idea-foundry",
      issueNumber: 4,
      readiness: () => ({ result: "ready" }),
      write: () => ({ result: "implemented" }),
      commit: () => ({ result: "committed", commitSha: committedSha }),
      resolveQualityGateTarget: (input: { expectedCommitSha: string }) => {
        expect(input.expectedCommitSha).toBe(committedSha);
        return { repoPath: managedWorktreePath, runId: "run-1" };
      },
      qualityGate: (input: { expectedCommitSha: string; trustedTarget?: { repoPath: string; runId: string } }) => {
        expect(input.expectedCommitSha).toBe(committedSha);
        expect(input.trustedTarget).toEqual({ repoPath: managedWorktreePath, runId: "run-1" });
        return { result: "PASS" };
      },
      publish: () => ({ result: "pr-open" }),
    });
    expect(result).toEqual({ result: "pr-open" });
  });

  it("does not push or create a PR when the local quality gate fails", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { runWritePipeline } = await import("../scripts/write-pipeline/run.mjs");
    const result = await runWritePipeline({
      repoKey: "bookshelf",
      issueNumber: 12,
      readiness: () => ({ result: "ready" }),
      write: () => ({ result: "implemented" }),
      commit: () => ({ result: "committed", commitSha: "a".repeat(40) }),
      resolveQualityGateTarget: () => ({ repoPath: "/trusted/worktree", runId: "run-1" }),
      qualityGate: () => ({ result: "FAIL", reasonCode: "doctor-failed" }),
      publish: () => {
        throw new Error("publish must not run");
      },
    });
    expect(result).toEqual({ result: "quality-gate-failed", reasonCode: "doctor-failed", qualityGateResult: "FAIL" });
  });

  it("does not auto merge, force push, or push the default branch", async () => {
    const source = await import("node:fs/promises").then((fs) => fs.readFile("scripts/write-pipeline/run.mjs", "utf8"));
    expect(source).not.toMatch(/merge/);
    expect(source).not.toMatch(/--force/);
    expect(source).not.toMatch(/main/);
  });
});
