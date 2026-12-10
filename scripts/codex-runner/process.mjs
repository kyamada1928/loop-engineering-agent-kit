import { execFileSync } from "node:child_process";
import os from "node:os";

export function execText(command, args, options) {
  return execFileSync(command, args, {
    cwd: options.cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    shell: false,
  }).trim();
}

export function toExitCode(result) {
  if (typeof result.status === "number") return result.status;
  if (result.signal) return 128 + (os.constants.signals[result.signal] ?? 1);
  return 1;
}
