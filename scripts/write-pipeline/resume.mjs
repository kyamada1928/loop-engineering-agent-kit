import { createHash } from "node:crypto";

export function issueBodyDigest(issueBody) {
  return createHash("sha256").update(String(issueBody ?? ""), "utf8").digest("hex");
}

export function approvalContextDigest(context) {
  const stable = {
    owner: context.owner,
    name: context.name,
    issueNumber: context.issueNumber,
    issueBodyDigest: context.issueBodyDigest,
    baseCommitSha: context.baseCommitSha,
  };
  return createHash("sha256").update(JSON.stringify(stable)).digest("hex");
}

function reject(reasonCode) {
  return { ok: false, reasonCode };
}

export function validateResumeCheckpoint({ checkpoint, current }) {
  if (checkpoint.failureClass === "TERMINAL_POLICY_FAILURE") return reject("policy-failure-resume-rejected");
  if (checkpoint.owner !== current.owner || checkpoint.name !== current.name || checkpoint.issueNumber !== current.issueNumber) return reject("checkpoint-owner-mismatch");
  if (current.issueOpen !== true) return reject("issue-not-open");
  if (typeof checkpoint.approvalContextDigest !== "string") return reject("approval-context-missing");
  const digest = approvalContextDigest({
    owner: checkpoint.owner,
    name: checkpoint.name,
    issueNumber: checkpoint.issueNumber,
    issueBodyDigest: current.issueBodyDigest,
    baseCommitSha: current.baseCommitSha,
  });
  if (digest !== checkpoint.approvalContextDigest) return reject("approval-context-invalid");
  if (current.headSha !== checkpoint.baseCommitSha) return reject("head-sha-mismatch");
  for (const key of ["changeSetDigest", "branchName", "remoteSha"]) {
    if ((checkpoint[key] ?? null) !== (current[key] ?? null)) return reject(`${key}-drift`);
  }
  return { ok: true, reasonCode: null };
}
