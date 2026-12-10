import { parseGitHubRepo } from "../codex-runner/preflight.mjs";
import { readClaimMetadata, claimPath, splitGitHubRepo } from "../issue-scanner/claim.mjs";
import { defaultExecText, githubIdentityPreflight, readOriginUrl } from "../issue-scanner/github.mjs";
import { fetchIssue } from "../issue-scanner/labels.mjs";
import { kitRepositoryRoot, validateStateRoot } from "../issue-scanner/state-root.mjs";
import { resolveRepoFromMap } from "../openclaw/repo-map.mjs";
import { readWriteClaim, writeClaimExists } from "../write-runner/claim.mjs";
import { deliverTelegramNotification } from "./delivery.mjs";
import { deriveTelegramNotificationEvent } from "./derive.mjs";
import { sendTelegramViaOpenClaw } from "./transport.mjs";

function optionalReadOnlyClaim(stateRoot, githubRepo, issueNumber) {
  const { owner, name } = splitGitHubRepo(githubRepo);
  try {
    return readClaimMetadata(claimPath(stateRoot, owner, name, issueNumber));
  } catch {
    return null;
  }
}

function optionalWriteClaim(stateRoot, githubRepo, issueNumber) {
  try {
    if (!writeClaimExists({ stateRoot, githubRepo, issueNumber })) return null;
    return readWriteClaim({ stateRoot, githubRepo, issueNumber });
  } catch {
    return null;
  }
}

export async function runTelegramNotify(options) {
  const env = options.env ?? process.env;
  const execText = options.execText ?? defaultExecText;
  const repoPath = resolveRepoFromMap(options.repoKey, env);
  const githubRepo = parseGitHubRepo(readOriginUrl({ repoPath, execText, env }));
  githubIdentityPreflight({ githubRepo, execText, env });
  const stateRoot = validateStateRoot(env, { sourceRepo: repoPath, allowedReposText: env.AGENT_KIT_ALLOWED_REPOS, kitRoot: options.kitRoot ?? kitRepositoryRoot() });
  const issue = fetchIssue({ githubRepo, issueNumber: options.issueNumber, execText, env });
  const readOnlyClaim = optionalReadOnlyClaim(stateRoot, githubRepo, options.issueNumber);
  const writeClaim = optionalWriteClaim(stateRoot, githubRepo, options.issueNumber);
  const event = deriveTelegramNotificationEvent({ repoKey: options.repoKey, githubRepo, issue, readOnlyClaim, writeClaim });
  if (!event) {
    return {
      schemaVersion: 1,
      timestamp: (options.now ?? (() => new Date()))().toISOString(),
      repoKey: options.repoKey,
      issueNumber: options.issueNumber,
      eventType: "none",
      result: "no-notification",
      reasonCode: "no-eligible-notification",
      deliveryAttempted: false,
      delivered: false,
      deduplicated: false,
    };
  }
  return deliverTelegramNotification({
    stateRoot,
    dryRun: options.dryRun,
    resend: options.resend,
    event,
    now: options.now,
    send: options.send ?? ((message, sendOptions = {}) => sendTelegramViaOpenClaw(message, { ...sendOptions, env })),
  });
}
