#!/usr/bin/env node
/**
 * Read-only inventory / dry-run for Human Decision quiescence.
 * Does not mutate live decisions unless --apply-reconcile is passed (forbidden for maintenance PRs).
 */
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import {
  inventoryHumanDecisions,
  previewWriteDefer,
  reconcileStaleHumanDecisions,
} from "./quiescence.mjs";
import { isCutoverSmokeInteraction, readActionInteractions } from "./bridge.mjs";
import { readWriteClaim, writeClaimExists } from "../write-runner/claim.mjs";

function parseArgs(argv) {
  const out = { stateRoot: null, dryRun: true, apply: false, previewIssue: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--state-root") out.stateRoot = argv[++i];
    else if (arg === "--apply-reconcile") out.apply = true;
    else if (arg === "--preview-write-issue") out.previewIssue = Number(argv[++i]);
  }
  return out;
}

function defaultStateRoot() {
  const configPath = path.join(process.env.HOME ?? "", ".config/koki-agent-kit/fleet-scanner.json");
  if (fs.existsSync(configPath)) {
    try {
      const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
      if (typeof config.stateRoot === "string") return config.stateRoot;
    } catch {
      // fall through
    }
  }
  return process.env.AGENT_KIT_STATE_ROOT ?? null;
}

function loadWriteClaimEvidence(stateRoot, interaction) {
  const githubRepo = `${interaction.repositoryOwner}/${interaction.repositoryName}`;
  const evidence = {};
  try {
    if (writeClaimExists({ stateRoot, githubRepo, issueNumber: interaction.issueNumber })) {
      evidence.writeClaimExists = true;
      evidence.writeClaim = readWriteClaim({ stateRoot, githubRepo, issueNumber: interaction.issueNumber });
    } else {
      evidence.writeClaimExists = false;
    }
  } catch {
    // leave absent — classifier stays fail-closed / observe
  }
  if (interaction.failedClaimRunId) {
    const superseded = path.join(
      stateRoot,
      "write-claims-superseded",
      `${interaction.repositoryOwner}--${interaction.repositoryName}`,
      `issue-${interaction.issueNumber}`,
      String(interaction.failedClaimRunId),
      "claim.json",
    );
    evidence.failedWriteClaimSuperseded = fs.existsSync(superseded);
  }
  return evidence;
}

function githubEvidence(stateRoot, interaction) {
  const repo = `${interaction.repositoryOwner}/${interaction.repositoryName}`;
  const evidence = { ...loadWriteClaimEvidence(stateRoot, interaction) };
  try {
    const raw = execFileSync(
      "gh",
      ["issue", "view", String(interaction.issueNumber), "--repo", repo, "--json", "number,state,labels"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], shell: false },
    );
    const parsed = JSON.parse(raw);
    evidence.issue = {
      ...parsed,
      labels: (parsed.labels ?? []).map((label) => (typeof label === "string" ? label : label.name)).filter(Boolean),
    };
  } catch {
    // leave missing — classifier stays fail-closed / observe
  }
  if (Number.isInteger(interaction.pullRequestNumber)) {
    try {
      const raw = execFileSync(
        "gh",
        ["pr", "view", String(interaction.pullRequestNumber), "--repo", repo, "--json", "number,state,headRefOid"],
        { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], shell: false },
      );
      evidence.pullRequest = JSON.parse(raw);
    } catch {
      // ignore
    }
  }
  const implPrNumber = evidence.writeClaim?.pullRequestNumber;
  if (Number.isInteger(implPrNumber)) {
    try {
      const raw = execFileSync(
        "gh",
        ["pr", "view", String(implPrNumber), "--repo", repo, "--json", "number,state,headRefOid,mergedAt"],
        { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], shell: false },
      );
      evidence.implementationPullRequest = JSON.parse(raw);
      evidence.implementationPullRequestBound = true;
    } catch {
      // ignore
    }
  }
  return evidence;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const stateRoot = args.stateRoot ?? defaultStateRoot();
  if (!stateRoot) {
    console.error("stateRoot required (--state-root or fleet-scanner.json)");
    process.exit(2);
  }
  const interactions = readActionInteractions(stateRoot);
  const evidenceCache = new Map();
  const evidenceFor = (interaction) => {
    // A cutover smoke has no Issue, PR or claim to look up.
    if (isCutoverSmokeInteraction(interaction)) return {};
    const key = [
      interaction.repositoryOwner,
      interaction.repositoryName,
      interaction.issueNumber,
      interaction.pullRequestNumber ?? "",
      interaction.failedClaimRunId ?? "",
    ].join(":");
    if (!evidenceCache.has(key)) evidenceCache.set(key, githubEvidence(stateRoot, interaction));
    return evidenceCache.get(key);
  };

  // Evidence fan-out only for actionable / preview rows (avoid N gh calls on terminal history).
  const focus = interactions.filter((item) => {
    if (["pending", "processing", "merge_blocked"].includes(item.state)) return true;
    if (Number.isInteger(args.previewIssue) && item.issueNumber === args.previewIssue) return true;
    return false;
  });

  const inventory = inventoryHumanDecisions({
    interactions: focus,
    evidenceFor,
  });
  // Also include deferred/consumed counts without evidence
  const totalsAll = {
    interactions: interactions.length,
    pendingLike: interactions.filter((i) => ["pending", "processing", "merge_blocked"].includes(i.state)).length,
    deferred: interactions.filter((i) => i.state === "deferred").length,
    consumed: interactions.filter((i) => i.state === "consumed").length,
    supersededOrReplaced: interactions.filter((i) => ["superseded", "replaced"].includes(i.state)).length,
  };

  const live = inventory.filter((item) => item.classification === "LIVE");
  const stale = inventory.filter((item) => item.classification === "STALE");

  let preview = null;
  if (Number.isInteger(args.previewIssue)) {
    const candidates = interactions.filter(
      (item) => item.issueNumber === args.previewIssue && item.notificationEventType === "approval-needed" && item.state === "pending",
    );
    const sample = candidates.find((item) => item.allowedActions?.includes("approve")) ?? candidates[0];
    preview = sample
      ? previewWriteDefer(sample, evidenceFor(sample))
      : { applicable: false, reasonCode: "no-pending-write-for-issue" };
  }

  const reconcile = reconcileStaleHumanDecisions({
    stateRoot,
    interactions: focus,
    evidenceFor,
    dryRun: !args.apply,
    writeInteraction: args.apply
      ? (root, next) => {
          const file = path.join(root, "notifications", "actions", next.tokenDigest.slice(0, 2), next.tokenDigest, "interaction.json");
          fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
          fs.writeFileSync(file, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
        }
      : undefined,
  });

  const report = {
    schemaVersion: 1,
    stateRoot,
    dryRun: !args.apply,
    totals: {
      ...totalsAll,
      focused: inventory.length,
      live: live.length,
      stale: stale.length,
    },
    inventory: inventory.sort((a, b) => String(a.repository).localeCompare(b.repository) || (a.issueNumber ?? 0) - (b.issueNumber ?? 0)),
    reconcileDryRun: reconcile,
    bookShelf55Preview: preview,
  };
  console.log(JSON.stringify(report, null, 2));
}

main();
