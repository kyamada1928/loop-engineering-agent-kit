import { describe, expect, it } from "vitest";
// @ts-expect-error Runtime helper is ESM JavaScript.
import { hasActiveRecoveryState } from "../scripts/terminal-state-reconciler/ownership.mjs";
// @ts-expect-error script is ESM JavaScript; this test verifies runtime exports.
import { OWNERSHIP_STATUS, resolveRuntimeOwnership, selectIssueBoundProcesses } from "../scripts/terminal-state-reconciler/ownership.mjs";

describe("runtime ownership resolver", () => {
  it.each(["running", "repairing", "verification-pending"])("recognizes %s recovery as active", (state) => {
    expect(hasActiveRecoveryState({ repairState: state })).toBe(true);
    expect(hasActiveRecoveryState({ recoveryState: state })).toBe(true);
  });

  it.each(["not-needed", "eligible", "succeeded", "exhausted", "blocked", undefined])("does not treat terminal or queued repair state %s as live ownership", (state) => {
    expect(hasActiveRecoveryState({ repairState: state })).toBe(false);
  });
  it.each(["processing", "writing", "verifying", "repairing", "merge_blocked", "pr-open", "merged", "superseded"])("treats %s as workflow state, not ownership", (state) => {
    expect(resolveRuntimeOwnership({
      repository: "idea-foundry",
      issueNumber: 4,
      claim: { state: "analyzed" },
      writeClaim: { state, repositoryName: "idea-foundry", issueNumber: 4 },
      evidenceSources: { claim: "readable", writeClaim: "readable", recovery: "readable", lock: "readable", process: "readable" },
      activeRecovery: false,
      activeLock: false,
      activeProcess: false,
    })).toMatchObject({ status: OWNERSHIP_STATUS.NONE });
  });

  it("does not infer runtime ownership from workflow state alone", () => {
    expect(resolveRuntimeOwnership({
      repository: "idea-foundry",
      issueNumber: 4,
      claim: { state: "analyzed", repositoryName: "idea-foundry", issueNumber: 4 },
      writeClaim: { state: "implementing", repositoryName: "idea-foundry", issueNumber: 4 },
      evidenceSources: { claim: "readable", writeClaim: "readable", recovery: "readable", lock: "readable", process: "readable" },
      activeWrite: false,
    })).toMatchObject({ status: OWNERSHIP_STATUS.NONE });
  });

  it("reports active ownership for an Issue-bound worker", () => {
    expect(resolveRuntimeOwnership({
      repository: "idea-foundry",
      issueNumber: 4,
      writeClaim: { state: "implementing", repositoryName: "idea-foundry", issueNumber: 4 },
      evidenceSources: { claim: "readable", writeClaim: "readable", recovery: "readable", lock: "readable", process: "readable" },
      activeProcess: true,
    })).toMatchObject({ status: OWNERSHIP_STATUS.ACTIVE, reasonCodes: ["LIVE_PROCESS_BOUND"] });
  });

  it("reports no active ownership only when all authoritative sources are clear", () => {
    expect(resolveRuntimeOwnership({
      repository: "idea-foundry",
      issueNumber: 4,
      claim: { state: "merged", repositoryName: "idea-foundry", issueNumber: 4 },
      writeClaim: { state: "merged", repositoryName: "idea-foundry", issueNumber: 4 },
      evidenceSources: { claim: "readable", writeClaim: "readable", recovery: "readable", lock: "readable", process: "readable", heartbeat: "readable" },
      activeRecovery: false,
      activeLock: false,
      activeProcess: false,
      activeHeartbeat: false,
    })).toMatchObject({ status: OWNERSHIP_STATUS.NONE });
  });

  it("keeps unreadable required evidence unknown", () => {
    expect(resolveRuntimeOwnership({
      repository: "idea-foundry",
      issueNumber: 4,
      claim: { state: "merged" },
      writeClaim: { state: "merged" },
      evidenceSources: { claim: "readable", writeClaim: "readable", recovery: "readable", lock: "permission-denied", process: "readable" },
    })).toMatchObject({ status: OWNERSHIP_STATUS.UNKNOWN, reasonCodes: ["EVIDENCE_SOURCE_UNREADABLE"] });
  });

  it("does not require global process observation when durable ownership sources are clear", () => {
    expect(resolveRuntimeOwnership({
      repository: "idea-foundry",
      issueNumber: 4,
      claim: { state: "analyzed" },
      writeClaim: { state: "pr-open" },
      evidenceSources: { claim: "readable", writeClaim: "readable", recovery: "readable", lock: "readable", process: "permission-denied" },
      activeRecovery: false,
      activeLock: false,
      activeProcess: false,
    })).toMatchObject({ status: OWNERSHIP_STATUS.NONE, reasonCodes: expect.arrayContaining(["PROCESS_OBSERVATION_UNAVAILABLE"]) });
  });

  it("does not let the legacy activeWrite diagnostic override the resolved status", () => {
    expect(resolveRuntimeOwnership({
      claim: { state: "analyzed" },
      writeClaim: { state: "pr-open" },
      evidenceSources: { claim: "readable", writeClaim: "readable", recovery: "readable", lock: "readable", process: "readable" },
      activeWrite: true,
    })).toMatchObject({ status: OWNERSHIP_STATUS.NONE });
  });

  it("keeps missing ownership metadata unknown", () => {
    expect(resolveRuntimeOwnership({
      repository: "idea-foundry",
      issueNumber: 4,
      evidenceSources: { claim: "readable", writeClaim: "readable", recovery: "readable", lock: "readable", process: "readable" },
    })).toMatchObject({ status: OWNERSHIP_STATUS.UNKNOWN, reasonCodes: ["OWNERSHIP_METADATA_MISSING"] });
  });

  it("binds a process to an Issue and excludes the reconciler itself", () => {
    const processes = selectIssueBoundProcesses({
      processLines: [
        "  100 /opt/homebrew/bin/node scripts/terminal-state-reconciler.mjs --repo idea-foundry --issue 4",
        "  200 /opt/homebrew/bin/node scripts/dispatch-consumer.mjs --repo-key idea-foundry --issue 4",
        "  300 /opt/homebrew/bin/node scripts/dispatch-consumer.mjs --repo-key bookshelf --issue 4",
      ],
      currentPid: 999,
      repository: "idea-foundry",
      issueNumber: 4,
    });
    expect(processes).toEqual([{ pid: 200, command: "/opt/homebrew/bin/node scripts/dispatch-consumer.mjs --repo-key idea-foundry --issue 4" }]);
  });

  it("does not treat a global supervisor as Issue ownership", () => {
    expect(selectIssueBoundProcesses({
      processLines: ["  200 /Users/example/workplaces/idea-foundry/.venv/bin/python scripts/production_v1_supervisor.py start"],
      currentPid: 999,
      repository: "idea-foundry",
      issueNumber: 4,
    })).toEqual([]);
  });
});
