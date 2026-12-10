import { describe, expect, it } from "vitest";

type Json = Record<string, unknown>;
type Button = { label: string; value?: string; url?: string };
type Card = { message: string; presentation: { blocks: Array<{ buttons: Button[] }> }; components?: { modal: { triggerLabel: string } } };

async function presenter() {
  // @ts-expect-error Runtime helper is intentionally outside TS build.
  return import("../scripts/human-decision-transport/discord-presenter.mjs");
}

async function transport() {
  // @ts-expect-error Runtime helper is intentionally outside TS build.
  return import("../scripts/human-decision-transport/index.mjs");
}

async function completion() {
  // @ts-expect-error Runtime helper is intentionally outside TS build.
  return import("../scripts/human-decision-transport/card-completion.mjs");
}

const TOKENS = { APPROVE: "a".repeat(16), DECLINE: "b".repeat(16), REJECT: "r".repeat(16), DEFER: "c".repeat(16), ANSWER: "d".repeat(16), MERGE: "m".repeat(16), REANALYZE: "e".repeat(16), STOP: "s".repeat(16), ACKNOWLEDGE: "k".repeat(16) };

async function card(input: Json, extra: Json = {}): Promise<Card> {
  const { createDecisionEnvelope, buildDiscordDecisionCard } = await transport();
  return buildDiscordDecisionCard({ envelope: createDecisionEnvelope(input), tokens: TOKENS, ...extra });
}

const WRITE = {
  decisionId: "hd_" + "1".repeat(40),
  decisionType: "write-approval",
  repoKey: "bookshelf",
  repository: "kyamada1928/BookShelf",
  issueNumber: 55,
  actions: ["APPROVE", "DECLINE", "DEFER", "ANSWER"],
  approvalContextDigest: "f".repeat(64),
  title: "Add shelf export",
  summary: "Agent analysis completed\nState: approval needed\nAction: review the Issue and approve write if appropriate",
};

const MERGE = {
  decisionId: "hd_" + "2".repeat(40),
  decisionType: "merge-approval",
  repoKey: "bookshelf",
  repository: "kyamada1928/BookShelf",
  issueNumber: 55,
  pullRequestNumber: 58,
  expectedHeadSha: "b".repeat(40),
  actions: ["MERGE", "DEFER"],
  title: "Add shelf export",
  summary: "Agent PR ready\nVerification: PASS\nQuality Gate: WARN\nHuman review required",
};

const RECOVERY = {
  decisionId: "hd_" + "3".repeat(40),
  decisionType: "recovery",
  repoKey: "bookshelf",
  repository: "kyamada1928/BookShelf",
  issueNumber: 56,
  actions: ["REANALYZE", "STOP"],
  title: "Fix import",
  summary: "Agent implementation stopped\nState: agent:blocked\nReason: no-changes-produced\nPR: none\nCodex finished without commit-ready changes\nChoose recovery action",
};

function labels(rendered: Card): string[] {
  return rendered.presentation.blocks.flatMap((block) => block.buttons.map((button) => button.label));
}

function values(rendered: Card): string[] {
  return rendered.presentation.blocks.flatMap((block) => block.buttons.map((button) => button.value ?? button.url ?? ""));
}

