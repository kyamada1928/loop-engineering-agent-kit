#!/usr/bin/env node
/**
 * Canonical operator resume of a DEFERRED Human Decision.
 *
 * Generation N ended with a human DEFER (authority neither granted nor denied). An explicit
 * operator resume re-validates the binding against live evidence and establishes generation N+1:
 * fresh pending members with the same canonical decision identity (hd_…), subject, analysis run and
 * approval fingerprint, handed to the existing Discord delivery reconcile. The DEFER record stays in
 * the ledger (the deferred member becomes `superseded` / `deferred-resumed` with its deferredAt,
 * resultAction and deferredBinding intact). Output never contains tokens or token digests.
 *
 * Crash safety: new members are written first and the deferred member is superseded last (one
 * atomic rename). Until that commit the group still holds a DEFERRED member, so it is not
 * actionable and no card can be delivered; a re-run completes the same resume.
 *
 * Usage:
 *   node scripts/human-decision-transport/deferred-resume.mjs --runtime-config <path> --decision-id <hd_id> [--dry-run]
 * Exit code: 0 = resumed / already resumed / would resume, 2 = blocked (nothing changed),
 *            1 = error, or resumed but the Discord delivery is still pending (reconcile retries).
 */
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { loadRegistry } from "../fleet-registry/registry.mjs";
import {
  DEFERRED_RESUMED_REASON,
  commitDeferredResume,
  defaultGitHubActionClient,
  prepareResumedGenerationMember,
  readActionInteractions,
  writeResumedGenerationMember,
} from "../telegram-actions/bridge.mjs";
import { readRuntimeConfig } from "../telegram-response/openclaw-inbound.mjs";
import { implementationBranchName } from "../write-runner/constants.mjs";
import { readHumanDecisionAuthority, transportMayConsume } from "./authority-config.mjs";
import { deferredRedeliveryForTransport } from "./deferred.mjs";
import {
  DECISION_TYPE_BY_EVENT,
  activeAttempt,
  appendDeliveryAudit,
  decisionIdForInteraction,
  fingerprintForInteraction,
  isAnswerInteraction,
  readDeliveryAudit,
  readDeliveryRecord,
  withDecisionLock,
} from "./discord-delivery.mjs";
import { reconcileDiscordForStateRoot } from "./discord-delivery-runtime.mjs";
import { resolveDiscordChannel } from "./routing.mjs";

const USAGE = "Usage: deferred-resume.mjs --runtime-config <path> --decision-id <hd_id> [--dry-run]";
const CHECK = "human-decision-resume-deferred";
export const DEFERRED_RESUMED_EVENT = "deferred-resumed";

const HISTORY_STATES = new Set(["replaced", "superseded"]);
const TERMINAL_STATES = new Set(["consumed", "processing", "rejected", "expired", "merge_blocked"]);
const RESUMABLE_EVENTS = new Set(["approval-needed", "pr-open"]);
const DELIVERED_RESULTS = new Set(["delivered", "redelivered", "active"]);

class DeferredResumeError extends Error {
  constructor(reasonCode) {
    super(reasonCode);
    this.reasonCode = reasonCode;
  }
}

function generationOf(interaction) {
  return Number.isInteger(interaction?.decisionGeneration) ? interaction.decisionGeneration : 1;
}

function singleAction(interaction) {
  return interaction?.allowedActions?.length === 1 ? interaction.allowedActions[0] : null;
}

function repositoryOf(interaction) {
  return `${interaction.repositoryOwner}/${interaction.repositoryName}`;
}

/** Stable per deferred member: a re-run of an interrupted resume continues the same resume. */
export function resumeIdFor(decisionId, deferred) {
  return `dr_${crypto.createHash("sha256").update([decisionId, deferred.interactionId].join("\0")).digest("hex").slice(0, 24)}`;
}

function blocked(reasonCode, extra = {}) {
  return { status: "blocked", reasonCode, ...extra };
}

