import fs from "node:fs";
import path from "node:path";
import { defaultExecText } from "../issue-scanner/github.mjs";
import { loadVerificationCommands, runVerificationCommands } from "../commit-runner/verification.mjs";
import { sanitizeRepoSlug } from "../codex-runner/worktree.mjs";

const LOCAL_ARTIFACT_PATTERNS = [
  { pattern: /\.xcconfig$/i, kind: "xcconfig" },
  { pattern: /Package\.resolved$/i, kind: "swiftpm" },
  { pattern: /\.xcscheme$/i, kind: "scheme" },
  { pattern: /project\.pbxproj$/i, kind: "xcode-project" },
];

function git(execText, args, cwd) {
  return execText("git", args, { cwd });
}

async function runOneVerification({ worktreePath, commands, env, runVerification }) {
  const startedAt = Date.now();
  try {
    const results = await runVerification({ worktreePath, commands, env });
    const last = results.at(-1) ?? null;
    return { passed: true, result: "pass", elapsedMs: Date.now() - startedAt, commandId: last?.id ?? null, lastResult: last };
  } catch (error) {
    const results = Array.isArray(error?.verificationResults) ? error.verificationResults : [];
    const last = results.at(-1) ?? null;
    return {
      passed: false,
      result: "fail",
      reasonCode: typeof error?.reasonCode === "string" ? error.reasonCode : "verification-failed",
      elapsedMs: Date.now() - startedAt,
      commandId: last?.id ?? null,
      lastResult: last,
    };
  }
}

function safeRunId() {
  return `parity-${new Date().toISOString().replace(/[:.]/g, "-")}-${process.pid}`;
}

function secretLike(relativePath) {
  return /(^|[/\\])(\.env|Secrets?([._-]|$)|[^/\\]*(secret|token|credential|private)[^/\\]*$)/i.test(relativePath);
}

function artifactKind(relativePath) {
  return LOCAL_ARTIFACT_PATTERNS.find((entry) => entry.pattern.test(relativePath))?.kind ?? "local-artifact";
}

function walkFiles(root, relativeDir = "") {
  const dir = path.join(root, relativeDir);
  if (!fs.existsSync(dir)) return [];
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  return entries.flatMap((entry) => {
    const relative = path.join(relativeDir, entry.name);
    const full = path.join(root, relative);
    if (entry.isSymbolicLink()) return [relative];
    if (entry.isDirectory()) return walkFiles(root, relative);
    return entry.isFile() ? [relative] : [];
  });
}

export function inspectLocalArtifactParity({ canonicalPath, isolatedPath }) {
  const candidates = walkFiles(canonicalPath)
    .map((entry) => entry.split(path.sep).join("/"))
    .filter((entry) => LOCAL_ARTIFACT_PATTERNS.some((pattern) => pattern.pattern.test(entry)))
    .filter((entry) => !fs.existsSync(path.join(isolatedPath, entry)));
  return {
    missingIgnoredArtifacts: candidates.sort().map((entry) => ({
      path: entry,
      kind: artifactKind(entry),
      secretLike: secretLike(entry),
      existsInCanonical: true,
      existsInIsolated: false,
    })),
  };
}

export async function runIsolatedVerificationParity(options) {
  const execText = options.execText ?? defaultExecText;
  const runVerification = options.runVerification ?? runVerificationCommands;
  const loadVerification = options.loadVerification ?? loadVerificationCommands;
  const env = options.env ?? process.env;
  const runId = options.runId ?? safeRunId();
  const root = options.worktreeRoot;
  const probePath = path.join(root, sanitizeRepoSlug(options.githubRepo), "parity", runId);
  fs.mkdirSync(path.dirname(probePath), { recursive: true, mode: 0o700 });

  const sourceHead = git(execText, ["rev-parse", "HEAD"], options.repoPath);
  if (sourceHead !== options.sourceCommit) {
    return { result: "fail", reasonCode: "source-sha-mismatch", cleanup: { cleanupResult: "not-created", forceUsed: false } };
  }

  const canonicalCommands = loadVerification(options.repoPath);
  const canonical = {
    head: sourceHead,
    commands: canonicalCommands,
    verification: await runOneVerification({ worktreePath: options.repoPath, commands: canonicalCommands, env, runVerification }),
  };
  git(execText, ["worktree", "add", "--detach", probePath, options.sourceCommit], options.repoPath);

  let cleanup = { cleanupResult: "preserved", forceUsed: false };
  try {
    const isolatedHead = git(execText, ["rev-parse", "HEAD"], probePath);
    const isolatedCommands = loadVerification(probePath);
    const argvMatched = JSON.stringify(canonicalCommands) === JSON.stringify(isolatedCommands);
    const isolated = {
      head: isolatedHead,
      commands: isolatedCommands,
      verification: await runOneVerification({ worktreePath: probePath, commands: isolatedCommands, env, runVerification }),
    };
    const artifacts = inspectLocalArtifactParity({ canonicalPath: options.repoPath, isolatedPath: probePath });
    const dirty = git(execText, ["status", "--porcelain"], probePath);
    if (dirty) {
      cleanup = { cleanupResult: "preserved-dirty", forceUsed: false };
    } else {
      git(execText, ["worktree", "remove", probePath], options.repoPath);
      cleanup = { cleanupResult: "removed", forceUsed: false };
    }
    const sameHead = isolatedHead === options.sourceCommit;
    const passed = sameHead && argvMatched && canonical.verification.passed === isolated.verification.passed;
    return {
      result: passed ? "pass" : "fail",
      reasonCode: passed ? null : "isolated-verification-parity-failed",
      canonical,
      isolated,
      argvMatched,
      sameHead,
      artifacts,
      cleanup,
    };
  } catch (error) {
    try {
      if (fs.existsSync(probePath)) {
        const dirty = git(execText, ["status", "--porcelain"], probePath);
        if (!dirty) {
          git(execText, ["worktree", "remove", probePath], options.repoPath);
          cleanup = { cleanupResult: "removed", forceUsed: false };
        } else {
          cleanup = { cleanupResult: "preserved-dirty", forceUsed: false };
        }
      }
    } catch {
      cleanup = { cleanupResult: "preserved-remove-failed", forceUsed: false };
    }
    return {
      result: "fail",
      reasonCode: typeof error?.reasonCode === "string" ? error.reasonCode : "isolated-verification-parity-failed",
      cleanup,
    };
  }
}