describe("Discord ja-JP Human Decision cards", () => {
  it("Write Approval: Japanese structure, Japanese buttons, canonical identifiers verbatim", async () => {
    const rendered = await card(WRITE, { issueUrl: "https://github.com/kyamada1928/BookShelf/issues/55" });
    expect(rendered.message).toContain("**🛠 実装開始の確認**");
    expect(rendered.message).toContain("Repository: kyamada1928/BookShelf");
    expect(rendered.message).toContain("Issue: #55");
    expect(rendered.message).toContain(`判断ID: \`${WRITE.decisionId}\``);
    expect(rendered.message).toContain("実装内容:\nAdd shelf export");
    expect(rendered.message).toContain("分析結果:\n分析が完了しました。\n状態: 承認待ち（`approval needed`）");
    expect(rendered.message).toContain("この判断のあと:\n承認するとCodexによる実装を開始します。");
    expect(rendered.message).not.toContain("Agent analysis completed");
    expect(rendered.message).not.toContain("原文:");
    expect(labels(rendered)).toEqual(["✅ 実装を承認", "❌ 却下", "⏸ 保留", "GitHub Issue"]);
    expect(rendered.components?.modal.triggerLabel).toBe("💬 補足を送る");
    for (const token of Object.values(TOKENS)) expect(rendered.message).not.toContain(token);
  });

  it("Merge Approval: verification facts keep the canonical value next to the Japanese label", async () => {
    const rendered = await card(MERGE);
    expect(rendered.message).toContain("**🔀 マージの確認**");
    expect(rendered.message).toContain("PR: #58");
    expect(rendered.message).toContain("Verification: ✅ 成功（`PASS`）");
    expect(rendered.message).toContain("Quality Gate: ⚠️ 警告（`WARN`）");
    expect(rendered.message).toContain(`HEAD: \`${"b".repeat(40)}\``);
    expect(rendered.message).toContain("承認するとPRをマージします。");
    expect(labels(rendered)).toEqual(["✅ マージ", "⏸ 保留"]);
  });

  it("Recovery: reason code explained in Japanese and kept verbatim", async () => {
    const rendered = await card(RECOVERY, { presentationContext: { eventType: "blocked", reasonCode: "no-changes-produced" } });
    expect(rendered.message).toContain("**♻️ 復旧の確認**");
    expect(rendered.message).toContain("停止理由:\nCodex がコミット可能な変更を作成しませんでした。（`no-changes-produced`）");
    expect(rendered.message).toContain("状態: `agent:blocked`");
    expect(rendered.message).toContain("🔁 再分析: 失敗した実装承認は再利用せず");
    expect(rendered.message).toContain("⏹ 停止: agent:blocked を維持し、Codex は再起動しません。");
    expect(labels(rendered)).toEqual(["🔁 再分析", "⏹ 停止"]);
  });

  it("Recovery while implementing offers a Japanese STOP card", async () => {
    const rendered = await card({ ...RECOVERY, actions: ["STOP"], summary: null }, { presentationContext: { eventType: "implementing" } });
    expect(rendered.message).toContain("**🛠 実装中（停止できます）**");
    expect(rendered.message).toContain("安全なチェックポイントで実装を停止します。");
  });

  it("Product Decision / Issue Ready envelopes use the Japanese titles and consequences", async () => {
    const product = await card({ decisionId: "DEC-PREVIEW-1", decisionType: "product-decision", repoKey: "bookshelf", repository: "kyamada1928/BookShelf", actions: ["APPROVE", "REJECT", "DEFER"], title: "Improve report review", question: "Select this product improvement?" });
    expect(product.message).toContain("**🎯 プロダクト方針の確認**");
    expect(product.message).toContain("承認するとIssue化の検討へ進みます。");
    expect(product.message).toContain("質問（原文）:\nSelect this product improvement?");
    expect(labels(product)).toEqual(["✅ 承認", "❌ 却下", "⏸ 保留"]);
    const issue = await card({ decisionId: "DEC-ISSUE-1", decisionType: "issue-ready", repoKey: "bookshelf", repository: "kyamada1928/BookShelf", actions: ["APPROVE", "REJECT", "DEFER"], title: "Slice S1" });
    expect(issue.message).toContain("**📋 Issue作成の確認**");
    expect(issue.message).toContain("承認するとGitHub Issueを作成し、実装準備へ進みます。");
    expect(labels(issue)).toEqual(["✅ Issue作成を承認", "❌ 却下", "⏸ 保留"]);
  });

  it("unknown summary lines stay verbatim under 原文 (never paraphrased)", async () => {
    const rendered = await card({ ...WRITE, summary: "Agent analysis completed\nSomething unexpected happened" });
    expect(rendered.message).toContain("原文:\nSomething unexpected happened");
  });

  it("shows the canonical decision type next to the Japanese title", async () => {
    for (const input of [WRITE, MERGE, RECOVERY]) {
      const rendered = await card(input);
      expect(rendered.message).toContain(`判断種別: \`${input.decisionType}\``);
    }
  });

  it("never drops a summary fact the card body does not use (write retry keeps its reasonCode)", async () => {
    const summary =
      "Agent write retry approval needed\nRepository: kyamada1928/BookShelf\nIssue: #55\nPrevious attempt: safely superseded\n" +
      "Reason: no-changes-produced\nEvidence: old claim and dirty worktree preserved\nAction: approve only if a fresh managed worktree retry is appropriate";
    const retry = await card({ ...WRITE, summary });
    expect(retry.message).toContain("理由: Codex がコミット可能な変更を作成しませんでした。（`no-changes-produced`）");
    expect(retry.message).toContain("対応: approve only if a fresh managed worktree retry is appropriate");
    expect(retry.message).toContain("Agent write retry approval needed");
    expect(retry.message).toContain("Previous attempt: safely superseded");
    expect(retry.message).toContain("Evidence: old claim and dirty worktree preserved");
    const merge = await card(MERGE);
    expect(merge.message).toContain("Pull Request の準備ができました。");
    expect(merge.message).toContain("人間のレビューが必要です。");
    const recovery = await card({ ...RECOVERY, summary: `${RECOVERY.summary}\nVerification: FAIL` }, { presentationContext: { eventType: "blocked", reasonCode: "no-changes-produced" } });
    expect(recovery.message).toContain("検証結果: ❌ 失敗（`FAIL`）");
    expect(recovery.message.match(/no-changes-produced/g)).toHaveLength(1);
  });

  it("cutover smoke is clearly test-only in Japanese", async () => {
    const rendered = await card({ decisionId: "hd_" + "4".repeat(40), decisionType: "cutover-smoke", repoKey: "bookshelf", repository: "kyamada1928/BookShelf", actions: ["ACKNOWLEDGE"], title: "CUTOVER SMOKE / TEST ONLY" });
    expect(rendered.message).toContain("🧪 カットオーバー確認 / テスト専用");
    expect(labels(rendered)).toEqual(["🧪 確認（テスト専用）"]);
  });

  it("canonical decision binding is unchanged by localization (same wire values as the English fallback)", async () => {
    const { createDecisionEnvelope, buildDiscordDecisionCard } = await transport();
    for (const input of [WRITE, MERGE, RECOVERY]) {
      const envelope = createDecisionEnvelope(input);
      const before = structuredClone(envelope);
      const ja = buildDiscordDecisionCard({ envelope, tokens: TOKENS });
      const en = buildDiscordDecisionCard({ envelope, tokens: TOKENS, locale: "en" });
      expect(envelope).toEqual(before);
      expect(values(ja)).toEqual(values(en));
      expect(ja.decisionId).toBe(en.decisionId);
      expect(ja.decisionType).toBe(input.decisionType);
      expect(en.message).toContain(`Decision: ${input.decisionType}`);
    }
  });

  it("falls back to the canonical English card when Japanese rendering fails", async () => {
    const { buildDiscordDecisionCard } = await transport();
    const envelope = { decisionType: "unknown-type", decisionId: "x".repeat(8), repository: "o/r", repoKey: "r", subject: {}, actions: [], fingerprint: {}, audience: "decision" };
    const rendered = buildDiscordDecisionCard({ envelope, tokens: TOKENS, actions: [] });
    expect(rendered.message).toBe("Repository: o/r\nDecision: unknown-type\nDecision ID: xxxxxxxx\n\nHuman decision required.");
    const { renderDecisionCard } = await presenter();
    const fallbacks: unknown[] = [];
    expect(renderDecisionCard({ envelope: null, fallback: () => "english", onFallback: (error: unknown) => fallbacks.push(error) })).toBe("english");
    expect(fallbacks).toHaveLength(1);
  });
});

