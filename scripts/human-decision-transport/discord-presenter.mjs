/**
 * Discord human-facing presentation layer (default locale ja-JP).
 *
 * Canonical Domain Data → Human Message Model → Discord Presenter → text for Discord.
 * Presentation only: canonical values (decision / delivery ids, actions, results, reason codes,
 * enums, lifecycle labels, repositories, SHAs) are never translated or replaced; Japanese labels
 * are added next to them. A rendering failure falls back to the canonical English text and never
 * changes, consumes or blocks a decision.
 */

export const DEFAULT_DISCORD_LOCALE = "ja-JP";
export const ENGLISH_FALLBACK_LOCALE = "en";

const JST_OFFSET_MS = 9 * 60 * 60 * 1000;

/** Locale resolution: ja-JP unless the caller explicitly asks for the canonical English fallback. */
export function resolveDiscordLocale(locale) {
  return locale === ENGLISH_FALLBACK_LOCALE ? ENGLISH_FALLBACK_LOCALE : DEFAULT_DISCORD_LOCALE;
}

/** `2026-10-02 23:30 JST` for a UTC instant; null when the value is not a valid time. */
export function formatJst(value) {
  const date = value instanceof Date ? value : new Date(value);
  if (value === null || value === undefined || Number.isNaN(date.getTime())) return null;
  return `${new Date(date.getTime() + JST_OFFSET_MS).toISOString().slice(0, 16).replace("T", " ")} JST`;
}

/**
 * Render with the Japanese presenter, falling back to the canonical English rendering.
 * Neither renderer may have side effects; a failing fallback propagates (delivery failure).
 */
export function renderWithFallback(renderJapanese, renderEnglish, { onFallback } = {}) {
  try {
    const rendered = renderJapanese();
    if (rendered === null || rendered === undefined || rendered === "") throw new Error("empty Japanese rendering");
    return rendered;
  } catch (error) {
    onFallback?.(error);
    return renderEnglish();
  }
}

// ---------------------------------------------------------------------------------------------
// Buttons

export const ACTION_LABELS_JA = Object.freeze({
  APPROVE: "✅ 承認",
  REJECT: "❌ 却下",
  DECLINE: "❌ 却下",
  DEFER: "⏸ 保留",
  MERGE: "✅ マージ",
  ANSWER: "💬 補足を送る",
  PUBLISH: "📣 投稿を承認",
  RECOVER: "♻️ 復旧を承認",
  CANCEL: "🚫 キャンセル",
  ACKNOWLEDGE: "✅ 確認",
  REANALYZE: "🔁 再分析",
  STOP: "⏹ 停止",
});

const ACTION_LABEL_OVERRIDES_JA = Object.freeze({
  "write-approval": { APPROVE: "✅ 実装を承認" },
  "issue-ready": { APPROVE: "✅ Issue作成を承認" },
  "publish-approval": { APPROVE: "✅ 投稿を承認" },
  recovery: { APPROVE: "✅ 復旧を承認", REJECT: "❌ 中止" },
  "completion-feedback": { APPROVE: "✅ 次へ進む" },
  "cutover-smoke": { ACKNOWLEDGE: "🧪 確認（テスト専用）" },
});

/** Japanese button label for a canonical action; the canonical action value itself never changes. */
export function actionLabel(action, { decisionType = null } = {}) {
  const override = decisionType ? ACTION_LABEL_OVERRIDES_JA[decisionType]?.[action] : undefined;
  const label = override ?? ACTION_LABELS_JA[action];
  if (!label) throw new Error(`No Japanese label for action ${action}`);
  return label;
}

// ---------------------------------------------------------------------------------------------
// Reason codes (shown next to the canonical code, never instead of it)