/**
 * Structural lifecycle classification of one canonical decision (ledger only, no evidence, no writes).
 * status: "deferred" (resumable, possibly with a partially minted generation), "already-resumed" or "blocked".
 */
export function classifyDeferredDecision(stateRoot, decisionId) {
  const members = readActionInteractions(stateRoot).filter((interaction) => decisionIdForInteraction(interaction) === decisionId);
  if (members.length === 0) return blocked("decision-not-found");
  const known = (state) => HISTORY_STATES.has(state) || TERMINAL_STATES.has(state) || state === "pending" || state === "deferred";
  if (members.some((member) => !known(member.state))) return blocked("ambiguous-decision-state");
  // A used ANSWER only added text to the Issue; it never decides.
  const terminal = members.filter((member) => TERMINAL_STATES.has(member.state) && !(isAnswerInteraction(member) && member.state === "consumed"));
  if (terminal.length > 0) return blocked("decision-terminal", { states: [...new Set(terminal.map((member) => member.state))].sort() });
  const deferred = members.filter((member) => member.state === "deferred");
  const pending = members.filter((member) => member.state === "pending");
  if (deferred.length > 1) return blocked("ambiguous-decision-state");

  if (deferred.length === 0) {
    const resumes = members
      .filter((member) => member.state === "superseded" && member.reasonCode === DEFERRED_RESUMED_REASON && member.deferredResume?.resumeId)
      .sort((a, b) => (b.deferredResume.newGeneration?.generation ?? 0) - (a.deferredResume.newGeneration?.generation ?? 0));
    const latest = resumes[0];
    if (pending.length > 0 && latest && pending.every((member) => member.resumedFrom?.resumeId === latest.deferredResume.resumeId)) {
      return { status: "already-resumed", members, pending, resumed: latest };
    }
    return blocked(pending.length > 0 ? "decision-already-actionable" : "not-deferred");
  }

  const [deferredMember] = deferred;
  const resumeId = resumeIdFor(decisionId, deferredMember);
  const partial = pending.filter((member) => member.resumedFrom?.resumeId === resumeId);
  if (partial.length !== pending.length) return blocked("actionable-generation-exists");
  const previousGeneration = generationOf(deferredMember);
  const template = [
    deferredMember,
    ...members.filter((member) => member.state === "superseded" && member.reasonCode === "deferred" && generationOf(member) === previousGeneration),
  ];
  const actions = template.map(singleAction);
  if (actions.includes(null) || new Set(actions).size !== actions.length) return blocked("ambiguous-generation-template");
  const partialActions = partial.map(singleAction);
  if (
    new Set(partialActions).size !== partialActions.length
    || partial.some((member) => !actions.includes(singleAction(member)) || member.decisionGeneration !== previousGeneration + 1)
  ) {
    return blocked("ambiguous-decision-state");
  }
  return {
    status: "deferred",
    members,
    deferred: deferredMember,
    template,
    actions,
    partial,
    resumeId,
    previousGeneration,
    newGeneration: previousGeneration + 1,
  };
}

function agentLabels(issue) {
  return (issue?.labels ?? [])
    .map((label) => (typeof label === "string" ? label : label?.name))
    .filter((label) => typeof label === "string" && /^agent:/.test(label));
}

function boundApprovalContextDigest(deferred) {
  return deferred.approvalContextDigest ?? deferred.deferredBinding?.approvalContextDigest ?? null;
}

/**
 * Canonical eligibility: `deferredRedeliveryForTransport` first, then the stricter bindings a resume
 * needs (same analysis run, exact fingerprint, valid subject, no implementation in flight).
 */