describe("Discord ja-JP buttons", () => {
  it("uses the unified Japanese labels and never changes the canonical action", async () => {
    const { actionLabel, ACTION_LABELS_JA } = await presenter();
    expect(actionLabel("APPROVE")).toBe("✅ 承認");
    expect(actionLabel("REJECT")).toBe("❌ 却下");
    expect(actionLabel("DECLINE")).toBe("❌ 却下");
    expect(actionLabel("DEFER")).toBe("⏸ 保留");
    expect(actionLabel("MERGE")).toBe("✅ マージ");
    expect(actionLabel("ANSWER")).toBe("💬 補足を送る");
    expect(actionLabel("PUBLISH")).toBe("📣 投稿を承認");
    expect(actionLabel("RECOVER")).toBe("♻️ 復旧を承認");
    expect(actionLabel("CANCEL")).toBe("🚫 キャンセル");
    expect(actionLabel("ACKNOWLEDGE")).toBe("✅ 確認");
    expect(actionLabel("APPROVE", { decisionType: "write-approval" })).toBe("✅ 実装を承認");
    expect(Object.isFrozen(ACTION_LABELS_JA)).toBe(true);
    expect(() => actionLabel("UNKNOWN")).toThrow();
  });
});

describe("Discord ja-JP decision results", () => {
  it("maps canonical result keys to Japanese labels", async () => {
    const { decisionResultLabel } = await presenter();
    expect(decisionResultLabel("APPROVED")).toBe("✅ 承認済み");
    expect(decisionResultLabel("REJECTED")).toBe("❌ 却下済み");
    expect(decisionResultLabel("DEFERRED")).toBe("⏸ 保留中");
    expect(decisionResultLabel("MERGED")).toBe("✅ マージ済み");
    expect(decisionResultLabel("ISSUE_READY")).toBe("✅ Issue作成承認済み");
    expect(decisionResultLabel("PUBLISHED")).toBe("✅ 投稿済み");
    expect(decisionResultLabel("RECOVERY_APPROVED")).toBe("✅ 復旧承認済み");
    expect(decisionResultLabel("ALREADY_PROCESSED")).toBe("✔️ 処理済み");
    expect(decisionResultLabel("CANCELLED")).toBe("🚫 キャンセル済み");
    expect(decisionResultLabel("INVALIDATED")).toBe("⚠️ 無効化済み");
  });

  it("result cards show JST and keep the English status for logs", async () => {
    const { discordCardCompletion } = await completion();
    const now = () => new Date("2026-10-02T14:30:00.000Z");
    const merged = discordCardCompletion({ result: { handled: true, consumed: true, result: "merged", subject: { repository: "o/r", issueNumber: 1, pullRequestNumber: 2 } }, context: {}, now });
    expect(merged).toEqual({ status: "✅ MERGED", text: "**✅ マージ済み**\no/r · Issue #1 · PR #2\nDiscord で記録 · 2026-10-02 23:30 JST" });
    const ready = discordCardCompletion({ result: { handled: true, consumed: true, result: "idea-foundry-decision-written" }, context: { interaction: { data: "pv1:issue:ready:run-1" } }, now });
    expect(ready?.status).toBe("✅ ISSUE READY");
    expect(ready?.text).toContain("**✅ Issue作成承認済み**");
    const already = discordCardCompletion({ result: { handled: true, result: "already-consumed", consumed: false }, context: {}, now });
    expect(already?.text).toContain("**✔️ 処理済み**");
    const english = discordCardCompletion({ result: { handled: true, consumed: true, result: "approved" }, context: {}, now, locale: "en" });
    expect(english?.text).toBe("**✅ APPROVED**\nDiscord Human Authority · 2026-10-02 14:30 UTC");
  });
});

