#!/usr/bin/env node
import {
  runWorkspaceJanitor,
  formatJanitorSummary,
  buildTerminalTaskStatesFromClaims,
} from "./workspace-janitor/janitor.mjs";
import { resolveFleetProductionWorktreeRoot, DEFAULT_FLEET_SCANNER_CONFIG_PATH } from "./fleet-runtime/worktree-root.mjs";
import { loadRegistry } from "./fleet-registry/registry.mjs";
import { CANONICAL_AGENT_KIT_GITHUB_REPO } from "./repository-identity/agent-kit.mjs";
import { updateMergedClaimCleanupStatus } from "./write-runner/claim.mjs";
import fs from "node:fs";
import { execFileSync } from "node:child_process";

const DEFAULT_STATE_ROOT = "/Users/example/.local/state/koki-agent-kit";

function readJsonFromGh(args) {
  const output = execFileSync("gh", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], shell: false });
  return JSON.parse(output);
}

function getIssue({ repo, claim }) {
  try {
    return readJsonFromGh(["issue", "view", String(claim.issueNumber), "--repo", repo.githubRepo, "--json", "state,labels"]);
  } catch {
    return null;
  }
}

function getPullRequest({ repo, claim }) {
  try {
    return readJsonFromGh(["pr", "view", String(claim.pullRequestNumber), "--repo", repo.githubRepo, "--json", "number,state,headRefOid"]);
  } catch {
    return null;
  }
}

function parseArgs(argv) {
  const parsed = { dryRun: true, configPath: DEFAULT_FLEET_SCANNER_CONFIG_PATH };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--dry-run") parsed.dryRun = true;
    else if (arg === "--apply") parsed.dryRun = false;
    else if (arg === "--config" && argv[index + 1]) {
      parsed.configPath = argv[index + 1];
      index += 1;
    } else {
      throw new Error("Usage: node scripts/workspace-janitor.mjs [--dry-run|--apply] [--config <fleet-scanner.json>]");
    }
  }
  return parsed;
}

async function repositoriesFromRegistry() {
  const registry = await loadRegistry();
  const repositories = registry.repositories.map((repo) => ({
    repoKey: repo.repoKey,
    path: repo.local.path,
    githubRepo: repo.identity,
  }));
  const kitCanonical = "/Users/example/workplaces/koki-agent-kit";
  if (fs.existsSync(kitCanonical)) {
    repositories.push({
      repoKey: "koki-agent-kit",
      path: kitCanonical,
      githubRepo: CANONICAL_AGENT_KIT_GITHUB_REPO,
    });
  }
  return repositories;
}

export async function main(argv = process.argv.slice(2)) {
  const { dryRun, configPath } = parseArgs(argv);
  const repositories = await repositoriesFromRegistry();
  const worktreeRoot = resolveFleetProductionWorktreeRoot({ configPath, env: process.env });
  const stateRoot = process.env.AGENT_KIT_STATE_ROOT || DEFAULT_STATE_ROOT;
  const taskStates = buildTerminalTaskStatesFromClaims({
    stateRoot,
    worktreeRoot,
    repositories,
    getIssue,
    getPullRequest,
  });
  const result = runWorkspaceJanitor({
    dryRun,
    trustedWorktreeRoot: worktreeRoot,
    canonicalRepositories: repositories,
    taskStates,
    onCleanupResult: ({ result: cleanupResult, taskState }) => {
      if (dryRun || !cleanupResult.removed || !taskState?.claim) return;
      const claim = taskState.claim;
      updateMergedClaimCleanupStatus({
        stateRoot,
        githubRepo: `${claim.repositoryOwner}/${claim.repositoryName}`,
        issueNumber: claim.issueNumber,
        expectedRunId: claim.runId,
        cleanupStatus: "removed",
      });
    },
  });
  process.stdout.write(formatJanitorSummary(result));
  return result;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    await main();
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 2;
  }
}