export function evaluateResumeEligibility({ deferred, evidence, authority }) {
  const primitive = deferredRedeliveryForTransport(deferred, evidence, {
    authorityConfig: { authorityTransport: authority?.authorityTransport ?? "telegram" },
    targetTransport: "discord",
  });
  if (!primitive.eligible) return { eligible: false, reasonCode: primitive.reasonCode };
  const labels = agentLabels(evidence.issue);
  const bound = boundApprovalContextDigest(deferred);
  let claim;
  if (deferred.notificationEventType === "approval-needed") {
    if (labels.length !== 1) return { eligible: false, reasonCode: "subject-not-valid" };
    claim = evidence.readOnlyClaim;
    if (!claim || claim.state !== "analyzed" || typeof claim.runId !== "string" || !claim.runId) return { eligible: false, reasonCode: "analysis-missing" };
    if (claim.runId !== deferred.notificationDeliveryKey) return { eligible: false, reasonCode: "analysis-superseded" };
    if (bound && claim.approvalContextDigest !== bound) return { eligible: false, reasonCode: "analysis-fingerprint-drift" };
    if ((evidence.implementationPullRequests ?? []).some((pr) => pr?.state === "OPEN" || pr?.state === "MERGED")) {
      return { eligible: false, reasonCode: "implementation-pr-exists" };
    }
  } else {
    if (evidence.issue?.state !== "OPEN" || labels.length !== 1 || labels[0] !== "agent:pr-open") return { eligible: false, reasonCode: "subject-not-valid" };
    claim = evidence.writeClaim;
    if (!claim || claim.state !== "pr-open" || typeof claim.runId !== "string" || !claim.runId) return { eligible: false, reasonCode: "analysis-missing" };
    if (claim.runId !== deferred.notificationDeliveryKey) return { eligible: false, reasonCode: "analysis-superseded" };
    if (claim.pullRequestNumber !== deferred.pullRequestNumber) return { eligible: false, reasonCode: "subject-not-valid" };
    const head = fingerprintForInteraction(deferred).expectedHeadSha;
    if (!head || claim.commitSha !== head || evidence.pullRequest?.headRefOid !== head) return { eligible: false, reasonCode: "head-sha-changed" };
    if (bound && claim.approvalContextDigest !== bound) return { eligible: false, reasonCode: "analysis-fingerprint-drift" };
  }
  return { eligible: true, reasonCode: primitive.reasonCode, mode: primitive.mode, analysisRunId: claim.runId };
}

/** Read-only live evidence (GitHub reads + local claims); never mutates. */
export async function collectResumeEvidence({ stateRoot, interaction, env = process.env }) {
  const github = defaultGitHubActionClient({ stateRoot, interaction, env });
  const issueNumber = interaction.issueNumber;
  const issue = await github.getIssue({ issueNumber });
  const writeClaim = await github.readWriteClaim({ issueNumber });
  const evidence = {
    issue: { number: issue.number, state: issue.state, labels: issue.labels },
    readOnlyClaim: await github.readOnlyClaim({ issueNumber }),
    writeClaim,
    writeClaimExists: writeClaim !== null || (await github.writeClaimExists({ issueNumber })),
    pullRequest: Number.isInteger(interaction.pullRequestNumber) ? await github.getPullRequest({ pullRequestNumber: interaction.pullRequestNumber }) : null,
    implementationPullRequests: [],
  };
  if (interaction.notificationEventType === "approval-needed") {
    const raw = execFileSync(
      "gh",
      ["pr", "list", "--repo", repositoryOf(interaction), "--head", implementationBranchName(issueNumber), "--state", "all", "--json", "number,state"],
      { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], shell: false },
    );
    evidence.implementationPullRequests = JSON.parse(raw);
  }
  return evidence;
}

function subjectHasOtherPendingDecision(stateRoot, decisionId, deferred) {
  return readActionInteractions(stateRoot).some((interaction) =>
    interaction.state === "pending"
    && interaction.repositoryOwner === deferred.repositoryOwner
    && interaction.repositoryName === deferred.repositoryName
    && interaction.issueNumber === deferred.issueNumber
    && decisionIdForInteraction(interaction) !== decisionId);
}