const REASON_CODE_JA = Object.freeze({
  "sender-not-allowed": "この判断を操作する権限がありません。",
  "user-not-allowed": "この判断を操作する権限がありません。",
  "wrong-guild": "このサーバーからは操作できません。",
  "guild-mismatch": "このサーバーからは操作できません。",
  "wrong-channel": "このチャンネルからは操作できません。",
  "channel-mismatch": "このチャンネルからは操作できません。",
  "discord-channel-shared": "このチャンネルは複数のリポジトリで共有されているため操作できません。",
  "wrong-transport": "この操作経路には判断権限がありません。",
  "shadow-or-wrong-authority": "この操作経路には判断権限がありません。",
  "not-authoritative": "この操作経路には判断権限がありません。",
  "telegram-not-authoritative": "この操作経路には判断権限がありません。",
  "stale-delivery": "このカードは古いため操作できません。最新のカードを使用してください。",
  "notification-superseded": "このカードは古いため操作できません。最新のカードを使用してください。",
  "message-mismatch": "このカードは古いため操作できません。最新のカードを使用してください。",
  "unknown-delivery": "このカードは無効です。最新のカードを使用してください。",
  "delivery-unbound": "このカードの配信記録が見つかりません。最新のカードを使用してください。",
  expired: "このカードの操作期限が切れています。",
  "delivery-expired": "このカードの操作期限が切れています。",
  "merge-approval-invalidated": "この判断は無効化されています。",
  "head-sha-changed": "PRが更新されたため、この判断は無効化されています。新しいマージ確認カードを待ってください。",
  "approval-context-digest-mismatch": "分析内容が変わったため、この判断は無効化されています。",
  "fingerprint-mismatch": "判断の内容が変わったため、このカードは無効です。",
  "decision-identity-mismatch": "判断の識別情報が一致しないため操作できません。",
  "unknown-decision": "対象の判断が見つかりません。",
  "unknown-token": "対象の判断が見つかりません。",
  "action-not-allowed": "この操作はこの判断では使用できません。",
  "invalid-answer": "補足の内容を読み取れませんでした。もう一度送信してください。",
  "decision-busy": "別の操作を処理中です。少し待ってから再度お試しください。",
  "conflicting-decision": "この判断には別の結果がすでに記録されています。",
  "context-mismatch": "このカードはすでに有効ではありません。新しいカードを待ってください。",
  "malformed-callback": "ボタンの内容を読み取れませんでした。新しいカードを待ってください。",
  "not-agent-kit-callback": "このボタンはこの判断では処理できません。",
  "fleet-registry-invalid": "Fleet registry を読み込めないため、操作を受け付けられませんでした。",
  "human-decision-authority-invalid": "判断権限の設定が無効なため、操作を受け付けられませんでした。",
  "authority-config-invalid": "判断権限の設定が無効なため、操作を受け付けられませんでした。",
  "idea-foundry-ingress-unavailable": "idea-foundry の判断受付を利用できませんでした。",
  "idea-foundry-ingress-failed": "idea-foundry が判断を受け付けませんでした。",
  "m8-ingress-missing": "idea-foundry の判断受付を利用できませんでした。",
  "pv1-issue-ingress-missing": "idea-foundry の判断受付を利用できませんでした。",
  "m8-ingress-failed": "idea-foundry が判断を受け付けませんでした。",
  "ingress-failed": "このリクエストはすでに有効ではありません。",
  "pending-missing": "対象の判断待ち情報が見つかりません。",
  "interaction-not-pending": "この判断はすでに処理されています。",
  "issue-not-open": "Issue が Open ではないため処理できません。",
  "pr-not-open": "PR が Open ではないため処理できません。",
  "pr-not-mergeable": "PR がマージ可能な状態ではありません。",
  "required-checks-not-passing": "必須チェックが通過していません。",
  "merge-conflict": "コンフリクトが発生しています。",
  "merge-failed": "マージに失敗しました。",
  "merge-not-confirmed": "マージを確認できませんでした。",
  "quality-gate-failed": "Quality Gate に失敗しました。",
  "verification-failed": "検証に失敗しました。",
  "verification-invalid": "検証結果が無効です。",
  "stale-action": "この復旧リクエストはすでに有効ではありません。",
  "failed-execution-mismatch": "この復旧リクエストはすでに有効ではありません。",
  "recovery-reason-not-allowed": "この復旧リクエストはすでに有効ではありません。",
  "cutover-smoke-discord-only": "このテストカードは Discord からのみ操作できます。",
  "cutover-smoke-cancelled": "このテストはキャンセルされています。",
  "no-changes-produced": "Codex がコミット可能な変更を作成しませんでした。",
  "repository-behind": "対象リポジトリのローカル main が origin より遅れています。",
  "repository-ahead": "対象リポジトリのローカル main に origin へ未反映のコミットがあります。",
  "repository-diverged": "対象リポジトリのローカル main と origin が分岐しています。",
  "repository-dirty": "対象リポジトリに未コミットの変更があります。",
  "default-branch-mismatch": "対象リポジトリがデフォルトブランチ以外をチェックアウトしています。",
  "global-execution-lock-conflict": "別の Agent 実行が進行中のため停止しました。",
});

/** Japanese explanation for a canonical reason code, or null when it has no translation. */
export function reasonCodeLabel(reasonCode) {
  return typeof reasonCode === "string" ? (REASON_CODE_JA[reasonCode] ?? null) : null;
}

