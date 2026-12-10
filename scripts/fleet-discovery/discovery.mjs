import fs from "node:fs";
import path from "node:path";
import { execFileSync as nodeExecFileSync } from "node:child_process";
import { readGitMetadata } from "./git.mjs";
import { realpathIfExists, resolveManagedWorktreeRoot, resolveSelfPath } from "./config.mjs";
import { isAgentKitGithubRepo } from "../repository-identity/agent-kit.mjs";
const SKIP_DIRECTORY_NAMES = new Set([".build", ".git", ".venv", "node_modules"]);

function isUnder(parent, child) {
  const relative = path.relative(parent, child);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function makeRecord(dirPath, fleetRoot, classification, reason, extra = {}) {
  return {
    name: path.basename(dirPath),
    relativePath: path.relative(fleetRoot, dirPath) || ".",
    classification,
    state: "DISCOVERED",
    reason,
    ...extra,
  };
}

function summarize(repositories) {
  return {
    total: repositories.length,
    eligible: repositories.filter((repo) => repo.classification === "ELIGIBLE").length,
    ineligible: repositories.filter((repo) => repo.classification === "INELIGIBLE").length,
  };
}

function classifyGitDirectory({ dirPath, fleetRoot, selfRealPath, managedRealPath, seenIdentities, execFileSync }) {
  const realPath = realpathIfExists(dirPath);
  if (!realPath || !isUnder(realpathIfExists(fleetRoot) || fleetRoot, realPath)) {
    return makeRecord(dirPath, fleetRoot, "INELIGIBLE", "root-escape");
  }
  if (selfRealPath && realPath === selfRealPath) {
    return makeRecord(dirPath, fleetRoot, "INELIGIBLE", "self-repository");
  }
  if (managedRealPath && isUnder(managedRealPath, realPath)) {
    return null;
  }

  const metadata = readGitMetadata(dirPath, execFileSync);
  if (!metadata.ok) return makeRecord(dirPath, fleetRoot, "INELIGIBLE", metadata.reason);
  if (isAgentKitGithubRepo(metadata.githubOwnerRepo)) {
    return makeRecord(dirPath, fleetRoot, "INELIGIBLE", "self-repository", {
      githubOwnerRepo: metadata.githubOwnerRepo,
      defaultBranch: metadata.defaultBranch,
      canonicalCheckout: metadata.canonicalCheckout,
    });
  }

  const topLevelRealPath = realpathIfExists(metadata.topLevel);
  if (!topLevelRealPath || topLevelRealPath !== realPath) {
    return makeRecord(dirPath, fleetRoot, "INELIGIBLE", "malformed-git-metadata");
  }

  const repoParent = path.dirname(realPath);
  if (repoParent !== (realpathIfExists(fleetRoot) || fleetRoot) && findAncestorGitDir(repoParent, fleetRoot)) {
    return makeRecord(dirPath, fleetRoot, "INELIGIBLE", "nested-repository", {
      githubOwnerRepo: metadata.githubOwnerRepo,
      defaultBranch: metadata.defaultBranch,
      canonicalCheckout: metadata.canonicalCheckout,
    });
  }

  const identityKey = metadata.githubOwnerRepo.toLowerCase();
  if (seenIdentities.has(identityKey)) {
    return makeRecord(dirPath, fleetRoot, "INELIGIBLE", "duplicate-github-identity", {
      githubOwnerRepo: metadata.githubOwnerRepo,
      defaultBranch: metadata.defaultBranch,
      canonicalCheckout: metadata.canonicalCheckout,
    });
  }
  seenIdentities.add(identityKey);

  return makeRecord(dirPath, fleetRoot, "ELIGIBLE", "eligible-github-repository", {
    githubOwnerRepo: metadata.githubOwnerRepo,
    defaultBranch: metadata.defaultBranch,
    canonicalCheckout: metadata.canonicalCheckout,
  });
}

function findAncestorGitDir(startPath, fleetRoot) {
  const rootRealPath = realpathIfExists(fleetRoot) || fleetRoot;
  let current = startPath;
  while (isUnder(rootRealPath, current) && current !== rootRealPath) {
    if (fs.existsSync(path.join(current, ".git"))) return true;
    current = path.dirname(current);
  }
  return false;
}

function walk({ currentPath, fleetRoot, maxDepth, depth, records, context }) {
  if (depth > maxDepth) return;
  let entries;
  try {
    entries = fs.readdirSync(currentPath, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    const fullPath = path.join(currentPath, entry.name);
    let stat;
    try {
      stat = fs.lstatSync(fullPath);
    } catch {
      continue;
    }

    if (stat.isSymbolicLink()) {
      records.push(makeRecord(fullPath, fleetRoot, "INELIGIBLE", "symlink-directory"));
      continue;
    }
    if (!stat.isDirectory()) continue;

    if (SKIP_DIRECTORY_NAMES.has(entry.name)) continue;
    if (context.managedRealPath) {
      const realPath = realpathIfExists(fullPath);
      if (realPath && isUnder(context.managedRealPath, realPath)) continue;
    }

    if (fs.existsSync(path.join(fullPath, ".git"))) {
      const record = classifyGitDirectory({ dirPath: fullPath, fleetRoot, ...context });
      if (record) records.push(record);
      walk({ currentPath: fullPath, fleetRoot, maxDepth, depth: depth + 1, records, context });
      continue;
    }

    if (depth === 0) {
      records.push(makeRecord(fullPath, fleetRoot, "INELIGIBLE", "not-git-repository"));
    }
    walk({ currentPath: fullPath, fleetRoot, maxDepth, depth: depth + 1, records, context });
  }
}

export function discoverFleet(options = {}) {
  const fleetRoot = options.fleetRoot;
  if (!fleetRoot || !path.isAbsolute(fleetRoot)) throw new Error("fleetRoot must be an absolute path");
  const fleetRootRealPath = realpathIfExists(fleetRoot);
  if (!fleetRootRealPath) throw new Error("Fleet root does not exist");

  const selfRealPath = realpathIfExists(options.selfPath || resolveSelfPath());
  const managedRealPath = realpathIfExists(options.managedWorktreeRoot || resolveManagedWorktreeRoot() || "");
  const records = [];
  const seenIdentities = new Set();

  walk({
    currentPath: fleetRoot,
    fleetRoot,
    maxDepth: options.maxDepth ?? 5,
    depth: 0,
    records,
    context: {
      selfRealPath,
      managedRealPath,
      seenIdentities,
      execFileSync: options.execFileSync || nodeExecFileSync,
    },
  });

  records.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
  return { fleetRoot: "configured-fleet-root", summary: summarize(records), repositories: records };
}