function summarize({ decisionId, classified, route, eligibility }) {
  const deferred = classified.deferred;
  const fingerprint = fingerprintForInteraction(deferred);
  return {
    decisionId,
    repository: repositoryOf(deferred),
    repoKey: deferred.repoKey,
    issueNumber: deferred.issueNumber,
    pullRequestNumber: Number.isInteger(deferred.pullRequestNumber) ? deferred.pullRequestNumber : null,
    decisionType: DECISION_TYPE_BY_EVENT[deferred.notificationEventType] ?? null,
    eventType: deferred.notificationEventType,
    analysisRunId: eligibility.analysisRunId,
    fingerprint,
    previousGeneration: {
      generation: classified.previousGeneration,
      outcome: "deferred",
      deferredInteractionId: deferred.interactionId,
      deferredAt: deferred.deferredAt ?? null,
      actions: [...classified.actions].sort(),
    },
    newGeneration: { generation: classified.newGeneration, actions: [...classified.actions].sort() },
    eligibility: { reasonCode: eligibility.reasonCode, mode: eligibility.mode },
    target: { transport: "discord", channelId: route.channelId },
  };
}

function resumeAuditDetails(summary, resume) {
  return {
    resumeId: resume.resumeId,
    trigger: "operator",
    authorityTransport: "discord",
    repository: summary.repository,
    issueNumber: summary.issueNumber,
    pullRequestNumber: summary.pullRequestNumber,
    decisionType: summary.decisionType,
    analysisRunId: summary.analysisRunId,
    fingerprint: summary.fingerprint,
    // The human deferred (authority neither granted nor denied); nothing was approved or rejected.
    previousGeneration: { ...summary.previousGeneration, authorityGranted: false, authorityDenied: false },
    newGeneration: { ...summary.newGeneration, interactionIds: resume.newGeneration.interactionIds },
  };
}

function appendResumeAuditOnce(stateRoot, decisionId, { at, repoKey, channelId, reasonCode, details }) {
  const recorded = readDeliveryAudit(stateRoot, decisionId).some((event) => event.event === DEFERRED_RESUMED_EVENT && event.resume?.resumeId === details.resumeId);
  if (recorded) return false;
  appendDeliveryAudit(stateRoot, decisionId, { at, event: DEFERRED_RESUMED_EVENT, repoKey, channelId, reasonCode, result: "resumed", resume: details });
  return true;
}

function deliveryStatus(stateRoot, decisionId) {
  const active = activeAttempt(readDeliveryRecord(stateRoot, decisionId));
  return active
    ? { state: "active", deliveryAttempt: active.attempt, channelId: active.channelId, messageId: active.messageId, expiresAt: active.expiresAt }
    : { state: "none" };
}

function alreadyResumed(stateRoot, decisionId, classified, { dryRun, now }) {
  const resume = classified.resumed.deferredResume;
  if (!dryRun && resume.audit) {
    appendResumeAuditOnce(stateRoot, decisionId, { at: now().toISOString(), ...resume.audit });
  }
  return {
    result: "already-resumed",
    decisionId,
    resumeId: resume.resumeId,
    resumedAt: resume.resumedAt,
    previousGeneration: resume.previousGeneration,
    newGeneration: resume.newGeneration,
    delivery: deliveryStatus(stateRoot, decisionId),
  };
}