function reasonLine(reasonCode) {
  return typeof reasonCode === "string" && reasonCode ? `理由コード: \`${reasonCode}\`` : null;
}

// ---------------------------------------------------------------------------------------------
// Interaction ACK (ephemeral)

const NOT_RECORDED = "判断は記録されていません。";

const KIT_RESULT_ACK_JA = Object.freeze({
  "answer-written": "💬 補足を送信しました。Issue に記録しました。",
  "answer-reconciled": "💬 補足を送信しました。Issue に記録しました。",
  approved: "✅ 承認しました。実装開始要求を受け付けました。",
  declined: "❌ 却下しました。実装は開始しません。",
  deferred: "⏸ 保留しました。自動では再開されません。",
  "merge-attempting": "✅ マージを承認しました。マージを実行しています。",
  merged: "✅ マージしました。",
  "already-merged": "✔️ このPRはすでにマージされています。",
  reanalyzed: "🔁 再分析を受け付けました。新しい実装承認カードを待ってください。",
  "blocked-stopped": "⏹ 停止を記録しました。Codex は再起動しません。",
  "stop-requested": "⏹ 停止要求を受け付けました。安全なチェックポイントで停止します。",
  "smoke-acknowledged": "🧪 テスト専用: 確認のみを記録しました。承認・GitHub変更・Codex実行は行いません。",
});

const ALREADY_PROCESSED_ACK_JA = "✔️ この判断はすでに処理されています。";
const ALREADY_PROCESSED_RESULTS = new Set(["already-consumed", "already-completed", "already-deferred", "already-processed", "already-finalized"]);

const IDEA_FOUNDRY_CALLBACK_RE = /^(m8:v1|pv1:product|pv1:issue):([a-z]+):([A-Za-z0-9_.-]{1,80})(?::.*)?$/;

/** Canonical identity of an idea-foundry callback (`m8:` / `pv1:`), or null. */
export function parseIdeaFoundryCallback(data) {
  const match = IDEA_FOUNDRY_CALLBACK_RE.exec(typeof data === "string" ? data : "");
  if (!match) return null;
  const kind = match[1] === "pv1:issue" ? "issue-ready" : ideaFoundryDecisionKind(match[3]);
  return { namespace: match[1], action: match[2], id: match[3], kind };
}

/** idea-foundry decision ids carry their gate: DEC-OPR-* recovery, DEC-CFB-* completion feedback. */
function ideaFoundryDecisionKind(decisionId) {
  if (decisionId.startsWith("DEC-OPR-")) return "recovery";
  if (decisionId.startsWith("DEC-CFB-")) return "completion-feedback";
  return "product-decision";
}

const IDEA_FOUNDRY_ACK_JA = Object.freeze({
  "issue-ready": {
    ready: "✅ Issue作成を承認しました。",
    reject: "❌ 却下しました。Issue は作成しません。",
    duplicate: "♻️ 重複として記録しました。Issue は作成しません。",
    defer: "⏸ 保留しました。自動では再開されません。",
  },
  recovery: {
    approve: "♻️ 復旧を承認しました。復旧の再照合を1回実行します。",
    reject: "⏹ 中止しました。Loop は停止したままです。",
  },
  "completion-feedback": {
    approve: "✅ 承認しました。次の改善候補へ進みます。",
    reject: "❌ 却下しました。Issue は作成しません。",
    defer: "⏸ 保留しました。自動では再開されません。",
  },
  "product-decision": {
    approve: "✅ 承認しました。",
    reject: "❌ 却下しました。",
    defer: "⏸ 保留しました。",
  },
});

function rejectionAck(reasonCode, { message } = {}) {
  const explanation = message ?? reasonCodeLabel(reasonCode) ?? "操作を受け付けられませんでした。";
  return [`⚠️ ${explanation}`, NOT_RECORDED, reasonLine(reasonCode)].filter(Boolean).join("\n");
}

/** Callback data of an OpenClaw Discord interactive context (`ak:` / `m8:` / `pv1:`), or null. */
export function discordContextCallbackData(context) {
  const interaction = context?.interaction ?? {};
  for (const value of [interaction.data, context?.callback?.data]) {
    if (typeof value === "string" && value) return value;
  }
  const namespace = [interaction.namespace, context?.callback?.namespace].find((value) => typeof value === "string" && value);
  if (!namespace) return null;
  const payload = [interaction.payload, context?.callback?.payload].find((value) => typeof value === "string" && value);
  return `${namespace}:${payload ?? ""}`;
}