describe("Discord ja-JP interaction ACK", () => {
  const ack = async (result: Json, context: Json | null = null) => (await presenter()).renderInteractionAck({ result, context });

  it("acknowledges consumed results in Japanese", async () => {
    expect(await ack({ result: "approved" })).toBe("✅ 承認しました。実装開始要求を受け付けました。");
    expect(await ack({ result: "declined" })).toBe("❌ 却下しました。実装は開始しません。");
    expect(await ack({ result: "deferred" })).toBe("⏸ 保留しました。自動では再開されません。");
    expect(await ack({ result: "merged" })).toBe("✅ マージしました。");
    expect(await ack({ result: "answer-written" })).toBe("💬 補足を送信しました。Issue に記録しました。");
    expect(await ack({ result: "already-consumed" })).toBe("✔️ この判断はすでに処理されています。");
    expect(await ack({ result: "idea-foundry-decision-written" }, { interaction: { data: "pv1:issue:ready:run-1" } })).toBe("✅ Issue作成を承認しました。");
    expect(await ack({ result: "idea-foundry-decision-written" }, { interaction: { namespace: "m8", payload: "v1:defer:DEC-X-1" } })).toBe("⏸ 保留しました。");
  });

  it("explains rejections in Japanese and keeps the canonical reason code", async () => {
    expect(await ack({ result: "not-authoritative", reasonCode: "shadow-or-wrong-authority" })).toBe(
      "🚫 この操作経路には判断権限がありません（SHADOW / NOT_AUTHORITATIVE）。\n判断は記録されていません。\n理由コード: `shadow-or-wrong-authority`",
    );
    expect(await ack({ result: "rejected", reasonCode: "sender-not-allowed" })).toBe("⚠️ この判断を操作する権限がありません。\n判断は記録されていません。\n理由コード: `sender-not-allowed`");
    expect(await ack({ result: "rejected", reasonCode: "wrong-channel" })).toContain("このチャンネルからは操作できません。");
    expect(await ack({ result: "rejected", reasonCode: "expired" })).toContain("このカードの操作期限が切れています。");
    expect(await ack({ result: "rejected", reasonCode: "stale-delivery" })).toContain("このカードは古いため操作できません。最新のカードを使用してください。");
    expect(await ack({ result: "rejected", reasonCode: "merge-approval-invalidated" })).toContain("この判断は無効化されています。");
    expect(await ack({ result: "rejected", reasonCode: "brand-new-code" })).toBe("⚠️ 操作を受け付けられませんでした。\n判断は記録されていません。\n理由コード: `brand-new-code`");
  });

  it("has a Japanese ACK for every consumed kit result", async () => {
    const consumedResults = ["answer-written", "approved", "declined", "deferred", "merge-attempting", "merged", "merge-blocked", "reanalyzed", "blocked-stopped", "stop-requested", "smoke-acknowledged"];
    for (const result of consumedResults) {
      const text = await ack({ result, consumed: true, mutated: true, ack: "ENGLISH" });
      expect(text, result).not.toBe("ENGLISH");
      expect(text, result).not.toContain("判断は記録されていません");
    }
  });

  it("merge-blocked names the actual cause and keeps the reason code", async () => {
    expect(await ack({ result: "merge-blocked", reasonCode: "merge-conflict", consumed: true })).toBe(
      "⚠️ マージ承認を記録しました。コンフリクトのためマージは停止しており、修復を進めています。\n理由コード: `merge-conflict`",
    );
    const checks = await ack({ result: "merge-blocked", reasonCode: "required-checks-not-passing", consumed: true });
    expect(checks).toBe("⚠️ マージ承認を記録しましたが、マージは停止しています。\n必須チェックが通過していません。\n理由コード: `required-checks-not-passing`");
    expect(checks).not.toContain("コンフリクト");
    const { discordCardCompletion } = await completion();
    const now = () => new Date("2026-10-02T14:30:00.000Z");
    const subject = { repository: "o/r", pullRequestNumber: 2 };
    const conflict = discordCardCompletion({ result: { handled: true, consumed: true, result: "merge-blocked", reasonCode: "merge-conflict", subject }, context: {}, now });
    expect(conflict?.text).toBe("**⚠️ マージ停止中 — コンフリクトを修復しています**\no/r · PR #2\n理由コード: `merge-conflict`\nDiscord で記録 · 2026-10-02 23:30 JST");
    const blocked = discordCardCompletion({ result: { handled: true, consumed: true, result: "merge-blocked", reasonCode: "required-checks-not-passing", subject }, context: {}, now });
    expect(blocked?.text).toBe("**⚠️ マージ停止中**\no/r · PR #2\n理由コード: `required-checks-not-passing`\nDiscord で記録 · 2026-10-02 23:30 JST");
    expect(blocked?.status).toBe("⚠️ MERGE BLOCKED — conflict repair in progress");
  });

  it("an unmapped result that changed state falls back to English instead of claiming nothing was recorded", async () => {
    expect(await ack({ result: "future-consumed-result", consumed: true, ack: "Accepted" })).toBe("Accepted");
    expect(await ack({ result: "future-result", mutated: true, ack: "Accepted" })).toBe("Accepted");
  });

  it("canonical rejections that closed the decision are still explained in Japanese", async () => {
    expect(await ack({ result: "rejected", reasonCode: "expired", mutated: true, consumed: false, ack: "ENGLISH" })).toBe(
      "⚠️ このカードの操作期限が切れています。\n判断は記録されていません。\n理由コード: `expired`",
    );
    expect(await ack({ result: "rejected", reasonCode: "head-sha-changed", mutated: true, ack: "ENGLISH" })).not.toBe("ENGLISH");
  });

  it("falls back to the canonical English ACK and never mutates the result", async () => {
    const { renderInteractionAck } = await presenter();
    const result = { handled: true, result: "idea-foundry-decision-written", reasonCode: "m8-decision-written", ack: "Recorded", consumed: true };
    const before = structuredClone(result);
    expect(renderInteractionAck({ result, context: { interaction: { data: "m8:v1:unknownaction:DEC-1" } } })).toBe("Recorded");
    expect(result).toEqual(before);
    expect(renderInteractionAck({ result: null, fallback: "Discord interaction rejected; decision not consumed" })).toBe("Discord interaction rejected; decision not consumed");
  });
});

