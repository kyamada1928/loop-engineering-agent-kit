import path from "node:path";
import { pathExists, readJsonFile } from "../utils/filesystem.js";
import type { ProjectType } from "../types/index.js";
import {
  detectAppleSignals,
  hasAppleProjectSignals,
} from "./apple.js";

interface PackageJsonLike {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

const NEXT_CONFIG_FILES = [
  "next.config.js",
  "next.config.mjs",
  "next.config.cjs",
  "next.config.ts",
] as const;

const PYTHON_PROJECT_FILES = [
  "pyproject.toml",
  "requirements.txt",
  "requirements-dev.txt",
  "setup.py",
  "setup.cfg",
] as const;

export interface ProjectTypeDetection {
  projectType: ProjectType;
  apple: Awaited<ReturnType<typeof detectAppleSignals>>;
}

/**
 * Detection priority:
 * 1. Xcode project/workspace → ios
 * 2. Package.swift → swift
 * 3. Next.js
 * 4. Node.js
 * 5. Python
 * 6. Generic
 */
export async function detectProjectTypeDetailed(
  rootDir: string,
): Promise<ProjectTypeDetection> {
  const apple = await detectAppleSignals(rootDir);

  if (apple.xcodeProjects.length > 0 || apple.xcodeWorkspaces.length > 0) {
    return { projectType: "ios", apple };
  }
  if (apple.hasPackageSwift) {
    return { projectType: "swift", apple };
  }

  const packageJsonPath = path.join(rootDir, "package.json");
  const hasPackageJson = await pathExists(packageJsonPath);

  if (hasPackageJson) {
    try {
      const pkg = await readJsonFile<PackageJsonLike>(packageJsonPath);
      const deps = {
        ...pkg.dependencies,
        ...pkg.devDependencies,
      };
      if (deps.next !== undefined) {
        return { projectType: "nextjs", apple };
      }
    } catch {
      // Fall through.
    }
  }

  for (const configName of NEXT_CONFIG_FILES) {
    if (await pathExists(path.join(rootDir, configName))) {
      return { projectType: "nextjs", apple };
    }
  }

  if (hasPackageJson) {
    return { projectType: "nodejs", apple };
  }

  for (const configName of PYTHON_PROJECT_FILES) {
    if (await pathExists(path.join(rootDir, configName))) {
      return { projectType: "python", apple };
    }
  }

  return { projectType: "generic", apple };
}

export async function detectProjectType(rootDir: string): Promise<ProjectType> {
  const detailed = await detectProjectTypeDetailed(rootDir);
  return detailed.projectType;
}

export { hasAppleProjectSignals };
