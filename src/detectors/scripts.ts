import path from "node:path";
import { pathExists, readJsonFile } from "../utils/filesystem.js";
import type { DetectedScriptName, DetectedScripts } from "../types/index.js";

interface PackageJsonScripts {
  scripts?: Record<string, string>;
}

const TARGET_SCRIPTS: DetectedScriptName[] = [
  "lint",
  "typecheck",
  "test",
  "build",
  "format",
  "format:check",
];

export async function detectScripts(rootDir: string): Promise<{
  scripts: DetectedScripts;
  warnings: string[];
}> {
  const warnings: string[] = [];
  const packageJsonPath = path.join(rootDir, "package.json");

  if (!(await pathExists(packageJsonPath))) {
    return { scripts: {}, warnings };
  }

  try {
    const pkg = await readJsonFile<PackageJsonScripts>(packageJsonPath);
    const defined = pkg.scripts ?? {};
    const scripts: DetectedScripts = {};

    for (const name of TARGET_SCRIPTS) {
      if (typeof defined[name] === "string" && defined[name].trim().length > 0) {
        scripts[name] = defined[name];
      }
    }

    return { scripts, warnings };
  } catch {
    warnings.push("Failed to parse package.json scripts; command detection skipped.");
    return { scripts: {}, warnings };
  }
}
