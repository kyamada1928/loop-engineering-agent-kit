import { execFileSync } from "node:child_process";

const MARKER_PREFIX = "agent-kit-human-response";

export function responseMarker(responseId) {
  if (typeof responseId !== "string" || !/^hr_[a-f0-9]{64}$|^rid-\d+$/.test(responseId)) {
    throw new Error("Response id is invalid");
  }
  return `<!-- ${MARKER_PREFIX}:${responseId} -->`;
}

function quoteMarkdown(text) {
  return text
    .split(/\r?\n/u)
    .map((line) => `> ${line}`)
    .join("\n");
}

export function buildGitHubCommentBody({ responseId, text }) {
  return `${responseMarker(responseId)}\n\nHuman response via Telegram\n\n${quoteMarkdown(text)}\n`;
}

export function hasResponseMarker(comments, responseId) {
  const marker = responseMarker(responseId);
  return comments.some((comment) => typeof comment?.body === "string" && comment.body.includes(marker));
}

export function defaultGitHubClient({ githubRepo, env = process.env }) {
  return {
    listComments: async ({ issueNumber }) => {
      const raw = execFileSync("gh", ["api", `repos/${githubRepo}/issues/${issueNumber}/comments?per_page=100`, "--paginate"], {
        env,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        shell: false,
      });
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) throw new Error("GitHub comments response must be an array");
      return parsed.map((comment) => ({ id: comment.id, body: comment.body }));
    },
    createComment: async ({ issueNumber, body }) => {
      const raw = execFileSync("gh", ["api", `repos/${githubRepo}/issues/${issueNumber}/comments`, "-f", `body=${body}`], {
        env,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        shell: false,
      });
      return JSON.parse(raw);
    },
  };
}
