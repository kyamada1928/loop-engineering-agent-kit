#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { normalizeProductRepoIdentity, productNamespaceCandidates, resolveProductClaimPath } from "./repository-identity/product-loop.mjs";
import { resolveLinkedIssues } from "./terminal-state-reconciler/github-issue-links.mjs";
import { hasActiveRecoveryState, resolveRuntimeOwnership, selectIssueBoundProcesses } from "./terminal-state-reconciler/ownership.mjs";
import { classifyPendingInteractionTerminality } from "./terminal-state-reconciler/interaction-reconciler.mjs";

function parseArgs(argv) {
  const args = { all: false, repo: null, issue: null, stateRoot: process.env.AGENT_KIT_STATE_ROOT ?? null };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--repo") args.repo = argv[++i];
    else if (token === "--issue") args.issue = Number(argv[++i]);
    else if (token === "--state-root") args.stateRoot = argv[++i];
    else if (token === "--all") args.all = true;
    else if (token === "--help" || token === "-h") args.help = true;
    else throw new Error(`Unknown argument: ${token}`);
  }
  if (args.help) return args;
  if (!args.repo) throw new Error("--repo is required");
  if (!args.all && (!Number.isInteger(args.issue) || args.issue < 1)) throw new Error("--issue is required unless --all is used");
  if (!args.stateRoot || !path.isAbsolute(args.stateRoot)) throw new Error("--state-root or AGENT_KIT_STATE_ROOT must be an absolute path");
  normalizeProductRepoIdentity(args.repo);
  return args;
}

function readJson(file) { return JSON.parse(fs.readFileSync(file, "utf8")); }

function walkJson(root) {
  if (!fs.existsSync(root)) return [];
  const out = [];
  const stack = [root];
  while (stack.length) {
    const current = stack.pop();
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const target = path.join(current, entry.name);
      if (entry.isDirectory()) stack.push(target);
      else if (entry.isFile() && entry.name.endsWith(".json")) out.push(target);
    }
  }
  return out;
}

function githubRepo(interaction) {
  return `${interaction.repositoryOwner}/${interaction.repositoryName}`;
}

function pendingInteractions(stateRoot, identity, issue) {
  const namespaces = new Set(productNamespaceCandidates(identity));
  return walkJson(path.join(stateRoot, "notifications", "responses"))
    .map((file) => ({ file, value: readJson(file) }))
    .filter(({ value }) => value.state === "pending" && Number.isInteger(value.issueNumber))
    .filter(({ value }) => issue === null || value.issueNumber === issue)
    .filter(({ value }) => namespaces.has(`${value.repositoryOwner}--${value.repositoryName}`))
    .map(({ file, value }) => ({ ...value, kind: "interaction", id: value.interactionId, path: file, createdAt: value.createdAt, observedSha256: hashFile(file) }));
}

function claimFor(stateRoot, identity, issueNumber, kind) {
  const dir = resolveProductClaimPath({ stateRoot, identity, issueNumber, kind });
  const file = path.join(dir, "claim.json");
  return fs.existsSync(file) ? readJson(file) : null;
}

function dispatchFor(stateRoot, interaction) {
  const root = path.join(stateRoot, "dispatch-requests", `${interaction.repositoryOwner}--${interaction.repositoryName}`, `issue-${interaction.issueNumber}`);
  const candidates = walkJson(root).map((file) => ({ ...readJson(file), id: path.basename(file, ".json"), path: file, observedSha256: hashFile(file) }));
  return candidates.find((item) => item.state === "pending" || item.state === "processing")
    ?? candidates.find((item) => item.state === "consumed" && item.pullRequestNumber === interaction.pullRequestNumber)
    ?? candidates.find((item) => item.state === "consumed")
    ?? null;
}

function processEvidence(repository, issueNumber) {
  try {
    const lines = execFileSync("ps", ["-axo", "pid=,command="], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], shell: false }).split("\n");
    return { readable: true, bound: selectIssueBoundProcesses({ processLines: lines, currentPid: process.pid, repository, issueNumber }).length > 0 };
  } catch {
    return { readable: false, bound: false };
  }
}

function ownershipFor(stateRoot, repository, issueNumber, dispatch, claim, writeClaim) {
  const processObservation = processEvidence(repository, issueNumber);
  const activeRecovery = hasActiveRecoveryState(writeClaim);
  const activeDispatch = dispatch?.state === "processing";
  const lockFiles = walkJson(path.join(stateRoot, "locks"));
  let activeLock = false;
  let unreadableLock = false;
  for (const file of lockFiles) {
    try {
      const lock = readJson(file);
      if (!lock || typeof lock !== "object" || !Number.isInteger(lock.pid) || lock.pid <= 0) { unreadableLock = true; continue; }
      if (!Number.isInteger(lock.issueNumber)) continue; // Valid global scanner lock is not Issue-bound ownership.
      if (lock.issueNumber !== issueNumber) continue;
      try { globalThis.process.kill(lock.pid, 0); activeLock = true; }
      catch (error) {
        if (error?.code === "EPERM") activeLock = true;
        else if (error?.code !== "ESRCH") unreadableLock = true;
      }
    } catch { unreadableLock = true; }
  }
  return resolveRuntimeOwnership({
    claim,
    writeClaim,
    activeRecovery,
    activeDispatch,
    activeLock,
    activeProcess: processObservation.bound,
    activeHeartbeat: false,
    evidenceSources: { claim: "readable", writeClaim: "readable", recovery: "readable", lock: unreadableLock ? "unreadable" : "readable", process: processObservation.readable ? "readable" : "unreadable" },
  });
}

