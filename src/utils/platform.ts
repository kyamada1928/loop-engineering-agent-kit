import path from "node:path";
import os from "node:os";

export type PathApi = Pick<
  path.PlatformPath,
  "resolve" | "relative" | "isAbsolute" | "normalize" | "sep" | "dirname" | "join"
>;

/** Platforms where the default filesystem is typically case-insensitive. */
export function isCaseInsensitiveFs(platform: NodeJS.Platform = process.platform): boolean {
  return platform === "win32" || platform === "darwin";
}

export function normalizeForCompare(
  input: string,
  options: { caseInsensitive?: boolean; pathApi?: PathApi } = {},
): string {
  const pathApi = options.pathApi ?? path;
  const caseInsensitive = options.caseInsensitive ?? isCaseInsensitiveFs();
  const normalized = pathApi.normalize(pathApi.resolve(input));
  return caseInsensitive ? normalized.toLowerCase() : normalized;
}

/**
 * Returns true when targetPath is the root itself or a path contained under root.
 * Uses the provided path API so Windows-style containment can be unit-tested on POSIX hosts.
 */
export function isPathInsideRoot(
  rootDir: string,
  targetPath: string,
  options: { caseInsensitive?: boolean; pathApi?: PathApi } = {},
): boolean {
  const pathApi = options.pathApi ?? path;
  const caseInsensitive = options.caseInsensitive ?? isCaseInsensitiveFs();

  const root = normalizeForCompare(rootDir, { caseInsensitive, pathApi });
  const target = normalizeForCompare(targetPath, { caseInsensitive, pathApi });

  if (root === target) {
    return true;
  }

  const relative = pathApi.relative(root, target);
  if (relative.length === 0) {
    return true;
  }

  // Normalize separators so "..\" on win32 is detected the same as "../".
  const slashRelative = relative.split(pathApi.sep).join("/");
  if (slashRelative === ".." || slashRelative.startsWith("../")) {
    return false;
  }

  // path.relative may return an absolute path when roots differ (e.g. different drives).
  if (pathApi.isAbsolute(relative)) {
    return false;
  }

  return true;
}

export function tempDirPrefix(label: string): string {
  return path.join(os.tmpdir(), `agent-kit-${label}-`);
}

export function npmCliCommand(platform: NodeJS.Platform = process.platform): string {
  return platform === "win32" ? "npm.cmd" : "npm";
}

export function agentKitBinName(platform: NodeJS.Platform = process.platform): string {
  return platform === "win32" ? "agent-kit.cmd" : "agent-kit";
}
