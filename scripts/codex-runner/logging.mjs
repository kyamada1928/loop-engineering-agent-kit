import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function writeLog(entry) {
  const logDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-kit-codex-run-"));
  const logPath = path.join(logDir, "issue-readonly-log.json");
  fs.writeFileSync(logPath, `${JSON.stringify(entry, null, 2)}\n`, { mode: 0o600 });
  return logPath;
}