/** Under the decision lock: re-check the ledger, mint the missing members, then commit. */
function establishGeneration({ stateRoot, decisionId, expected, summary, eligibility, route, at, onStep }) {
  const classified = classifyDeferredDecision(stateRoot, decisionId);
  if (classified.status !== "deferred" || classified.resumeId !== expected.resumeId) {
    return { status: "blocked", reasonCode: classified.status === "already-resumed" ? "already-resumed" : "decision-changed" };
  }
  const resumedFrom = { resumeId: classified.resumeId, interactionId: classified.deferred.interactionId, generation: classified.previousGeneration };
  const minted = new Set(classified.partial.map(singleAction));
  const prepared = classified.template
    .filter((member) => !minted.has(singleAction(member)))
    .map((template) => prepareResumedGenerationMember({ template, generation: classified.newGeneration, resumedFrom, now: at }));
  // Identity is checked for every member before anything is written.
  if (prepared.some((member) => decisionIdForInteraction(member) !== decisionId)) return { status: "blocked", reasonCode: "decision-identity-mismatch" };
  for (const member of prepared) {
    writeResumedGenerationMember({ stateRoot, interaction: member });
    onStep("member-written");
  }
  const newMembers = [...classified.partial, ...prepared];
  const resume = {
    resumeId: classified.resumeId,
    resumedAt: at.toISOString(),
    trigger: "operator",
    authorityTransport: "discord",
    eligibilityReasonCode: eligibility.reasonCode,
    analysisRunId: eligibility.analysisRunId,
    previousGeneration: { generation: classified.previousGeneration, deferredInteractionId: classified.deferred.interactionId, deferredAt: classified.deferred.deferredAt ?? null },
    newGeneration: { generation: classified.newGeneration, interactionIds: newMembers.map((member) => member.interactionId).sort() },
  };
  resume.audit = { repoKey: summary.repoKey, channelId: route.channelId, reasonCode: eligibility.reasonCode, details: resumeAuditDetails(summary, resume) };
  commitDeferredResume({ stateRoot, deferred: classified.deferred, resume, now: at });
  onStep("committed");
  return { status: "committed", resume };
}

/**
 * Resume one DEFERRED canonical decision on Discord. Every check runs before anything is written;
 * `dryRun` performs the full validation and writes nothing (no lock, no audit, no delivery).
 */
export async function resumeDeferredDecision({
  stateRoot,
  authority,
  registry,
  decisionId,
  collectEvidence,
  reconcile,
  now = () => new Date(),
  dryRun = false,
  onStep = () => {},
}) {
  if (typeof decisionId !== "string" || !/^hd_[a-f0-9]{40}$/.test(decisionId)) return { result: "blocked", reasonCode: "decision-id-invalid" };
  if (!transportMayConsume(authority, "discord")) return { result: "blocked", decisionId, reasonCode: "discord-not-authoritative" };
  const classified = classifyDeferredDecision(stateRoot, decisionId);
  if (classified.status === "already-resumed") return alreadyResumed(stateRoot, decisionId, classified, { dryRun, now });
  if (classified.status !== "deferred") {
    return { result: "blocked", decisionId, reasonCode: classified.reasonCode, ...(classified.states ? { states: classified.states } : {}) };
  }
  const deferred = classified.deferred;
  if (!RESUMABLE_EVENTS.has(deferred.notificationEventType)) return { result: "blocked", decisionId, reasonCode: "unsupported-decision-type" };
  let route;
  try {
    route = resolveDiscordChannel({ registry, repoKey: deferred.repoKey });
  } catch {
    route = { ok: false, reasonCode: "fleet-route-invalid" };
  }
  if (!route.ok) return { result: "blocked", decisionId, reasonCode: route.reasonCode };
  if (route.repository !== repositoryOf(deferred)) return { result: "blocked", decisionId, reasonCode: "route-repository-mismatch" };
  if (subjectHasOtherPendingDecision(stateRoot, decisionId, deferred)) return { result: "blocked", decisionId, reasonCode: "subject-has-other-pending-decision" };
  let evidence;
  try {
    evidence = await collectEvidence({ interaction: deferred });
  } catch {
    return { result: "blocked", decisionId, reasonCode: "evidence-unavailable" };
  }
  const eligibility = evaluateResumeEligibility({ deferred, evidence, authority });
  if (!eligibility.eligible) return { result: "blocked", decisionId, reasonCode: eligibility.reasonCode };
  const summary = summarize({ decisionId, classified, route, eligibility });
  const resuming = classified.partial.length > 0 ? "complete-resume" : "resume";
  if (dryRun) return { result: `would-${resuming}`, ...summary };

  const at = now();
  const locked = await withDecisionLock(
    stateRoot,
    decisionId,
    () => establishGeneration({ stateRoot, decisionId, expected: classified, summary, eligibility, route, at, onStep }),
    { now },
  );
  if (locked.locked) return { result: "blocked", decisionId, reasonCode: "decision-busy" };
  const established = locked.value;
  if (established.status !== "committed") return { result: "blocked", decisionId, reasonCode: established.reasonCode };
  appendResumeAuditOnce(stateRoot, decisionId, { at: at.toISOString(), ...established.resume.audit });
  onStep("audited");

  let delivery = null;
  try {
    const reconciled = await reconcile({ decisionId });
    delivery = reconciled?.deliveries?.find((entry) => entry.decisionId === decisionId) ?? null;
  } catch {
    delivery = null;
  }
  const delivered = DELIVERED_RESULTS.has(delivery?.result);
  return {
    result: delivered ? "resumed" : "resumed-delivery-pending",
    reasonCode: delivered ? null : delivery?.reasonCode ?? "discord-delivery-failed",
    ...summary,
    resumeId: established.resume.resumeId,
    newGeneration: { ...summary.newGeneration, interactionIds: established.resume.newGeneration.interactionIds },
    delivery: {
      result: delivery?.result ?? null,
      deliveryAttempt: delivery?.deliveryAttempt ?? null,
      messageId: delivery?.messageId ?? null,
      ...deliveryStatus(stateRoot, decisionId),
    },
  };
}

