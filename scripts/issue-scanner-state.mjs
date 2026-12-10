#!/usr/bin/env node
import { resolveRepoFromMap } from "./issue-scanner/../openclaw/repo-map.mjs";
import { parseGitHubRepo } from "./codex-runner/preflight.mjs";
import { EX_CONFIG, EX_OK, EX_PREFLIGHT, EX_USAGE, SCHEMA_VERSION } from "./issue-scanner/constants.mjs";
import { parseScannerArgs } from "./issue-scanner/cli.mjs";
import { dispatchLockPresent } from "./issue-scanner/dispatch-lock.mjs";
import { listClaimIssueNumbers } from "./issue-scanner/claim.mjs";
import { readOriginUrl } from "./issue-scanner/github.mjs";
import { kitRepositoryRoot, validateStateRoot } from "./issue-scanner/state-root.mjs";

function main(argv) {
  let parsed;
  try {
    parsed = parseScannerArgs(argv.filter((token) => token !== "--dry-run"));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return EX_USAGE;
  }

  const env = process.env;
  let repoPath;
  try {
    repoPath = resolveRepoFromMap(parsed.repoKey, env);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return EX_CONFIG;
  }

  let stateRoot;
  try {
    stateRoot = validateStateRoot(env, {
      sourceRepo: repoPath,
      allowedReposText: env.AGENT_KIT_ALLOWED_REPOS,
      kitRoot: kitRepositoryRoot(),
    });
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return EX_CONFIG;
  }

  let githubRepo;
  try {
    const originUrl = readOriginUrl({ repoPath, env });
    githubRepo = parseGitHubRepo(originUrl);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return EX_PREFLIGHT;
  }

  let claimIssueNumbers;
  try {
    claimIssueNumbers = listClaimIssueNumbers(stateRoot, githubRepo);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return EX_CONFIG;
  }

  process.stdout.write(
    `${JSON.stringify({
      schemaVersion: SCHEMA_VERSION,
      timestamp: new Date().toISOString(),
      repoKey: parsed.repoKey,
      dispatchLockPresent: dispatchLockPresent(stateRoot),
      claimCount: claimIssueNumbers.length,
      claimIssueNumbers,
    })}\n`,
  );
  return EX_OK;
}

process.exitCode = main(process.argv.slice(2));
