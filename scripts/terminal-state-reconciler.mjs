#!/usr/bin/env node
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { normalizeProductRepoIdentity, productNamespaceCandidates, resolveProductClaimPath } from "./repository-identity/product-loop.mjs";
import { resolveLinkedIssues } from "./terminal-state-reconciler/github-issue-links.mjs";
import { applyTerminalStateReconciliation, classifyTerminalState } from "./terminal-state-reconciler/reconciler.mjs";
import { hasActiveRecoveryState, resolveRuntimeOwnership, selectIssueBoundProcesses } from "./terminal-state-reconciler/ownership.mjs";
import { normalizeDispatchState } from "./dispatch-consumer/state.mjs";
import { acquireIssueDispatchLock } from "./dispatch-consumer/state-lock.mjs";

export function parseArgs(argv) {
  const args = { apply: false, all: false, repo: null, issue: null, artifactId: null, stateRoot: process.env.AGENT_KIT_STATE_ROOT ?? null };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--repo") args.repo = argv[++i];
    else if (token === "--issue") args.issue = Number(argv[++i]);
    else if (token === "--artifact-id") args.artifactId = argv[++i];
    else if (token === "--state-root") args.stateRoot = argv[++i];
    else if (token === "--all") args.all = true;
    else if (token === "--apply") args.apply = true;
    else if (token === "--help" || token === "-h") args.help = true;
    else throw new Error(`Unknown argument: ${token}`);
  }
  if (args.help) return args;
  if (!args.repo) throw new Error("--repo is required");
  if (!args.all && (!Number.isInteger(args.issue) || args.issue < 1)) throw new Error("--issue is required unless --all is used");
  if (!args.stateRoot || !path.isAbsolute(args.stateRoot)) throw new Error("--state-root or AGENT_KIT_STATE_ROOT must be an absolute path");
  if (args.apply && (args.all || !args.artifactId)) throw new Error("--apply requires one --issue and exactly one --artifact-id; batch apply is disabled");
  normalizeProductRepoIdentity(args.repo);
  return args;
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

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

function namespaceFor(owner, name) {
  return `${owner}--${name}`;
}