function parseArgs(argv) {
  const out = { runtimeConfigPath: null, decisionId: null, dryRun: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--runtime-config") out.runtimeConfigPath = argv[++index] ?? null;
    else if (arg === "--decision-id") out.decisionId = argv[++index] ?? null;
    else if (arg === "--dry-run") out.dryRun = true;
    else throw new DeferredResumeError("usage");
  }
  if (!out.runtimeConfigPath || !out.decisionId) throw new DeferredResumeError("usage");
  return out;
}

/** Returns the process exit code. Errors print only a fixed reason code (never file contents). */
export async function main(argv = process.argv.slice(2), options = {}) {
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;
  const now = options.now ?? (() => new Date());
  const env = options.env ?? process.env;
  try {
    const args = parseArgs(argv);
    const authority = readHumanDecisionAuthority(args.runtimeConfigPath, options.readConfig ?? readRuntimeConfig);
    if (!authority.ok) throw new DeferredResumeError(authority.reasonCode ?? "human-decision-authority-invalid");
    const stateRoot = authority.runtimeConfig?.stateRoot;
    let registry;
    try {
      registry = await (options.loadFleetRegistry ?? (() => loadRegistry({ registryPath: authority.runtimeConfig?.fleetRegistryPath ?? undefined })))();
    } catch {
      throw new DeferredResumeError("fleet-registry-invalid");
    }
    const output = await resumeDeferredDecision({
      stateRoot,
      authority,
      registry,
      decisionId: args.decisionId,
      dryRun: args.dryRun,
      now,
      collectEvidence: options.collectEvidence ?? (({ interaction }) => collectResumeEvidence({ stateRoot, interaction, env })),
      reconcile: options.reconcile ?? (({ decisionId }) => reconcileDiscordForStateRoot({
        stateRoot,
        authority,
        decisionId,
        env,
        loadFleetRegistry: async () => registry,
        send: options.send,
        now,
      })),
    });
    stdout.write(`${JSON.stringify({ schemaVersion: 1, check: CHECK, dryRun: args.dryRun, ...output })}\n`);
    if (output.result === "blocked") return 2;
    return output.result === "resumed-delivery-pending" ? 1 : 0;
  } catch (error) {
    const reasonCode = error instanceof DeferredResumeError ? error.reasonCode : "internal-error";
    if (reasonCode === "usage") stderr.write(`${USAGE}\n`);
    stdout.write(`${JSON.stringify({ schemaVersion: 1, check: CHECK, result: "ERROR", reasonCode })}\n`);
    return 1;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().then((code) => {
    process.exitCode = code;
  });
}
