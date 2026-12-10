import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { PackageManager } from "../types/index.js";

const execFileAsync = promisify(execFile);

export interface PackageManagerAvailability {
  packageManager: PackageManager;
  available: boolean;
  detail?: string;
}

function commandFor(packageManager: Exclude<PackageManager, "none">): string {
  if (process.platform === "win32") {
    switch (packageManager) {
      case "npm":
        return "npm.cmd";
      case "pnpm":
        return "pnpm.cmd";
      case "yarn":
        return "yarn.cmd";
      case "bun":
        return "bun.exe";
    }
  }
  return packageManager;
}

/**
 * Soft availability probe. Does not install package managers.
 * `none` is always "available" (no Node package manager required).
 */
export async function probePackageManagerAvailability(
  packageManager: PackageManager,
): Promise<PackageManagerAvailability> {
  if (packageManager === "none") {
    return { packageManager, available: true, detail: "No Node package manager required" };
  }

  const command = commandFor(packageManager);
  try {
    await execFileAsync(command, ["--version"], {
      encoding: "utf8",
      windowsHide: true,
    });
    return { packageManager, available: true };
  } catch (error) {
    return {
      packageManager,
      available: false,
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}