function mergeBlockedAck(reasonCode) {
  if (reasonCode === "merge-conflict") {
    return ["⚠️ マージ承認を記録しました。コンフリクトのためマージは停止しており、修復を進めています。", reasonLine(reasonCode)].join("\n");
  }
  return ["⚠️ マージ承認を記録しましたが、マージは停止しています。", reasonCodeLabel(reasonCode), reasonLine(reasonCode)].filter(Boolean).join("\n");
}

function renderInteractionAckJa({ result, callbackData }) {
  if (!result || typeof result !== "object") throw new Error("interaction result is required");
  if (result.result === "not-authoritative") {
    return [`🚫 この操作経路には判断権限がありません（SHADOW / NOT_AUTHORITATIVE）。`, NOT_RECORDED, reasonLine(result.reasonCode)].filter(Boolean).join("\n");
  }
  if (result.result === "idea-foundry-decision-written") {
    const parsed = parseIdeaFoundryCallback(callbackData);
    const ack = parsed ? IDEA_FOUNDRY_ACK_JA[parsed.kind]?.[parsed.action] : null;
    if (!ack) throw new Error("unknown idea-foundry action");
    return ack;
  }
  if (ALREADY_PROCESSED_RESULTS.has(result.result)) return ALREADY_PROCESSED_ACK_JA;
  if (result.result === "merge-blocked") return mergeBlockedAck(result.reasonCode ?? null);
  if (Object.hasOwn(KIT_RESULT_ACK_JA, result.result)) return KIT_RESULT_ACK_JA[result.result];
  // An unmapped result that changed state must not be described as "not recorded".
  if (result.result !== "rejected" && (result.consumed === true || result.mutated === true)) throw new Error(`No Japanese ACK for ${result.result}`);
  return rejectionAck(result.reasonCode ?? result.result ?? null);
}

/**
 * Ephemeral ACK text for a Discord interaction result. The canonical `result.ack` (English) is the
 * safe fallback; the result object itself is never modified.
 */
export function renderInteractionAck({ locale = DEFAULT_DISCORD_LOCALE, result, context = null, callbackData = null, fallback } = {}) {
  const english = () => fallback ?? result?.ack ?? "Discord interaction rejected; decision not consumed";
  if (resolveDiscordLocale(locale) === ENGLISH_FALLBACK_LOCALE) return english();
  return renderWithFallback(() => renderInteractionAckJa({ result, callbackData: callbackData ?? discordContextCallbackData(context) }), english);
}

// ---------------------------------------------------------------------------------------------
// Decision results (card completion)

export const DECISION_RESULT_JA = Object.freeze({
  APPROVED: "✅ 承認済み",
  REJECTED: "❌ 却下済み",
  DECLINED: "❌ 却下済み",
  DEFERRED: "⏸ 保留中",
  MERGED: "✅ マージ済み",
  MERGE_ATTEMPTING: "✅ マージ承認済み — マージ中",
  MERGE_BLOCKED: "⚠️ マージ停止中",
  MERGE_BLOCKED_CONFLICT: "⚠️ マージ停止中 — コンフリクトを修復しています",
  ISSUE_READY: "✅ Issue作成承認済み",
  DUPLICATE: "♻️ 重複として記録済み",
  PUBLISHED: "✅ 投稿済み",
  RECOVERY_APPROVED: "✅ 復旧承認済み",
  RECOVERY_STOPPED: "⏹ 中止済み（停止を維持）",
  REANALYZE_REQUESTED: "🔁 再分析を受付済み",
  STOPPED: "⏹ 停止済み",
  STOP_REQUESTED: "⏹ 停止要求を受付済み",
  NEXT_APPROVED: "✅ 次へ進むことを承認済み",
  ALREADY_PROCESSED: "✔️ 処理済み",
  CANCELLED: "🚫 キャンセル済み",
  INVALIDATED: "⚠️ 無効化済み",
  EXPIRED: "⌛ 期限切れ",
  RECORDED: "✅ 記録済み",
  SMOKE_ACKNOWLEDGED: "🧪 確認済み（テスト専用）",
});

/** Japanese label for a canonical decision result key; throws for unknown keys (caller falls back). */
export function decisionResultLabel(resultKey) {
  const label = DECISION_RESULT_JA[resultKey];
  if (!label) throw new Error(`No Japanese label for decision result ${resultKey}`);
  return label;
}

