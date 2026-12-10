import { execText } from "./process.mjs";
import { ISSUE_BODY_LIMIT } from "./constants.mjs";

export function sanitizeText(value) {
  return value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "");
}

export function getIssue(githubRepo, issueNumber) {
  let parsed;
  try {
    parsed = JSON.parse(execText("gh", ["issue", "view", String(issueNumber), "--repo", githubRepo, "--json", "number,title,body,url,state"], { cwd: process.cwd() }));
  } catch {
    throw new Error(`Issue ${issueNumber} was not found`);
  }
  if (parsed.state !== "OPEN") throw new Error(`Issue ${issueNumber} is not OPEN`);
  if (parsed.number !== issueNumber || !parsed.title || !parsed.url) throw new Error("Issue title and URL are required");
  return {
    number: parsed.number,
    title: sanitizeText(String(parsed.title)),
    body: sanitizeText(String(parsed.body ?? "")).slice(0, ISSUE_BODY_LIMIT),
    url: String(parsed.url),
    state: parsed.state,
  };
}

export function buildIssuePrompt(githubRepo, issue) {
  return [
    "You are Codex running in read-only analysis mode.",
    `Target GitHub repository: ${githubRepo}`,
    `Issue number: ${issue.number}`,
    `Issue title: ${issue.title}`,
    `Issue URL: ${issue.url}`,
    "",
    "Read AGENTS.md first. Read .agent-kit.yml first. Follow both before any analysis.",
    "",
    "Hard restrictions:",
    "- Do not change files.",
    "- Do not create files.",
    "- Do not create branches.",
    "- Do not commit.",
    "- Do not push.",
    "- Do not create Pull Requests.",
    "- Do not run build, test, or doctor commands.",
    "- Do not push directly to main.",
    "- Do not force push.",
    "- Do not merge automatically.",
    "- Do not change protectedPaths.",
    "- Stop if approvalRequiredPaths would be needed.",
    "- Do not display secrets.",
    "",
    "Analyze only the necessary changes, impact scope, and risks. Return exactly one decision label: GO / CONDITIONAL GO / NO-GO.",
    "",
    "Issue body:",
    issue.body,
  ].join("\n");
}
