import path from "node:path";
import { pathExists } from "../utils/filesystem.js";
import type { PackageManager } from "../types/index.js";

export interface PackageManagerDetection {
  packageManager: PackageManager;
  hasLockfile: boolean;
  hasNodeProject: boolean;
}

async function hasNodeLockfile(rootDir: string): Promise<{
  packageManager: Exclude<PackageManager, "none">;
  hasLockfile: true;
} | null> {
  if (await pathExists(path.join(rootDir, "pnpm-lock.yaml"))) {
    return { packageManager: "pnpm", hasLockfile: true };
  }
  if (await pathExists(path.join(rootDir, "yarn.lock"))) {
    return { packageManager: "yarn", hasLockfile: true };
  }
  if (await pathExists(path.join(rootDir, "package-lock.json"))) {
    return { packageManager: "npm", hasLockfile: true };
  }
  if (
    (await pathExists(path.join(rootDir, "bun.lock"))) ||
    (await pathExists(path.join(rootDir, "bun.lockb")))
  ) {
    return { packageManager: "bun", hasLockfile: true };
  }
  return null;
}

/**
 * Detect Node package managers only when the project is Node-based.
 * Non-Node projects return `packageManager: none` (no npm fallback).
 * Priority when Node: pnpm > yarn > npm > bun > default npm (package.json only).
 */
export async function detectPackageManager(
  rootDir: string,
): Promise<PackageManagerDetection> {
  const hasPackageJson = await pathExists(path.join(rootDir, "package.json"));
  const lock = await hasNodeLockfile(rootDir);

  if (!hasPackageJson && !lock) {
    return {
      packageManager: "none",
      hasLockfile: false,
      hasNodeProject: false,
    };
  }

  if (lock) {
    return {
      packageManager: lock.packageManager,
      hasLockfile: true,
      hasNodeProject: true,
    };
  }

  return {
    packageManager: "npm",
    hasLockfile: false,
    hasNodeProject: true,
  };
}
