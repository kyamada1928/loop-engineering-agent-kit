#!/usr/bin/env node
/**
 * Controlled Discord decision card preview (dry-run; no live Discord send).
 * Usage:
 *   node scripts/human-decision-transport/preview-cli.mjs --fixture default
 */
import { createDecisionEnvelope } from "./contract.mjs";
import { previewDiscordDecision } from "./discord-transport.mjs";

const FIXTURE_REGISTRY = {
  schemaVersion: 1,
  repositories: [
    {
      repoKey: "bookshelf",
      owner: "kyamada1928",
      repo: "BookShelf",
      identity: "kyamada1928/BookShelf",
      local: { path: "/tmp/BookShelf", realPath: "/tmp/BookShelf" },
      defaultBranch: "main",
      state: "ACTIVE",
      discoveredAt: "2026-01-01T00:00:00.000Z",
      activatedAt: "2026-01-01T00:00:00.000Z",
      lastHealthCheckAt: null,
      reasonCode: null,
      discordChannelId: "111111111111111111",
    },
    {
      repoKey: "idea-foundry",
      owner: "kyamada1928",
      repo: "idea-foundry",
      identity: "kyamada1928/idea-foundry",
      local: { path: "/tmp/idea-foundry", realPath: "/tmp/idea-foundry" },
      defaultBranch: "main",
      state: "ACTIVE",
      discoveredAt: "2026-01-01T00:00:00.000Z",
      activatedAt: "2026-01-01T00:00:00.000Z",
      lastHealthCheckAt: null,
      reasonCode: null,
      routing: { discordChannelId: "222222222222222222" },
    },
  ],
};

const TOKENS = {
  APPROVE: "tokApprovePreview01",
  REJECT: "tokRejectPreview01",
  DECLINE: "tokDeclinePreview1",
  DEFER: "tokDeferPreview001",
  MERGE: "tokMergePreview0001",
  ANSWER: "tokAnswerPreview001",
  REANALYZE: "tokReanalyzePrev01",
  STOP: "tokStopPreview00001",
};

function fixtures() {
  const authorityConfig = { authorityTransport: "telegram", discordEnabled: true, telegramEnabled: true };
  const product = createDecisionEnvelope({
    decisionId: "DEC-PREVIEW-PRODUCT-001",
    decisionType: "product-decision",
    repoKey: "bookshelf",
    repository: "kyamada1928/BookShelf",
    title: "Improve BookShelf report review",
    summary: "Operator review workflow for reported shelves",
    question: "Select this product improvement?",
    actions: ["APPROVE", "REJECT", "DEFER"],
    dedupeKey: "preview:product:1",
  });
  const write = createDecisionEnvelope({
    decisionId: "ai_preview_write_001",
    decisionType: "write-approval",
    repoKey: "bookshelf",
    repository: "kyamada1928/BookShelf",
    issueNumber: 55,
    title: "Write approval preview",
    summary: "Analysis complete; approve write if appropriate",
    approvalContextDigest: "0aac13f6-preview-digest",
    analysisId: "0aac13f6-preview-digest",
    actions: ["APPROVE", "DECLINE", "DEFER"],
    question: "Approve implementation write?",
    dedupeKey: "preview:write:55",
  });
  const merge = createDecisionEnvelope({
    decisionId: "mi_preview_merge_001",
    decisionType: "merge-approval",
    repoKey: "idea-foundry",
    repository: "kyamada1928/idea-foundry",
    issueNumber: 42,
    pullRequestNumber: 43,
    title: "Merge approval preview",
    summary: "PR ready after human review",
    expectedHeadSha: "abc123def456",
    actions: ["MERGE", "DEFER"],
    question: "Approve merge of reviewed HEAD?",
    dedupeKey: "preview:merge:43",
  });

  return [
    previewDiscordDecision({
      envelope: product,
      tokens: TOKENS,
      registry: FIXTURE_REGISTRY,
      authorityConfig,
    }),
    previewDiscordDecision({
      envelope: write,
      tokens: TOKENS,
      registry: FIXTURE_REGISTRY,
      authorityConfig,
      issueUrl: "https://github.com/kyamada1928/BookShelf/issues/55",
    }),
    previewDiscordDecision({
      envelope: merge,
      tokens: TOKENS,
      registry: FIXTURE_REGISTRY,
      authorityConfig,
      prUrl: "https://github.com/kyamada1928/idea-foundry/pull/43",
    }),
  ];
}

function main() {
  const previews = fixtures();
  const report = {
    schemaVersion: 1,
    dryRun: true,
    liveDiscordSend: false,
    authorityTransport: "telegram",
    previews,
  };
  console.log(JSON.stringify(report, null, 2));
}

main();