/** Result-card body: status, subject identity and the JST record time. */
export function renderDecisionResultText({ resultKey, identity = null, recordedAt, reasonCode = null }) {
  const recorded = formatJst(recordedAt);
  if (!recorded) throw new Error("recordedAt is invalid");
  const lines = [`**${decisionResultLabel(resultKey)}**`];
  if (identity) lines.push(identity);
  if (reasonCode) lines.push(reasonLine(reasonCode));
  lines.push(`Discord で記録 · ${recorded}`);
  return lines.join("\n");
}

// ---------------------------------------------------------------------------------------------
// Decision cards

const DECISION_TITLES_JA = Object.freeze({
  "product-decision": "🎯 プロダクト方針の確認",
  "issue-ready": "📋 Issue作成の確認",
  "write-approval": "🛠 実装開始の確認",
  "merge-approval": "🔀 マージの確認",
  recovery: "♻️ 復旧の確認",
  "completion-feedback": "🔄 次の改善候補の確認",
  "publish-approval": "📣 投稿の確認",
  "cutover-smoke": "🧪 カットオーバー確認（テスト専用）",
  notification: "🔔 お知らせ",
});

const DECISION_CONSEQUENCE_JA = Object.freeze({
  "product-decision": "承認するとIssue化の検討へ進みます。却下・保留ではIssueは作成されません。",
  "issue-ready": "承認するとGitHub Issueを作成し、実装準備へ進みます。",
  "write-approval": "承認するとCodexによる実装を開始します。却下すると実装は開始しません。保留すると自動では再開されません。",
  "merge-approval": "承認するとPRをマージします。保留するとマージせず、自動では再開されません。",
  "completion-feedback": "承認すると次の改善候補としてIssue化の検討へ進みます。",
  "publish-approval": "承認すると通知を送信します。",
  "cutover-smoke": "確認を押しても記録されるのは確認のみです。承認・GitHub変更・Codex実行は行いません。",
});

const RECOVERY_CONSEQUENCE_JA = Object.freeze({
  REANALYZE: "🔁 再分析: 失敗した実装承認は再利用せず、再分析のあと新しい実装承認カードが届きます。",
  STOP: "⏹ 停止: agent:blocked を維持し、Codex は再起動しません。",
});

const RUNNING_CONSEQUENCE_JA = "⏹ 停止: 安全なチェックポイントで実装を停止します。";

export const CUTOVER_SMOKE_BANNER_JA = "🧪 カットオーバー確認 / テスト専用 — 確認を押しても記録されるのは確認のみです（承認なし・GitHub変更なし・Codex実行なし）";
export const SHADOW_BANNER_JA = "⚠️ SHADOW / NON-AUTHORITATIVE — Discord への配信のみです。判断権限は Telegram にあります。";

const SUMMARY_SENTENCES_JA = Object.freeze({
  "Agent analysis completed": "分析が完了しました。",
  "Agent PR ready": "Pull Request の準備ができました。",
  "Human review required": "人間のレビューが必要です。",
  "Agent implementation stopped": "⚠️ 実装が停止しています。",
  "Agent stopped": "⛔ Agent が停止しました。",
  "Codex finished without commit-ready changes": "Codex はコミット可能な変更なしで終了しました。",
  "Choose recovery action": "復旧方法を選んでください。",
  "Controlled Discord Human Authority smoke. ACKNOWLEDGE records only the acknowledgement.":
    "Discord Human Authority の管理されたスモークテストです。確認を押しても記録されるのは確認のみです。",
});

const SUMMARY_VALUES_JA = Object.freeze({
  State: { label: "状態", values: { "approval needed": "承認待ち", blocked: "停止中", failed: "失敗" } },
  Action: { label: "対応", values: { "review the Issue and approve write if appropriate": "Issueを確認し、問題なければ実装を承認してください。" } },
  Verification: { label: "検証結果", values: { PASS: "✅ 成功", FAIL: "❌ 失敗", WARN: "⚠️ 警告" } },
  "Quality Gate": { label: "Quality Gate", values: { PASS: "✅ 成功", FAIL: "❌ 失敗", WARN: "⚠️ 警告" } },
  Reason: { label: "理由", values: {} },
  PR: { label: "PR", values: { none: "なし" } },
});

/**
 * Split a canonical (English, template-generated) summary into Japanese facts. Lines that are not
 * part of the known template are kept verbatim as source text (never guessed / paraphrased).
 */