describe("Discord ja-JP operational notices", () => {
  it("renders the operational catalog with canonical values verbatim", async () => {
    const { renderOperationalNotice } = await presenter();
    const cases: Array<[string, string]> = [
      ["agent-started", "🤖 Agentを開始しました"],
      ["agent-stopped", "⛔ Agentが停止しました"],
      ["implementation-completed", "✅ 実装が完了しました"],
      ["implementation-blocked", "⚠️ 実装が停止しています"],
      ["verification-passed", "✅ 検証に成功しました"],
      ["verification-failed", "❌ 検証に失敗しました"],
      ["pr-created", "🔀 Pull Requestを作成しました"],
      ["pr-merged", "✅ Pull Requestをマージしました"],
      ["loop-paused", "⏸ 自律Loopを一時停止しました"],
      ["loop-resumed", "▶️ 自律Loopを再開しました"],
    ];
    for (const [noticeType, title] of cases) {
      expect(renderOperationalNotice({ noticeType, context: { repository: "o/r" } })).toBe(`**${title}**\n\nRepository: o/r`);
    }
    const failed = renderOperationalNotice({
      noticeType: "verification-failed",
      context: { repository: "o/r", pullRequestNumber: 9, cause: "trusted verification command が失敗しました。", nextState: "実装はマージされていません。", reasonCode: "verification-failed", at: "2026-10-02T14:30:00Z" },
    });
    expect(failed).toBe(
      "**❌ 検証に失敗しました**\n\nRepository: o/r\nPR: #9\n原因: trusted verification command が失敗しました。\n次の状態: 実装はマージされていません。\n\n詳細: reasonCode = `verification-failed`\n日時: 2026-10-02 23:30 JST",
    );
    const state = renderOperationalNotice({ noticeType: "run-blocked", context: { state: "WAITING_PRODUCT_DECISION", stateLabel: "Product Decision の判断待ち" } });
    expect(state).toContain("状態: Product Decision の判断待ち（`WAITING_PRODUCT_DECISION`）");
  });

  it("supports the HABIT Operations Loop notices through the same presenter", async () => {
    const { renderOperationalNotice, OPERATIONAL_NOTICES_JA } = await presenter();
    expect(renderOperationalNotice({ noticeType: "habit-candidate-discovered", context: { candidateId: "cand-1", state: "DISCOVERED", stateLabel: "観測済み" } })).toBe(
      "**🔎 投稿候補を検出しました**\n\n投稿候補: cand-1\n状態: 観測済み（`DISCOVERED`）",
    );
    for (const key of ["habit-plan-created", "habit-draft-generated", "habit-validation-passed", "habit-validation-blocked", "habit-waiting-human-review", "habit-publishing", "habit-published", "habit-measurement-completed", "habit-learning-recorded", "habit-strategy-decision-required"]) {
      expect(OPERATIONAL_NOTICES_JA[key]).toMatch(/\S/);
    }
  });

  it("unknown notice types fall back to the canonical value", async () => {
    const { renderOperationalNotice } = await presenter();
    expect(renderOperationalNotice({ noticeType: "not-in-catalog", context: { reasonCode: "x-y" } })).toBe("not-in-catalog\nreasonCode=x-y");
  });
});

