import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const tempDirs: string[] = [];

function tempArtifact() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "durable-artifact-lock-"));
  tempDirs.push(dir);
  return path.join(dir, "artifact.json");
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("durable artifact lifecycle lock", () => {
  it("shares the write-claim lock between normal claim writers and reconciliation", async () => {
    // @ts-expect-error Runtime helpers are ESM JavaScript.
    const { createWriteClaim, readWriteClaim, updateWriteClaim, writeClaimPath } = await import("../scripts/write-runner/claim.mjs");
    // @ts-expect-error Runtime helper is ESM JavaScript.
    const { acquireDurableArtifactLock } = await import("../scripts/dispatch-consumer/state-lock.mjs");
    const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "write-claim-lock-"));
    tempDirs.push(stateRoot);
    createWriteClaim({ stateRoot, githubRepo: "kyamada1928/BookShelf", issueNumber: 12, runId: "run-12" });
    const file = path.join(writeClaimPath(stateRoot, "kyamada1928", "BookShelf", 12), "claim.json");
    const release = acquireDurableArtifactLock(file);
    expect(release).toBeTypeOf("function");
    expect(() => updateWriteClaim({ stateRoot, githubRepo: "kyamada1928/BookShelf", issueNumber: 12, expectedRunId: "run-12", expectedState: "approved", toState: "implementing" })).toThrow("locked by another lifecycle operation");
    expect(readWriteClaim({ stateRoot, githubRepo: "kyamada1928/BookShelf", issueNumber: 12 }).state).toBe("approved");
    release();
  });

  it("serializes new dispatch creation on an Issue lifecycle lock", async () => {
    // @ts-expect-error Runtime helper is ESM JavaScript.
    const { acquireIssueDispatchLock } = await import("../scripts/dispatch-consumer/state-lock.mjs");
    const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "issue-dispatch-lock-"));
    tempDirs.push(stateRoot);
    const release = acquireIssueDispatchLock(stateRoot, "kyamada1928", "idea-foundry", 4);
    expect(release).toBeTypeOf("function");
    expect(acquireIssueDispatchLock(stateRoot, "kyamada1928", "idea-foundry", 4)).toBeNull();
    release();
    const next = acquireIssueDispatchLock(stateRoot, "kyamada1928", "idea-foundry", 4);
    expect(next).toBeTypeOf("function");
    next?.();
  });

  it("shares the Product Issue dispatch lock across legacy and canonical aliases", async () => {
    // @ts-expect-error Runtime helper is ESM JavaScript.
    const { acquireIssueDispatchLock } = await import("../scripts/dispatch-consumer/state-lock.mjs");
    const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "alias-issue-dispatch-lock-"));
    tempDirs.push(stateRoot);
    const release = acquireIssueDispatchLock(stateRoot, "kyamada1928", "idea-foundry", 4);
    expect(release).toBeTypeOf("function");
    expect(acquireIssueDispatchLock(stateRoot, "kyamada1928", "loop-engineering-product", 4)).toBeNull();
    release();
  });

  it("excludes write-claim creation while an Issue reconciliation lock is held", async () => {
    // @ts-expect-error Runtime helpers are ESM JavaScript.
    const { createWriteClaim, writeClaimPath } = await import("../scripts/write-runner/claim.mjs");
    // @ts-expect-error Runtime helper is ESM JavaScript.
    const { acquireIssueWriteClaimLock } = await import("../scripts/dispatch-consumer/state-lock.mjs");
    const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "write-claim-create-lock-"));
    tempDirs.push(stateRoot);
    const release = acquireIssueWriteClaimLock(stateRoot, "kyamada1928", "idea-foundry", 4);
    expect(release).toBeTypeOf("function");
    expect(() => createWriteClaim({ stateRoot, githubRepo: "kyamada1928/idea-foundry", issueNumber: 4, runId: "run-4" })).toThrow("Issue lifecycle is locked");
    expect(fs.existsSync(writeClaimPath(stateRoot, "kyamada1928", "idea-foundry", 4))).toBe(false);
    release();
    expect(createWriteClaim({ stateRoot, githubRepo: "kyamada1928/idea-foundry", issueNumber: 4, runId: "run-4" }).metadata.runId).toBe("run-4");
  });

  it("excludes a concurrent owner and releases only its own lock", async () => {
    // @ts-expect-error Runtime helper is ESM JavaScript.
    const { acquireDurableArtifactLock } = await import("../scripts/dispatch-consumer/state-lock.mjs");
    const artifact = tempArtifact();
    const release = acquireDurableArtifactLock(artifact);
    expect(release).toBeTypeOf("function");
    expect(acquireDurableArtifactLock(artifact)).toBeNull();
    release();
    expect(acquireDurableArtifactLock(artifact)).toBeTypeOf("function");
  });

  it("reclaims a well-formed same-host lock only after its owner PID is absent", async () => {
    // @ts-expect-error Runtime helper is ESM JavaScript.
    const { acquireDurableArtifactLock } = await import("../scripts/dispatch-consumer/state-lock.mjs");
    const artifact = tempArtifact();
    const lockPath = `${artifact}.lifecycle.lock`;
    fs.writeFileSync(lockPath, JSON.stringify({ schema: 1, host: os.hostname().replace(/\.local$/i, ""), pid: 2_147_483_647, token: "a".repeat(64), acquiredAt: new Date().toISOString() }), { mode: 0o600 });
    const release = acquireDurableArtifactLock(artifact);
    expect(release).toBeTypeOf("function");
    release();
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  it("recovers when the process that held the dead-owner recovery guard has exited", async () => {
    // @ts-expect-error Runtime helper is ESM JavaScript.
    const { acquireDurableArtifactLock } = await import("../scripts/dispatch-consumer/state-lock.mjs");
    const artifact = tempArtifact();
    const host = os.hostname().replace(/\.local$/i, "");
    const staleOwner = { schema: 1, host, pid: 2_147_483_647, token: "c".repeat(64), acquiredAt: new Date().toISOString() };
    fs.writeFileSync(`${artifact}.lifecycle.lock`, JSON.stringify(staleOwner), { mode: 0o600 });
    fs.writeFileSync(`${artifact}.lifecycle.lock.recovery`, JSON.stringify({ ...staleOwner, token: "d".repeat(64) }), { mode: 0o600 });
    const release = acquireDurableArtifactLock(artifact);
    expect(release).toBeTypeOf("function");
    release();
    expect(fs.existsSync(`${artifact}.lifecycle.lock`)).toBe(false);
  });

  it.each([
    ["foreign host", { host: "another-host", pid: 2_147_483_647 }],
    ["live PID", { host: os.hostname().replace(/\.local$/i, ""), pid: process.pid }],
    ["invalid owner schema", { host: os.hostname().replace(/\.local$/i, ""), pid: 2_147_483_647, schema: 999 }],
  ])("fails closed for %s metadata", async (_label, overrides) => {
    // @ts-expect-error Runtime helper is ESM JavaScript.
    const { acquireDurableArtifactLock } = await import("../scripts/dispatch-consumer/state-lock.mjs");
    const artifact = tempArtifact();
    const host = os.hostname().replace(/\.local$/i, "");
    const owner = Object.assign({ schema: 1, host, pid: 2_147_483_647, token: "b".repeat(64), acquiredAt: new Date().toISOString() }, overrides);
    fs.writeFileSync(`${artifact}.lifecycle.lock`, JSON.stringify(owner), { mode: 0o600 });
    expect(acquireDurableArtifactLock(artifact)).toBeNull();
  });
});