export function summaryFacts(summary) {
  const facts = [];
  const source = [];
  for (const raw of typeof summary === "string" ? summary.split("\n") : []) {
    const line = raw.trim();
    if (!line) continue;
    if (Object.hasOwn(SUMMARY_SENTENCES_JA, line)) {
      facts.push({ kind: "sentence", text: SUMMARY_SENTENCES_JA[line] });
      continue;
    }
    const match = /^([A-Za-z ]+):\s*(.+)$/.exec(line);
    const spec = match ? SUMMARY_VALUES_JA[match[1]] : null;
    if (spec) {
      const value = match[2].trim();
      const translated = spec.values[value] ?? reasonCodeLabel(value);
      // Untranslated prose stays verbatim; single tokens (codes, states) are shown as code.
      const text = translated ? `${translated}（\`${value}\`）` : /\s/.test(value) ? value : `\`${value}\``;
      facts.push({ kind: "field", key: match[1], label: spec.label, value, text });
      continue;
    }
    source.push(line);
  }
  return { facts, source };
}

function section(lines, title, body) {
  const content = (Array.isArray(body) ? body : [body]).filter((item) => typeof item === "string" && item.length > 0);
  if (content.length === 0) return;
  lines.push("", `${title}:`, ...content);
}

function subjectLines(envelope) {
  const subject = envelope.subject ?? {};
  const lines = [`Repository: ${envelope.repository}`];
  if (Number.isInteger(subject.issueNumber)) lines.push(`Issue: #${subject.issueNumber}`);
  if (Number.isInteger(subject.pullRequestNumber)) lines.push(`PR: #${subject.pullRequestNumber}`);
  lines.push(`判断種別: \`${envelope.decisionType}\``);
  if (envelope.decisionId) lines.push(`判断ID: \`${envelope.decisionId}\``);
  return lines;
}

function identifierLines(envelope) {
  const fp = envelope.fingerprint ?? {};
  const lines = [];
  if (fp.expectedHeadSha) lines.push(`HEAD: \`${fp.expectedHeadSha}\``);
  if (fp.analysisId && fp.analysisId !== fp.approvalContextDigest) lines.push(`分析ID: \`${fp.analysisId}\``);
  if (fp.approvalContextDigest) lines.push(`承認コンテキスト: \`${String(fp.approvalContextDigest).slice(0, 16)}…\``);
  return lines;
}

// Facts read by a card body are marked `shown`; the rest are rendered afterwards so that no
// summary line (e.g. a reasonCode) is ever dropped from the card.
function factText(facts, key) {
  const fact = facts.find((item) => item.kind === "field" && item.key === key);
  if (!fact) return null;
  fact.shown = true;
  return fact.text;
}

function sentenceTexts(facts) {
  return facts
    .filter((fact) => fact.kind === "sentence")
    .map((fact) => {
      fact.shown = true;
      return fact.text;
    });
}

function unshownFactLines(facts) {
  return facts.filter((fact) => !fact.shown).map((fact) => (fact.kind === "sentence" ? fact.text : `${fact.label}: ${fact.text}`));
}

function writeApprovalBody(lines, envelope, facts) {
  section(lines, "実装内容", envelope.subject?.title ?? null);
  section(lines, "分析結果", [...sentenceTexts(facts), factText(facts, "State") && `状態: ${factText(facts, "State")}`, factText(facts, "Action") && `対応: ${factText(facts, "Action")}`].filter(Boolean));
  section(lines, "変更予定・検証方法・リスク", "GitHub Issue の分析結果を確認してください。");
}

function mergeApprovalBody(lines, envelope, facts) {
  section(lines, "実装内容", envelope.subject?.title ?? null);
  section(lines, "検証結果", [factText(facts, "Verification") && `Verification: ${factText(facts, "Verification")}`, factText(facts, "Quality Gate") && `Quality Gate: ${factText(facts, "Quality Gate")}`].filter(Boolean));
  section(lines, "変更概要・リスク", "GitHub PR の差分とレビュー結果を確認してください。");
}

function recoveryBody(lines, envelope, facts, context) {
  const running = context.eventType === "implementing" || context.eventType === "running";
  section(lines, "対象", envelope.subject?.title ?? null);
  if (running) {
    section(lines, "現在の状態", "🛠 実装中です。");
    section(lines, "停止すると行うこと", RUNNING_CONSEQUENCE_JA);
    return;
  }
  const summaryReason = factText(facts, "Reason");
  const reason = context.reasonCode ? `${reasonCodeLabel(context.reasonCode) ?? "停止理由の説明はありません。"}（\`${context.reasonCode}\`）` : summaryReason;
  section(lines, "停止理由", reason);
  section(lines, "現在の状態", [...sentenceTexts(facts).filter((text) => !text.startsWith("復旧方法")), factText(facts, "State") && `状態: ${factText(facts, "State")}`, factText(facts, "PR") && `PR: ${factText(facts, "PR")}`].filter(Boolean));
  section(lines, "復旧すると行うこと", (envelope.actions ?? []).map((action) => RECOVERY_CONSEQUENCE_JA[action]).filter(Boolean));
}

