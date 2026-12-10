import { validateRepoKey } from "../openclaw/repo-map.mjs";

/**
 * Parse scanner CLI argv.
 * `--dry-run` skips all local state writes (no lock/claim/state-root mutation).
 * Omitting `--dry-run` performs local claim + dispatch lock only (still no GitHub mutation).
 * @param {string[]} argv
 */
export function parseScannerArgs(argv) {
  const options = { dryRun: false };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith("--")) {
      throw new Error(`Unexpected positional argument: ${token}`);
    }
    if (token === "--dry-run") {
      if (options.dryRun) throw new Error("Duplicate option: --dry-run");
      options.dryRun = true;
      continue;
    }
    if (token !== "--repo-key") throw new Error(`Unsupported option: ${token}`);
    if (Object.hasOwn(options, "repoKey")) throw new Error("Duplicate option: --repo-key");
    const value = argv[index + 1];
    if (!value || value.startsWith("--")) throw new Error("Missing value for --repo-key");
    options.repoKey = value;
    index += 1;
  }
  if (!options.repoKey) throw new Error("Missing required option: --repo-key");
  validateRepoKey(options.repoKey);
  return { repoKey: options.repoKey, dryRun: options.dryRun };
}