describe("Discord ja-JP Publish Approval (future HABIT Ops)", () => {
  it("renders the Publish Approval card in Japanese", async () => {
    const { renderPublishApprovalCard, PUBLISH_APPROVAL_ACTIONS, actionLabel } = await presenter();
    const text = renderPublishApprovalCard({
      model: { decisionId: "DEC-PUB-1", account: "@example", candidateId: "cand-1", text: "Post body", product: "Item", media: ["image-1"], validation: "PASS", risks: ["policy"], scheduledAt: "2026-10-02T14:30:00Z" },
    });
    expect(text).toContain("**📣 投稿の確認**");
    expect(text).toContain("投稿内容（原文）:\nPost body");
    expect(text).toContain("投稿予定:\n2026-10-02 23:30 JST");
    expect(text).toContain("承認すると通知を送信します。");
    expect(PUBLISH_APPROVAL_ACTIONS.map((action: string) => actionLabel(action, { decisionType: "publish-approval" }))).toEqual(["✅ 投稿を承認", "❌ 却下", "⏸ 保留", "💬 補足を送る"]);
  });
});

describe("JST formatting", () => {
  it("formats UTC instants as JST without changing the stored value", async () => {
    const { formatJst } = await presenter();
    const stored = "2026-10-02T14:30:00.000Z";
    expect(formatJst(stored)).toBe("2026-10-02 23:30 JST");
    expect(stored).toBe("2026-10-02T14:30:00.000Z");
    expect(formatJst("not-a-date")).toBeNull();
    expect(formatJst(null)).toBeNull();
  });
});
