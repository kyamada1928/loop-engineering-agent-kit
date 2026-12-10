import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const FAIL = "FAIL";
const WARN = "WARN";
const PASS = "PASS";

export function safeDoctorSummary(report) {
  const summary = report?.summary ?? report;
  const failureCount = Number(summary?.fail ?? summary?.failureCount ?? 0);
  const warningCount = Number(summary?.warn ?? summary?.warningCount ?? 0);
  const passCount = Number(summary?.pass ?? summary?.passCount ?? 0);
  return {
    result: failureCount > 0 ? FAIL : warningCount > 0 ? WARN : PASS,
    passCount,
    warningCount,
    failureCount,
  };
}

export async function runDoctorForQualityGate({ repoPath }) {
  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const cli = path.resolve(scriptDir, "..", "..", "dist", "cli.js");
  const child = spawnSync(process.execPath, [cli, "doctor", "--json"], {
    cwd: repoPath,
    encoding: "utf8",
    shell: false,
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 120_000,
    maxBuffer: 1024 * 1024,
  });
  if (child.error) return { result: FAIL, passCount: 0, warningCount: 0, failureCount: 1 };
  try {
    return safeDoctorSummary(JSON.parse(child.stdout));
  } catch {
    return { result: FAIL, passCount: 0, warningCount: 0, failureCount: 1 };
  }
}
