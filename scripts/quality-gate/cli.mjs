import { validateRepoKey } from "../openclaw/repo-map.mjs";

const SHA_PATTERN = /^[0-9a-f]{40}$/i;

export function parseQualityGateArgs(argv) {
  if (!Array.isArray(argv)) throw new Error("Arguments must be an array");
  /** @type {{ repoKey?: string, expectedCommitSha?: string, json: boolean }} */
  const options = { json: false };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (typeof token !== "string" || !token.startsWith("--")) {
      throw new Error(`Unexpected positional argument: ${String(token)}`);
    }
    if (token === "--json") {
      if (options.json) throw new Error("Duplicate option: --json");
      options.json = true;
      continue;
    }
    if (token !== "--repo-key" && token !== "--commit") {
      throw new Error(`Unsupported option: ${token}`);
    }
    const name = token === "--repo-key" ? "repoKey" : "expectedCommitSha";
    if (Object.hasOwn(options, name)) throw new Error(`Duplicate option: ${token}`);
    const value = argv[index + 1];
    if (!value || value.startsWith("--")) throw new Error(`Missing value for ${token}`);
    if (token === "--commit" && !SHA_PATTERN.test(value)) throw new Error("Invalid commit SHA");
    options[name] = value;
    index += 1;
  }
  if (!options.repoKey) throw new Error("Missing required option: --repo-key");
  validateRepoKey(options.repoKey);
  return { repoKey: options.repoKey, expectedCommitSha: options.expectedCommitSha ?? null, json: options.json };
}
