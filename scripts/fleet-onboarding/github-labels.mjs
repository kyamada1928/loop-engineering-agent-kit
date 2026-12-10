import { execFileSync } from "node:child_process";

export function listGithubLabels(ownerRepo) {
  try {
    return JSON.parse(
      execFileSync("gh", ["api", `repos/${ownerRepo}/labels`, "--paginate"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }),
    ).map((label) => label.name);
  } catch {
    return [];
  }
}

export function createGithubLabel(label, repository) {
  execFileSync(
    "gh",
    [
      "api",
      `repos/${repository.identity}/labels`,
      "-f",
      `name=${label.name}`,
      "-f",
      `color=${label.color}`,
      "-f",
      `description=${label.description}`,
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
}
