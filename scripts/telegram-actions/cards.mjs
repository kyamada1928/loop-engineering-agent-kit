function tokenValue(tokens, action) {
  const token = typeof tokens === "string" ? tokens : tokens?.[action];
  if (typeof token !== "string" || !/^[A-Za-z0-9_-]{6,160}$/.test(token)) throw new Error("Invalid Telegram action card token");
  return `ak:${token}`;
}

export function buildTelegramActionCard({ event, token, tokens, issueUrl, prUrl }) {
  if (!event) throw new Error("Invalid Telegram action card input");
  let buttons = [];
  if (event.eventType === "approval-needed") {
    buttons = [
      { label: "承認して実行", value: tokenValue(tokens ?? token, "approve"), style: "success" },
      { label: "今回は見送る", value: tokenValue(tokens ?? token, "decline"), style: "secondary" },
      { label: "⏸ 保留", value: tokenValue(tokens ?? token, "defer"), style: "secondary" },
      { label: "補足を送る", value: tokenValue(tokens ?? token, "answer"), style: "primary" },
      { label: "GitHubで確認", url: issueUrl },
    ];
  } else if (event.eventType === "pr-open" && prUrl) {
    buttons = [
      { label: "PRを確認", url: prUrl },
      { label: "レビュー済み・マージ", value: tokenValue(tokens ?? token, "merge"), style: "success" },
      { label: "⏸ 保留", value: tokenValue(tokens ?? token, "defer"), style: "secondary" },
    ];
  } else if (["implementing", "running"].includes(event.eventType)) {
    buttons = [{ label: "停止要求", value: tokenValue(tokens ?? token, "stop"), style: "danger" }, { label: "GitHubで確認", url: issueUrl }];
  } else if (["blocked", "failed"].includes(event.eventType) && event.humanRecovery === true) {
    buttons = [
      { label: "再分析", value: tokenValue(tokens ?? token, "reanalyze"), style: "primary" },
      { label: "停止", value: tokenValue(tokens ?? token, "stop"), style: "danger" },
      { label: "GitHubで確認", url: issueUrl },
    ];
  } else if (["blocked", "failed"].includes(event.eventType)) {
    buttons = [{ label: "GitHubで確認", url: issueUrl }];
  }
  return { blocks: buttons.length > 0 ? [{ type: "buttons", buttons }] : [] };
}