function genericBody(lines, envelope, facts) {
  section(lines, "件名", envelope.subject?.title ?? null);
  section(lines, "内容", unshownFactLines(facts));
  for (const fact of facts) fact.shown = true;
}

function renderDecisionCardJa({ envelope, shadow = false, context = {} }) {
  if (!envelope || typeof envelope !== "object") throw new Error("envelope is required");
  const decisionType = envelope.decisionType;
  const title = DECISION_TITLES_JA[decisionType];
  if (!title) throw new Error(`No Japanese card for ${decisionType}`);
  const lines = [];
  if (shadow) lines.push(SHADOW_BANNER_JA);
  if (decisionType === "cutover-smoke") lines.push(CUTOVER_SMOKE_BANNER_JA);
  const running = decisionType === "recovery" && (context.eventType === "implementing" || context.eventType === "running");
  lines.push(`**${running ? "🛠 実装中（停止できます）" : title}**`, "", ...subjectLines(envelope));
  const { facts, source } = summaryFacts(envelope.subject?.summary);
  if (decisionType === "write-approval") writeApprovalBody(lines, envelope, facts);
  else if (decisionType === "merge-approval") mergeApprovalBody(lines, envelope, facts);
  else if (decisionType === "recovery") recoveryBody(lines, envelope, facts, context);
  else genericBody(lines, envelope, facts);
  section(lines, "その他の情報", unshownFactLines(facts));
  section(lines, "原文", source);
  section(lines, "識別情報", identifierLines(envelope));
  if (envelope.question) section(lines, "質問（原文）", envelope.question);
  section(lines, "この判断のあと", DECISION_CONSEQUENCE_JA[decisionType] ?? null);
  return lines.join("\n");
}

/**
 * Discord decision card text for a canonical envelope.
 * @param {object} options
 * @param {string} [options.locale] default ja-JP
 * @param {object} options.envelope transport-neutral decision envelope (contract.mjs)
 * @param {boolean} [options.shadow]
 * @param {{ eventType?: string, reasonCode?: string }} [options.context] presentation-only facts
 * @param {() => string} options.fallback canonical English rendering
 */
export function renderDecisionCard({ locale = DEFAULT_DISCORD_LOCALE, envelope, shadow = false, context = {}, fallback, onFallback }) {
  if (resolveDiscordLocale(locale) === ENGLISH_FALLBACK_LOCALE) return fallback();
  return renderWithFallback(() => renderDecisionCardJa({ envelope, shadow, context }), fallback, { onFallback });
}

// ---------------------------------------------------------------------------------------------
// Operational notices (kit lifecycle + HABIT Operations Loop). Catalog for Discord human-facing
// notifications: new Discord notices must be added here instead of hard-coding text at the producer.

export const OPERATIONAL_NOTICES_JA = Object.freeze({
  "agent-started": "🤖 Agentを開始しました",
  "agent-stopped": "⛔ Agentが停止しました",
  "implementation-started": "🛠 実装を開始しました",
  "implementation-completed": "✅ 実装が完了しました",
  "implementation-blocked": "⚠️ 実装が停止しています",
  "verification-passed": "✅ 検証に成功しました",
  "verification-failed": "❌ 検証に失敗しました",
  "pr-created": "🔀 Pull Requestを作成しました",
  "pr-merged": "✅ Pull Requestをマージしました",
  "recovery-required": "♻️ 復旧が必要です",
  "run-completed": "✅ Runが完了しました",
  "run-blocked": "⚠️ Runが停止しています",
  "loop-paused": "⏸ 自律Loopを一時停止しました",
  "loop-resumed": "▶️ 自律Loopを再開しました",
  "decision-redelivered": "🔁 判断カードを再送しました",
  "card-expired": "⌛ 判断カードの有効期限が切れました",
  "human-attention-required": "🔔 人間の判断が必要です",
  // HABIT Operations Loop (example-habit-tracker)
  "habit-candidate-discovered": "🔎 投稿候補を検出しました",
  "habit-plan-created": "📝 投稿計画を作成しました",
  "habit-draft-generated": "✍️ 投稿案を生成しました",
  "habit-validation-passed": "✅ 投稿案の検証に成功しました",
  "habit-validation-blocked": "⚠️ 投稿案が検証で停止しました",
  "habit-waiting-human-review": "👤 投稿の確認待ちです",
  "habit-publishing": "📤 投稿しています",
  "habit-published": "✅ 投稿しました",
  "habit-measurement-completed": "📊 計測が完了しました",
  "habit-learning-recorded": "🧠 学習結果を記録しました",
  "habit-strategy-decision-required": "🎯 運用戦略の判断が必要です",
});