function pendingArtifacts(stateRoot, identity) {
  const normalizedIdentity = normalizeProductRepoIdentity(identity).githubRepo;
  const canonicalNamespaces = productNamespaceCandidates(normalizedIdentity);
  const artifacts = [];
  for (const namespace of canonicalNamespaces) {
    const dispatchRoot = path.join(stateRoot, "dispatch-requests", namespace);
    for (const file of walkJson(dispatchRoot)) {
      const value = readJson(file);
      const lifecycle = normalizeDispatchState(value);
      if (!lifecycle.terminal && Number.isInteger(value.issueNumber)) {
        artifacts.push({ ...value, kind: "dispatch", id: path.basename(file, ".json"), path: file, createdAt: value.createdAt ?? value.created_at, serializedState: lifecycle.serializedState, effectiveStateBefore: lifecycle.effectiveState, state: lifecycle.effectiveState, observedSha256: crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex") });
      }
    }
  }
  for (const file of walkJson(path.join(stateRoot, "notifications", "responses"))) {
    const value = readJson(file);
    if (value.state !== "pending" || !Number.isInteger(value.issueNumber)) continue;
    if (!canonicalNamespaces.includes(namespaceFor(value.repositoryOwner, value.repositoryName))) continue;
    artifacts.push({ ...value, kind: "interaction", id: value.interactionId ?? path.basename(path.dirname(file)), path: file, createdAt: value.createdAt ?? value.created_at, serializedState: value.state, effectiveStateBefore: value.state, observedSha256: crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex") });
  }
  for (const file of walkJson(path.join(stateRoot, "notifications", "actions"))) {
    const value = readJson(file);
    if (value.state !== "pending" || !Number.isInteger(value.issueNumber)) continue;
    if (!canonicalNamespaces.includes(namespaceFor(value.repositoryOwner, value.repositoryName))) continue;
    artifacts.push({ ...value, kind: "interaction", id: value.tokenDigest ?? path.basename(path.dirname(file)), path: file, createdAt: value.createdAt ?? value.created_at, serializedState: value.state, effectiveStateBefore: value.state, observedSha256: crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex") });
  }
  return artifacts;
}

function dispatchDirectorySnapshot(stateRoot, owner, repository, issueNumber) {
  const release = acquireIssueDispatchLock(stateRoot, owner, repository, issueNumber);
  if (!release) return null;
  try {
    const identity = normalizeProductRepoIdentity(`${owner}/${repository}`).githubRepo;
    const namespaces = productNamespaceCandidates(identity);
    const directories = namespaces.map((namespace) => path.join(stateRoot, "dispatch-requests", namespace, `issue-${issueNumber}`));
    const snapshot = [];
    for (const dir of directories) {
      if (!fs.existsSync(dir)) continue;
      if (fs.lstatSync(dir).isSymbolicLink() || !fs.statSync(dir).isDirectory()) throw new Error("Dispatch issue directory is not a trusted directory");
      for (const name of fs.readdirSync(dir).filter((entry) => entry.endsWith(".json")).sort()) {
        const file = path.join(dir, name);
        const stat = fs.lstatSync(file);
        if (stat.isSymbolicLink() || !stat.isFile()) throw new Error("Dispatch artifact is not a trusted regular file");
        const bytes = fs.readFileSync(file);
        snapshot.push({ path: file, sha256: crypto.createHash("sha256").update(bytes).digest("hex"), value: JSON.parse(bytes.toString("utf8")) });
      }
    }
    return {
      snapshot: { directories, entries: snapshot.map(({ path: file, sha256 }) => ({ path: file, sha256 })) },
      pending: snapshot.filter(({ value }) => !normalizeDispatchState(value).terminal).map(({ path: file, sha256 }) => ({ path: file, sha256 })).sort((left, right) => left.path.localeCompare(right.path)),
    };
  } finally {
    release();
  }
}

function claimFor(stateRoot, repository, issueNumber) {
  const candidate = resolveProductClaimPath({ stateRoot, identity: repository, issueNumber, kind: "write-claims" });
  const file = path.join(candidate, "claim.json");
  if (!fs.existsSync(file)) return { claim: null, snapshot: null };
  const bytes = fs.readFileSync(file);
  return { claim: JSON.parse(bytes.toString("utf8")), snapshot: { path: file, sha256: crypto.createHash("sha256").update(bytes).digest("hex") } };
}

function ghJson(args) {
  return JSON.parse(execFileSync("gh", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], shell: false }));
}

function githubEvidence(repository, issueNumber, claim) {
  const issue = ghJson(["issue", "view", String(issueNumber), "--repo", repository, "--json", "number,state,labels"]);
  const prNumber = claim?.pullRequestNumber;
  const pullRequest = Number.isInteger(prNumber)
    ? ghJson(["pr", "view", String(prNumber), "--repo", repository, "--json", "number,state,headRefOid,mergeCommit,mergedAt,closingIssuesReferences"])
    : null;
  const timelineEvents = pullRequest
    ? ghJson(["api", `repos/${repository}/issues/${issueNumber}/timeline?per_page=100`])
    : [];
  return {
    issue,
    pullRequest: pullRequest
      ? { ...pullRequest, repository, headSha: pullRequest.headRefOid, mergeSha: pullRequest.mergeCommit?.oid ?? pullRequest.mergeCommit, linkedIssues: resolveLinkedIssues({ repository, issueNumber, pullRequestNumber: pullRequest.number, mergedAt: pullRequest.mergedAt, closingIssuesReferences: pullRequest.closingIssuesReferences ?? [], timelineEvents }) }
      : null,
  };
}

function walkFiles(root) {
  if (!fs.existsSync(root)) return [];
  const files = [];
  const stack = [root];
  while (stack.length) {
    const current = stack.pop();
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const target = path.join(current, entry.name);
      if (entry.isDirectory()) stack.push(target);
      else if (entry.isFile()) files.push(target);
    }
  }
  return files;
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

function localOwnership(stateRoot, repository, artifact, claim, issueNumber) {
  const activeDispatch = (Array.isArray(artifact) ? artifact : [artifact]).some((entry) => entry?.state === "processing");
  const activeRecovery = hasActiveRecoveryState(claim);
  let activeLock = false;
  let unknownLock = false;
  for (const file of walkFiles(path.join(stateRoot, "locks"))) {
    try {
      const lock = readJson(file);
      if (lock.issueNumber === issueNumber && pidAlive(lock.pid)) activeLock = true;
    } catch {
      unknownLock = true;
    }
  }
  let activeProcess = false;
  let unknownProcess = false;
  let processLines = [];
  try {
    const rawProcessLines = execFileSync("ps", ["-axo", "pid=,command="], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], shell: false });
    processLines = rawProcessLines.split("\n");
    activeProcess = selectIssueBoundProcesses({ processLines, currentPid: process.pid, repository, issueNumber }).length > 0;
  } catch {
    unknownProcess = true;
  }
  const ownership = resolveRuntimeOwnership({
    repository,
    issueNumber,
    claim,
    writeClaim: claim,
    activeRecovery,
    activeLock,
    activeProcess,
    activeDispatch,
    activeHeartbeat: false,
    evidenceSources: {
      claim: "readable",
      writeClaim: "readable",
      recovery: "readable",
      lock: unknownLock ? "unreadable" : "readable",
      process: unknownProcess ? "unreadable" : "readable",
      heartbeat: "not-configured",
    },
  });
  return { activeProcess, activeLock, activeRecovery, activeDispatch, liveHeartbeat: false, status: ownership.status, reasonCodes: ownership.reasonCodes };
}

function usage() {
  return "Usage: node scripts/terminal-state-reconciler.mjs --repo <idea-foundry|loop-engineering-product> (--issue <n>|--all) [--artifact-id <id>] [--state-root <path>] [--apply]";
}

export function discoverCandidates({ stateRoot, repo, issue }) {
  const artifacts = pendingArtifacts(stateRoot, repo);
  return artifacts.filter((artifact) => issue === null || artifact.issueNumber === issue);
}

export function runDryRun({ stateRoot, repo, issue, github = githubEvidence }) {
  const candidates = discoverCandidates({ stateRoot, repo, issue });
  const grouped = new Map();
  for (const artifact of candidates) {
    const key = String(artifact.issueNumber);
    const entry = grouped.get(key) ?? { issueNumber: artifact.issueNumber, artifacts: [] };
    entry.artifacts.push(artifact);
    grouped.set(key, entry);
  }
  return [...grouped.values()].map((entry) => {
    const repository = entry.artifacts[0] ? `${entry.artifacts[0].repositoryOwner}/${entry.artifacts[0].repositoryName}` : repo;
    const { claim, snapshot: writeClaimSnapshot } = claimFor(stateRoot, repository, entry.issueNumber);
    let classification;
    try {
      const remote = github(repository, entry.issueNumber, claim);
      const firstArtifact = entry.artifacts[0];
      const dispatchSnapshot = firstArtifact?.repositoryOwner && firstArtifact?.repositoryName
        ? dispatchDirectorySnapshot(stateRoot, firstArtifact.repositoryOwner, firstArtifact.repositoryName, entry.issueNumber)
        : { snapshot: [], pending: [] };
      const discoveredPending = entry.artifacts.filter((artifact) => artifact.kind === "dispatch").map((artifact) => ({ path: artifact.path, sha256: artifact.observedSha256 })).sort((left, right) => left.path.localeCompare(right.path));
      if (!dispatchSnapshot || JSON.stringify(dispatchSnapshot.pending) !== JSON.stringify(discoveredPending)) {
        classification = { classification: "INSUFFICIENT_EVIDENCE", reasonCode: "dispatch-directory-changed-during-discovery", issueNumber: entry.issueNumber, repository, artifacts: entry.artifacts };
      } else {
        classification = classifyTerminalState({ repository: repo, issue: remote.issue, pullRequest: remote.pullRequest, writeClaim: claim, writeClaimSnapshot, dispatchSnapshot: dispatchSnapshot.snapshot, artifacts: entry.artifacts, ownership: localOwnership(stateRoot, repo, entry.artifacts, claim, entry.issueNumber) });
      }
    } catch (error) {
      classification = { classification: "INSUFFICIENT_EVIDENCE", reasonCode: "github-read-failed", issueNumber: entry.issueNumber, error: error instanceof Error ? error.message : String(error), artifacts: entry.artifacts };
    }
    return classification;
  });
}

function applyEvidenceSignature(row) {
  return JSON.stringify({
    classification: row.classification,
    reasonCode: row.reasonCode,
    repository: row.repository,
    issueNumber: row.issueNumber,
    terminalAt: row.terminalAt,
    evidence: row.evidence,
    ownership: row.ownership,
    writeClaimSnapshot: row.writeClaimSnapshot,
    dispatchSnapshot: row.dispatchSnapshot,
    artifacts: row.artifacts.map((artifact) => ({
      kind: artifact.kind,
      id: artifact.id,
      path: artifact.path,
      state: artifact.state,
      serializedState: artifact.serializedState,
      effectiveStateBefore: artifact.effectiveStateBefore,
      createdAt: artifact.createdAt,
      observedSha256: artifact.observedSha256,
    })),
  });
}

export async function main(argv = process.argv.slice(2), deps = {}) {
  const args = parseArgs(argv);
  if (args.help) {
    console.log(usage());
    return 0;
  }
  const rows = runDryRun({ stateRoot: args.stateRoot, repo: args.repo, issue: args.all ? null : args.issue, github: deps.github ?? githubEvidence });
  const results = [];
  let blockedApply = false;
  for (const row of rows) {
    if (!args.apply) { results.push(row); continue; }
    if (row.classification !== "SAFE_TO_RECONCILE") {
      blockedApply = true;
      results.push({ ...row, apply: { result: "NOT_APPLIED", reasonCode: `classification-${row.classification.toLowerCase()}` } });
      continue;
    }
    const freshRows = runDryRun({ stateRoot: args.stateRoot, repo: args.repo, issue: args.issue, github: deps.github ?? githubEvidence });
    const fresh = freshRows.find((candidate) => candidate.issueNumber === row.issueNumber);
    if (!fresh || fresh.classification !== "SAFE_TO_RECONCILE" || applyEvidenceSignature(row) !== applyEvidenceSignature(fresh)) {
      blockedApply = true;
      results.push({ ...row, apply: { result: "NOT_APPLIED", reasonCode: "apply-evidence-changed" } });
      continue;
    }
    try {
      results.push({ ...fresh, apply: applyTerminalStateReconciliation({ stateRoot: args.stateRoot, classification: { ...fresh, artifactId: args.artifactId } }) });
    } catch (error) {
      blockedApply = true;
      results.push({ ...fresh, apply: { result: "NOT_APPLIED", reasonCode: "apply-precondition-failed", detail: error instanceof Error ? error.message : String(error) } });
    }
  }
  process.stdout.write(`${JSON.stringify({ mode: args.apply ? "apply" : "dry-run", repository: args.repo, results }, null, 2)}\n`);
  return blockedApply ? 1 : 0;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().then((code) => { process.exitCode = code; }).catch((error) => { console.error(`${usage()}\n${error instanceof Error ? error.message : String(error)}`); process.exitCode = 2; });
}
