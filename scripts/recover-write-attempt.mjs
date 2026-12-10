#!/usr/bin/env node
import { validateRepoKey } from "./openclaw/repo-map.mjs";
import { runTrustedWriteAttemptRecovery } from "./write-recovery/recover.mjs";

const ALLOWED_REASONS = new Set([
  "verification-environment-missing",
  "toolchain-dependency-missing",
  "verification-environment-failed",
  "trusted-generated-environment-inspection-failed",
  "safe-runtime-interruption",
]);

function parse(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!["--repo-key", "--issue", "--reason"].includes(token)) throw new Error(`Unsupported option: ${token}`);
    const value = argv[index + 1];
    if (!value || value.startsWith("--")) throw new Error(`Missing value for ${token}`);
    if (token === "--repo-key") options.repoKey = value;
    if (token === "--issue") options.issue = value;
    if (token === "--reason") options.reason = value;
    index += 1;
  }
  if (!options.repoKey) throw new Error("Missing required option: --repo-key");
  if (!options.issue || !/^[1-9]\d*$/.test(options.issue)) throw new Error("Invalid issue number");
  if (!options.reason || !ALLOWED_REASONS.has(options.reason)) throw new Error("Invalid recovery reason");
  validateRepoKey(options.repoKey);
  return { repoKey: options.repoKey, issueNumber: Number(options.issue), reasonCode: options.reason };
}

export async function main(argv = process.argv.slice(2), deps = {}) {
  try {
    const parsed = parse(argv);
    const result = await runTrustedWriteAttemptRecovery({ ...parsed, env: deps.env ?? process.env });
    (deps.stdout ?? ((line) => process.stdout.write(`${line}\n`)))(JSON.stringify(result));
    return result.result === "recovered" || result.result === "already-recovered" ? 0 : 11;
  } catch (error) {
    (deps.stderr ?? ((line) => console.error(line)))(error instanceof Error ? error.message : String(error));
    return 2;
  }
}

if (import.meta.url === `file://${process.argv[1]}`) process.exitCode = await main();