function ghJson(args) { return JSON.parse(execFileSync("gh", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], shell: false })); }

function githubEvidence(repository, issueNumber, pullRequestNumber) {
  const issue = ghJson(["issue", "view", String(issueNumber), "--repo", repository, "--json", "number,state,labels"]);
  const pullRequest = ghJson(["pr", "view", String(pullRequestNumber), "--repo", repository, "--json", "number,state,headRefOid,mergeCommit,mergedAt,closingIssuesReferences"]);
  const timelineEvents = ghJson(["api", `repos/${repository}/issues/${issueNumber}/timeline?per_page=100`]);
  return {
    issue,
    pullRequest: { ...pullRequest, repository, headSha: pullRequest.headRefOid, mergeSha: pullRequest.mergeCommit?.oid ?? pullRequest.mergeCommit, linkedIssues: resolveLinkedIssues({ repository, issueNumber, pullRequestNumber: pullRequest.number, mergedAt: pullRequest.mergedAt, closingIssuesReferences: pullRequest.closingIssuesReferences ?? [], timelineEvents }) },
  };
}

function claimConsistency(claim, pullRequest) {
  if (!claim) return { status: "INSUFFICIENT_EVIDENCE", reasonCode: "write-claim-missing" };
  if (claim.pullRequestNumber !== undefined && claim.pullRequestNumber !== pullRequest.number) return { status: "AMBIGUOUS", reasonCode: "pull-request-number-mismatch" };
  if (claim.commitSha && claim.commitSha.toLowerCase() !== pullRequest.headSha.toLowerCase()) return { status: "AMBIGUOUS", reasonCode: "head-sha-mismatch" };
  if (claim.mergedCommitSha && claim.mergedCommitSha.toLowerCase() !== pullRequest.mergeSha.toLowerCase()) return { status: "AMBIGUOUS", reasonCode: "merge-sha-mismatch" };
  if (claim.state !== "merged") return { status: "HISTORICAL_INCOMPLETE", reasonCode: "write-claim-not-terminal" };
  return { status: "CONSISTENT" };
}

export function runInteractionDryRun({ stateRoot, repo, issue = null, github = githubEvidence }) {
  const rows = [];
  for (const interaction of pendingInteractions(stateRoot, repo, issue)) {
    const writeClaim = claimFor(stateRoot, repo, interaction.issueNumber, "write-claims");
    const claim = claimFor(stateRoot, repo, interaction.issueNumber, "claims");
    const dispatch = dispatchFor(stateRoot, interaction);
    const ownership = ownershipFor(stateRoot, githubRepo(interaction), interaction.issueNumber, dispatch, claim, writeClaim);
    try {
      const prNumber = interaction.pullRequestNumber ?? dispatch?.pullRequestNumber ?? writeClaim?.pullRequestNumber;
      if (!Number.isInteger(prNumber)) throw new Error("pull-request-number-missing");
      const remote = github(githubRepo(interaction), interaction.issueNumber, prNumber);
      rows.push(classifyPendingInteractionTerminality({
        repository: repo,
        issue: remote.issue,
        pullRequest: remote.pullRequest,
        interaction,
        dispatch,
        ownership,
        claimConsistency: claimConsistency(writeClaim, remote.pullRequest),
        artifact: { kind: "interaction", id: interaction.id, path: interaction.path, state: interaction.state, observedSha256: interaction.observedSha256, dispatchArtifact: dispatch ? { path: dispatch.path, state: dispatch.state, observedSha256: dispatch.observedSha256 } : null },
      }));
    } catch (error) {
      rows.push({ classification: "INSUFFICIENT_EVIDENCE", reasonCode: "github-read-failed", repository: repo, issueNumber: interaction.issueNumber, interactionId: interaction.interactionId, interactionType: interaction.notificationEventType, error: error instanceof Error ? error.message : String(error), claimConsistency: claimConsistency(writeClaim, { number: writeClaim?.pullRequestNumber ?? null, headSha: writeClaim?.commitSha ?? "", mergeSha: writeClaim?.mergedCommitSha ?? "" }) });
    }
  }
  return rows;
}

function usage() { return "Usage: node scripts/interaction-terminal-reconciler.mjs --repo <idea-foundry|loop-engineering-product> (--issue <n>|--all) --state-root <absolute-path>"; }

export function main(argv = process.argv.slice(2), deps = {}) {
  const args = parseArgs(argv);
  if (args.help) { console.log(usage()); return 0; }
  const results = runInteractionDryRun({ stateRoot: args.stateRoot, repo: args.repo, issue: args.all ? null : args.issue, github: deps.github ?? githubEvidence });
  process.stdout.write(`${JSON.stringify({ mode: "dry-run", repository: args.repo, results }, null, 2)}\n`);
  return 0;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    main();
  } catch (error) {
    console.error(`${usage()}\n${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 2;
  }
}
