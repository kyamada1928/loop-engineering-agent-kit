import { validateRepoKey } from "../openclaw/repo-map.mjs";

export function parseTelegramNotifyArgs(argv) {
  const options = { dryRun: false };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (typeof token !== "string" || !token.startsWith("--")) throw new Error(`Unexpected positional argument: ${String(token)}`);
    if (token === "--dry-run") {
      if (options.dryRun) throw new Error("Duplicate option: --dry-run");
      options.dryRun = true;
      continue;
    }
    if (token === "--resend") {
      if (options.resend) throw new Error("Duplicate option: --resend");
      options.resend = true;
      continue;
    }
    if (token !== "--repo-key" && token !== "--issue") throw new Error(`Unsupported option: ${token}`);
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
  if (!/^[1-9]\d*$/.test(String(options.issue))) throw new Error("Invalid issue number");
  return { repoKey: String(options.repoKey), issueNumber: Number(options.issue), dryRun: options.dryRun, resend: Boolean(options.resend) };
}
