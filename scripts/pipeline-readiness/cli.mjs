import { validateRepoKey } from "../openclaw/repo-map.mjs";

export function parseReadinessArgs(argv) {
  if (!Array.isArray(argv)) throw new Error("Arguments must be an array");
  const options = { json: false };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (typeof token !== "string" || !token.startsWith("--")) throw new Error(`Unexpected positional argument: ${String(token)}`);
    if (token === "--json") {
      if (options.json) throw new Error("Duplicate option: --json");
      options.json = true;
      continue;
    }
    if (token === "--isolated-parity") {
      if (options.requireIsolatedParity) throw new Error("Duplicate option: --isolated-parity");
      options.requireIsolatedParity = true;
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
  return { repoKey: options.repoKey, json: options.json, requireIsolatedParity: Boolean(options.requireIsolatedParity) };
}