const NOTICE_FIELDS_JA = Object.freeze([
  ["product", "プロダクト"],
  ["repository", "Repository"],
  ["account", "アカウント"],
  ["issueNumber", "Issue"],
  ["pullRequestNumber", "PR"],
  ["runId", "Run"],
  ["candidateId", "投稿候補"],
  ["state", "状態"],
  ["cause", "原因"],
  ["nextState", "次の状態"],
  ["nextAction", "次にすること"],
  ["detail", "詳細"],
]);

function noticeFieldValue(key, value, context) {
  if (key === "issueNumber" || key === "pullRequestNumber") return Number.isInteger(value) ? `#${value}` : null;
  if (key === "state") {
    if (typeof value !== "string" || !value) return null;
    return context.stateLabel ? `${context.stateLabel}（\`${value}\`）` : `\`${value}\``;
  }
  return typeof value === "string" && value ? value : null;
}

function renderOperationalNoticeJa({ noticeType, context = {} }) {
  const title = OPERATIONAL_NOTICES_JA[noticeType];
  if (!title) throw new Error(`No Japanese notice for ${noticeType}`);
  const lines = [`**${title}**`];
  const fields = [];
  for (const [key, label] of NOTICE_FIELDS_JA) {
    const value = noticeFieldValue(key, context[key], context);
    if (value) fields.push(`${label}: ${value}`);
  }
  if (fields.length > 0) lines.push("", ...fields);
  if (context.reasonCode) {
    const explanation = reasonCodeLabel(context.reasonCode);
    lines.push("", ...(explanation && !context.cause ? [`原因: ${explanation}`] : []), `詳細: reasonCode = \`${context.reasonCode}\``);
  }
  const at = formatJst(context.at);
  if (at) lines.push(`日時: ${at}`);
  return lines.join("\n");
}

/** Human-facing operational / HABIT Ops notice text; canonical values stay visible verbatim. */
export function renderOperationalNotice({ locale = DEFAULT_DISCORD_LOCALE, noticeType, context = {}, fallback }) {
  const english = fallback ?? (() => [noticeType, context.reasonCode ? `reasonCode=${context.reasonCode}` : null].filter(Boolean).join("\n"));
  if (resolveDiscordLocale(locale) === ENGLISH_FALLBACK_LOCALE) return english();
  return renderWithFallback(() => renderOperationalNoticeJa({ noticeType, context }), english);
}

// ---------------------------------------------------------------------------------------------
// Future HABIT Ops Publish Approval card (no runtime producer yet).

const PUBLISH_FIELDS_JA = Object.freeze([
  ["account", "アカウント"],
  ["candidateId", "投稿候補"],
  ["text", "投稿内容（原文）"],
  ["product", "対象商品"],
  ["media", "使用メディア"],
  ["validation", "検証結果"],
  ["risks", "リスク"],
  ["scheduledAt", "投稿予定"],
]);

function renderPublishApprovalJa(model) {
  const lines = [`**${DECISION_TITLES_JA["publish-approval"]}**`];
  for (const [key, label] of PUBLISH_FIELDS_JA) {
    let value = model[key];
    if (key === "scheduledAt") value = formatJst(value);
    if (Array.isArray(value)) value = value.filter((item) => typeof item === "string" && item).map((item) => `- ${item}`).join("\n");
    if (typeof value === "string" && value) lines.push("", `${label}:`, value);
  }
  if (model.decisionId) lines.push("", `判断ID: \`${model.decisionId}\``);
  lines.push("", "この判断のあと:", DECISION_CONSEQUENCE_JA["publish-approval"]);
  return lines.join("\n");
}

/** Publish Approval card text for the HABIT Operations Loop (presentation contract for future use). */
export function renderPublishApprovalCard({ locale = DEFAULT_DISCORD_LOCALE, model, fallback }) {
  const english = fallback ?? (() => `Publish Approval\nDecision: ${model?.decisionId ?? "unknown"}`);
  if (resolveDiscordLocale(locale) === ENGLISH_FALLBACK_LOCALE) return english();
  return renderWithFallback(() => renderPublishApprovalJa(model ?? {}), english);
}

export const PUBLISH_APPROVAL_ACTIONS = Object.freeze(["APPROVE", "REJECT", "DEFER", "ANSWER"]);
