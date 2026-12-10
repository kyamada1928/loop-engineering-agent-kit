import { describe, expect, it } from "vitest";

describe("publish runner fixture integration", () => {
  it("records fixed push and draft PR calls without merge, close, force, or remote delete", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { createDraftPr, pushFixedBranch } = await import("../scripts/publish-runner/publish.mjs");
    const calls: { tool: string; args: string[] }[] = [];
    pushFixedBranch({
      worktreePath: "/fixture",
      branchName: "agent/issue-12-implementation",
      env: { NODE_ENV: "test" },
      gitRun: (args: string[]) => {
        calls.push({ tool: "git", args });
        return "";
      },
    });
    createDraftPr({
      githubRepo: "kyamada1928/BookShelf",
      issueNumber: 12,
      base: "main",
      head: "agent/issue-12-implementation",
      claim: { changedFileCount: 2, addedLines: 3, deletedLines: 1 },
      execText: (_command: string, args: string[]) => {
        calls.push({ tool: "gh", args });
        return "https://github.com/kyamada1928/BookShelf/pull/99";
      },
      env: { NODE_ENV: "test" },
    });

    expect(calls.filter((call) => call.tool === "git" && call.args[0] === "push")).toEqual([
      { tool: "git", args: ["push", "-u", "origin", "agent/issue-12-implementation"] },
    ]);
    expect(calls.flatMap((call) => call.args)).not.toContain("--force");
    expect(calls.flatMap((call) => call.args)).not.toContain("--force-with-lease");
    expect(calls.flatMap((call) => call.args)).toContain("--draft");
    expect(calls.some((call) => call.args.includes("merge"))).toBe(false);
    expect(calls.some((call) => call.args.includes("close"))).toBe(false);
    expect(calls.some((call) => call.args.includes(":agent/issue-12-implementation"))).toBe(false);
  });

  it("uses a fixed PR body without Closes, local paths, raw diff, or raw verification output", async () => {
    // @ts-expect-error Runtime helper is intentionally outside TS build.
    const { buildDraftPrBody } = await import("../scripts/publish-runner/publish.mjs");
    const body = buildDraftPrBody({ issueNumber: 12, changedFileCount: 2, addedLines: 3, deletedLines: 1 });
    expect(body).toContain("Related to #12");
    expect(body).toContain("Verification: passed");
    expect(body).not.toContain("Closes #12");
    expect(body).not.toContain("/Users/");
    expect(body).not.toContain("diff --git");
    expect(body).not.toContain("npm run verify");
  });
});
