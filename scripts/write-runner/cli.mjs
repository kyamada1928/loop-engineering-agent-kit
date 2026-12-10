import { validateRepoKey } from "../openclaw/repo-map.mjs";

/**
 * Parse write runner argv.
 *
 * Only `--repo-key`, `--issue`, and `--dry-run` exist. There is deliberately no
 * option for prompt, model, sandbox, approval policy, branch, commit message, or
 * shell command: those are fixed by the runner.
 *
 * `--dry-run` performs read-only preflight only: no kill switch requirement, no
 * lock, no claim, no worktree, no Codex, no Issue mutation.
 * @param {string[]} argv
 * @returns {{ repoKey: string, issueNumber: number, dryRun: boolean }}
 */
export function parseWriteRunnerArgs(argv) {
  if (!Array.isArray(argv)) throw new Error("Arguments must be an array");
  /** @type {{ repoKey?: string, issue?: string, dryRun: boolean }} */
  const options = { dryRun: false };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (typeof token !== "string" || !token.startsWith("--")) {
      throw new Error(`Unexpected positional argument: ${String(token)}`);
    }
    if (token === "--dry-run") {
      if (options.dryRun) throw new Error("Duplicate option: --dry-run");
      options.dryRun = true;
      continue;
    }
    if (token !== "--repo-key" && token !== "--issue") {
      throw new Error(`Unsupported option: ${token}`);
    }
    const name = token === "--repo-key" ? "repoKey" : "issue";
    if (Object.hasOwn(options, name)) throw new Error(`Duplicate option: ${token}`);
    const value = argv[index + 1];
    if (!value || value.startsWith("--")) throw new Error(`Missing value for ${token}`);
    options[name] = value;
    index += 1;
  }
  if (!options.repoKey) throw new Error("Missing required option: --repo-key");
  if (!options.issue) throw new Error("Missing required option: --issue");
  validateRepoKey(options.repoKey);
  if (!/^[1-9]\d*$/.test(options.issue)) throw new Error("Invalid issue number");
  const issueNumber = Number(options.issue);
  if (!Number.isSafeInteger(issueNumber)) throw new Error("Invalid issue number");
  return { repoKey: options.repoKey, issueNumber, dryRun: options.dryRun };
}
